"""Gate 4 field exporter (segmodel.gate4.fields and its command line): the blind handout (raw TIFF and stretched PNG
under shuffled neutral ids) and the separate key. Tiny synthetic fields in a temp dir laid out like `prepared/`; nothing
here reads temp/."""
import contextlib
import hashlib
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import numpy as np
import tifffile
from PIL import Image

from segmodel import imageio, paths
from segmodel.gate4 import __main__ as gate4_cli
from segmodel.gate4 import fields
from segmodel.log import SegmodelError

# set -> (image id, source file name): names that must never reach the handout.
SETS = {"alpha-set": ("alpha-set__1a2b3c4d", "Source_Alpha_proc.tif"),
        "beta-set": ("beta-set__5e6f7a8b", "Source_Beta_proc.tif")}
PROTOCOL_TEXT = "Gate 4 test protocol, v1.\nDraw every cell.\n"


def field(seed, shape=(80, 96)):
    return (np.random.default_rng(seed).random(shape) * 255).astype(np.float32)


def stretch(v):
    """The documented PNG: 0.5th to 99.5th percentile to 0..255, clipped, rounded (written out again, not imported)."""
    v = v.astype(np.float64)
    lo, hi = np.quantile(v, [0.005, 0.995])
    return np.rint(255 * (np.clip(v, lo, hi) - lo) / (hi - lo)).astype(np.uint8)


class ExportCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.prepared = self.root / "prepared"
        self.out = self.root / "out"
        self.protocol = self.root / "protocol.md"
        self.protocol.write_text(PROTOCOL_TEXT, encoding="utf-8")
        self.truth = {}  # image id -> the array on disk
        for k, (name, (image_id, src)) in enumerate(SETS.items()):
            self.add_set(name, image_id, src, field(k + 1))

    def add_set(self, name, image_id, src, arr, pixel=119):
        d = self.prepared / name / image_id
        imageio.write(d / "image.tif", arr)
        imageio.write(d / "labels.tif", np.full(arr.shape, 7, np.uint16))
        meta = {"set": name, "image_id": image_id, "source_file": "C:\\data\\" + src,
                "source_sha256": hashlib.sha256(src.encode()).hexdigest(), "pixel_size_nm": pixel,
                "modality": "brightfield"}
        (d / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
        self.truth[image_id] = arr

    def extra(self, stem, arr, sub="extras"):
        self.truth[stem] = arr
        p = self.root / sub / f"{stem}.tif"
        p.parent.mkdir(exist_ok=True)
        tifffile.imwrite(p, arr, photometric="minisblack")  # a 3D array is a stack of planes, not RGB
        return p

    def export(self, out=None, **kw):
        kw.setdefault("sets", tuple(SETS))
        kw.setdefault("protocol_path", self.protocol)
        with contextlib.redirect_stdout(io.StringIO()):
            return fields.export_fields(out or self.out, self.prepared, **kw)

    def refuses(self, fragment, **kw):
        with self.assertRaises(SegmodelError) as cm:
            self.export(**kw)
        self.assertIn(fragment, str(cm.exception))
        self.assertFalse(self.out.exists() and any(self.out.rglob("*")), "a refusal must leave nothing behind")
        return str(cm.exception)

    def handout_of(self, key):
        return self.out / "handout", {f["blind_id"]: f for f in key["fields"]}


class TestLayoutAndKey(ExportCase):
    def test_constants(self):
        self.assertEqual(fields.DEFAULT_SETS, ("cas12a-targeting", "cas12a-scrambled"))
        self.assertEqual(fields.DEFAULT_SEED, 20261127)
        self.assertEqual(fields.PROTOCOL_VERSION, "v1")
        self.assertEqual(fields.PROTOCOL_PATH.name, "gate4-annotation-protocol.md")
        self.assertEqual(fields.PROTOCOL_PATH.parts[-4:-1], ("docs", "design", "live-segmentation"))

    def test_layout_and_key(self):
        key = self.export(images=[self.extra("xfield-1", field(9, (70, 72)))], pixel_nm=88.0)
        handout = self.out / "handout"
        names = {"PROTOCOL.md", "rois_to_labels.ijm"} | {f"F0{i}.{e}" for i in (1, 2, 3) for e in ("tif", "png")}
        self.assertEqual({p.name for p in handout.iterdir()}, names)
        self.assertEqual((handout / "PROTOCOL.md").read_bytes(), self.protocol.read_bytes())
        macro = (Path(fields.__file__).parent / "assets" / "rois_to_labels.ijm").read_bytes()
        self.assertEqual((handout / "rois_to_labels.ijm").read_bytes(), macro)
        keyfile = self.out / "key" / "key.json"
        self.assertTrue(keyfile.is_file())
        self.assertFalse((self.out / "key").is_relative_to(handout))
        self.assertFalse(list(handout.rglob("key*")))
        on_disk = json.loads(keyfile.read_text(encoding="utf-8"))
        self.assertEqual(on_disk, key)
        self.assertEqual({k: key[k] for k in ("format", "version", "protocol_version", "seed")},
                         {"format": "webSMLM-gate4-key", "version": 1, "protocol_version": "v1", "seed": 20261127})
        self.assertEqual([f["blind_id"] for f in key["fields"]], ["F01", "F02", "F03"])
        by_id = {f["image_id"]: f for f in key["fields"]}
        self.assertEqual(set(by_id), {"alpha-set__1a2b3c4d", "beta-set__5e6f7a8b", "xfield-1"})
        for name, (image_id, src) in SETS.items():
            self.assertEqual(by_id[image_id], {
                "blind_id": by_id[image_id]["blind_id"], "set": name, "image_id": image_id,
                "source_sha256": hashlib.sha256(src.encode()).hexdigest(), "pixel_size_nm": 119.0,
                "height": 80, "width": 96})
        x = by_id["xfield-1"]
        self.assertEqual((x["set"], x["pixel_size_nm"], x["height"], x["width"]), ("extra", 88.0, 70, 72))
        self.assertEqual(x["source_sha256"], hashlib.sha256((self.root / "extras" / "xfield-1.tif").read_bytes()).hexdigest())

    def test_blind_ids_get_a_third_digit_past_99(self):
        paths = [self.extra(f"x{i:03d}", field(i, (64, 64))) for i in range(100)]
        key = self.export(sets=(), images=paths, pixel_nm=100)
        self.assertEqual([f["blind_id"] for f in key["fields"]][:2], ["F001", "F002"])
        self.assertEqual(key["fields"][-1]["blind_id"], "F100")
        small = self.export(self.root / "out99", sets=(), images=paths[:99], pixel_nm=100)
        self.assertEqual(small["fields"][-1]["blind_id"], "F99")

    def test_raw_tiff_is_written_exactly(self):
        e16 = (np.random.default_rng(5).random((70, 66)) * 60000).astype(np.uint16)
        key = self.export(images=[self.extra("xfield-u16", e16)], pixel_nm=100)
        handout, by_blind = self.handout_of(key)
        self.assertEqual(len(by_blind), 3)
        for blind, f in by_blind.items():
            want = self.truth[f["image_id"]]
            got = tifffile.imread(handout / f"{blind}.tif")
            self.assertEqual(got.dtype, want.dtype, f["image_id"])
            self.assertTrue(np.array_equal(got, want), f["image_id"])
        self.assertEqual({tifffile.imread(handout / f"{b}.tif").dtype.name for b in by_blind}, {"float32", "uint16"})


class TestPng(ExportCase):
    def test_png_is_the_documented_stretch(self):
        key = self.export()
        handout, by_blind = self.handout_of(key)
        for blind, f in by_blind.items():
            p = handout / f"{blind}.png"
            with Image.open(p) as im:
                self.assertEqual(im.mode, "L")
                self.assertEqual(im.info, {})
                self.assertFalse(getattr(im, "text", {}))
                got = np.array(im)
            self.assertEqual(got.dtype, np.uint8)
            self.assertTrue(np.array_equal(got, stretch(self.truth[f["image_id"]])), blind)
            data = p.read_bytes()
            for chunk in (b"tEXt", b"zTXt", b"iTXt", b"eXIf"):
                self.assertNotIn(chunk, data)

    def test_an_outlier_does_not_crush_the_stretch(self):
        arr = (np.random.default_rng(3).random((100, 100)) * 100).astype(np.float32)
        arr[0, 0] = 1e6
        key = self.export(sets=(), images=[self.extra("xfield-out", arr)], pixel_nm=100)
        png = np.array(Image.open(self.out / "handout" / f"{key['fields'][0]['blind_id']}.png"))
        self.assertTrue(np.array_equal(png, stretch(arr)))
        flat, order = png.ravel(), np.argsort(arr.ravel(), kind="stable")
        self.assertEqual(flat[order[49]], 0)  # at or below the 0.5th percentile
        self.assertEqual(flat[order[9950]], 255)  # at or above the 99.5th
        self.assertEqual(png[0, 0], 255)  # the outlier is clipped
        self.assertLessEqual(abs(int(flat[order[5000]]) - 128), 4)  # the median still sits mid-grey


class TestShuffle(ExportCase):
    def six(self):
        return [self.extra(f"xs-{i}", field(40 + i, (64, 64))) for i in range(6)]

    def order(self, out, seed, images):
        key = self.export(out, sets=(), images=images, pixel_nm=100, **({} if seed is None else {"seed": seed}))
        return [f["image_id"] for f in key["fields"]]

    def test_seeded_permutation(self):
        images = self.six()
        stems = [p.stem for p in images]
        a = self.order(self.root / "o1", 1, images)
        b = self.order(self.root / "o2", 1, images)
        c = self.order(self.root / "o3", 2, images)
        self.assertEqual(a, b)
        self.assertNotEqual(a, c)
        self.assertEqual(a, [stems[i] for i in np.random.default_rng(1).permutation(6)])
        d = self.order(self.root / "o4", None, images)
        self.assertEqual(d, [stems[i] for i in np.random.default_rng(20261127).permutation(6)])
        self.assertNotEqual(d, stems)
        self.assertEqual(sorted(d), sorted(stems))


class TestBlindness(ExportCase):
    def test_no_name_hash_or_label_in_the_handout(self):
        extra = self.extra("xfield-secret", field(9))
        key = self.export(images=[extra], pixel_nm=100)
        needles = []
        for name, (image_id, src) in SETS.items():
            sha = hashlib.sha256(src.encode()).hexdigest()
            needles += [name, image_id, src, Path(src).stem, sha, sha.upper()]
        sha = next(f["source_sha256"] for f in key["fields"] if f["image_id"] == "xfield-secret")
        needles += ["xfield-secret", extra.name, str(self.root), sha, sha.upper()]
        files = [p for p in (self.out / "handout").rglob("*") if p.is_file()]
        self.assertEqual(len(files), 8)
        for p in files:
            self.assertFalse(any(n.lower() in p.name.lower() for n in needles), p.name)
            self.assertFalse(p.name.lower().startswith("labels"), p.name)
            data = p.read_bytes()
            for n in needles:
                self.assertNotIn(n.encode(), data, f"{n!r} found in {p.name}")
        self.assertFalse(list(self.out.rglob("labels*")))


class TestRefusals(ExportCase):
    def test_output_folder_already_used(self):
        self.export()
        before = (self.out / "key" / "key.json").read_bytes()
        with self.assertRaises(SegmodelError) as cm:
            self.export(seed=5)
        self.assertIn("choose a new output folder", str(cm.exception))
        self.assertEqual((self.out / "key" / "key.json").read_bytes(), before)
        out2 = self.root / "out2"
        (out2 / "key").mkdir(parents=True)
        (out2 / "key" / "stale.txt").write_text("x")
        with self.assertRaises(SegmodelError) as cm:
            self.export(out2)
        self.assertIn("choose a new output folder", str(cm.exception))

    def test_empty_folders_are_fine(self):
        (self.out / "handout").mkdir(parents=True)
        (self.out / "key").mkdir()
        self.assertEqual(len(self.export()["fields"]), 2)

    def test_unknown_set(self):
        self.refuses("not found under", sets=("gamma-set",))

    def test_set_without_exactly_one_image_folder(self):
        (self.prepared / "dup-set" / "a").mkdir(parents=True)
        (self.prepared / "dup-set" / "b").mkdir()
        self.refuses("exactly one image folder", sets=("dup-set",))
        (self.prepared / "empty-set").mkdir()
        self.refuses("exactly one image folder", sets=("empty-set",))

    def test_set_name_is_a_name_not_a_path(self):
        with self.assertRaises(paths.PathRuleError) as cm:
            self.export(sets=("..\\alpha-set",))
        self.assertIn("reserved character", str(cm.exception))
        self.assertFalse(self.out.exists())

    def test_seed_is_a_non_negative_integer(self):
        for bad in (-1, 1.5, "7"):
            self.refuses("not a non-negative integer", seed=bad)

    def test_image_needs_a_pixel_size(self):
        e = self.extra("xfield-1", field(1))
        for px in (None, 0, -5):
            self.refuses("pixel size", sets=(), images=[e], pixel_nm=px)

    def test_not_2d(self):
        e = self.extra("xfield-3d", np.zeros((3, 80, 96), np.float32) + np.arange(3, dtype=np.float32)[:, None, None])
        self.refuses("not a 2D image", sets=(), images=[e], pixel_nm=100)

    def test_too_small(self):
        self.refuses("smaller than 64 x 64", sets=(), images=[self.extra("xfield-s", field(1, (32, 32)))], pixel_nm=100)
        self.refuses("smaller than 64 x 64", sets=(), images=[self.extra("xfield-t", field(1, (63, 80)))], pixel_nm=100)
        self.assertEqual(len(self.export(sets=(), images=[self.extra("xfield-ok", field(1, (64, 64)))],
                                         pixel_nm=100)["fields"]), 1)

    def test_not_finite(self):
        for stem, bad in (("xfield-nan", np.nan), ("xfield-inf", np.inf)):
            arr = field(2)
            arr[3, 4] = bad
            self.refuses("not finite", sets=(), images=[self.extra(stem, arr)], pixel_nm=100)

    def test_no_contrast(self):
        self.refuses("no contrast", sets=(), images=[self.extra("xfield-flat", np.full((70, 70), 5.0, np.float32))],
                     pixel_nm=100)
        mostly = np.full((100, 100), 5.0, np.float32)  # a few bright pixels, but both percentiles equal
        mostly[0, :3] = 200
        self.refuses("no contrast", sets=(), images=[self.extra("xfield-mostly", mostly)], pixel_nm=100)

    def test_bad_real_field_names_its_set(self):
        self.add_set("flat-set", "flat-set__00ff00ff", "Flat.tif", np.full((80, 80), 3.0, np.float32))
        msg = self.refuses("no contrast", sets=("flat-set",))
        self.assertIn("flat-set", msg)

    def test_not_a_tiff(self):
        junk = self.root / "extras" / "junk.tif"
        junk.parent.mkdir(parents=True, exist_ok=True)
        junk.write_bytes(b"this is not a tiff file at all")
        self.refuses("cannot read", sets=(), images=[junk], pixel_nm=100)

    def test_nothing_to_export(self):
        self.refuses("no fields", sets=())

    def test_missing_protocol_names_its_path(self):
        missing = self.root / "nope" / "gate4-annotation-protocol.md"
        msg = self.refuses("protocol file", protocol_path=missing)
        self.assertIn(str(missing), msg)

    def test_two_extras_with_the_same_stem(self):
        a = self.extra("field", field(1), sub="dir-a")
        b = self.extra("Field", field(2), sub="dir-b")  # a different file, and the same name on Windows
        msg = self.refuses("share the image id", sets=(), images=[a, b], pixel_nm=100)
        self.assertIn(str(a), msg)
        self.assertIn(str(b), msg)

    def test_the_same_file_twice(self):
        e = self.extra("xfield-1", field(1))
        msg = self.refuses("the same image", sets=(), images=[e, e], pixel_nm=100)
        self.assertEqual(msg.count(str(e)), 2)
        self.refuses("the same image", sets=("alpha-set", "alpha-set"))

    def test_a_copy_under_another_name(self):
        a = self.extra("xfield-1", field(1))
        b = self.root / "extras" / "xfield-copy.tif"
        shutil.copyfile(a, b)
        msg = self.refuses("the same image", sets=(), images=[a, b], pixel_nm=100)
        self.assertIn(str(b), msg)

    def test_an_extra_named_like_a_real_image_id(self):
        e = self.extra("alpha-set__1a2b3c4d", field(9))
        msg = self.refuses("share the image id", sets=("alpha-set",), images=[e], pixel_nm=100)
        self.assertIn(str(e), msg)
        self.assertIn(str(self.prepared / "alpha-set" / "alpha-set__1a2b3c4d"), msg)

    def test_pixel_size_of_a_real_set_is_checked(self):
        for k, bad in enumerate((0, -3, float("nan"))):
            self.add_set(f"px{k}-set", f"px{k}-set__00", f"Px{k}.tif", field(20 + k), pixel=bad)
            msg = self.refuses("pixel_size_nm", sets=(f"px{k}-set",))
            self.assertIn(f"px{k}-set", msg)

    def test_protocol_that_names_a_field(self):
        sha = hashlib.sha256(SETS["alpha-set"][1].encode()).hexdigest()
        extra = self.extra("xfield-secret", field(9))
        for needle in ("alpha-set", "alpha-set__1a2b3c4d", "Source_Alpha_proc.tif", "Source_Alpha_proc", sha,
                       sha.upper(), "xfield-secret"):
            self.protocol.write_text(f"Draw every cell.\n{needle}\nThank you.\n", encoding="utf-8")
            msg = self.refuses("protocol", images=[extra], pixel_nm=100)
            self.assertIn(repr(needle), msg)

    def test_out_is_a_file(self):
        self.out.write_bytes(b"precious")
        self.refuses("is a file")
        self.assertEqual(self.out.read_bytes(), b"precious")

    def test_handout_without_a_key_is_used_too(self):
        (self.out / "handout").mkdir(parents=True)
        (self.out / "handout" / "F01.png").write_bytes(b"x")
        with self.assertRaises(SegmodelError) as cm:
            self.export()
        self.assertIn("choose a new output folder", str(cm.exception))
        self.assertFalse((self.out / "key").exists())

    def test_out_inside_an_existing_handout(self):
        self.export()
        handout = self.out / "handout"
        for inside in (handout, handout / "sub"):
            with self.assertRaises(SegmodelError) as cm:
                self.export(inside)
            self.assertIn("inside a handout", str(cm.exception))
            self.assertIn("choose a new output folder", str(cm.exception))
        self.assertFalse((handout / "sub").exists())
        self.assertFalse((handout / "key").exists())
        self.assertEqual({p.name for p in handout.iterdir()},
                         {"PROTOCOL.md", "rois_to_labels.ijm", *(f"F0{i}.{e}" for i in (1, 2) for e in ("tif", "png"))})

    def test_out_that_holds_other_files(self):
        self.out.mkdir()
        (self.out / "notes.txt").write_text("x")
        with self.assertRaises(SegmodelError) as cm:
            self.export()
        self.assertIn("already holds notes.txt", str(cm.exception))
        self.assertEqual({p.name for p in self.out.iterdir()}, {"notes.txt"})

    def test_long_out_is_refused_before_anything_is_written(self):
        out = self.root
        while 220 - len(str(out)) - 1 > 64:
            out = out / ("d" * 60)
        out = out / ("z" * (220 - len(str(out)) - 1))  # the key path fits, the longest handout path does not
        self.assertGreater(len(str(out / "handout" / "rois_to_labels.ijm")), paths.MAX_PATH)
        self.assertLessEqual(len(str(out / "key" / "key.json")), paths.MAX_PATH)
        with self.assertRaises(paths.PathRuleError):
            self.export(out)
        self.assertFalse((self.root / ("d" * 60)).exists())


class TestCli(ExportCase):
    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = gate4_cli.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def test_export_end_to_end(self):
        e = self.extra("xfield-cli", field(8))
        code, out, err = self.run_cli("export", "--out", str(self.out), "--set", "alpha-set", "--set", "beta-set",
                                      "--image", str(e), "--pixel-nm", "90", "--seed", "7",
                                      "--protocol", str(self.protocol), "--prepared", str(self.prepared))
        self.assertEqual((code, err), (0, ""))
        key = json.loads((self.out / "key" / "key.json").read_text(encoding="utf-8"))
        self.assertEqual((key["seed"], len(key["fields"])), (7, 3))
        self.assertIn(str(self.out / "handout"), out)
        self.assertIn(str(self.out / "key"), out)
        self.assertIn("ONLY the handout", out)

    def test_set_replaces_the_default_list(self):
        code, _, _ = self.run_cli("export", "--out", str(self.out), "--set", "beta-set",
                                  "--protocol", str(self.protocol), "--prepared", str(self.prepared))
        self.assertEqual(code, 0)
        key = json.loads((self.out / "key" / "key.json").read_text(encoding="utf-8"))
        self.assertEqual([f["set"] for f in key["fields"]], ["beta-set"])

    def test_missing_input_exits_1_with_the_message(self):
        code, _, err = self.run_cli("export", "--out", str(self.out), "--set", "gamma-set",
                                    "--protocol", str(self.protocol), "--prepared", str(self.prepared))
        self.assertEqual(code, 1)
        self.assertIn("segmodel gate4 export:", err)
        self.assertIn("not found under", err)
        code, _, err = self.run_cli("export", "--out", str(self.out), "--set", "alpha-set", "--image",
                                    str(self.extra("xfield-1", field(1))), "--protocol", str(self.protocol),
                                    "--prepared", str(self.prepared))
        self.assertEqual(code, 1)
        self.assertIn("pixel size", err)

    def test_no_or_unknown_subcommand_exits_2(self):
        for argv in ([], ["frobnicate"], ["export"]):
            code, _, err = self.run_cli(*argv)
            self.assertEqual(code, 2, argv)
            self.assertIn("usage:", err)


if __name__ == "__main__":
    unittest.main()

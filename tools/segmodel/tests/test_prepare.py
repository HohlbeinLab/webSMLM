"""Preparation and leakage contracts, using local hand-made TIFFs only."""
import argparse
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import tifffile

from segmodel import cli, config, paths, prepare, registry
from segmodel.log import SegmodelError


class TestPrepare(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.work = paths.Work(self.root / "work")
        self.cfg = config.load([], ["run.device=cpu", "data.test_sets=['synth-test','cas12a-targeting']",
                                   "data.ood_negatives=[]", "synth.n_train=2", "synth.n_val=1", "synth.n_test=2"])
        self.ctx = cli.Ctx(self.cfg, argparse.Namespace(), self.work, None, None, self.root, cli.KIT)

    def tearDown(self):
        self.tmp.cleanup()

    def source(self, name="cas12a-targeting", negative=False):
        folder = self.root / "temp" / name
        folder.mkdir(parents=True, exist_ok=True)
        y, x = np.mgrid[:32, :40]
        image = (x + y ** 2 * .1).astype(np.float32)
        raw = np.full(image.shape, 7, np.uint16)
        raw[1:9, 1:9] = 1
        raw[12:20, 12:20] = 2
        raw[24:26, 30:32] = 3
        tifffile.imwrite(folder / "image.tif", image)
        tifffile.imwrite(folder / "image_segm.tif", raw)
        expected = [registry.Expect(f"{name}/image.tif")]
        if not negative:
            expected.append(registry.Expect(f"{name}/image_segm.tif"))
        src = registry.Source(name, "websmlm-dataset", "CC-BY-4.0", "https://example.invalid", 
                              "ood-negative" if negative else "test", expect=tuple(expected),
                              pixel_size_nm=100., labels="" if negative else "algorithm:fiji-watershed-macro")
        return src, image, raw, folder

    def run_prepare(self, sources):
        with patch.object(prepare.registry, "load", return_value=sources):
            self.assertIsNone(prepare.cmd_prepare(self.ctx))

    def test_splits_seed_ranges_are_deterministic_and_disjoint(self):
        a = prepare.make_splits(self.cfg, {"cas12a-targeting": ["example"]}, {})
        self.assertEqual(a, prepare.make_splits(self.cfg, {"cas12a-targeting": ["example"]}, {}))
        self.assertEqual([r["index"] for r in a["train"]], [0, 1])
        self.assertEqual([r["index"] for r in a["val"]], [2])
        self.assertEqual([r["index"] for r in a["test.synth"]], [0, 1])
        self.assertTrue(all(r["seed"] == self.cfg["synth"]["seed"] and r["set"] == "synth" for r in a["train"] + a["val"]))
        self.assertTrue(all(r["seed"] == self.cfg["synth"]["test_seed"] for r in a["test.synth"]))
        self.assertEqual(a["test.cas12a-targeting"], ["example"])

    def test_cas_gate_preserves_raw_and_original_values(self):
        src, image, raw, folder = self.source()
        self.run_prepare({src.name: src})
        records = prepare.load_set(self.work, src.name)
        self.assertEqual(len(records), 1)
        actual, lab, meta = records[0]
        np.testing.assert_array_equal(actual, image)
        np.testing.assert_array_equal(lab, np.where(np.isin(raw, [1, 2]), raw, 0))
        digest = hashlib.sha256((folder / "image.tif").read_bytes()).hexdigest()
        self.assertEqual(meta, {"set": src.name, "image_id": src.name + "__" + digest[:8],
                               "source_file": str(folder / "image.tif"), "source_sha256": digest,
                               "pixel_size_nm": 100., "modality": "brightfield", "organism": None,
                               "labels_kind": src.labels, "licence": src.licence,
                               "allowed_use": "test", "split": "test." + src.name})
        out = self.work.prepared / src.name / meta["image_id"]
        np.testing.assert_array_equal(tifffile.imread(out / "labels_raw.tif"), raw)
        self.assertEqual(tifffile.imread(out / "image.tif").dtype, np.dtype("float32"))
        self.assertEqual(tifffile.imread(out / "labels.tif").dtype, np.dtype("uint16"))

    def test_integral_float_source_masks_and_uint32_labels(self):
        src, _, raw, folder = self.source()
        tifffile.imwrite(folder / "image_segm.tif", raw.astype(np.float32))
        self.run_prepare({src.name: src})
        np.testing.assert_array_equal(prepare.load_set(self.work, src.name)[0][1], np.where(np.isin(raw, [1, 2]), raw, 0))
        self.assertEqual(prepare._labels(np.array([[70000.]], np.float64)).dtype, np.dtype("uint32"))
        for bad in [np.array([[1.5]]), np.array([[np.nan]]), np.array([[-1]])]:
            with self.subTest(bad=bad):
                with self.assertRaises(SegmodelError):
                    prepare._labels(bad)

    def test_small_n1_movie_streamed_mean_and_whole_projection(self):
        src, _, _, folder = self.source("epfl-as-ld", negative=True)
        frames = [np.full((16, 20), i, np.uint16) for i in [2, 4, 9]]
        with tifffile.TiffWriter(folder / "image.tif") as writer:
            for frame in frames:
                writer.write(frame)
        self.cfg["data"].update(test_sets=["synth-test"], ood_negatives=[src.name])
        with patch.object(prepare.tifffile, "imread", side_effect=AssertionError("movie must be pagewise")):
            self.run_prepare({src.name: src})
        [(image, lab, meta)] = prepare.load_set(self.work, src.name)
        np.testing.assert_array_equal(image, np.full((16, 20), 5., np.float32))
        self.assertIsNone(lab)
        self.assertEqual(meta["labels_kind"], "none")
        self.assertEqual(meta["split"], "ood." + src.name)
        self.assertFalse((self.work.prepared / src.name / meta["image_id"] / "labels.tif").exists())

    def test_large_n1_crops_in_fixed_corner_order(self):
        image = np.arange(600 * 700, dtype=np.float32).reshape(600, 700)
        crops = prepare.projection_crops(image)
        self.assertEqual(len(crops), 4)
        for actual, expected in zip(crops, [image[:256, :256], image[:256, -256:], image[-256:, :256], image[-256:, -256:]]):
            np.testing.assert_array_equal(actual, expected)
        for a, b in zip(crops, prepare.projection_crops(image)):
            np.testing.assert_array_equal(a, b)

    def test_large_movie_ids_keep_original_digest_and_crop_coordinates(self):
        src, _, _, folder = self.source("epfl-as-ld", negative=True)
        image = np.arange(300 * 400, dtype=np.float32).reshape(300, 400)
        with tifffile.TiffWriter(folder / "image.tif") as writer:
            for offset in (0, 2, 4):
                writer.write(image + offset)
        self.cfg["data"].update(test_sets=["synth-test"], ood_negatives=[src.name])
        self.run_prepare({src.name: src})
        digest = hashlib.sha256((folder / "image.tif").read_bytes()).hexdigest()
        records = prepare.load_set(self.work, src.name)
        self.assertEqual(len(records), 4)
        for i, ((actual, _, meta), (y, x)) in enumerate(zip(records, [(0, 0), (0, 144), (44, 0), (44, 144)])):
            self.assertEqual(meta["image_id"], src.name + "__" + digest[:8] + f"-c{i}")
            self.assertEqual(meta["source_sha256"], digest)
            self.assertEqual(meta["crop"], {"index": i, "y0": y, "x0": x, "h": 256, "w": 256})
            np.testing.assert_array_equal(actual, image[y:y + 256, x:x + 256] + 2)

    def test_missing_source_names_download_and_allowed_missing_skips(self):
        src, _, _, folder = self.source()
        (folder / "image.tif").unlink()
        with patch.object(prepare.registry, "load", return_value={src.name: src}):
            with self.assertRaisesRegex(SegmodelError, "download"):
                prepare.cmd_prepare(self.ctx)
        summary = self.work.root / "data" / "download_summary.json"
        paths.atomic_write(summary, json.dumps({src.name: {"allowed_missing": True, "detail": "owner allowed absence"}}))
        self.run_prepare({src.name: src})
        self.assertEqual(prepare.load_set(self.work, src.name), [])

    def test_refuses_baseline_paths(self):
        with self.assertRaises(paths.PathRuleError):
            prepare.load_set(self.work, "baseline")

    def test_allowed_missing_present_source_is_prepared(self):
        src, _, _, _ = self.source()
        paths.atomic_write(self.work.root / "data" / "download_summary.json", json.dumps({src.name: {"allowed_missing": True, "detail": "old failure"}}))
        self.run_prepare({src.name: src})
        self.assertEqual(len(prepare.load_set(self.work, src.name)), 1)

    def test_stale_version_excluded_and_unknown_set_empty(self):
        src, _, _, _ = self.source()
        self.run_prepare({src.name: src})
        stale = self.work.prepared / src.name / "stale"
        stale.mkdir()
        paths.atomic_write(stale / "meta.json", "{}")
        self.assertEqual(len(prepare.load_set(self.work, src.name)), 1)
        self.assertEqual(prepare.load_set(self.work, "unknown-set"), [])
        self.assertEqual(prepare.projection_crops(np.zeros((100, 400)))[0].shape, (100, 400))

    def test_missing_manifest_skips_and_missing_image_is_named(self):
        directory = self.work.synth("absent")
        with patch.object(prepare, "skip") as skipped:
            self.assertIsNone(prepare.image_leakage(self.work, directory))
            skipped.assert_called_once()
        directory.mkdir(parents=True)
        paths.atomic_write(directory / "manifest.json", json.dumps({"scenes": [{"split": "train", "index": 0}]}))
        with self.assertRaisesRegex(SegmodelError, "synthetic image"):
            prepare.image_leakage(self.work, directory)

    def test_no_real_data_records_not_compared(self):
        directory = self.work.synth("empty")
        directory.mkdir(parents=True)
        paths.atomic_write(directory / "manifest.json", json.dumps({"scenes": []}))
        with patch.object(prepare, "skip") as skipped:
            report = prepare.image_leakage(self.work, directory)
        self.assertFalse(report["checks"][0]["compared"])
        skipped.assert_called_once()

    def real_and_synth(self):
        src, image, _, folder = self.source()
        self.run_prepare({src.name: src})
        directory = self.work.synth("fake-hash")
        item = directory / "train" / "0"
        item.mkdir(parents=True)
        return image, folder / "image.tif", directory, item

    def manifest(self, directory, image_path):
        digest = hashlib.sha256(image_path.read_bytes()).hexdigest()
        paths.atomic_write(directory / "manifest.json", json.dumps({"synth_hash": directory.name, "scenes": [
            {"index": 0, "split": "train", "sha256": {"image": digest}}]}))

    def assert_hit(self, directory, reason):
        with self.assertRaisesRegex(SegmodelError, reason):
            prepare.image_leakage(self.work, directory)
        report = json.loads((self.work.prepared / "leakage.json").read_text())
        self.assertFalse(report["clean"])
        self.assertTrue(report["hits"])

    def test_equal_image_sha_fails_and_records_hit(self):
        _, source, directory, item = self.real_and_synth()
        (item / "image.tif").write_bytes(source.read_bytes())
        self.manifest(directory, item / "image.tif")
        self.assert_hit(directory, "sha256")

    def test_near_duplicate_thumbnail_fails(self):
        image, _, directory, item = self.real_and_synth()
        rng = np.random.default_rng(7)
        tifffile.imwrite(item / "image.tif", image + rng.normal(0, image.std() * .01, image.shape).astype(np.float32))
        self.manifest(directory, item / "image.tif")
        self.assert_hit(directory, "thumbnail")

    def test_real_in_train_fails_and_records_hit(self):
        _, _, directory, item = self.real_and_synth()
        tifffile.imwrite(item / "image.tif", np.zeros((32, 40), np.float32))
        self.manifest(directory, item / "image.tif")
        splits = json.loads((self.work.prepared / "splits.json").read_text())
        splits["train"].append({"set": "cas12a-targeting", "index": 0})
        paths.atomic_write(self.work.prepared / "splits.json", json.dumps(splits))
        self.assert_hit(directory, "real.*train")

    def test_equal_seeds_fail_and_write_leakage(self):
        self.cfg["synth"]["test_seed"] = self.cfg["synth"]["seed"]
        with self.assertRaisesRegex(SegmodelError, "seed"):
            prepare.cmd_prepare(self.ctx)
        self.assertFalse(json.loads((self.work.prepared / "leakage.json").read_text())["clean"])

    def test_prepare_scans_every_manifest_without_node_or_hash(self):
        src, image, _, _ = self.source()
        for i in range(2):
            directory = self.work.synth("old-" + str(i))
            item = directory / "val" / "2"
            item.mkdir(parents=True)
            unrelated = np.random.default_rng(i).normal(size=image.shape).astype(np.float32)
            tifffile.imwrite(item / "image.tif", unrelated)
            self.manifest(directory, item / "image.tif")
            data = json.loads((directory / "manifest.json").read_text())
            data["scenes"][0].update(split="val", index=2)
            paths.atomic_write(directory / "manifest.json", json.dumps(data))
        self.run_prepare({src.name: src})
        report = json.loads((self.work.prepared / "leakage.json").read_text())
        self.assertTrue(report["clean"])
        self.assertEqual(len(report["checks"]), 2)

    def test_thumbnail_is_exact_area_average_before_zscore(self):
        image = np.arange(128 * 192, dtype=np.float64).reshape(128, 192)
        expected = image.reshape(64, 2, 64, 3).mean(axis=(1, 3)).ravel()
        expected -= expected.mean()
        expected /= np.linalg.norm(expected)
        np.testing.assert_allclose(prepare.thumbnail(image), expected, atol=1e-12)


if __name__ == "__main__":
    unittest.main()

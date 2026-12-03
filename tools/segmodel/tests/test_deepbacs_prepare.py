"""Pinned toy zip exercises the published DeepBacs interface without downloading or training."""
import argparse
import dataclasses
import hashlib
import importlib
import importlib.util
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import numpy as np
import tifffile

from segmodel import cli, config, paths, prepare, registry
from segmodel.log import SegmodelError
from segmodel.train.data import arrays


class TestDeepbacsPreparation(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(importlib.util.find_spec("segmodel.train.real_data"), "DeepBacs adapter is missing")
        self.mod = importlib.import_module("segmodel.train.real_data")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.work = paths.Work(self.root / "work")
        self.train, self.test = "deepbacs-ecoli-bf-train", "deepbacs-ecoli-bf-test"
        archive = self.work.root / "data" / "raw" / "toy.zip"
        archive.parent.mkdir(parents=True)
        doc = {"format": "webSMLM-deepbacs-split/1", "sources": {"train": self.train, "test": self.test},
               "native_pixel_size_nm": 79, "raw_pixel_size_nm": 158, "fields": {}, "frames": [],
               "split": {"train": [], "val": [], "test": []}}
        self.images = {}
        with zipfile.ZipFile(archive, "w") as z:
            for i, (role, field) in enumerate((("train", "pos0"), ("val", "pos4"), ("test", "pos2"))):
                image_id = field + "-f001"
                y, x = np.mgrid[:64, :64]
                image = ((x + 2 * y + i * 11) % 256).astype(np.uint8)
                lab = np.zeros((64, 64), np.int32)
                lab[4:60, 4:31] = 1
                lab[4:60, 32:60] = 2
                original = "test" if role == "test" else "train"
                row = {"id": image_id, "field": field, "frame": 1, "role": role, "zip_dir": original,
                       "upscale": "nn2x", "image_member": f"{original}/brightfield/{image_id}.tif",
                       "labels_member": f"{original}/masks_RoiMap/{image_id}.tif", "prepared": {}}
                for key, array in (("image", image), ("labels", lab)):
                    stream = io.BytesIO()
                    tifffile.imwrite(stream, array, photometric="minisblack")
                    raw = stream.getvalue()
                    z.writestr(row[key + "_member"], raw)
                    row[key + "_sha256"] = hashlib.sha256(raw).hexdigest()
                for presentation, step in (("px79", 1), ("px158", 2)):
                    row["prepared"][presentation] = {"image_array_sha256": hashlib.sha256(image[::step, ::step].copy().tobytes()).hexdigest(),
                        "labels_array_sha256": hashlib.sha256(lab[::step, ::step].astype("<i4").tobytes()).hexdigest()}
                doc["frames"].append(row)
                doc["fields"][field] = {"role": role}
                doc["split"][role].append(image_id)
                self.images[role] = image, lab
        self.archive = archive
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        doc["zip"] = {"sha256": digest, "size_bytes": archive.stat().st_size}
        self.definition = self.root / "split.json"
        self.definition.write_text(json.dumps(doc), encoding="utf-8")
        self.addCleanup(patch.stopall)
        patch.object(self.mod, "SPLIT_FILE", self.definition).start()
        patch.object(self.mod, "SPLIT_SHA256", hashlib.sha256(self.definition.read_bytes()).hexdigest()).start()
        self.sources = {name: registry.Source(name, "file", "CC-BY-4.0", "https://example.invalid",
            use, licence_verified=True, dest="data/raw/toy.zip", sha256=digest, size_bytes=archive.stat().st_size,
            labels="human:manual-instance-masks", pixel_size_nm=79.) for name, use in ((self.train, "train"), (self.test, "test"))}
        patch.object(prepare.registry, "load", return_value=self.sources).start()
        cfg = config.load([], ["run.device=cpu", "model.version=2.0.0", f"data.train_sets=['{self.train}']",
            f"data.test_sets=['synth-test','{self.test}']", "data.ood_negatives=[]", "data.real_presentation=px158",
            f"train.validation_set={self.train}", "train.real_ratio=0.5", "train.crop_px=16"])
        self.ctx = cli.Ctx(cfg, argparse.Namespace(), self.work, None, None, self.root, cli.KIT)

    def synthetic(self):
        directory, scenes = self.work.root / "tiny-synthetic", []
        for i, split in enumerate(("train", "val")):
            folder = directory / split / "0"
            folder.mkdir(parents=True)
            y, x = np.mgrid[:64, :64]
            for key, array in (("image", (x + y + i).astype(np.float32)), ("labels", np.full((64, 64), 9, np.int32)),
                               ("dist", np.ones((64, 64), np.float32))):
                tifffile.imwrite(folder / (key + ".tif"), array, photometric="minisblack")
            (folder / "meta.json").write_text(json.dumps({"pixel_size_nm": 100.}))
            scenes.append({"split": split, "index": 0, "sha256": {k: hashlib.sha256((folder / (k +
                (".json" if k == "meta" else ".tif"))).read_bytes()).hexdigest() for k in ("image", "labels", "dist", "meta")}})
        (directory / "manifest.json").write_text(json.dumps({"synth_hash": "a" * 64, "scenes": scenes}))
        return directory

    def test_preparation_matches_published_array_contract_and_field_split(self):
        prepare.cmd_prepare(self.ctx)
        test = prepare.load_set(self.work, self.test + "-px158")
        np.testing.assert_array_equal(test[0][0], self.images["test"][0][::2, ::2])
        np.testing.assert_array_equal(test[0][1], self.images["test"][1][::2, ::2])
        train = prepare.load_training_set(self.ctx, self.train, "train")
        val = prepare.load_training_set(self.ctx, self.train, "val")
        self.assertEqual([r["meta"]["field_id"] for r in train], ["pos0"])
        self.assertEqual([r["meta"]["field_id"] for r in val], ["pos4"])
        real = arrays(train[0])
        self.assertEqual(real["meta"]["pixel_size_nm"], 158.)
        self.assertTrue(np.isfinite(real["dist"]).all())
        self.assertTrue((real["dist"][real["labels"] == 0] == 0).all())

    def test_a_test_frame_cannot_be_smuggled_into_a_verified_training_source(self):
        prepare.cmd_prepare(self.ctx)
        p = self.work.prepared / "splits.json"
        splits = json.loads(p.read_text())
        splits["train"].append({"set": self.train, "id": "pos2-f001", "field": "pos2"})
        p.write_text(json.dumps(splits))
        with self.assertRaises(SegmodelError):
            prepare.load_training_set(self.ctx, self.train, "train")
        with self.assertRaises(config.ConfigError):
            prepare.load_training_set(self.ctx, self.test, "train")

    def test_source_or_prepared_pixels_changed_since_preparation_are_refused(self):
        prepare.cmd_prepare(self.ctx)
        p = self.work.prepared / (self.train + "-px158") / "pos0-f001" / "image.tif"
        tifffile.imwrite(p, np.zeros((32, 32), np.uint8), photometric="minisblack")
        with self.assertRaises(SegmodelError):
            prepare.load_training_set(self.ctx, self.train, "train")

    def test_evaluation_loads_the_fixed_test_presentation_and_checks_its_pixels(self):
        self.assertTrue(callable(getattr(self.mod, "test_records", None)), "verified test adapter is missing")
        prepare.cmd_prepare(self.ctx)
        rows = self.mod.test_records(self.ctx)
        self.assertEqual(rows[0][2]["pixel_size_nm"], 158.)
        self.assertEqual(rows[0][2]["field_id"], "pos2")
        np.testing.assert_array_equal(rows[0][0], self.images["test"][0][::2, ::2])
        path = self.work.prepared / (self.test + "-px158") / "pos2-f001" / "labels.tif"
        tifffile.imwrite(path, np.zeros((32, 32), np.int32), photometric="minisblack")
        with self.assertRaises(SegmodelError):
            self.mod.test_records(self.ctx)

    def test_report_uses_the_scored_presentation_and_foreground_columns(self):
        from segmodel.eval import evaluate
        from segmodel.report import html
        prepare.cmd_prepare(self.ctx)
        self.ctx.cfg["data"]["test_sets"] = [self.test]
        name = "unit-report"
        self.ctx = dataclasses.replace(self.ctx, run_id=name, run_dir=self.work.run(name))
        records = self.mod.test_records(self.ctx)
        method = "model:rod-bf-unet16-2.0.0"
        evaluate.score_set(records, lambda image, meta: {"labels": np.ones(image.shape, np.int32), "score": .1, "threshold": 1.},
            self.ctx.cfg, method, self.test, self.ctx.run_dir / "eval" / paths.slug(method) / self.test)
        observed = []
        original = html.Images.render
        def recorded(renderer, image, *args, **kwargs):
            observed.append(image.shape)
            return original(renderer, image, *args, **kwargs)
        with patch.object(html, "_manifest", return_value=(None, None, "unit: no synthetic manifest")), \
                patch.object(html.Images, "render", new=recorded):
            html.cmd_report(self.ctx)
        self.assertTrue(observed)
        self.assertTrue(all(shape == (32, 32) for shape in observed), observed)
        text = (self.ctx.run_dir / "report.html").read_text(encoding="utf-8")
        self.assertIn("foreground_iou", text)
        self.assertIn("over_half_foreground", text)

    def test_corrupt_archive_is_rejected_before_image_outputs(self):
        with self.archive.open("ab") as stream:
            stream.write(b"changed")
        with self.assertRaises(SegmodelError):
            prepare.cmd_prepare(self.ctx)
        self.assertFalse((self.work.prepared / self.train).exists())

    def test_training_consumes_both_domains_and_only_the_real_validation_field(self):
        from segmodel.train import data, loop
        self.assertTrue(callable(getattr(data, "training_splits", None)), "mixed training entry-point adapter is missing")
        prepare.cmd_prepare(self.ctx)
        directory = self.synthetic()
        synthetic, real, validation = data.training_splits(self.ctx, directory)
        self.assertEqual([r["meta"]["field_id"] for r in validation], ["pos4"])
        self.ctx.cfg["model"].update(levels=1, base_channels=4, convs_per_level=1)
        self.ctx.cfg["train"].update(steps=2, batch=2, eval_every=2, num_workers=0, warmup=0, eval_subset=8)
        name = "unit-real"
        self.ctx = dataclasses.replace(self.ctx, run_id=name, run_dir=self.work.run(name))
        self.ctx.run_dir.mkdir(parents=True)
        seen = []
        original = loop.train_step
        def observed(model, optimiser, scaler, batch, *args):
            seen.extend(bool((labels == 9).any()) for labels in batch[1])
            return original(model, optimiser, scaler, batch, *args)
        with patch.object(loop, "train_step", side_effect=observed):
            loop.run_training(self.ctx, synthetic, validation, real_records=real)
        self.assertIn(True, seen)
        self.assertIn(False, seen)
        self.assertTrue((self.ctx.run_dir / "checkpoints" / "best.pt").is_file())

    def test_input_snapshot_and_export_provenance_exclude_test_frames(self):
        self.assertIsNotNone(importlib.util.find_spec("segmodel.train.inputs"), "input provenance is missing")
        from segmodel.train import data, inputs
        from segmodel.export.cases import training_data_sha256
        prepare.cmd_prepare(self.ctx)
        directory = self.synthetic()
        _, real, validation = data.training_splits(self.ctx, directory)
        self.ctx = dataclasses.replace(self.ctx, run_id="unit-inputs", run_dir=self.work.run("unit-inputs"))
        (self.root / "unit_source.py").write_text("value = 1\n")
        with patch.object(inputs, "SOURCE_FILES", ["unit_source.py"]):
            saved = inputs.snapshot(self.ctx, directory, real, validation)
            self.assertEqual({r["field_id"] for r in saved["real_records"]}, {"pos0", "pos4"})
            self.assertEqual(len(saved["dataset_sha256"]), 64)
            manifest = json.loads((directory / "manifest.json").read_text())
            extended = inputs.provenance_manifest(self.ctx, manifest)
            self.assertNotEqual(training_data_sha256(manifest), training_data_sha256(extended))
            self.assertEqual(extended["real_sources"][0]["n_images"], 1)
            self.assertIn("CC-BY-4.0", extended["real_citations"][0]["text"])
            self.assertNotIn("pos2", str(extended["scenes"]))
            from segmodel.export.cases import describe_model
            from segmodel.train.model import SegUNet
            header_cfg = json.loads(json.dumps(self.ctx.cfg))
            header_cfg["data"]["test_sets"] = []
            header_cfg["model"].update(levels=1, base_channels=4, convs_per_level=1)
            header_cfg["ood"]["feature"] = "bott.conv0"
            model = SegUNet(levels=1, base=4, convs=1)
            tuned = {"post": {"fg_threshold": .5, "h_min": .2}, "ood": {**header_cfg["ood"],
                "threshold": 1., "n_calibration": 2}, "quantisation": {"dtype": "F16"}}
            header = describe_model(header_cfg, model.to_graph(), tuned, extended, [])
            self.assertTrue(any(s["kind"] == "real" and s["name"] == self.train for s in header["training_data"]["sources"]))
            self.assertTrue(any("CC-BY-4.0" in c["text"] for c in header["citation"]))
            self.assertIn(self.test + "/pos2-f001", header["training_data"]["test_only"])
            (self.root / "unit_source.py").write_text("value = 2\n")
            with self.assertRaises(SegmodelError):
                inputs.check(self.ctx)


if __name__ == "__main__":
    unittest.main()

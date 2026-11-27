"""The DeepBacs split file (tools/segmodel/deepbacs-ecoli-bf-split.json): the unit of the split is the field, test fields are
the dataset's own and never meet a training field, the leave-one-field-out folds partition the training fields, and (when
the zip is present) every recorded member hash is the member's real sha256. No network."""
import hashlib
import json
import unittest
import zipfile
from pathlib import Path

from segmodel import registry

KIT = Path(__file__).resolve().parents[1]
ZIP = KIT.parents[1] / "temp" / "segmodel" / "data" / "raw" / "deepbacs-ecoli-bf" / \
    "DeepBacs_Data_Segmentation_E.coli_Brightfield_dataset.zip"


class TestDeepbacsSplit(unittest.TestCase):
    def setUp(self):
        self.doc = json.loads((KIT / "deepbacs-ecoli-bf-split.json").read_text(encoding="utf-8"))
        self.frames = {f["id"]: f for f in self.doc["frames"]}

    def test_counts_and_fields_are_the_ones_the_ruling_names(self):
        sp = self.doc["split"]
        self.assertEqual((len(sp["train"]), len(sp["val"]), len(sp["test"])), (15, 4, 15))
        roles = {k: d["role"] for k, d in self.doc["fields"].items()}
        self.assertEqual(roles, {"pos0": "train", "pos1": "train", "pos2": "test", "pos4": "val", "pos5": "test",
                                 "pos7": "test", "pos8": "train"})
        self.assertEqual(len(self.frames), 34)       # ids are unique: 19 training-zip frames + 15 test-zip frames

    def test_a_field_never_straddles_a_split(self):
        by_role = {r: {self.frames[i]["field"] for i in ids} for r, ids in self.doc["split"].items()}
        self.assertFalse(by_role["train"] & by_role["val"])
        self.assertFalse(by_role["train"] & by_role["test"])
        self.assertFalse(by_role["val"] & by_role["test"])
        for f in self.frames.values():
            self.assertEqual(f["role"], self.doc["fields"][f["field"]]["role"], f["id"])
            self.assertEqual(f["zip_dir"] == "test", f["role"] == "test", f["id"])
        for r, ids in self.doc["split"].items():
            self.assertEqual(sorted(ids), sorted(i for i, f in self.frames.items() if f["role"] == r))

    def test_folds_leave_one_training_field_out(self):
        train_val = set(self.doc["split"]["train"]) | set(self.doc["split"]["val"])
        train_fields = {f["field"] for i, f in self.frames.items() if i in train_val}
        self.assertEqual({fo["val_field"] for fo in self.doc["folds"]}, train_fields)
        for fo in self.doc["folds"]:
            self.assertEqual(set(fo["train"]) | set(fo["val"]), train_val)
            self.assertFalse(set(fo["train"]) & set(fo["val"]))
            self.assertEqual({self.frames[i]["field"] for i in fo["val"]}, {fo["val_field"]})
            self.assertNotIn(fo["val_field"], {self.frames[i]["field"] for i in fo["train"]})

    def test_the_zip_is_the_registered_one(self):
        t = registry.load(KIT / "datasets.toml")["deepbacs-ecoli-bf-train"]
        self.assertEqual((self.doc["zip"]["sha256"], self.doc["zip"]["size_bytes"]), (t.sha256, t.size_bytes))
        self.assertEqual(self.doc["sources"], {"train": "deepbacs-ecoli-bf-train", "test": "deepbacs-ecoli-bf-test"})

    def test_member_hashes_match_the_zip(self):
        if not ZIP.is_file():
            self.skipTest("DeepBacs zip not downloaded: run `python tools/segmodel/segmodel.py download "
                          "--only deepbacs-ecoli-bf-test --accept-licences`")
        import io

        import numpy as np
        import tifffile
        with zipfile.ZipFile(ZIP) as z:
            for f in self.frames.values():
                for key, name in (("image_sha256", "image_member"), ("labels_sha256", "labels_member")):
                    self.assertEqual(hashlib.sha256(z.read(f[name])).hexdigest(), f[key], f[name])
                img = tifffile.imread(io.BytesIO(z.read(f["image_member"])))
                lab = tifffile.imread(io.BytesIO(z.read(f["labels_member"])))
                for pres, step in (("px79", 1), ("px158", 2)):   # what prepare must produce, container-independent
                    got = f["prepared"][pres]
                    self.assertEqual(hashlib.sha256(np.ascontiguousarray(img[::step, ::step]).tobytes()).hexdigest(),
                                     got["image_array_sha256"], f"{f['id']} {pres} image")
                    self.assertEqual(hashlib.sha256(np.ascontiguousarray(lab[::step, ::step]).astype("<i4")
                                                    .tobytes()).hexdigest(), got["labels_array_sha256"],
                                     f"{f['id']} {pres} labels")


if __name__ == "__main__":
    unittest.main()

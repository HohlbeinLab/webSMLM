"""The common result JSON writer/reader introduced for export (spec 13.13)."""
import tempfile
import unittest
import copy
import json
from pathlib import Path

from segmodel.eval import results
from segmodel.log import SegmodelError


def result():
    return {"method": "model:tiny-1.0.0", "set": "synth-test", "kind": "accuracy", "labels": "synthetic",
            "thresholds": [.5], "pooled": {"tp": [1], "fp": [0], "fn": [0], "ap": [1.], "mAP": 1.,
                "F1_50": 1., "precision_50": 1., "recall_50": 1.},
            "per_image_mean": {"ap": [1.], "mAP": 1., "F1_50": 1.},
            "split_merge": {"merges": 0, "merged_gt": 0, "splits": 0, "split_fragments": 0,
                            "merges_per_100": 0., "splits_per_100": 0.},
            "boundary": {"hd95_px_median": 0., "hd95_px_mean": 0., "hd95_nm_median": 0., "n_pairs": 1},
            "width": {"err_px_median": 0., "abs_err_px_median": 0., "err_nm_median": 0., "n_pairs": 1},
            "foreground_iou": 1., "count_error": 0.,
            "ood": {"flag_rate": 0., "scores": [0.]},
            "images": [{"id": "0", "n_gt": 1, "n_pred": 1, "ap": [1.], "mAP": 1., "F1_50": 1.}]}


class TestResults(unittest.TestCase):
    def test_public_validator_names_nested_errors_and_rejects_foreign_values(self):
        obj = result()
        self.assertEqual(results.validate(obj), obj)
        for foreign in (None, [], "foreign", 1):
            with self.subTest(foreign=foreign), self.assertRaisesRegex(SegmodelError, "object"):
                results.validate(foreign)
        for parent, key in (("pooled", "mAP"), ("pooled", "ap"), ("ood", "flag_rate")):
            damaged = copy.deepcopy(obj)
            damaged[parent].pop(key)
            with self.subTest(parent=parent, key=key), self.assertRaisesRegex(SegmodelError, parent + ".*" + key):
                results.validate(damaged)
        damaged = copy.deepcopy(obj)
        damaged["images"][0].pop("n_gt")
        with self.assertRaisesRegex(SegmodelError, "images.*n_gt"):
            results.validate(damaged)
        damaged["pooled"] = None
        with self.assertRaises(SegmodelError):
            results.validate(damaged)

    def test_read_missing_and_foreign_file_is_a_named_eval_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "metrics.json"
            with self.assertRaisesRegex(SegmodelError, "eval"):
                results.read(path)
            for foreign in (None, [], {"foreign": True}, {**result(), "pooled": None}):
                path.write_text(json.dumps(foreign), encoding="utf-8")
                with self.subTest(foreign=foreign), self.assertRaises(SegmodelError):
                    results.read(path)

    def test_export_numeric_fields_reject_foreign_json_types(self):
        for parent, key in ((None, "thresholds"), ("pooled", "ap"), ("images", "mAP")):
            damaged = result()
            if parent is None:
                damaged[key] = ["foreign"]
            elif parent == "images":
                damaged[parent][0][key] = "foreign"
            else:
                damaged[parent][key] = ["foreign"]
            with self.subTest(parent=parent, key=key), self.assertRaises(SegmodelError):
                results.validate(damaged)
    def test_round_trip_and_missing_required_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "metrics.json"
            obj = result()
            results.write(path, obj)
            self.assertEqual(results.read(path), obj)
            obj.pop("kind")
            with self.assertRaisesRegex(Exception, "kind"):
                results.write(path, obj)

    def test_cas12a_cannot_be_labelled_accuracy_and_nonfinite_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "metrics.json"
            obj = result()
            obj["set"] = "cas12a-targeting"
            with self.assertRaisesRegex(Exception, "agreement"):
                results.write(path, obj)
            obj["set"], obj["pooled"]["mAP"] = "synth-test", float("nan")
            with self.assertRaisesRegex(Exception, "finite"):
                results.write(path, obj)


if __name__ == "__main__":
    unittest.main()

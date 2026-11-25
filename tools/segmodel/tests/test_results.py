"""The common result JSON writer/reader introduced for export (spec 13.13)."""
import tempfile
import unittest
from pathlib import Path

from segmodel.eval import results


def result():
    return {"method": "model:tiny-1.0.0", "set": "synth-test", "kind": "accuracy", "labels": "synthetic",
            "thresholds": [.5], "pooled": {"tp": [1], "fp": [0], "fn": [0], "ap": [1.], "mAP": 1.,
                "F1_50": 1., "precision_50": 1., "recall_50": 1.},
            "per_image_mean": {"ap": [1.], "mAP": 1., "F1_50": 1.}, "split_merge": {},
            "boundary": {}, "width": {}, "foreground_iou": 1., "count_error": 0.,
            "ood": {"flag_rate": 0., "scores": [0.]}, "images": [{"id": "0", "n_gt": 1, "n_pred": 1}]}


class TestResults(unittest.TestCase):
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

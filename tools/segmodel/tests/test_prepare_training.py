"""Verified training permission changes the real-split gate; test-only data never do."""
import dataclasses
import unittest
from unittest.mock import patch

from segmodel import prepare, registry


class TestTrainingPermission(unittest.TestCase):
    def source(self, **changes):
        src = registry.Source("licensed-real", "websmlm-dataset", "CC-BY-4.0", "https://example.invalid",
                              "train", licence_verified=True, labels="human:instance", pixel_size_nm=100.)
        return dataclasses.replace(src, **changes)

    def splits(self):
        return {"train": [{"set": "licensed-real", "image_id": "train-a", "field_id": "field-a"}],
                "val": [{"set": "licensed-real", "image_id": "val-b", "field_id": "field-b"}]}

    def test_verified_registered_train_source_can_enter_train_and_val(self):
        with patch.object(prepare.registry, "load", return_value={"licensed-real": self.source()}):
            self.assertEqual(prepare._split_hits(self.splits()), [])

    def test_test_only_unverified_unknown_and_unapproved_licences_stay_refused(self):
        sources = [self.source(allowed_use="test"), self.source(licence_verified=False),
                   self.source(licence="LicenseRef-Unknown"), None]
        for src in sources:
            with self.subTest(src=src), patch.object(prepare.registry, "load", return_value={"licensed-real": src} if src else {}):
                hits = prepare._split_hits(self.splits())
                self.assertTrue(any("real" in h["reason"] and "train" in h["reason"] for h in hits))

    def test_a_field_cannot_appear_in_both_training_and_validation(self):
        splits = self.splits()
        splits["val"][0]["field_id"] = "field-a"
        with patch.object(prepare.registry, "load", return_value={"licensed-real": self.source()}):
            self.assertTrue(any("field" in h["reason"] for h in prepare._split_hits(splits)))


if __name__ == "__main__":
    unittest.main()

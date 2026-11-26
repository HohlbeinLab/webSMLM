"""The shipped overlays (spec §13.10 ablation grid, §14 smoke run): each loads over default.toml and changes exactly
the keys its arm names, nothing else."""
import tomllib
import unittest

from segmodel import config
from segmodel.cli import KIT

ABLATIONS = KIT / "config" / "ablations"
# arm file -> {(section, key): value}. The P2 arms also rename [model] id, so a winner never ships under the v1 id.
ARMS = {
    "p1-wgap0": {("train", "w_gap"): 0.0},
    "p1-smoothl1": {("train", "dist_loss"): "smoothl1"},
    "p2-d3c24": {("model", "levels"): 3, ("model", "base_channels"): 24, ("model", "id"): "rod-bf-unet24d3"},
    "p2-d3c16": {("model", "levels"): 3, ("model", "base_channels"): 16, ("model", "id"): "rod-bf-unet16d3"},
    "p3-flips": {("augment", "preset"): "flips"},
    "p5-pct001": {("input", "norm_lo_pct"): 0.01, ("input", "norm_hi_pct"): 99.99},
    "g0-spec-only": {("synth", "confluent_p"): 0.0, ("synth", "height_field_um"): [0.0, 0.0],
                     ("synth", "raised_p"): 0.0},
    "g1-confluent": {("synth", "height_field_um"): [0.0, 0.0], ("synth", "raised_p"): 0.0},
    "a1-focus-one-side": {("synth", "focus_offset_um"): [0.0, 1.0]},
}
SMOKE = {
    ("run", "device"): "cpu",
    ("synth", "n_train"): 16, ("synth", "n_val"): 4, ("synth", "n_test"): 4, ("synth", "size_px"): 128,
    ("synth", "margin_px"): 32, ("synth", "node_workers"): 8,
    ("train", "steps"): 50, ("train", "batch"): 4, ("train", "crop_px"): 128, ("train", "eval_every"): 25,
    ("train", "eval_subset"): 4,
    ("tune", "post_grid_fg"): [0.4, 0.6], ("tune", "post_grid_h"): [0.1, 0.3],
    ("ood", "window_px"): 64, ("ood", "n_reference"): 16,
    ("data", "test_sets"): ["synth-test"], ("data", "ood_negatives"): [],
    ("check", "headless"): True, ("check", "gpu"): "off",
}


def file_keys(path):
    with open(path, "rb") as f:
        return {(s, k) for s, table in tomllib.load(f).items() for k in table}


class TestOverlays(unittest.TestCase):
    def assert_overlay(self, path, named):
        self.assertEqual(file_keys(path), set(named), f"{path.name} sets other keys than its arm names")
        want = config.load([])
        for (s, k), v in named.items():
            want[s][k] = v
        self.assertEqual(config.load([path]), want)   # every other key keeps its default

    def test_the_ablation_arms_are_exactly_the_grid(self):
        self.assertEqual(sorted(p.stem for p in ABLATIONS.glob("*.toml")), sorted(ARMS))

    def test_each_arm_changes_exactly_its_named_keys(self):
        for arm, named in ARMS.items():
            with self.subTest(arm=arm):
                self.assert_overlay(ABLATIONS / f"{arm}.toml", named)

    def test_each_arm_differs_from_the_defaults(self):
        default = config.load([])
        for arm in ARMS:
            with self.subTest(arm=arm):
                self.assertNotEqual(config.load([ABLATIONS / f"{arm}.toml"]), default)

    def test_the_p2_arms_rename_the_model(self):
        default_id = config.load([])["model"]["id"]
        ids = {config.load([ABLATIONS / f"{arm}.toml"])["model"]["id"] for arm in ("p2-d3c24", "p2-d3c16")}
        self.assertEqual(len(ids), 2)
        self.assertNotIn(default_id, ids)

    def test_the_smoke_overlay(self):
        self.assert_overlay(KIT / "config" / "smoke.toml", SMOKE)


if __name__ == "__main__":
    unittest.main()

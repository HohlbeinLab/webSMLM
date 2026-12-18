"""The kit's configuration (spec §13.5): default.toml, SCHEMA, overlays, --set and the section hashes."""
import re
import tempfile
import tomllib
import unittest
from pathlib import Path

from segmodel import config
from segmodel.config import ConfigError


class TestConfig(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def overlay(self, name, text):
        p = self.tmp / name
        p.write_text(text, encoding="utf-8")
        return p

    def error(self, files=(), sets=()):
        with self.assertRaises(ConfigError) as cm:
            config.load(list(files), list(sets))
        return str(cm.exception)

    def test_default_loads_with_the_spec_values(self):
        cfg = config.load([], [])
        self.assertEqual(cfg["run"], {"name": "default", "seed": 1234, "work_dir": "", "device": "auto"})
        self.assertEqual((cfg["synth"]["seed"], cfg["synth"]["test_seed"]), (20261110, 20261111))
        self.assertEqual(cfg["synth"]["width_um"], [0.85, 0.08])
        self.assertEqual((cfg["train"]["steps"], cfg["train"]["batch"], cfg["train"]["lr"]), (30000, 32, 1e-3))
        self.assertEqual(cfg["augment"]["requant_bits"], [8, 10, 12])
        self.assertEqual(cfg["tune"]["post_grid_h"], [0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5])
        self.assertEqual(cfg["eval"]["thresholds"], "0.50:0.05:0.95")
        self.assertEqual(cfg["ood"]["feature"], "bott.conv1")
        self.assertEqual(cfg["check"], {"headless": False, "gpu": "auto"})
        self.assertIsInstance(cfg["model"]["pixel_size_min_nm"], float)

    def test_default_toml_and_schema_agree_both_ways_one_key_per_line(self):
        text = config.DEFAULT.read_text(encoding="utf-8")
        raw, flat = tomllib.loads(text), {}
        for s, t in raw.items():   # [synth.stress] reads as a table inside [synth]; SCHEMA names it "synth.stress"
            flat[s] = {k for k, v in t.items() if not isinstance(v, dict)}
            flat.update({f"{s}.{k}": set(v) for k, v in t.items() if isinstance(v, dict)})
        self.assertEqual(flat, {s: set(t) for s, t in config.SCHEMA.items()})
        sec, seen = None, {}
        for line in text.splitlines():
            line = line.split("#")[0].strip()
            if m := re.fullmatch(r"\[([\w.]+)\]", line):
                sec = m[1]
            elif line:
                m = re.fullmatch(r"(\w+) = \S.*", line)
                self.assertIsNotNone(m, f"not one key per line: {line!r}")
                seen.setdefault(sec, []).append(m[1])
        self.assertEqual({s: sorted(k) for s, k in seen.items()}, {s: sorted(k) for s, k in config.SCHEMA.items()})

    def test_heads_and_flow_weight_default_to_the_two_head_model_and_cellpose_weight(self):
        cfg = config.load([], [])
        self.assertEqual((cfg["model"]["heads"], cfg["train"]["w_flow"]), ("fg-dist", 1.0))
        self.assertEqual(config.load([], ["model.heads=fg-dist-flow"])["model"]["heads"], "fg-dist-flow")
        self.assertIn('"fg-dist", "fg-dist-flow"', self.error(sets=["model.heads=flow"]))
        self.assertIn("[train] w_flow", self.error(sets=["train.w_flow=-1"]))

    def test_postprocess_defaults_to_distance_watershed_and_flow_tracking_needs_the_flow_heads(self):
        self.assertEqual(config.load([], [])["postprocess"],
                         {"id": "distance-watershed", "iters": 200, "min_sink_count": 10, "sink_dist_min": 0.1})
        cfg = config.load([], ["model.heads=fg-dist-flow", "postprocess.id=flow-tracking"])
        self.assertEqual(cfg["postprocess"]["id"], "flow-tracking")
        self.assertIn('[model] heads = "fg-dist-flow"', self.error(sets=["postprocess.id=flow-tracking"]))
        self.assertIn("[postprocess] iters", self.error(sets=["postprocess.iters=0"]))
        self.assertIn("[postprocess] min_sink_count", self.error(sets=["postprocess.min_sink_count=10001"]))

    def test_unknown_key_and_section_name_the_key_and_the_file(self):
        f = self.overlay("typo.toml", "[train]\nbatchsize = 8\n")
        msg = self.error([f])
        self.assertIn("[train] batchsize", msg)
        self.assertIn(str(f), msg)
        msg = self.error([self.overlay("sec.toml", "[trian]\nbatch = 8\n")])
        self.assertIn("[trian]", msg)
        self.assertIn("[train] lr_max", self.error(sets=["train.lr_max=1"]))

    def test_out_of_range_names_the_value_and_the_range(self):
        f = self.overlay("bad.toml", "[train]\nbatch = 0\n")
        msg = self.error([f])
        self.assertIn("[train] batch = 0", msg)
        self.assertIn("from 1 to 1024", msg)
        self.assertIn(str(f), msg)
        msg = self.error(sets=["run.device=gpu"])
        self.assertIn('"gpu"', msg)
        self.assertIn('"auto", "cpu", "cuda"', msg)
        self.assertIn("--set run.device=gpu", msg)
        self.assertIn("true or false", self.error(sets=["model.batchnorm=1"]))
        self.assertIn("[synth] width_um", self.error(sets=["synth.width_um=[0.9]"]))
        self.assertIn("increasing", self.error(sets=["augment.scale=[1.2, 0.9]"]))
        self.assertIn("pixel_size_max_nm", self.error(sets=["model.pixel_size_min_nm=200"]))
        self.assertIn("[eval] thresholds", self.error(sets=["eval.thresholds=0.5:0:0.9"]))
        self.assertIn("16 characters", self.error(sets=["run.name=" + "a" * 17]))

    def test_eval_thresholds_follow_one_rule(self):
        for ok in ("0.50:0.05:0.95", "0.5:0.1:1", "0.5:0.05:0.5", "0.50:0.005:0.995"):  # the last has exactly 100 values
            self.assertTrue(config._thresholds_ok(ok), ok)
        for bad in ("0.4:0.05:0.95", "0.55:0.05:0.95", "0.5:0.05:0.45", "0.5:0.05:1.05", "0.5:0:0.9", "0.5:-0.1:0.9",
                    "0.5:0.004:0.95", "0.5:nan:0.9", "0.5:0.05:inf", "nan:0.05:0.9", "0.5:0.05", "bad", "", 0.5):
            self.assertFalse(config._thresholds_ok(bad), bad)
        self.assertFalse(config.thresholds_ok("0.5:1e-320:1"))  # the count overflows: a plain False, not an OverflowError
        self.assertIn("[eval] thresholds", self.error(sets=["eval.thresholds=0.5:1e-320:1"]))
        msg = self.error(sets=["eval.thresholds=0.4:0.05:0.95"])
        self.assertIn("[eval] thresholds", msg)
        self.assertIn("start 0.50", msg)
        self.assertIn(f"at most {config.MAX_THRESHOLDS} values", self.error(sets=["eval.thresholds=0.5:0.001:0.95"]))

    def test_execution_only_train_keys_leave_the_section_hash_alone(self):
        base = config.sections_sha256(config.load([], []), ["train"])
        for key, value in (("async_validation", "true"), ("loader_cap", "2")):
            self.assertIn(("train", key), config.HASH_EXCLUDED)
            self.assertEqual(config.sections_sha256(config.load([], [f"train.{key}={value}"]), ["train"]), base, key)
        self.assertIn(("tune", "workers"), config.HASH_EXCLUDED)
        self.assertEqual(config.sections_sha256(config.load([], ["tune.workers=4"]), ["tune"]),
                         config.sections_sha256(config.load([], []), ["tune"]))
        for key in ("channels_last", "cudnn_benchmark"):  # these can move a number, so they stay in the hash
            self.assertNotIn(("train", key), config.HASH_EXCLUDED)
            self.assertNotEqual(config.sections_sha256(config.load([], [f"train.{key}=true"]), ["train"]), base, key)

    def test_toml_syntax_error_names_the_file(self):
        f = self.overlay("broken.toml", "[train\n")
        self.assertIn(str(f), self.error([f]))

    def test_overlay_precedence(self):
        o1 = self.overlay("o1.toml", "[train]\nbatch = 16\nlr = 0.01\nsteps = 100\n")
        o2 = self.overlay("o2.toml", "[train]\nbatch = 8\nsteps = 200\n")
        self.assertEqual(config.load([o1], [])["train"]["batch"], 16)
        cfg = config.load([o1, o2], [])
        self.assertEqual((cfg["train"]["batch"], cfg["train"]["lr"], cfg["train"]["steps"]), (8, 0.01, 200))
        cfg = config.load([o1, o2], ["train.batch=4"])
        self.assertEqual((cfg["train"]["batch"], cfg["train"]["lr"], cfg["train"]["steps"]), (4, 0.01, 200))
        self.assertEqual(cfg["train"]["crop_px"], 256)

    def test_set_values_are_toml(self):
        cfg = config.load([], ["train.batch=8", "synth.width_um=[0.9,0.1]", "run.name=g0", "train.lr=5e-4",
                               "model.batchnorm=false", 'model.id="rod-bf-unet24d3"', "run.name=1234"])
        self.assertEqual(cfg["train"]["batch"], 8)
        self.assertIsInstance(cfg["train"]["batch"], int)
        self.assertEqual(cfg["synth"]["width_um"], [0.9, 0.1])
        self.assertEqual(cfg["train"]["lr"], 5e-4)
        self.assertIs(cfg["model"]["batchnorm"], False)
        self.assertEqual(cfg["model"]["id"], "rod-bf-unet24d3")
        self.assertEqual(cfg["run"]["name"], "1234")
        self.assertIn("SECTION.KEY=VALUE", self.error(sets=["train.batch"]))
        self.assertIn("SECTION.KEY=VALUE", self.error(sets=["batch=8"]))

    def test_values_later_tasks_use_are_admitted(self):
        config.load([], ["synth.size_px=64", "synth.margin_px=16", "synth.n_train=6", "synth.n_val=2",
                         "synth.n_test=2", "synth.bf_quality=2", "train.steps=50", "train.batch=4",
                         "train.crop_px=128", "train.eval_every=25", "train.eval_subset=4", "train.w_gap=0.0",
                         "train.num_workers=2", "model.levels=3", "model.base_channels=24",
                         "input.norm_lo_pct=0.01", "input.norm_hi_pct=99.99", "data.ood_negatives=[]",
                         "tune.post_grid_fg=[0.4, 0.6]", "tune.post_grid_h=[0.1, 0.3]", "run.device=cpu",
                         "run.name=p1-smoothl1-s1"])
        config.load([], ["train.steps=60000", "model.base_channels=16", "run.device=cuda"])

    def test_sections_sha256(self):
        cfg = config.load([], [])
        h = config.sections_sha256(cfg, ["train", "model"])
        shuffled = {s: dict(reversed(list(t.items()))) for s, t in reversed(list(cfg.items()))}
        self.assertEqual(config.sections_sha256(shuffled, ["model", "train"]), h)
        self.assertNotEqual(config.sections_sha256(config.load([], ["train.batch=8"]), ["train", "model"]), h)
        self.assertEqual(config.sections_sha256(config.load([], ["synth.seed=1"]), ["train", "model"]), h)
        run = config.sections_sha256(cfg, ["run"])
        self.assertEqual(config.sections_sha256(config.load([], ["run.name=other"]), ["run"]), run)
        self.assertNotEqual(config.sections_sha256(config.load([], ["run.seed=1235"]), ["run"]), run)
        # Where and how fast a step runs is not an input of it.
        self.assertEqual(config.sections_sha256(config.load([], ["run.device=cpu"]), ["run"]), run)
        ts = config.sections_sha256(cfg, ["train", "synth"])
        workers = config.load([], ["train.num_workers=2", "synth.node_workers=4"])
        self.assertEqual(config.sections_sha256(workers, ["train", "synth"]), ts)
        # How the browser check runs (headed, GPU rows) is not what it checks.
        cm = config.sections_sha256(cfg, ["check", "model"])
        how = config.load([], ["check.headless=true", "check.gpu=off"])
        self.assertEqual(config.sections_sha256(how, ["check", "model"]), cm)
        self.assertNotEqual(config.sections_sha256(config.load([], ["model.levels=3"]), ["check", "model"]), cm)

    def test_section_text_of_one_key(self):
        cfg = config.load([], [])
        self.assertEqual(config.section_text(cfg, "synth.seed"), "[synth]\nseed = 20261110\n")
        self.assertNotIn("name", config.section_text(cfg, "run"))

    def test_synth_stress_keys_default_to_the_former_module_constants_in_a_section_of_their_own(self):
        cfg = config.load([], [])
        self.assertEqual(cfg["synth.stress"], {"colony_n": [20, 200], "area_fraction": [0.02, 0.35], "p_scattered": 0.6,
                                               "shot_scale": 1.0, "read_scale": 1.0})
        self.assertEqual(config.load([], ["synth.stress.colony_n=[200, 400]"])["synth.stress"]["colony_n"], [200, 400])
        f = self.overlay("stress.toml", "[synth]\nseed = 7\n[synth.stress]\np_scattered = 0.0\n")
        got = config.load([f], [])
        self.assertEqual((got["synth"]["seed"], got["synth.stress"]["p_scattered"]), (7, 0.0))
        self.assertIn("[synth.stress] colony_n = [400, 200]", self.error(sets=["synth.stress.colony_n=[400, 200]"]))
        self.assertIn("[synth.stress] typo", self.error([self.overlay("typo.toml", "[synth.stress]\ntypo = 1\n")]))
        self.assertIn("[synth.stress] shot_scale", self.error(sets=["synth.stress.shot_scale=0"]))
        # [synth]'s own text (the synth step's read) does not see the section; one key of it reads like any other
        moved = config.load([], ["synth.stress.p_scattered=0"])
        self.assertEqual(config.section_text(moved, "synth"), config.section_text(cfg, "synth"))
        self.assertEqual(config.section_text(cfg, "synth.stress.p_scattered"), "[synth.stress]\np_scattered = 0.6\n")
        self.assertNotEqual(config.sections_sha256(moved, ["synth.stress"]), config.sections_sha256(cfg, ["synth.stress"]))

    def test_dumps_round_trips(self):
        cfg = config.load([], ["run.name=ä\"b", "synth.width_um=[0.9,0.1]", "train.lr=1e-05", "data.test_sets=[]",
                               "synth.stress.p_scattered=0.5"])
        raw = tomllib.loads(config.dumps(cfg))
        raw["synth.stress"] = raw["synth"].pop("stress")
        self.assertEqual(raw, cfg)
        stored = self.overlay("config.toml", config.dumps(cfg))
        self.assertEqual(config.load([stored], []), cfg)


if __name__ == "__main__":
    unittest.main()

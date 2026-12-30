"""The random-weight contract-2 fixtures, six static (NAMES) and one temporal (c2-tattn with its masked cases): deterministic,
readable by the kit's reader, self-consistent, and each file's selftest pair is run_graph's own answer."""
import base64
import contextlib
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from segmodel import cli
from segmodel.export import c2fixtures, cases, proxy32
from segmodel.export.graph import run_graph, to_torch
from segmodel.export.reader import read_segmodel
from segmodel.log import SegmodelError

NAMES = ("c2-conv", "c2-norm", "c2-addmul", "c2-attn", "c2-attn-global", "c2-mix")
FILES = {**{n: f"{n}.safetensors" for n in NAMES}, "c2-tattn": "c2-tattn.safetensors", "c2-tattn.cases": "c2-tattn.cases.json"}
OLD_OPS = {"conv2d", "maxpool2d", "upsample2d", "concat"}


def deployed(model, tensors):
    """op id -> (w f32, b f32) / (gamma, beta), rebuilt from the file's own tensors (F16/I8 weights as the runtime reads them)."""
    out = {}
    for o in model["graph"]["ops"]:
        i = o["id"]
        if o["op"] == "conv2d":
            w = tensors[f"{i}.weight"].astype(np.float32)
            if f"{i}.weight_scale" in tensors:
                w = w * tensors[f"{i}.weight_scale"][:, None, None, None]
            out[i] = (w, tensors[f"{i}.bias"])
        elif o["op"] == "instance_norm":
            out[i] = (tensors[f"{i}.weight"], tensors[f"{i}.bias"])
        elif o["op"] == "tattn":
            out[i] = (tensors[f"{i}.bias_t"], None)
    return to_torch(out)


class TestC2Fixtures(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dirs = [Path(tempfile.mkdtemp()) for _ in range(2)]
        cls.paths = [c2fixtures.make_c2_fixtures(d) for d in cls.dirs]
        cls.files = {n: read_segmodel(cls.paths[0][n]) for n in NAMES}

    @classmethod
    def tearDownClass(cls):
        for d in cls.dirs:
            shutil.rmtree(d, ignore_errors=True)

    def ops(self, name):
        return self.files[name][1]["graph"]["ops"]

    def test_the_named_files_and_no_others(self):
        for paths, d in zip(self.paths, self.dirs):
            self.assertEqual(paths, {n: d / f for n, f in FILES.items()})
            self.assertEqual(sorted(p.name for p in d.iterdir()), sorted(FILES.values()))

    def test_generating_twice_gives_byte_identical_files(self):
        for n in FILES:
            self.assertEqual(self.paths[0][n].read_bytes(), self.paths[1][n].read_bytes(), n)

    def test_total_size_is_within_the_budget(self):
        self.assertEqual((c2fixtures.C2_BUDGET_BYTES, c2fixtures.C2_TEMPORAL_BUDGET_BYTES), (250_000, 90_000))
        size = {n: p.stat().st_size for n, p in self.paths[0].items()}
        self.assertLessEqual(sum(size[n] for n in NAMES), c2fixtures.C2_BUDGET_BYTES)
        self.assertLessEqual(size["c2-tattn"] + size["c2-tattn.cases"], c2fixtures.C2_TEMPORAL_BUDGET_BYTES)

    def test_a_selftest_larger_than_the_canonical_tile_is_refused(self):
        """The runtime's rule (the self-test is one tile on every device), for the fixture that sets its own image size."""
        out = Path(tempfile.mkdtemp())
        try:
            name, build, dtype, _, frames = c2fixtures.FIXTURES[0]
            with patch.object(c2fixtures, "FIXTURES", [(name, build, dtype, (40, 72), frames)]):
                with self.assertRaisesRegex(SegmodelError, "40x72.*64"):
                    c2fixtures.make_c2_fixtures(out)
            self.assertEqual(list(out.iterdir()), [])
        finally:
            shutil.rmtree(out, ignore_errors=True)

    def test_every_file_is_contract_2_one_frame_and_names_its_outputs(self):
        for n, (meta, model, _) in self.files.items():
            with self.subTest(n):
                self.assertEqual((meta["contract"], model["schema"]), ("2", "webSMLM-segmodel/2"))
                self.assertEqual(model["input"]["frames"], {"count": 1, "interval_s": None})
                self.assertEqual(model["postprocess"]["id"], "distance-watershed")
                self.assertEqual([(q["name"], q["from"], q["act"]) for q in model["graph"]["outputs"]],
                                 [("foreground", "head", "sigmoid"), ("distance", "head", "sigmoid")])
                level, _ = cases._level_channels(model["graph"]["ops"])["head"]
                self.assertEqual(level, 0)

    def test_selftest_output_is_a_fresh_run_graph(self):
        for n, (_, model, tensors) in self.files.items():
            with self.subTest(n):
                g, x, y = model["graph"], tensors["selftest.input"], tensors["selftest.output"]
                self.assertEqual((x.dtype, y.dtype), (np.float32, np.float32))
                outs, _ = run_graph(g["ops"], g["outputs"], deployed(model, tensors), torch.from_numpy(x), model["ood"]["feature"])
                np.testing.assert_allclose(torch.stack(outs)[None].numpy(), y, rtol=0, atol=1e-6)

    def test_selftest_output_is_not_a_constant_map(self):
        for n, (_, _, tensors) in self.files.items():
            with self.subTest(n):
                y = tensors["selftest.output"]
                self.assertTrue(np.isfinite(y).all())
                self.assertTrue(((y > 0) & (y < 1)).all())             # sigmoid outputs
                self.assertTrue((y.std(axis=(2, 3)) > 0.01).all(), y.std(axis=(2, 3)))

    def test_header_tensors_and_selftest_shapes_are_consistent(self):
        for n, (_, model, tensors) in self.files.items():
            with self.subTest(n):
                ops, info = model["graph"]["ops"], cases._level_channels(model["graph"]["ops"])
                depth, stride = cases.graph_depth(ops), 2 ** cases.graph_depth(ops)
                want = {"selftest.input", "selftest.output", "ood.mean", "ood.std", "ood.reference"}
                for o in ops:
                    if o["op"] == "conv2d":
                        self.assertEqual(tensors[f"{o['id']}.weight"].shape, (o["cout"], o["cin"], o["k"], o["k"]))
                        self.assertEqual(tensors[f"{o['id']}.bias"].shape, (o["cout"],))
                        self.assertEqual(info[o["in"][0]][1], o["cin"])
                        want |= {f"{o['id']}.weight", f"{o['id']}.bias"}
                        want |= {f"{o['id']}.weight_scale"} & set(tensors)
                    elif o["op"] == "instance_norm":
                        for t in ("weight", "bias"):
                            self.assertEqual((tensors[f"{o['id']}.{t}"].shape, tensors[f"{o['id']}.{t}"].dtype),
                                             ((info[o["id"]][1],), np.float32))
                        want |= {f"{o['id']}.weight", f"{o['id']}.bias"}
                self.assertEqual(set(tensors), want)                    # no tensor for an op that has none
                self.assertEqual(model["input"]["pad"]["multiple"], stride)
                x, y = tensors["selftest.input"], tensors["selftest.output"]
                self.assertEqual(x.shape[:2], (1, 1))
                self.assertTrue(set(x.shape[2:]) <= {32, 40, 48} and all(v % stride == 0 for v in x.shape[2:]), x.shape)
                self.assertEqual(y.shape, (1, 2) + x.shape[2:])
                self.assertTrue(-1.5 < x.min() and x.max() < 3.5, (x.min(), x.max()))
                feat = info[model["ood"]["feature"]][1]
                n_ref = model["ood"]["n_reference"]
                self.assertEqual((tensors["ood.mean"].shape, tensors["ood.std"].shape, tensors["ood.reference"].shape),
                                 ((feat,), (feat,), (n_ref, feat)))
                self.assertTrue((tensors["ood.std"] > 0).all())
                self.assertEqual(model["ood"]["window_px"] % stride, 0)
                t = model["tiling"]
                self.assertEqual((t["canonical_tile"] % stride, t["halo"] % stride), (0, 0))
                self.assertEqual(t["halo"], cases.receptive_halo(ops))
                self.assertGreaterEqual(t["canonical_tile"], 2 * t["halo"] + stride)
                self.assertEqual(t["canonical_tile"] % 64, 0)
                self.assertLess(t["canonical_tile"] - 64, 2 * t["halo"] + stride)    # the smallest multiple of 64
                self.assertLessEqual(max(ch for _, ch in info.values()), 49)           # tiny channels (attn's 3C+1 at most)

    def test_c2_conv_is_the_four_old_ops_three_levels_one_tile_of_64(self):
        ops = self.ops("c2-conv")
        self.assertEqual({o["op"] for o in ops}, OLD_OPS)
        self.assertEqual(cases.graph_depth(ops), 3)
        self.assertEqual(self.files["c2-conv"][1]["tiling"]["canonical_tile"], 64)
        self.assertLess(64, 100)                                          # a 100 px image is tiled
        self.assertLessEqual(2 * self.files["c2-conv"][1]["tiling"]["halo"] + 8, 64)

    def forward(self, name, ops, feature=None):
        """(outputs [1,2,H,W], the `feature` op's map [C,h,w]) of fixture `name` run with `ops` in place of its graph."""
        _, model, tensors = self.files[name]
        outs, feat = run_graph(ops, model["graph"]["outputs"], deployed(model, tensors),
                               torch.from_numpy(tensors["selftest.input"]), feature or model["ood"]["feature"])
        return torch.stack(outs)[None].numpy(), feat.numpy()

    def adds(self):
        return [(n, o) for n in NAMES for o in self.ops(n) if o["op"] == "add"]

    @staticmethod
    def with_act(ops, op_id, act):
        return [{**o, "act": act} if o["id"] == op_id else o for o in ops]

    def test_every_add_has_negative_preactivations_whatever_its_act(self):
        """A relu add must clip something and a none add must carry negatives, or a runtime that gets `act` wrong passes."""
        for n, o in self.adds():
            with self.subTest(n, add=o["id"], act=o["act"]):
                _, pre = self.forward(n, self.with_act(self.ops(n), o["id"], "none"), feature=o["id"])   # the sum, before any act
                self.assertGreaterEqual((pre < 0).mean(), 0.10)
        self.assertEqual({o["act"] for _, o in self.adds()}, {"relu", "none"})

    def test_flipping_an_adds_act_moves_the_output(self):
        for n, o in self.adds():
            with self.subTest(n, add=o["id"], act=o["act"]):
                flipped = self.with_act(self.ops(n), o["id"], "none" if o["act"] == "relu" else "relu")
                moved = np.abs(self.forward(n, flipped)[0] - self.files[n][2]["selftest.output"]).max()
                self.assertGreaterEqual(moved, 1e-3)

    def test_c2_norm_has_instance_norm_with_relu_and_sigmoid(self):
        norms = [o for o in self.ops("c2-norm") if o["op"] == "instance_norm"]
        self.assertTrue({"relu", "sigmoid"} <= {o["act"] for o in norms})

    def test_c2_addmul_has_add_relu_and_a_one_channel_mul_gate(self):
        ops, info = self.ops("c2-addmul"), cases._level_channels(self.ops("c2-addmul"))
        self.assertIn("relu", {o["act"] for o in ops if o["op"] == "add"})
        muls = [o for o in ops if o["op"] == "mul"]
        self.assertTrue(any(info[o["in"][1]][1] == 1 and info[o["in"][0]][1] > 1 for o in muls))

    def test_attention_fixtures_use_their_heads_and_windows(self):
        for n, heads, window in (("c2-attn", 2, 4), ("c2-attn-global", 1, 0), ("c2-mix", 2, 4)):
            attn = [o for o in self.ops(n) if o["op"] == "attn"]
            self.assertEqual([(o["heads"], o["window"]) for o in attn], [(heads, window)], n)
            info = cases._level_channels(self.ops(n))
            for o in attn:                                                  # the 1x1 conv before it makes 3C+1 channels
                src = next(p for p in self.ops(n) if p["id"] == o["in"][0])
                self.assertEqual((src["op"], src["k"], src["cout"]), ("conv2d", 1, 3 * info[o["id"]][1] + 1))

    def test_c2_mix_has_every_static_op_two_levels_and_an_add_feeding_a_concat(self):
        ops = self.ops("c2-mix")
        self.assertEqual({o["op"] for o in ops}, OLD_OPS | {"instance_norm", "add", "mul", "attn"})
        self.assertEqual(cases.graph_depth(ops), 2)
        adds = {o["id"] for o in ops if o["op"] == "add"}
        self.assertTrue(any(set(o["in"]) & adds for o in ops if o["op"] == "concat"))
        info = cases._level_channels(ops)
        self.assertTrue(any(o["op"] == "mul" and info[o["in"][1]][1] == 1 for o in ops))
        self.assertEqual({o["mode"] for o in ops if o["op"] == "upsample2d"}, {"nearest", "bilinear"})

    def test_cli_writes_the_same_files_and_refuses_other_options(self):
        out = Path(tempfile.mkdtemp())
        try:
            with contextlib.redirect_stdout(io.StringIO()) as printed:
                self.assertEqual(cli.main(["fixtures", "--contract2", "--out", str(out)]), 0)
            for n, f in FILES.items():
                self.assertEqual((out / f).read_bytes(), self.paths[0][n].read_bytes(), n)
            self.assertIn("total", printed.getvalue())
            with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(cli.main(["fixtures", "--contract2", "--bench", "--out", str(out)]), 1)
                self.assertEqual(cli.main(["fixtures", "--contract2"]), 1)
        finally:
            shutil.rmtree(out, ignore_errors=True)


class TestTemporalFixture(unittest.TestCase):
    AVAIL = ([1, 1, 1], [0, 1, 1], [0, 0, 1])

    @classmethod
    def setUpClass(cls):
        cls.dir = Path(tempfile.mkdtemp())
        paths = c2fixtures.make_c2_fixtures(cls.dir)
        cls.meta, cls.model, cls.tensors = read_segmodel(paths["c2-tattn"])
        cls.cases_bytes = paths["c2-tattn.cases"].read_bytes()
        cls.cases = json.loads(cls.cases_bytes)
        cls.ops = cls.model["graph"]["ops"]
        cls.op = {o["id"]: o for o in cls.ops}
        cls.tattn = next(o for o in cls.ops if o["op"] == "tattn")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def forward(self, avail=None, x=None, ops=None, bias=None):
        weights = deployed(self.model, self.tensors)
        if bias is not None:
            weights[self.tattn["id"]] = (torch.from_numpy(bias.copy()), None)
        x = self.tensors["selftest.input"] if x is None else x
        outs, _ = run_graph(ops or self.ops, self.model["graph"]["outputs"], weights, torch.from_numpy(x.copy()),
                            self.model["ood"]["feature"], avail)
        return torch.stack(outs)[None].numpy()

    def expected(self, i):
        return np.frombuffer(base64.b64decode(self.cases["cases"][i]["output"]), "<f4").reshape(self.cases["shape"])

    def test_header_is_a_three_frame_contract_2_model_whose_selftest_is_one_tile(self):
        self.assertEqual((self.meta["contract"], self.model["schema"]), ("2", "webSMLM-segmodel/2"))
        self.assertEqual(self.model["input"]["frames"], {"count": 3, "interval_s": {"min": 0.5, "max": 60}})
        x, y, t = self.tensors["selftest.input"], self.tensors["selftest.output"], self.model["tiling"]
        self.assertEqual((x.dtype, x.shape[:2], y.dtype, y.shape), (np.float32, (3, 1), np.float32, (1, 2) + x.shape[2:]))
        stride = 2 ** cases.graph_depth(self.ops)
        self.assertTrue(all(32 <= v <= t["canonical_tile"] and v % stride == 0 for v in x.shape[2:]), x.shape)
        self.assertNotEqual(x.shape[2], x.shape[3])                                     # a swapped H and W shows
        self.assertEqual((self.model["input"]["pad"]["multiple"], t["halo"]), (stride, cases.receptive_halo(self.ops)))
        self.assertGreaterEqual(t["canonical_tile"], 2 * t["halo"] + stride)
        for a, b in ((0, 1), (0, 2), (1, 2)):
            self.assertGreater(np.abs(x[a] - x[b]).max(), 0.5)                          # three different frames

    def test_graph_follows_the_scope_and_buffer_rules_of_tattn(self):
        info, scope = cases._level_channels(self.ops), {o["id"]: o.get("scope", "clip") for o in self.ops}
        self.assertEqual((self.tattn["heads"], self.tattn["radius"], scope[self.tattn["id"]]), (2, 1, "clip"))
        q, kvg = self.tattn["in"]
        c = info[q][1]
        self.assertEqual((info[kvg][1], c % 2, info[kvg][0]), (2 * c + 1, 0, info[q][0]))
        for o in self.ops:
            if scope[o["id"]] == "frame":
                self.assertTrue(all(s == "input" or scope[s] == "frame" for s in o["in"]), o["id"])
        self.assertTrue({"conv2d", "instance_norm"} <= {o["op"] for o in self.ops if scope[o["id"]] == "frame"})
        # what tattn reads has a buffer of its own: not a concat member, an output or the feature tap (RP7)
        taken = {s for o in self.ops if o["op"] == "concat" for s in o["in"]} | {o["from"] for o in self.model["graph"]["outputs"]}
        self.assertTrue({q, kvg}.isdisjoint(taken | {self.model["ood"]["feature"]}))
        self.assertEqual((scope[q], scope[kvg], self.op[self.model["ood"]["feature"]]["op"]), ("frame", "frame", "conv2d"))
        # clip-scope ops also read frame-scope tensors directly (the current frame's instance)
        self.assertTrue(any(scope[o["id"]] == "clip" and o["op"] != "tattn" and any(scope.get(s) == "frame" for s in o["in"])
                            for o in self.ops))

    def test_tensor_table_has_an_f32_bias_t_and_nothing_unexpected(self):
        want = {"selftest.input", "selftest.output", "ood.mean", "ood.std", "ood.reference", f"{self.tattn['id']}.bias_t"}
        want |= {f"{o['id']}.{t}" for o in self.ops if o["op"] in ("conv2d", "instance_norm") for t in ("weight", "bias")}
        self.assertEqual(set(self.tensors), want)
        bias = self.tensors[f"{self.tattn['id']}.bias_t"]
        self.assertEqual((bias.dtype, bias.shape), (np.float32, (2, 3)))
        self.assertEqual(self.tensors["enc0.weight"].dtype, np.float16)

    def test_selftest_output_and_the_cases_are_run_graph(self):
        self.assertEqual({k: self.cases[k] for k in ("format", "contract", "model_sha256", "shape")},
                         {"format": "webSMLM-segmodel-cases", "contract": "2", "model_sha256": self.meta["model_sha256"],
                          "shape": list(self.tensors["selftest.output"].shape)})
        self.assertEqual(tuple(c["avail"] for c in self.cases["cases"]), self.AVAIL)
        self.assertNotIn(b"\n", self.cases_bytes)                       # one line: git's CRLF conversion cannot touch it
        for i, avail in enumerate(self.AVAIL):
            np.testing.assert_allclose(self.expected(i), self.forward(avail), rtol=0, atol=1e-6)
        np.testing.assert_array_equal(self.expected(0), self.tensors["selftest.output"])

    def test_all_past_frames_masked_equals_the_one_frame_path(self):
        bias = self.tensors[f"{self.tattn['id']}.bias_t"]
        alone = self.forward(x=self.tensors["selftest.input"][2:], bias=bias[:, :1])
        np.testing.assert_allclose(self.expected(2), alone, rtol=0, atol=1e-6)

    def test_proxy_matches_every_case(self):
        weights = {k: tuple(None if a is None else a.numpy() for a in v) for k, v in deployed(self.model, self.tensors).items()}
        for i, avail in enumerate(self.AVAIL):
            got, _ = proxy32.forward(self.ops, self.model["graph"]["outputs"], weights, self.tensors["selftest.input"], None, avail)
            self.assertLess(proxy32.check(got, list(self.expected(i)[0]), 1e-4, 1e-3)["proxy_max_abs"], 1e-4)

    def test_a_wrong_mask_age_radius_or_frame_order_moves_the_output(self):
        """Each mistake a runtime can make moves a sigmoid map by at least 1e-2, 100x the parity tolerance."""
        x, bias = self.tensors["selftest.input"], self.tensors[f"{self.tattn['id']}.bias_t"]
        base = self.forward()
        without = lambda **kw: [{**o, **kw} if o is self.tattn else o for o in self.ops]
        for what, got in (("a frame masked", self.expected(1)), ("both masked", self.expected(2)),
                          ("bias_t reversed in age", self.forward(bias=bias[:, ::-1])), ("bias_t heads swapped", self.forward(bias=bias[::-1])),
                          ("no bias_t", self.forward(bias=bias * 0)), ("radius 0", self.forward(ops=without(radius=0))),
                          ("one head's scale", self.forward(ops=without(heads=1), bias=bias[:1])),
                          ("past frames swapped", self.forward(x=x[[1, 0, 2]]))):
            with self.subTest(what):
                self.assertGreaterEqual(np.abs(got - base).max(), 1e-2)
        self.assertTrue(((base > 0) & (base < 1)).all() and (base.std(axis=(2, 3)) > 0.01).all())
        self.assertGreaterEqual(np.abs(self.expected(1) - self.expected(2)).max(), 1e-2)

    def test_mac_per_px_counts_tattn_once_per_frame_and_token(self):
        # level 0: enc0 1*8*9, dec0 16*8*9, head 8*2; level 1 (a quarter): bott 8*8*9, q 8*8, kvg 8*17, proj 8*8
        convs = 72 + 1152 + 16 + (576 + 64 + 136 + 64) / 4
        for frames in (1, 3):
            self.assertEqual(cases.mac_per_px(self.ops, 2, frames=frames), convs + 2 * 8 * frames * 9 / 4)


if __name__ == "__main__":
    unittest.main()

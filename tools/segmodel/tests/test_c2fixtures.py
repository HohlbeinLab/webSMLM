"""The six random-weight contract-2 fixtures (P2 task 3): deterministic, readable by the kit's reader, self-consistent,
and each file's selftest pair is run_graph's own answer."""
import contextlib
import io
import shutil
import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch

from segmodel import cli
from segmodel.export import c2fixtures, cases
from segmodel.export.graph import run_graph, to_torch
from segmodel.export.reader import read_segmodel

NAMES = ("c2-conv", "c2-norm", "c2-addmul", "c2-attn", "c2-attn-global", "c2-mix")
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

    def test_six_named_files_and_no_others(self):
        for paths, d in zip(self.paths, self.dirs):
            self.assertEqual(tuple(paths), NAMES)
            self.assertEqual(sorted(p.name for p in d.iterdir()), sorted(f"{n}.safetensors" for n in NAMES))
            for n in NAMES:
                self.assertEqual(paths[n], d / f"{n}.safetensors")

    def test_generating_twice_gives_byte_identical_files(self):
        for n in NAMES:
            self.assertEqual(self.paths[0][n].read_bytes(), self.paths[1][n].read_bytes(), n)

    def test_total_size_is_within_the_budget(self):
        self.assertEqual(c2fixtures.C2_BUDGET_BYTES, 250_000)
        self.assertLessEqual(sum(p.stat().st_size for p in self.paths[0].values()), c2fixtures.C2_BUDGET_BYTES)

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

    def test_cli_writes_the_same_six_files_and_refuses_other_options(self):
        out = Path(tempfile.mkdtemp())
        try:
            with contextlib.redirect_stdout(io.StringIO()) as printed:
                self.assertEqual(cli.main(["fixtures", "--contract2", "--out", str(out)]), 0)
            for n in NAMES:
                self.assertEqual((out / f"{n}.safetensors").read_bytes(), self.paths[0][n].read_bytes(), n)
            self.assertIn("total", printed.getvalue())
            with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(cli.main(["fixtures", "--contract2", "--bench", "--out", str(out)]), 1)
                self.assertEqual(cli.main(["fixtures", "--contract2"]), 1)
        finally:
            shutil.rmtree(out, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()

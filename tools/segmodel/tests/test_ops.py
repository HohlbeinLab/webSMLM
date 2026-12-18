"""The contract-2 static ops (spec 4.2-4.3): the torch reference (export/ops.py, graph.run_graph) against naive
pure-Python oracles that share no code with it, and the independent NumPy f32 executor (proxy32) against run_graph."""
import math
import unittest
from collections import OrderedDict

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

from segmodel.export import ops, proxy32
from segmodel.export.fold import check_modules
from segmodel.export.graph import run_graph, to_torch
from segmodel.log import SegmodelError


def naive_instance_norm(x, gamma, beta, relu):
    c, h, w = x.shape
    y = np.empty(x.shape, np.float64)
    for ch in range(c):
        v = x[ch].astype(np.float64).ravel()
        m = v.sum() / v.size
        var = ((v - m) ** 2).sum() / v.size
        t = gamma[ch] * (v - m) / math.sqrt(var + 1e-5) + beta[ch]
        y[ch] = (np.maximum(t, 0) if relu else t).reshape(h, w)
    return y


def naive_attention(x, heads, window):
    c = (x.shape[0] - 1) // 3
    d = c // heads
    h, w = x.shape[1:]
    ww = window or max(h, w)
    out = np.zeros((c, h, w))
    logsig = lambda g: -math.log1p(math.exp(-g)) if g >= 0 else g - math.log1p(math.exp(g))
    for y0 in range(0, h, ww):
        for x0 in range(0, w, ww):
            toks = [(y, xx) for y in range(y0, min(y0 + ww, h)) for xx in range(x0, min(x0 + ww, w))]
            for hh in range(heads):
                sl = slice(hh * d, (hh + 1) * d)
                for (qy, qx) in toks:
                    logit = [float(np.dot(x[sl, qy, qx], x[c + hh * d:c + (hh + 1) * d, ky, kx])) / math.sqrt(d)
                             + logsig(float(x[3 * c, ky, kx])) for (ky, kx) in toks]
                    m = max(logit)
                    e = [math.exp(l - m) for l in logit]
                    s = sum(e)
                    for (a, (ky, kx)) in zip(e, toks):
                        out[sl, qy, qx] += a / s * x[2 * c + hh * d:2 * c + (hh + 1) * d, ky, kx]
    return out


def conv(op_id, src, cin, cout, k, act):
    return {"id": op_id, "op": "conv2d", "in": [src], "cin": cin, "cout": cout, "k": k, "act": act}


# conv -> instance_norm -> conv to 3C+1 -> attn (partial windows on a 10x14 tile) -> conv -> add with the norm's skip
# -> a 1-channel sigmoid gate -> mul -> head. C = 4, heads = 2.
GRAPH = [conv("c1", "input", 1, 4, 3, "relu"),
         {"id": "n1", "op": "instance_norm", "in": ["c1"], "act": "relu"},
         conv("qkvg", "n1", 4, 13, 1, "none"),
         {"id": "a1", "op": "attn", "in": ["qkvg"], "heads": 2, "window": 4},
         conv("proj", "a1", 4, 4, 1, "none"),
         {"id": "s1", "op": "add", "in": ["proj", "n1"], "act": "relu"},
         conv("gate", "s1", 4, 1, 1, "sigmoid"),
         {"id": "m1", "op": "mul", "in": ["s1", "gate"]},
         conv("head", "m1", 4, 2, 1, "none")]
OUTPUTS = [{"from": "head", "channel": 0, "act": "sigmoid"}, {"from": "head", "channel": 1, "act": "none"}]


def graph_weights(rng):
    def cw(co, ci, k):
        return (rng.normal(size=(co, ci, k, k)).astype(np.float32) * .5, rng.normal(size=co).astype(np.float32) * .3)
    return {"c1": cw(4, 1, 3), "qkvg": cw(13, 4, 1), "proj": cw(4, 4, 1), "gate": cw(1, 4, 1), "head": cw(2, 4, 1),
            "n1": (rng.uniform(.5, 1.5, 4).astype(np.float32), rng.normal(size=4).astype(np.float32))}


def hand_forward(x, W):
    """GRAPH written out with torch built-ins (F.instance_norm, F.conv2d); only the attention core is ops.mask_attention."""
    T = {k: tuple(torch.from_numpy(a) for a in v) for k, v in W.items()}
    c1 = F.relu(F.conv2d(x, *T["c1"], padding=1))
    n1 = F.relu(F.instance_norm(c1, weight=T["n1"][0], bias=T["n1"][1], eps=1e-5))
    a1 = ops.mask_attention(F.conv2d(n1, *T["qkvg"]), 2, 4)
    s1 = F.relu(F.conv2d(a1, *T["proj"]) + n1)
    m1 = s1 * torch.sigmoid(F.conv2d(s1, *T["gate"]))
    head = F.conv2d(m1, *T["head"])
    return [torch.sigmoid(head[0, 0]), head[0, 1]], a1[0], m1[0]


class TestOps(unittest.TestCase):
    def test_instance_norm_matches_naive_on_odd_sizes_and_a_constant_channel(self):
        rng = np.random.default_rng(1)
        x = rng.normal(size=(3, 5, 7)).astype(np.float32)
        x[1] = 2.5                                   # constant channel: sigma^2 = 0 must give beta
        g, b = rng.normal(size=3).astype(np.float32), rng.normal(size=3).astype(np.float32)
        got = ops.instance_norm(torch.from_numpy(x)[None], torch.from_numpy(g), torch.from_numpy(b), "relu")[0].numpy()
        np.testing.assert_allclose(got, naive_instance_norm(x, g, b, True), atol=1e-5)
        self.assertTrue(np.all(np.isfinite(got)))
        np.testing.assert_allclose(got[1], max(b[1], 0), atol=1e-6)

    def test_instance_norm_of_a_single_pixel_tile_is_beta_and_unknown_act_raises(self):
        x = torch.randn(1, 3, 1, 1)
        g, b = torch.tensor([2., 3., 4.]), torch.tensor([-1., 0., 1.])
        np.testing.assert_allclose(ops.instance_norm(x, g, b)[0, :, 0, 0].numpy(), b.numpy(), atol=1e-6)
        np.testing.assert_allclose(ops.instance_norm(x, g, b, "sigmoid")[0, :, 0, 0].numpy(),
                                   torch.sigmoid(b).numpy(), atol=1e-6)
        with self.assertRaisesRegex(ValueError, "swish"):
            ops.instance_norm(x, g, b, "swish")

    def test_attention_matches_naive_for_global_partial_and_aligned_windows(self):
        rng = np.random.default_rng(2)
        x = rng.normal(size=(3 * 8 + 1, 6, 9)).astype(np.float32) * 2.0
        for heads, window in ((1, 0), (2, 4), (4, 2), (2, 8)):
            got = ops.mask_attention(torch.from_numpy(x)[None], heads, window)[0].numpy()
            np.testing.assert_allclose(got, naive_attention(x, heads, window), atol=2e-5, err_msg=f"{heads},{window}")

    def test_a_strongly_negative_gate_removes_its_key(self):
        rng = np.random.default_rng(3)
        x = rng.normal(size=(7, 3, 3)).astype(np.float32)
        x[6, 1, 1] = -60.0                           # g << 0 : log sigma(g) ~ -60, key (1,1) is suppressed
        full = ops.mask_attention(torch.from_numpy(x)[None], 1, 0)[0].numpy()
        x2 = x.copy()
        x2[4:6, 1, 1] = 99.0                         # v of the suppressed key changes: no effect on the other queries
        other = ops.mask_attention(torch.from_numpy(x2)[None], 1, 0)[0].numpy()
        keep = np.ones((3, 3), bool)
        keep[1, 1] = False
        np.testing.assert_allclose(full[:, keep], other[:, keep], atol=1e-6)

    def test_attention_refuses_channels_that_are_not_3c_plus_1_with_c_divisible_by_heads(self):
        for channels, heads in ((12, 1), (13, 3), (7, 4)):
            with self.subTest(channels=channels, heads=heads), self.assertRaisesRegex(ValueError, "3C"):
                ops.mask_attention(torch.zeros(1, channels, 4, 4), heads, 0)

    def test_mask_attention_module_has_no_parameters_and_calls_the_function(self):
        x = torch.randn(1, 7, 4, 4)
        m = ops.MaskAttention(1, 2)
        self.assertEqual(list(m.parameters()) + list(m.buffers()), [])
        torch.testing.assert_close(m(x), ops.mask_attention(x, 1, 2))


class TestExecutors(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(7)
        self.W = graph_weights(rng)
        self.x = rng.normal(size=(1, 1, 10, 14)).astype(np.float32)

    def test_run_graph_equals_the_hand_composed_forward(self):
        outs, feat = run_graph(GRAPH, OUTPUTS, to_torch(self.W), torch.from_numpy(self.x), "m1")
        want, a1, m1 = hand_forward(torch.from_numpy(self.x), self.W)
        for got, ref in zip(outs, want):
            torch.testing.assert_close(got, ref, atol=1e-6, rtol=1e-6)
        torch.testing.assert_close(feat, m1, atol=1e-6, rtol=1e-6)
        _, feat_a = run_graph(GRAPH, OUTPUTS, to_torch(self.W), torch.from_numpy(self.x), "a1")
        torch.testing.assert_close(feat_a, a1, atol=1e-6, rtol=1e-6)
        self.assertEqual(tuple(feat_a.shape), (4, 10, 14))

    def test_proxy_equals_run_graph_within_the_spec_tolerance(self):
        ref, ref_feat = run_graph(GRAPH, OUTPUTS, to_torch(self.W), torch.from_numpy(self.x), "m1")
        got, got_feat = proxy32.forward(GRAPH, OUTPUTS, self.W, self.x, "m1")
        stats = proxy32.check(got, [r.numpy() for r in ref], 1e-4, 1e-3)
        self.assertLess(stats["proxy_max_abs"], 1e-4)
        want = ref_feat.numpy()
        self.assertTrue(np.all(np.abs(got_feat - want) <= 1e-4 + 1e-3 * np.abs(want)))
        for m in got:
            self.assertEqual(m.dtype, np.float32)
        self.assertEqual(got_feat.dtype, np.float32)

    def test_proxy_attention_and_instance_norm_match_the_naive_oracles_on_their_own(self):
        rng = np.random.default_rng(2)
        x = rng.normal(size=(3 * 8 + 1, 6, 9)).astype(np.float32) * 2.0
        for heads, window in ((1, 0), (2, 4), (4, 2), (2, 8)):
            g = [{"id": "a", "op": "attn", "in": ["input"], "heads": heads, "window": window}]
            got = proxy32.forward(g, [], {}, x[None], "a")[1]
            np.testing.assert_allclose(got, naive_attention(x, heads, window), atol=2e-5, err_msg=f"{heads},{window}")
        y = rng.normal(size=(3, 5, 7)).astype(np.float32)
        y[1] = 2.5
        gamma, beta = rng.normal(size=3).astype(np.float32), rng.normal(size=3).astype(np.float32)
        g = [{"id": "n", "op": "instance_norm", "in": ["input"], "act": "relu"}]
        got = proxy32.forward(g, [], {"n": (gamma, beta)}, y[None], "n")[1]
        np.testing.assert_allclose(got, naive_instance_norm(y, gamma, beta, True), atol=1e-5)
        np.testing.assert_allclose(got[1], max(beta[1], 0), atol=1e-6)

    def test_add_and_mul_shape_rules_are_enforced_by_both_executors(self):
        x = np.ones((1, 1, 4, 4), np.float32)
        base = [conv("two", "input", 1, 2, 1, "none"), conv("three", "input", 1, 3, 1, "none"),
                conv("one", "input", 1, 1, 1, "none")]
        W = {k: (np.ones((c, 1, 1, 1), np.float32), np.zeros(c, np.float32)) for k, c in (("two", 2), ("three", 3), ("one", 1))}
        ok = [{"id": "m", "op": "mul", "in": ["two", "one"]}]                      # a 1-channel second input broadcasts
        self.assertEqual(tuple(run_graph(base + ok, [], to_torch(W), torch.from_numpy(x), "m")[1].shape), (2, 4, 4))
        self.assertEqual(proxy32.forward(base + ok, [], W, x, "m")[1].shape, (2, 4, 4))
        for bad in ({"id": "b", "op": "add", "in": ["two", "three"], "act": "none"},
                    {"id": "b", "op": "add", "in": ["two", "one"], "act": "none"},     # add never broadcasts
                    {"id": "b", "op": "add", "in": ["two", "two"], "act": "sigmoid"},  # add: none or relu only
                    {"id": "b", "op": "mul", "in": ["two", "three"]},
                    {"id": "b", "op": "mul", "in": ["one", "two"]}):                   # the first input sets the channels
            with self.subTest(op=bad["op"], inputs=bad["in"], act=bad.get("act")):
                with self.assertRaises(ValueError):
                    run_graph(base + [bad], [], to_torch(W), torch.from_numpy(x), "b")
                with self.assertRaises(SegmodelError):
                    proxy32.forward(base + [bad], [], W, x, "b")

    def test_both_executors_refuse_an_unknown_op(self):
        bogus = [{"id": "x", "op": "bogus", "in": ["input"]}]
        with self.assertRaisesRegex(ValueError, "bogus"):
            run_graph(bogus, [], {}, torch.zeros(1, 1, 4, 4), "x")
        with self.assertRaisesRegex(SegmodelError, "bogus"):
            proxy32.forward(bogus, [], {}, np.zeros((1, 1, 4, 4), np.float32), "x")

    def test_proxy_does_not_borrow_the_torch_reference_ops(self):
        self.assertFalse(hasattr(proxy32, "ops"))                 # `from . import ops` would bind this name
        self.assertNotIn("torch", vars(proxy32))


class TestCheckModules(unittest.TestCase):
    def test_accepts_mask_attention_and_instance_norm_and_refuses_running_statistics(self):
        check_modules(nn.Sequential(ops.MaskAttention(2, 4), ops.MaskAttention(1, 0),
                                    nn.InstanceNorm2d(3, affine=True, track_running_stats=False)))
        with self.assertRaisesRegex(SegmodelError, "unsupported module offender:"):
            check_modules(nn.Sequential(OrderedDict(offender=nn.InstanceNorm2d(3, affine=True, track_running_stats=True))))

    def test_refuses_a_mask_attention_that_carries_anything_but_heads_and_window(self):
        class Sub(ops.MaskAttention):
            pass

        extra = ops.MaskAttention(2, 4)
        extra.scale = 3.0
        weighted = ops.MaskAttention(2, 4)
        weighted.w = nn.Parameter(torch.ones(1))
        buffered = ops.MaskAttention(2, 4)
        buffered.register_buffer("b", torch.ones(1))
        for module in (Sub(2, 4), extra, weighted, buffered):
            with self.subTest(module=type(module).__name__, extra=sorted(set(vars(module)) - set(vars(nn.Module())))):
                with self.assertRaisesRegex(SegmodelError, "unsupported module offender:"):
                    check_modules(nn.Sequential(OrderedDict(offender=module)))


if __name__ == "__main__":
    unittest.main()

"""The contract-2 ops (spec 4.2-4.4): the torch reference (export/ops.py, graph.run_graph) against naive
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


def naive_temporal_attention(q, kvg, bias, avail, heads, radius):
    """Spec 4.4 one token at a time in float64: q [C,H,W] (current frame), kvg [T,2C+1,H,W] (oldest first), bias [heads,T]
    indexed by age (0 = the current frame)."""
    frames, c = kvg.shape[0], q.shape[0]
    d = c // heads
    h, w = q.shape[1:]
    reach = range(-radius, radius + 1)
    out = np.zeros((c, h, w))
    for hh in range(heads):
        lo, hi = hh * d, (hh + 1) * d
        for y in range(h):
            for x in range(w):
                logit, value = [], []
                for tau in range(frames):
                    for dy in reach:
                        for dx in reach:
                            ky, kx = y + dy, x + dx
                            if not avail[tau] or not (0 <= ky < h and 0 <= kx < w):
                                continue
                            token = kvg[tau, :, ky, kx].astype(np.float64)
                            g = token[2 * c]
                            logsig = -math.log1p(math.exp(-g)) if g >= 0 else g - math.log1p(math.exp(g))
                            logit.append(float(np.dot(q[lo:hi, y, x].astype(np.float64), token[lo:hi])) / math.sqrt(d)
                                         + logsig + float(bias[hh, frames - 1 - tau]))
                            value.append(token[c + lo:c + hi])
                m = max(logit)
                e = [math.exp(l - m) for l in logit]
                out[lo:hi, y, x] = sum(a * v for a, v in zip(e, value)) / sum(e)
    return out


def conv(op_id, src, cin, cout, k, act):
    return {"id": op_id, "op": "conv2d", "in": [src], "cin": cin, "cout": cout, "k": k, "act": act}


def frame(op):
    return {**op, "scope": "frame"}


# A clip graph: a frame-scope encoder (conv, instance_norm, the q and kvg convs) runs on every frame, tattn reads all the
# instances of q and kvg, and the clip-scope rest reads the current frame's (the add takes n0's). C = 4, heads = 2.
CLIP = [frame(conv("e0", "input", 1, 6, 3, "none")),
        frame({"id": "n0", "op": "instance_norm", "in": ["e0"], "act": "relu"}),
        frame(conv("q", "n0", 6, 4, 1, "none")),
        frame(conv("kvg", "n0", 6, 9, 1, "none")),
        {"id": "t", "op": "tattn", "in": ["q", "kvg"], "heads": 2, "radius": 1},
        conv("proj", "t", 4, 6, 1, "none"),
        {"id": "s", "op": "add", "in": ["proj", "n0"], "act": "relu", "scope": "clip"},
        conv("head", "s", 6, 2, 1, "none")]


def clip_weights(rng, frames):
    def cw(co, ci, k):
        return (rng.normal(size=(co, ci, k, k)).astype(np.float32) * .5, rng.normal(size=co).astype(np.float32) * .3)
    return {"e0": cw(6, 1, 3), "q": cw(4, 6, 1), "kvg": cw(9, 6, 1), "proj": cw(6, 4, 1), "head": cw(2, 6, 1),
            "n0": (rng.uniform(.5, 1.5, 6).astype(np.float32), rng.normal(size=6).astype(np.float32)),
            "t": (rng.normal(size=(2, frames)).astype(np.float32), None)}


def hand_clip(x, W, avail):
    """CLIP written out with torch built-ins; only the attention core is ops.temporal_mask_attention."""
    T = {k: tuple(None if a is None else torch.from_numpy(a) for a in v) for k, v in W.items()}
    n0 = [F.relu(F.instance_norm(F.conv2d(f[None], *T["e0"], padding=1), weight=T["n0"][0], bias=T["n0"][1], eps=1e-5))
          for f in x]
    t = ops.temporal_mask_attention(F.conv2d(n0[-1], *T["q"]), torch.stack([F.conv2d(f, *T["kvg"]) for f in n0]),
                                    T["t"][0], avail, 2, 1)
    s = F.relu(F.conv2d(t, *T["proj"]) + n0[-1])
    head = F.conv2d(s, *T["head"])
    return [torch.sigmoid(head[0, 0]), head[0, 1]], n0[-1][0], s[0]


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


class TestTemporalAttention(unittest.TestCase):
    def tokens(self, frames=3, c=4, h=5, w=7, heads=2, seed=21):
        rng = np.random.default_rng(seed)
        return (rng.normal(size=(c, h, w)).astype(np.float32) * 1.5,
                rng.normal(size=(frames, 2 * c + 1, h, w)).astype(np.float32) * 1.5,
                rng.normal(size=(heads, frames)).astype(np.float32))

    @staticmethod
    def attend(q, kvg, bias, avail, heads=2, radius=1):
        return ops.temporal_mask_attention(torch.from_numpy(q)[None], torch.from_numpy(kvg)[:, None], torch.from_numpy(bias),
                                           torch.tensor(avail), heads, radius)[0].numpy()

    def test_matches_naive_on_odd_sizes_for_every_radius_head_count_and_mask(self):
        for (h, w), radius, heads, avail in (((5, 7), 0, 2, [True] * 3), ((5, 7), 1, 1, [True] * 3), ((5, 7), 1, 4, [False, True, True]),
                                             ((3, 5), 2, 2, [True, False, True]), ((1, 3), 2, 2, [True] * 3),   # radius > height
                                             ((1, 1), 1, 2, [False, False, True])):
            q, kvg, bias = self.tokens(h=h, w=w, heads=heads)
            with self.subTest(size=(h, w), radius=radius, heads=heads, avail=avail):
                want = naive_temporal_attention(q, kvg, bias, avail, heads, radius)
                np.testing.assert_allclose(self.attend(q, kvg, bias, avail, heads, radius), want, atol=2e-5)
                got = proxy32._temporal_attention(q[None], [f[None] if a else None for f, a in zip(kvg, avail)], bias, heads, radius)
                np.testing.assert_allclose(got[0], want, atol=2e-5)
                self.assertEqual(got.dtype, np.float32)

    def test_batch_entries_are_independent(self):
        (q0, k0, bias), (q1, k1, _) = self.tokens(seed=1), self.tokens(seed=2)
        both = ops.temporal_mask_attention(torch.from_numpy(np.stack([q0, q1])), torch.from_numpy(np.stack([k0, k1], 1)),
                                           torch.from_numpy(bias), [True] * 3, 2, 1).numpy()
        for got, q, k in zip(both, (q0, q1), (k0, k1)):
            np.testing.assert_allclose(got, self.attend(q, k, bias, [True] * 3), atol=1e-6)

    def test_no_past_frame_available_equals_the_current_frame_alone(self):
        q, kvg, bias = self.tokens()
        np.testing.assert_array_equal(self.attend(q, kvg, bias, [False, False, True]),
                                      self.attend(q, kvg[2:], bias[:, :1], [True]))      # bias age 0 = the current frame

    def test_output_depends_on_exactly_the_available_frames(self):
        q, kvg, bias = self.tokens()
        parts = {"k": slice(0, 4), "v": slice(4, 8), "g": slice(8, 9)}
        for avail in ([True, True, True], [False, True, True], [True, False, True], [False, False, True]):
            base = self.attend(q, kvg, bias, avail)
            for tau in range(3):
                for name, part in parts.items():
                    moved = kvg.copy()
                    moved[tau, part] += np.random.default_rng(tau).normal(size=moved[tau, part].shape).astype(np.float32)
                    with self.subTest(avail=avail, frame=tau, part=name):
                        self.assertEqual(not np.array_equal(self.attend(q, moved, bias, avail), base), avail[tau])

    def test_an_unavailable_frame_is_never_read(self):
        q, kvg, bias = self.tokens()
        for avail in ([False, True, True], [True, False, True], [False, False, True]):
            poisoned, bad_bias = kvg.copy(), bias.copy()
            for tau in range(3):
                if not avail[tau]:
                    poisoned[tau], bad_bias[:, 2 - tau] = np.nan, np.nan
            got = self.attend(q, poisoned, bad_bias, avail)
            self.assertTrue(np.isfinite(got).all(), avail)
            np.testing.assert_array_equal(got, self.attend(q, kvg, bias, avail))

    def test_result_does_not_depend_on_the_thread_count(self):
        """A committed fixture must not change its bytes with the number of cores of the machine that regenerates it."""
        previous, results = torch.get_num_threads(), []
        q, kvg, bias = self.tokens(c=8, h=16, w=20)
        try:
            for threads in (1, 2, 6):
                torch.set_num_threads(threads)
                results.append(self.attend(q, kvg, bias, [True] * 3))
        finally:
            torch.set_num_threads(previous)
        for got in results[1:]:
            np.testing.assert_array_equal(got, results[0])

    def test_refuses_a_missing_current_frame_and_wrong_shapes(self):
        q, kvg, bias = self.tokens()
        for why, args in (("current", (q, kvg, bias, [True, True, False])), ("avail", (q, kvg, bias, [True, True])),
                          ("2C\\+1", (q, kvg[:, :8], bias, [True] * 3)), ("bias_t", (q, kvg, bias[:, :2], [True] * 3)),
                          ("bias_t", (q, kvg, bias[:1], [True] * 3)), ("heads", (q, kvg, np.zeros((3, 3), np.float32), [True] * 3, 3)),
                          ("radius", (q, kvg, bias, [True] * 3, 2, -1))):
            with self.subTest(why=why), self.assertRaisesRegex(ValueError, why):
                self.attend(*args)

    def test_module_holds_a_zero_bias_per_head_and_frame_and_calls_the_function(self):
        m = ops.TemporalMaskAttention(2, 1, 3)
        self.assertEqual({k: tuple(p.shape) for k, p in m.named_parameters()}, {"bias_t": (2, 3)})
        self.assertEqual((float(m.bias_t.detach().abs().max()), list(m.buffers())), (0., []))
        q, kvg, bias = self.tokens()
        with torch.no_grad():
            m.bias_t.copy_(torch.from_numpy(bias))
        tq, tk = torch.from_numpy(q)[None], torch.from_numpy(kvg)[:, None]
        np.testing.assert_array_equal(m(tq, tk)[0].detach().numpy(), self.attend(q, kvg, bias, [True] * 3))
        np.testing.assert_array_equal(m(tq, tk, [False, True, True])[0].detach().numpy(), self.attend(q, kvg, bias, [False, True, True]))
        m(tq, tk).square().sum().backward()                        # trainable: every head and age gets a finite gradient
        self.assertTrue(torch.isfinite(m.bias_t.grad).all() and (m.bias_t.grad != 0).all())


class TestClipExecutors(unittest.TestCase):
    MASKS = ([True, True, True], [False, True, True], [True, False, True], [False, False, True])

    def setUp(self):
        rng = np.random.default_rng(31)
        self.W = clip_weights(rng, 3)
        self.x = rng.normal(size=(3, 1, 9, 11)).astype(np.float32)

    def run_torch(self, x, feature="s", avail=None, weights=None, graph=CLIP):
        outs, feat = run_graph(graph, OUTPUTS, to_torch(weights or self.W), torch.from_numpy(x), feature, avail)
        return torch.stack(outs).numpy(), feat.numpy()

    def run_proxy(self, x, feature="s", avail=None, graph=CLIP):
        outs, feat = proxy32.forward(graph, OUTPUTS, self.W, x, feature, avail)
        return np.stack(outs), feat

    def test_run_graph_clip_equals_the_hand_composed_forward(self):
        for avail in self.MASKS:
            with self.subTest(avail=avail):
                want, n0, s = hand_clip(torch.from_numpy(self.x), self.W, avail)
                got, feat = self.run_torch(self.x, "s", avail)
                np.testing.assert_allclose(got, torch.stack(want).numpy(), atol=1e-6)
                np.testing.assert_allclose(feat, s.numpy(), atol=1e-6)
                np.testing.assert_allclose(self.run_torch(self.x, "n0", avail)[1], n0.numpy(), atol=1e-6)   # a frame-scope feature
        np.testing.assert_array_equal(self.run_torch(self.x)[0], self.run_torch(self.x, avail=[True] * 3)[0])   # the default

    def test_proxy_clip_equals_run_graph_within_the_spec_tolerance(self):
        for avail in self.MASKS:
            with self.subTest(avail=avail):
                (ref, ref_feat), (got, got_feat) = self.run_torch(self.x, "s", avail), self.run_proxy(self.x, "s", avail)
                self.assertLess(proxy32.check(list(got), list(ref), 1e-4, 1e-3)["proxy_max_abs"], 1e-4)
                self.assertTrue(np.all(np.abs(got_feat - ref_feat) <= 1e-4 + 1e-3 * np.abs(ref_feat)))
                self.assertEqual((got.dtype, got_feat.dtype), (np.float32, np.float32))

    def test_neither_executor_reads_an_unavailable_frame(self):
        for run in (self.run_torch, self.run_proxy):
            for avail in self.MASKS[1:]:
                poisoned = self.x.copy()
                poisoned[~np.array(avail)] = np.nan
                with self.subTest(run=run.__name__, avail=avail):
                    got, _ = run(poisoned, avail=avail)
                    self.assertTrue(np.isfinite(got).all())
                    np.testing.assert_array_equal(got, run(self.x, avail=avail)[0])

    def test_no_past_frame_available_equals_the_one_frame_path(self):
        alone, _ = self.run_torch(self.x[2:], weights={**self.W, "t": (self.W["t"][0][:, :1], None)})
        np.testing.assert_array_equal(self.run_torch(self.x, avail=[False, False, True])[0], alone)

    def test_a_static_graph_on_a_clip_runs_the_current_frame_only(self):
        rng = np.random.default_rng(7)
        W, x = graph_weights(rng), rng.normal(size=(3, 1, 10, 14)).astype(np.float32)
        for clip, alone in ((run_graph(GRAPH, OUTPUTS, to_torch(W), torch.from_numpy(x), "m1"),
                             run_graph(GRAPH, OUTPUTS, to_torch(W), torch.from_numpy(x[2:]), "m1")),
                            (proxy32.forward(GRAPH, OUTPUTS, W, x, "m1"), proxy32.forward(GRAPH, OUTPUTS, W, x[2:], "m1"))):
            for a, b in zip([*clip[0], clip[1]], [*alone[0], alone[1]]):
                np.testing.assert_array_equal(np.asarray(a), np.asarray(b))

    def test_both_executors_enforce_the_scope_rules_and_the_availability_flags(self):
        def edit(op_id, **kw):
            return [{**o, **kw} if o["id"] == op_id else o for o in CLIP]
        for why, graph, avail in (("'q'", edit("q", scope="clip"), None),                    # tattn reads frame-scope tensors only
                                  ("'kvg'", edit("kvg", scope="clip"), None),
                                  ("'n0'", edit("e0", scope="clip"), None),                  # a frame-scope op reading a clip-scope one
                                  ("'t'", edit("t", scope="frame"), None),                   # tattn makes the current frame only
                                  ("window", edit("s", scope="window"), None),
                                  ("avail", CLIP, [True, True]), ("current", CLIP, [True, True, False])):
            for run, error in ((self.run_torch, ValueError), (self.run_proxy, SegmodelError)):
                with self.subTest(why=why, run=run.__name__), self.assertRaisesRegex(error, why):
                    run(self.x, avail=avail, graph=graph)
        for run, error in ((self.run_torch, ValueError), (self.run_proxy, SegmodelError)):   # 2 frames for a 3-frame bias_t
            with self.subTest(run=run.__name__), self.assertRaisesRegex(error, "bias_t"):
                run(self.x[1:])

    def test_both_executors_refuse_an_unknown_frame_scope_op(self):
        bogus = [frame({"id": "x", "op": "bogus", "in": ["input"]})]
        with self.assertRaisesRegex(ValueError, "bogus"):
            run_graph(bogus, [], {}, torch.zeros(2, 1, 4, 4), "x")
        with self.assertRaisesRegex(SegmodelError, "bogus"):
            proxy32.forward(bogus, [], {}, np.zeros((2, 1, 4, 4), np.float32), "x")


class TestCheckModules(unittest.TestCase):
    def test_accepts_temporal_mask_attention_and_refuses_anything_it_does_not_export(self):
        check_modules(nn.Sequential(ops.TemporalMaskAttention(2, 1, 3)))

        class Sub(ops.TemporalMaskAttention):
            pass

        extra, weighted, buffered, wrong = (ops.TemporalMaskAttention(2, 1, 3) for _ in range(4))
        extra.scale = 3.0
        weighted.w = nn.Parameter(torch.ones(1))
        buffered.register_buffer("b", torch.ones(1))
        wrong.bias_t = nn.Parameter(torch.zeros(3, 3))                 # one row per head
        for module in (Sub(2, 1, 3), extra, weighted, buffered, wrong):
            with self.subTest(module=type(module).__name__), self.assertRaisesRegex(SegmodelError, "unsupported module offender:"):
                check_modules(nn.Sequential(OrderedDict(offender=module)))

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

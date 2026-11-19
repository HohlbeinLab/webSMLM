"""Two-pass writer, pure-Python reader, quantisation (spec §3.1-§3.7, §13.11 step 3)."""
import hashlib
import tempfile
import unittest
from pathlib import Path

import numpy as np

from segmodel.export.fold import quantise
from segmodel.export.reader import read_segmodel
from segmodel.export.writer import write_segmodel


def tiny_model():
    return {"schema": "webSMLM-segmodel/1", "id": "t", "name": "T", "version": "1.0.0"}


class TestWriterReader(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp())
        rng = np.random.default_rng(3)
        self.t = {"a.weight": rng.normal(size=(2, 1, 3, 3)).astype(np.float16),
                  "a.bias": rng.normal(size=2).astype(np.float32),
                  "b.weight": rng.integers(-127, 128, size=(3, 2, 1, 1)).astype(np.int8),
                  "b.weight_scale": rng.uniform(0.01, 0.1, 3).astype(np.float32),
                  "b.bias": np.zeros(3, np.float32)}
        self.p = write_segmodel(self.d, tiny_model(), self.t, "test")

    def test_name_alignment_and_round_trip(self):
        self.assertEqual(self.p.name, "t-1.0.0.safetensors")
        b = self.p.read_bytes()
        n = int.from_bytes(b[:8], "little")
        self.assertEqual((8 + n) % 8, 0)
        meta, model, got = read_segmodel(self.p)
        for k, a in self.t.items():
            self.assertEqual(got[k].dtype, a.dtype)
            np.testing.assert_array_equal(got[k], a)
            off = model["tensors"][k]["data_offsets"][0]
            self.assertEqual((8 + n + off) % a.dtype.itemsize, 0, k)
        self.assertEqual(meta["model_sha256"], hashlib.sha256(meta["model"].encode("utf-8")).hexdigest())

    def test_tampered_data_is_refused(self):
        b = bytearray(self.p.read_bytes()); b[-1] ^= 1; self.p.write_bytes(bytes(b))
        with self.assertRaisesRegex(ValueError, "data_sha256 does not match"):
            read_segmodel(self.p)

    def test_quantise_f16_overflow_keeps_f32_and_i8_dequantises(self):
        w = np.ones((2, 1, 3, 3), np.float32); w[0, 0, 0, 0] = 7e4
        stored, deployed = quantise({"c": (w, np.zeros(2, np.float32))}, "F16")
        self.assertEqual(stored["c.weight"].dtype, np.float32)
        rng = np.random.default_rng(5)
        w = rng.normal(size=(4, 3, 3, 3)).astype(np.float32)
        stored, deployed = quantise({"c": (w, np.zeros(4, np.float32))}, "I8")
        q, s = stored["c.weight"], stored["c.weight_scale"]
        self.assertEqual(q.dtype, np.int8)
        np.testing.assert_array_equal(deployed["c"][0], q.astype(np.float32) * s[:, None, None, None])
        self.assertTrue(np.all(np.abs(deployed["c"][0] - w) <= s[:, None, None, None] / 2 + 1e-7))

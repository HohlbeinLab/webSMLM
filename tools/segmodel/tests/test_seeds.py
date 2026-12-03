"""Stage seeds (spec §13.9.2): the pure-Python pcg4d and its parity with webSMLM's pcg4dInto (websmlm bridge)."""
import shutil
import unittest

import numpy as np

from segmodel import seeds

U32 = 2**32 - 1


def tuples(n=1000):
    """n seeded uint32 4-tuples; the first 16 are every combination of 0 and 2^32 - 1."""
    corners = [[U32 if k >> j & 1 else 0 for j in range(4)] for k in range(16)]
    rest = np.random.Generator(np.random.PCG64(20261125)).integers(0, 2**32, size=(n - 16, 4), dtype=np.uint64)
    return corners + rest.tolist()


class TestSeeds(unittest.TestCase):
    def test_known_values(self):
        # Recorded from isc_pcg4d of the pinned inSiliScope module (C ABI 20).
        self.assertEqual(seeds.pcg4d(0, 0, 0, 0), (251852841, 760645481, 850445371, 3542436074))
        self.assertEqual(seeds.pcg4d(1, 2, 3, 4), (908250390, 4044648920, 3775961919, 45698095))

    def test_words_are_uint32(self):
        for t in tuples(200):
            for v in seeds.pcg4d(*t):
                self.assertTrue(0 <= v <= U32)

    def test_stage_numbers_never_change(self):
        self.assertEqual(seeds.STAGES, {"geometry": 1, "optics": 2, "illumination": 3, "camera": 4, "scale": 5,
                                        "height": 6, "confluent": 7, "growth": 8})

    def test_stage_seed_is_word_0_of_the_stage_tuple_below_2_31(self):
        for D in (0, 1, 123456789, 2**31 - 1):
            for i in (0, 1, 999, 2**31):
                got = {st: seeds.stage_seed(D, i, st) for st in seeds.STAGES}
                for st, s in got.items():
                    self.assertEqual(s, seeds.pcg4d(D, i, seeds.STAGES[st], 0)[0] & 0x7fffffff)
                    self.assertTrue(0 <= s < 2**31)
                self.assertEqual(len(set(got.values())), len(got), f"D={D} i={i}: two stages share a seed")
                self.assertNotEqual(seeds.stage_seed(D, i, "camera", 1), got["camera"])

    def test_rng_is_numpy_pcg64(self):
        a = seeds.rng(seeds.stage_seed(7, 3, "geometry")).random(5)
        b = np.random.Generator(np.random.PCG64(seeds.stage_seed(7, 3, "geometry"))).random(5)
        np.testing.assert_array_equal(a, b)


@unittest.skipUnless(shutil.which("node"), "needs Node.js 20+ on the PATH (nodejs.org)")
class TestWebsmlmParity(unittest.TestCase):
    def test_pcg4d_equals_pcg4dInto_on_1000_tuples(self):
        from segmodel.bridge import Bridge
        with Bridge() as b:
            for t in tuples():
                _, out = b.call("pcg4dInto", *t, np.zeros(4, np.uint32), out=(4,))
                self.assertEqual(tuple(int(v) for v in out), seeds.pcg4d(*t), f"tuple {t}")


class TestIscParity(unittest.TestCase):
    def test_pcg4d_equals_isc_pcg4d_on_1000_tuples(self):
        from segmodel import registry
        from segmodel.bridge import KIT, IscBridge
        src = registry.load()["insiliscope-viewer-module"]
        module = KIT.parents[1] / "temp" / "segmodel" / src.dest
        if not (shutil.which("node") and module.is_file()):
            self.skipTest("needs Node.js and the pinned inSiliScope module in temp/segmodel/vendor "
                          "(python tools/segmodel/segmodel.py download)")
        with IscBridge(module, src.sha256) as ib:
            for t in tuples():
                self.assertEqual(ib.pcg4d(*t), seeds.pcg4d(*t), f"tuple {t}")


if __name__ == "__main__":
    unittest.main()

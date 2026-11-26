"""Gate-5 tracking comparisons: hand-computed CSV joins and the exact CLI contract."""
import csv
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from segmodel.eval import downstream as D
from segmodel.log import SegmodelError


class TestDownstream(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.ref = np.zeros((20, 30), np.uint16)
        self.ref[1:9, 1:9] = 1
        self.ref[10:18, 10:18] = 2

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, name, rows):
        path = self.root / Path(name).stem / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", newline="", encoding="utf-8") as stream:
            writer = csv.DictWriter(stream, ["frame", "x [nm]", "y [nm]", "cell_id", "track_id", "D_coeff [um^2/s]"])
            writer.writeheader()
            for frame, x, y, cell, track, diffusion in rows:
                writer.writerow(dict(zip(writer.fieldnames, [frame, x, y, cell, track, diffusion])))
        tracks = {track: diffusion for _, _, _, _, track, diffusion in rows if track >= 0 and diffusion != ""}
        (path.parent / "spt_tracks.ndjson").write_text("\n".join(json.dumps({"track_id": track, "D_coeff": value, "n_locs": 2}) for track, value in tracks.items()), encoding="utf-8")
        return path

    def rows(self):
        return [(i, i * .1, 0, 1, i, 1.) for i in range(10)] + [(20, 2, 3, 2, 20, 2.), (21, 3, 4, -1, -1, "")]

    def test_identical_masks_agreement_one_diffusion_zero(self):
        csv = self.write("ref.csv", self.rows())
        result = D.compare(self.ref, self.ref, [csv], [csv], "cas12a-targeting", "fiji-self")
        self.assertEqual(result["assignment_agreement"], 1.)
        self.assertEqual(result["d_rel_err_median"], 0.)
        self.assertEqual(result["n_cells_matched"], 2)
        self.assertEqual(result["n_locs"], 12)
        self.assertEqual(result["reference"], "fiji-watershed")

    def test_one_removed_cell_and_reordered_rows(self):
        ref_rows = self.rows()
        method_rows = [(f, x, y, -1 if c == 2 else c, t, d) for f, x, y, c, t, d in ref_rows]
        p = self.ref.copy()
        p[p == 2] = 0
        r = self.write("ref.csv", ref_rows)
        m = self.write("method.csv", list(reversed(method_rows)))
        result = D.compare(self.ref, p, [r], [m])
        self.assertAlmostEqual(result["assignment_agreement"], 11 / 12)
        self.assertEqual(result["n_cells_matched"], 1)

    def test_parts_pool_unique_tracks_and_cell_label_mapping(self):
        method = np.where(self.ref == 1, 10, np.where(self.ref == 2, 20, 0)).astype(np.uint16)
        ref_parts, method_parts = [], []
        for part in range(2):
            rows = [(i, float(i), 0., 1, i, 1.) for i in range(5)]
            rows += rows
            ref_parts.append(self.write(f"ref{part}.csv", rows))
            method_parts.append(self.write(f"method{part}.csv", [(f, x, y, 10, t, 1.5) for f, x, y, c, t, d in rows]))
        result = D.compare(self.ref, method, ref_parts, method_parts)
        self.assertEqual(result["assignment_agreement"], 1.)
        self.assertEqual(result["d_rel_err_median"], .5)
        self.assertEqual(result["per_cell"][0]["n_tracks_ref"], 10)
        self.assertEqual(result["per_cell"][0]["n_tracks_method"], 10)

    def test_missing_rows_fail_instead_of_dropping_denominator(self):
        ref = self.write("ref.csv", self.rows())
        method = self.write("method.csv", self.rows()[:-1])
        with self.assertRaisesRegex(SegmodelError, "localisation"):
            D.compare(self.ref, self.ref, [ref], [method])

    def test_cli_part_arguments_are_exact(self):
        expected = ["node", "tools/webSMLM-cli.mjs", "--file", "part.csv", "--pxnm", "119", "--sptTrack",
                    "--segmentation", "mask.tif", "--segAreaMin", "50", "--segAreaMax", "500", "--out", "out",
                    "--frametime", "0.01", "--sptLocError", "35", "--sptSearchRange", "800", "--sptMemory", "0", "--sptTrackLenMin", "2", "--exportTrackData"]
        self.assertEqual(D.cli_command("part.csv", "mask.tif", "out"), expected)

    def test_diffusion_uses_companion_when_csv_column_omitted(self):
        path = self.write("ref.csv", self.rows())
        lines = path.read_text(encoding="utf-8").splitlines()
        path.write_text("\n".join(line.rsplit(",", 1)[0] for line in lines) + "\n", encoding="utf-8")
        obj = D.compare(self.ref, self.ref, [path], [path])
        self.assertEqual(obj["d_rel_err_median"], 0.)

    def test_omnipose_tracking_artifacts_stay_under_baseline(self):
        ctx = SimpleNamespace(run_dir=self.root / "runs" / "one", repo=self.root)
        with patch.object(D.subprocess, "run") as run:
            paths = D.run_mask(ctx, "cas12a-targeting", "omnipose:tuned", self.ref, [Path("part.csv")])
        self.assertTrue(paths[0].is_relative_to(ctx.run_dir / "baseline"))
        command = run.call_args.args[0]
        self.assertTrue(Path(command[command.index("--segmentation") + 1]).is_relative_to(ctx.run_dir / "baseline"))


if __name__ == "__main__":
    unittest.main()

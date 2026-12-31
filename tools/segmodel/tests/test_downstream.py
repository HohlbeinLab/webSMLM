"""Gate-5 tracking comparisons: hand-computed CSV joins and the exact CLI contract."""
import csv
import json
import argparse
import shutil
import subprocess
import contextlib
import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from segmodel.eval import downstream as D
from segmodel.log import SegmodelError
from segmodel import cli, config, paths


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
                    "--segmentation", "mask.tif", "--segAreaMin", "50", "--segAreaMax", "500", "--segExcludeBorder", "false", "--out", "out",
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

    def test_nonpositive_reference_diffusion_is_counted(self):
        rows = [(i, float(i), 0, 1, i, 0.) for i in range(10)]
        ref = self.write("zero.csv", rows)
        method = self.write("nonzero.csv", [(f, x, y, c, t, 1.) for f, x, y, c, t, d in rows])
        obj = D.compare(self.ref, self.ref, [ref], [method])
        self.assertIsNone(obj["d_rel_err_median"])
        self.assertEqual(obj["n_cells_d_undefined"], 1)
        self.assertEqual(obj["n_cells_d_compared"], 0)

    def test_node_and_cli_failures_are_named(self):
        ctx = SimpleNamespace(run_dir=self.root / "runs" / "one", repo=self.root)
        for error in (FileNotFoundError("node"), subprocess.CalledProcessError(2, ["node"])):
            with self.subTest(error=error), patch.object(D.subprocess, "run", side_effect=error):
                with self.assertRaisesRegex(SegmodelError, "segmodel downstream:.*part 1") as caught:
                    D.run_mask(ctx, "cas12a-targeting", "fiji-watershed", self.ref, [Path("part.csv")])
                if isinstance(error, FileNotFoundError):
                    self.assertIn("Node.js is unavailable", caught.exception.what)
                    self.assertIn("install Node.js 20+", caught.exception.todo)
                else:
                    self.assertIn("CLI failed", caught.exception.what)
                    self.assertIn("npm --prefix tools ci", caught.exception.todo)

    def test_few_track_zero_reference_is_undefined_but_not_compared(self):
        rows = [(i, float(i), 0., 1, i, 0.) for i in range(5)]
        path = self.write("few-zero.csv", rows)
        obj = D.compare(self.ref, self.ref, [path], [path])
        self.assertEqual(obj["n_cells_d_undefined"], 1)
        self.assertEqual(obj["n_cells_d_compared"], 0)
        self.assertIsNone(obj["d_rel_err_median"])

    def ctx(self, name="one", no_baseline=False):
        cfg = config.load([], ["run.device=cpu", "data.test_sets=['cas12a-targeting']"])
        work = paths.Work(self.root)
        return cli.Ctx(cfg, argparse.Namespace(no_baseline=no_baseline), work, name, work.run(name), self.root, cli.KIT)

    def test_cmd_downstream_real_paths_with_fake_node(self):
        import tifffile
        source = self.write("localisations_part1.csv", self.rows())
        second = self.write("localisations_part2.csv", self.rows())
        name = "cas12a-targeting"
        record = (np.zeros(self.ref.shape, np.float32), self.ref,
                  {"image_id": "field", "labels_kind": "algorithm:fiji-watershed-macro", "pixel_size_nm": 119})
        sources = {name: SimpleNamespace(expect_paths=lambda repo: [source, second])}
        for present, no_baseline in ((True, False), (False, False), (True, True)):
            ctx = self.ctx(f"case-{present}-{no_baseline}", no_baseline)
            method = f"model:{ctx.cfg['model']['id']}-{ctx.cfg['model']['version']}"
            for location, method_id in [("eval", method)] + ([("baseline", "omnipose:tuned")] if present else []):
                mask = ctx.run_dir / location / paths.slug(method_id) / name / "masks" / "field.npy"
                mask.parent.mkdir(parents=True, exist_ok=True)
                np.save(mask, self.ref)
            def node(argv, **kwargs):
                self.assertEqual(kwargs["cwd"], self.root)
                np.testing.assert_array_equal(tifffile.imread(argv[argv.index("--segmentation") + 1]), self.ref)
                out = Path(argv[argv.index("--out") + 1])
                out.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, out / "result.csv")
                shutil.copyfile(source.parent / "spt_tracks.ndjson", out / "spt_tracks.ndjson")
            with contextlib.redirect_stdout(io.StringIO()), patch.object(D.registry, "load", return_value=sources), patch.object(D, "load_set", return_value=[record]), \
                    patch.object(D.subprocess, "run", side_effect=node) as run:
                self.assertIsNone(D.cmd_downstream(ctx))
            expected = [method, "fiji-watershed"] + (["omnipose:tuned"] if present and not no_baseline else [])
            self.assertEqual(run.call_count, len(expected) * 2)
            for method_id in expected:
                obj = json.loads((ctx.run_dir / "downstream" / paths.slug(method_id) / (name + ".json")).read_text(encoding="utf-8"))
                self.assertEqual(obj["assignment_agreement"], 1.)
                self.assertEqual(obj["d_rel_err_median"], 0.)
                self.assertEqual(obj["n_locs"], 24)
            summary = json.loads((ctx.run_dir / "downstream" / "summary.json").read_text(encoding="utf-8"))
            if not present or no_baseline:
                self.assertIn("skipped", summary["sets"][name]["methods"]["omnipose:tuned"])

    def test_all_skipped_sets_record_reasons_without_finished_marker(self):
        for reason in ("not configured", "no prepared images", "localisation CSVs absent"):
            ctx = self.ctx(reason.replace(" ", "-"))
            if reason == "not configured":
                ctx.cfg["data"]["test_sets"] = []
            record = (np.zeros(self.ref.shape), self.ref, {"image_id": "field"})
            records = [] if reason == "no prepared images" else [record]
            sources = {"cas12a-targeting": SimpleNamespace(expect_paths=lambda repo: [self.root / "absent_localisations_part1.csv"])}
            with contextlib.redirect_stdout(io.StringIO()), patch.object(D.registry, "load", return_value=sources), patch.object(D, "load_set", return_value=records), \
                    patch.object(cli, "_target", return_value=D.cmd_downstream), patch.object(cli, "write_marker") as marker:
                cli.run_step(ctx, "downstream")
            marker.assert_not_called()
            self.assertFalse(cli.marker_path(ctx, "downstream").exists())
            summary = json.loads((ctx.run_dir / "downstream" / "summary.json").read_text(encoding="utf-8"))
            self.assertIn(reason, summary["sets"]["cas12a-targeting"]["skipped"])


if __name__ == "__main__":
    unittest.main()

"""The command line (spec §13.1): step markers, `all`'s skip, force, from and to logic, runs with their stored
configuration, and the launcher. Every step here is a fake injected into cli.COMMANDS."""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

from segmodel import cli, config, paths
from segmodel.log import SegmodelError

KIT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 11, 24, 9, 5)
RUN = "20261124-0905-default"
DATA_STEPS = ["setup", "download", "prepare", "synth"]


def load_launcher():
    spec = importlib.util.spec_from_file_location("segmodel_launcher", KIT / "segmodel.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class CliCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.work = self.tmp / "work"
        self.calls, self.seen = [], {}
        fakes = {s: (self.fake(s), reads, consumes) for s, (_, reads, consumes) in cli.COMMANDS.items()}
        for p in (mock.patch.dict(cli.COMMANDS, fakes), mock.patch.object(cli, "_now", lambda: NOW)):
            p.start()
            self.addCleanup(p.stop)

    def fake(self, step):
        def run(ctx):
            self.calls.append(step)
            self.seen[step] = ctx
        return run

    def set_rows(self, **rows):
        """Replace (reads, consumes) of some steps, keeping their fake targets."""
        for step, (reads, consumes) in rows.items():
            cli.COMMANDS[step] = (cli.COMMANDS[step][0], reads, consumes)

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main([argv[0], "--work-dir", str(self.work), *argv[1:]])
        return code, out.getvalue(), err.getvalue()

    def ok(self, *argv):
        code, out, err = self.run_cli(*argv)
        self.assertEqual(code, 0, err)
        return out

    def fails(self, *argv):
        code, out, err = self.run_cli(*argv)
        self.assertEqual(code, 1, out)
        return err.strip()

    def marker(self, step, run=RUN):
        if step in cli.RUN_STEPS:
            return json.loads((self.work / "runs" / run / "steps" / f"{step}.json").read_text(encoding="utf-8"))
        files = sorted((self.work / "steps").glob(f"{step}-*.json"))
        self.assertEqual(len(files), 1, files)
        return json.loads(files[0].read_text(encoding="utf-8"))


class TestAll(CliCase):
    def test_all_runs_the_steps_in_order_and_writes_markers(self):
        out = self.ok("all")
        self.assertEqual(self.calls, cli.STEPS)
        self.assertIn(RUN, out)
        for s in DATA_STEPS:
            names = [p.name for p in (self.work / "steps").glob(f"{s}-*.json")]
            self.assertEqual(len(names), 1)
            self.assertRegex(names[0], rf"^{s}-[0-9a-f]{{12}}\.json$")
        for s in cli.STEPS:
            m = self.marker(s)
            self.assertLessEqual({"config_sha256", "consumed", "finished"}, set(m))
            self.assertEqual(sorted(m["consumed"]), sorted(cli.COMMANDS[s][2]))
        synth = next((self.work / "steps").glob("synth-*.json"))
        prepare = next((self.work / "steps").glob("prepare-*.json"))
        self.assertEqual(self.marker("train")["consumed"],
                         {"synth": cli.sha256_file(synth), "prepare": cli.sha256_file(prepare)})
        stored = self.work / "runs" / RUN / "config.toml"
        self.assertEqual(config.load([stored], []), config.load([], []))
        self.assertEqual(self.seen["train"].run_id, RUN)
        self.assertEqual(self.seen["train"].run_dir, self.work / "runs" / RUN)
        self.ok("setup")
        self.assertIsNone(self.seen["setup"].run_dir)

    def test_a_second_all_is_up_to_date(self):
        self.ok("all")
        self.calls.clear()
        out = self.ok("all", "--run", RUN)
        self.assertEqual(self.calls, [])
        for s in cli.STEPS:
            self.assertIn(f"{s}: up to date", out)

    def test_a_changed_section_reruns_its_step_and_every_consumer(self):
        self.set_rows(setup=([], []), download=(["eval"], []), prepare=([], ["download"]), synth=([], ["prepare"]))
        self.ok("all", "--to", "synth")
        self.calls.clear()
        self.ok("all", "--to", "synth", "--set", "eval.disable_tf32=false")
        self.assertEqual(self.calls, ["download", "prepare", "synth"])
        self.calls.clear()
        self.ok("all", "--to", "synth", "--set", "eval.disable_tf32=false")
        self.assertEqual(self.calls, [])
        # Back to the default: download's own marker still exists, but prepare consumed the other one.
        self.ok("all", "--to", "synth")
        self.assertEqual(self.calls, ["prepare", "synth"])

    def test_force_reruns_the_step_and_its_consumers(self):
        self.ok("all")
        self.calls.clear()
        self.ok("all", "--run", RUN, "--force", "train")
        self.assertEqual(self.calls, ["train", "tune", "eval", "downstream", "export", "check", "report"])

    def test_from_and_to(self):
        self.ok("all", "--to", "synth")
        self.assertEqual(self.calls, DATA_STEPS)
        self.assertFalse((self.work / "runs").exists())
        self.calls.clear()
        self.ok("all", "--from", "train", "--to", "tune", "--no-baseline")
        self.assertEqual(self.calls, ["train", "tune"])
        self.assertTrue((self.work / "runs" / RUN / "config.toml").is_file())
        self.assertIn("--from tune", self.fails("all", "--from", "tune", "--to", "train"))

    def test_from_fails_naming_a_step_that_has_not_run_for_this_configuration(self):
        err = self.fails("all", "--from", "synth")
        self.assertTrue(err.startswith("segmodel all: "), err)
        self.assertIn("download", err.split("—")[0])
        self.ok("all", "--to", "download")
        err = self.fails("all", "--from", "synth", "--set", "data.test_sets=[]")
        self.assertIn("download", err)
        self.assertNotIn("setup", err.split("—")[0])
        self.ok("all", "--to", "synth")
        self.assertIn("baseline", self.fails("all", "--from", "train"))
        self.assertFalse((self.work / "runs").exists())

    def test_from_download_in_a_fresh_work_dir_needs_no_setup_marker(self):
        # The spec 14 smoke run: setup's product is the training venv this runs in, not a file of the work dir.
        self.ok("all", "--from", "download", "--to", "synth")
        self.assertEqual(self.calls, ["download", "prepare", "synth"])
        self.assertEqual(list((self.work / "steps").glob("setup-*.json")), [])

    def test_an_interrupted_rerun_leaves_the_step_out_of_date(self):
        self.ok("all")
        good = cli.COMMANDS["train"]

        def stopped(ctx):
            raise SegmodelError("train", "stopped at step 5", "rerun with --resume to continue")
        cli.COMMANDS["train"] = (stopped, *good[1:])
        self.fails("train", "--run", RUN)
        cli.COMMANDS["train"] = good
        self.calls.clear()
        self.ok("all", "--run", RUN)
        self.assertEqual(self.calls, ["train", "tune", "eval", "downstream", "export", "check", "report"])

    def test_an_error_inside_a_step_under_all_names_the_step(self):
        def bad_name(ctx):
            paths.slug("model:a/b")

        def bad_config(ctx):
            raise config.ConfigError("[synth] fill makes no scene", "widen it")
        cli.COMMANDS["prepare"] = (bad_name, *cli.COMMANDS["prepare"][1:])
        err = self.fails("all", "--to", "prepare")
        self.assertTrue(err.startswith("segmodel prepare: "), err)
        self.assertIn("reserved character", err)
        cli.COMMANDS["prepare"] = (self.fake("prepare"), *cli.COMMANDS["prepare"][1:])
        cli.COMMANDS["synth"] = (bad_config, *cli.COMMANDS["synth"][1:])
        self.assertEqual(self.fails("all", "--to", "synth"), "segmodel synth: [synth] fill makes no scene — widen it")

    def test_a_check_only_call_leaves_the_marker_alone(self):
        def synth(ctx):
            self.calls.append("synth")
            return False if ctx.args.verify else None
        cli.COMMANDS["synth"] = (synth, *cli.COMMANDS["synth"][1:])
        self.ok("synth", "--verify", "4")
        self.assertEqual(list((self.work / "steps").glob("synth-*.json")), [])
        self.ok("all", "--to", "train", "--no-baseline")
        before = next((self.work / "steps").glob("synth-*.json")).read_bytes()
        self.calls.clear()
        self.ok("synth", "--verify", "4")
        self.assertEqual(self.calls, ["synth"])
        self.assertEqual(next((self.work / "steps").glob("synth-*.json")).read_bytes(), before)
        self.calls.clear()
        self.ok("all", "--run", RUN, "--to", "train", "--no-baseline")
        self.assertEqual(self.calls, [])

    def test_from_a_run_step_without_a_run_asks_for_one(self):
        self.ok("all", "--to", "synth")
        err = self.fails("all", "--from", "tune", "--no-baseline")
        self.assertIn("--run <id>", err)
        self.assertFalse((self.work / "runs").exists())

    def test_from_with_a_run_names_the_run_in_the_remedy(self):
        self.ok("all", "--to", "synth")
        self.ok("all", "--from", "train", "--to", "train", "--no-baseline")
        ran = list(self.calls)
        err = self.fails("all", "--run", RUN, "--from", "tune")
        self.assertIn("baseline", err.split("—")[0])
        self.assertIn(f'"segmodel.py all --run {RUN} --to baseline"', err)
        self.assertEqual(self.calls, ran)

    def test_a_failing_step_exits_1_with_its_message(self):
        def broken(ctx):
            raise SegmodelError("prepare", "the Cas12a mask is missing", "run download first")
        cli.COMMANDS["prepare"] = (broken, *cli.COMMANDS["prepare"][1:])
        self.assertEqual(self.fails("all"), "segmodel prepare: the Cas12a mask is missing — run download first")
        self.assertEqual(self.calls, ["setup", "download"])
        self.assertEqual(list((self.work / "steps").glob("prepare-*.json")), [])

    def test_download_alone_gets_the_licence_options(self):
        self.ok("all", "--to", "baseline", "--accept-licences", "--allow-missing", "epfl-dh", "--offline")
        a = self.seen["download"].args
        self.assertEqual((a.accept_licences, a.allow_missing, a.offline), (True, ["epfl-dh"], True))
        self.assertEqual(a.cmd, "download")
        for s in ("setup", "prepare", "synth", "baseline"):
            a = self.seen[s].args
            self.assertEqual(a.cmd, s)
            for k in ("accept_licences", "allow_missing", "offline"):
                self.assertFalse(getattr(a, k, None), f"{s} got {k}")
        self.assertTrue(self.seen["baseline"].args.setup)

    def test_no_baseline_reaches_downstream(self):
        # downstream then logs "--no-baseline" (not "not present") as the reason the Omnipose comparison is skipped.
        self.ok("all", "--no-baseline")
        self.assertTrue(self.seen["downstream"].args.no_baseline)
        self.assertTrue(self.seen["download"].args.no_baseline)
        for s in ("prepare", "synth", "train", "tune", "eval", "export", "check", "report"):
            self.assertFalse(getattr(self.seen[s].args, "no_baseline", False), s)
        self.calls.clear()
        self.ok("all", "--run", RUN)
        self.assertFalse(self.seen["downstream"].args.no_baseline)

    def test_no_baseline_logs_and_records_the_skip(self):
        out = self.ok("all", "--no-baseline")
        self.assertNotIn("baseline", self.calls)
        self.assertIn("baseline: skipped — --no-baseline", out)
        self.assertEqual(self.marker("baseline"), {"skipped": "--no-baseline"})
        self.calls.clear()
        self.ok("all", "--run", RUN)
        self.assertEqual(self.calls, ["baseline", "downstream", "report"])
        done = self.marker("baseline")
        self.calls.clear()
        out = self.ok("all", "--run", RUN, "--no-baseline")
        self.assertEqual(self.calls, [])
        self.assertIn("baseline: skipped — --no-baseline", out)
        self.assertEqual(self.marker("baseline"), done)

    def test_markers_follow_the_synth_hash_and_prepare_reads_only_its_keys(self):
        self.ok("all", "--to", "train", "--no-baseline")
        self.calls.clear()
        with mock.patch.dict(cli.READ_HOOKS, {"synth": lambda ctx: "GENERATOR_VERSION 9.9.9"}):
            self.ok("all", "--run", RUN, "--to", "train", "--no-baseline")
        self.assertEqual(self.calls, ["synth", "train"])
        self.assertEqual(len(list((self.work / "steps").glob("synth-*.json"))), 2)
        self.calls.clear()
        self.ok("all", "--to", "synth", "--set", "synth.zernike_sigma_waves=0.05")
        self.assertEqual(self.calls, ["synth"])
        self.calls.clear()
        self.ok("all", "--to", "synth", "--set", "synth.n_train=7")
        self.assertEqual(self.calls, ["prepare", "synth"])


class TestSingleCommands(CliCase):
    def test_a_run_step_needs_a_run(self):
        self.assertEqual(self.fails("train"),
                         "segmodel train: no run given — pass --run <id> (see temp/segmodel/runs/).")
        self.assertIn("nope", self.fails("train", "--run", "nope"))
        self.assertEqual(self.calls, [])

    def test_a_step_whose_module_does_not_exist_is_not_built_yet(self):
        cli.COMMANDS["setup"] = ("segmodel.no_such_module:cmd_setup", [], [])
        self.assertTrue(self.fails("setup").startswith("segmodel setup: not built yet — "))
        cli.COMMANDS["setup"] = ("segmodel.paths:cmd_setup", [], [])
        self.assertTrue(self.fails("all", "--to", "setup").startswith("segmodel setup: not built yet — "))

    def test_a_single_step_always_runs_and_writes_its_marker(self):
        self.ok("prepare")
        self.ok("prepare")
        self.assertEqual(self.calls, ["prepare", "prepare"])
        self.marker("prepare")

    def test_file_reads_ignore_line_endings(self):
        kit = self.tmp / "kit"
        kit.mkdir()
        cli.COMMANDS["setup"] = (cli.COMMANDS["setup"][0], ["file:reqs.txt"], [])
        ctx = cli.Ctx(config.load([], []), None, paths.Work(self.work), None, None, cli.REPO, kit)
        (kit / "reqs.txt").write_bytes(b"numpy==2.5.4\nscipy==1.18.1\n")
        lf = cli.reads_sha256(ctx, "setup")
        (kit / "reqs.txt").write_bytes(b"numpy==2.5.4\r\nscipy==1.18.1\r\n")
        self.assertEqual(cli.reads_sha256(ctx, "setup"), lf)
        (kit / "reqs.txt").write_bytes(b"numpy==2.5.5\n")
        self.assertNotEqual(cli.reads_sha256(ctx, "setup"), lf)

    def test_config_file_resolves_against_the_cwd_then_the_kit(self):
        (self.tmp / "o.toml").write_text("[train]\nbatch = 8\n", encoding="utf-8")
        with contextlib.chdir(self.tmp):
            self.ok("setup", "--config", "o.toml", "--config", "config/default.toml")
        self.assertEqual(self.seen["setup"].cfg["train"]["batch"], 32)  # the kit's default.toml overlays o.toml
        with contextlib.chdir(self.tmp):
            self.ok("setup", "--config", "o.toml")
        self.assertEqual(self.seen["setup"].cfg["train"]["batch"], 8)
        self.assertIn("missing.toml", self.fails("setup", "--config", "missing.toml"))


class TestRunConfiguration(CliCase):
    def setUp(self):
        super().setUp()
        self.ok("all", "--set", "train.batch=8", "--to", "train", "--no-baseline")
        self.stored = self.work / "runs" / RUN / "config.toml"
        self.calls.clear()

    def stored_cfg(self):
        return config.load([self.stored], [])

    def test_a_later_command_reads_the_stored_configuration(self):
        self.ok("tune", "--run", RUN)
        self.assertEqual(self.seen["tune"].cfg["train"]["batch"], 8)

    def test_a_change_to_a_section_a_finished_step_read_is_refused(self):
        err = self.fails("train", "--run", RUN, "--set", "train.batch=4")
        self.assertTrue(err.startswith("segmodel train: "), err)
        self.assertIn("[train] batch", err)
        overlay = self.tmp / "d3.toml"
        overlay.write_text("[model]\nlevels = 3\n", encoding="utf-8")
        self.assertIn("[model] levels", self.fails("tune", "--run", RUN, "--config", str(overlay)))
        err = self.fails("all", "--run", RUN, "--set", "synth.seed=1")
        self.assertIn("[synth] seed", err)
        self.assertIn("train", err)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.stored_cfg()["train"]["batch"], 8)

    def test_train_reads_the_postprocess_section_its_validation_runs(self):
        self.assertIn("[postprocess] iters", self.fails("train", "--run", RUN, "--set", "postprocess.iters=50"))

    def test_resume_may_change_train_steps_and_updates_the_stored_file(self):
        self.assertIn("[train] steps", self.fails("train", "--run", RUN, "--set", "train.steps=60000"))
        self.ok("train", "--run", RUN, "--resume", "--set", "train.steps=60000")
        self.assertEqual(self.seen["train"].cfg["train"]["steps"], 60000)
        self.assertEqual(self.stored_cfg()["train"]["steps"], 60000)
        self.assertIn("[train] batch", self.fails("train", "--run", RUN, "--resume", "--set", "train.batch=4"))

    def test_device_and_worker_counts_are_not_inputs(self):
        self.ok("eval", "--run", RUN, "--set", "run.device=cpu", "--set", "train.num_workers=2",
                "--set", "synth.node_workers=4")
        stored = self.stored_cfg()
        self.assertEqual((stored["run"]["device"], stored["train"]["num_workers"], stored["synth"]["node_workers"]),
                         ("cpu", 2, 4))
        self.calls.clear()
        self.ok("all", "--run", RUN, "--to", "train", "--no-baseline")
        self.assertEqual(self.calls, [])

    def test_the_check_keys_change_on_a_finished_check(self):
        self.ok("all", "--run", RUN, "--no-baseline")
        self.calls.clear()
        self.ok("check", "--run", RUN, "--set", "check.headless=false", "--set", "check.gpu=on", "--force", "check")
        self.assertEqual(self.calls, ["check"])
        self.assertEqual(self.seen["check"].cfg["check"], {"headless": False, "gpu": "on"})
        self.assertEqual(self.stored_cfg()["check"], {"headless": False, "gpu": "on"})
        self.calls.clear()
        self.ok("all", "--run", RUN, "--no-baseline")
        self.assertEqual(self.calls, ["report"])   # the new check.json reaches the report
        self.calls.clear()
        self.ok("all", "--run", RUN, "--no-baseline", "--set", "check.gpu=off")
        self.assertEqual(self.calls, [])   # execution-only: nothing goes out of date

    def test_the_run_id_is_one_name(self):
        err = self.fails("tune", "--run", f"../runs/{RUN}")
        self.assertTrue(err.startswith("segmodel tune: "), err)
        self.assertIn("reserved character", err)
        self.assertEqual(self.calls, [])

    def test_a_change_no_finished_step_read_is_kept(self):
        # [eval] disable_tf32 is hashed, but only eval reads it and eval has not run on this run.
        self.assertNotIn(("eval", "disable_tf32"), config.HASH_EXCLUDED)
        self.ok("eval", "--run", RUN, "--set", "eval.disable_tf32=false", "--set", "run.name=other")
        self.assertFalse(self.seen["eval"].cfg["eval"]["disable_tf32"])
        self.assertFalse(self.stored_cfg()["eval"]["disable_tf32"])
        self.assertEqual(self.stored_cfg()["run"]["name"], "other")


class TestLauncher(CliCase):
    def setUp(self):
        super().setUp()
        self.launcher = load_launcher()
        venv = self.tmp / "venv"
        self.py = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        self.py.parent.mkdir(parents=True)
        self.py.write_bytes(b"")
        env = mock.patch.dict(os.environ, {"WEBSMLM_SEGMODEL_VENV": str(venv)})
        env.start()
        self.addCleanup(env.stop)
        self.execs = []

    def launch(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = self.launcher.main(list(argv), call=lambda a: self.execs.append(a) or 0)
        return code, out.getvalue(), err.getvalue()

    def reexec(self, *argv):
        return [str(self.py), "-I", str(KIT / "segmodel.py"), *argv]

    def test_all_runs_setup_here_and_the_rest_in_the_venv(self):
        w = str(self.work)
        code, _, err = self.launch("all", "--work-dir", w, "--no-baseline")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.calls, ["setup"])
        self.assertEqual(self.execs, [self.reexec("all", "--work-dir", w, "--no-baseline", "--from", "download")])

    def test_all_to_setup_stays_here_and_from_download_goes_to_the_venv(self):
        w = str(self.work)
        self.assertEqual(self.launch("all", "--work-dir", w, "--to", "setup")[0], 0)
        self.assertEqual((self.calls, self.execs), (["setup"], []))
        self.assertEqual(self.launch("all", "--work-dir", w, "--from", "download")[0], 0)
        self.assertEqual(self.calls, ["setup"])
        self.assertEqual(self.execs, [self.reexec("all", "--work-dir", w, "--from", "download")])

    def test_setup_runs_here_and_other_commands_in_the_venv(self):
        w = str(self.work)
        self.assertEqual(self.launch("setup", "--work-dir", w)[0], 0)
        self.assertEqual((self.calls, self.execs), (["setup"], []))
        other = self.tmp / "other"
        (other / self.py.relative_to(self.tmp / "venv")).parent.mkdir(parents=True)
        (other / self.py.relative_to(self.tmp / "venv")).write_bytes(b"")
        self.assertEqual(self.launch("prepare", "--venv", str(other), "--work-dir", w)[0], 0)
        self.assertEqual(self.execs, [[str(other / self.py.relative_to(self.tmp / "venv")), "-I",
                                       str(KIT / "segmodel.py"), "prepare", "--work-dir", w]])
        self.assertEqual(self.calls, ["setup"])

    def test_setup_recreate_is_refused_inside_its_own_venv(self):
        with mock.patch.dict(os.environ, {"WEBSMLM_SEGMODEL_VENV": sys.prefix}):
            code, _, err = self.launch("setup", "--recreate", "--work-dir", str(self.work))
        self.assertEqual(code, 1)
        self.assertTrue(err.startswith("segmodel setup: --recreate"), err)
        self.assertEqual(self.calls, [])

    def test_a_missing_venv_is_named(self):
        with mock.patch.dict(os.environ, {"WEBSMLM_SEGMODEL_VENV": str(self.tmp / "none")}):
            code, _, err = self.launch("prepare")
        self.assertEqual(code, 1)
        self.assertIn("no training environment", err)
        self.assertEqual(self.execs, [])

    def test_messages_are_utf8_in_a_subprocess(self):
        env = {k: v for k, v in os.environ.items() if k not in ("PYTHONIOENCODING", "PYTHONUTF8")}
        env["WEBSMLM_SEGMODEL_VENV"] = sys.prefix
        r = subprocess.run([sys.executable, str(KIT / "segmodel.py"), "train", "--work-dir", str(self.work)],
                           capture_output=True, env=env, timeout=120)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stderr.decode("utf-8").strip(),
                         "segmodel train: no run given — pass --run <id> (see temp/segmodel/runs/).")


if __name__ == "__main__":
    unittest.main()

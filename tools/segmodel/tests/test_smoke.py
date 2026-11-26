"""The end-to-end CPU smoke run (spec §14): `segmodel.py all --config config/smoke.toml --from download --offline
--no-baseline` in a temporary work dir finishes in at most 10 minutes and writes the report, the exported model and
check.json. It needs Node and the pinned inSiliScope module of the default work dir (copied, never linked); without
Playwright's browser only `check` is skipped. WEBSMLM_SEGMODEL_SKIP_SMOKE=1 leaves it out of a unit run."""
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from segmodel import cli, config, registry

REPO, KIT = cli.REPO, cli.KIT
MODULE = REPO / "temp" / "segmodel" / registry.load()["insiliscope-viewer-module"].dest
LIMIT_S = 600
SKIP = os.environ.get("WEBSMLM_SEGMODEL_SKIP_SMOKE") == "1"
PROBE = ("const {launchPage}=await import(process.argv[1]);"
         "const {browser}=await launchPage({headless:true});await browser.close();")


def browser_ok():
    """Whether tests/lib/launch.mjs can start a browser (the system Chrome, else Playwright's Chromium)."""
    launch = (REPO / "tests" / "lib" / "launch.mjs").as_uri()
    try:
        r = subprocess.run(["node", "--input-type=module", "-e", PROBE, launch], cwd=REPO, capture_output=True,
                           timeout=120)
    except (OSError, subprocess.SubprocessError):
        return False
    return r.returncode == 0


def step_times(work, run_dir, t0):
    """Seconds per step from the markers' finish times, in chain order."""
    out, last = [], t0
    for s in cli.STEPS:
        d = run_dir / "steps" if s in cli.RUN_STEPS else work / "steps"
        for p in sorted(d.glob(f"{s}.json" if s in cli.RUN_STEPS else f"{s}-*.json")):
            m = json.loads(p.read_text(encoding="utf-8"))
            if "finished" in m:
                t = datetime.datetime.fromisoformat(m["finished"]).timestamp()
                out.append(f"{s} {t - last:.0f} s")
                last = t
    return ", ".join(out)


@unittest.skipIf(SKIP, "WEBSMLM_SEGMODEL_SKIP_SMOKE=1")
@unittest.skipUnless(shutil.which("node"), "the smoke run needs Node.js 20+ on the PATH (nodejs.org)")
@unittest.skipUnless(MODULE.is_file(), f"the smoke run needs the pinned inSiliScope module at {MODULE} "
                     "(python tools/segmodel/segmodel.py download)")
class TestSmoke(unittest.TestCase):
    def test_all_on_the_smoke_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "work"
            (work / "vendor").mkdir(parents=True)
            shutil.copyfile(MODULE, work / "vendor" / MODULE.name)
            with_check = browser_ok()
            argv = ["all", "--config", "config/smoke.toml", "--from", "download", "--offline", "--no-baseline",
                    "--work-dir", str(work), *([] if with_check else ["--to", "export"])]
            t0 = time.time()
            r = subprocess.run([sys.executable, str(KIT / "segmodel.py"), *argv], cwd=REPO, capture_output=True,
                               text=True, encoding="utf-8", errors="replace", timeout=2 * LIMIT_S)
            self.assertEqual(r.returncode, 0, r.stdout[-3000:] + r.stderr[-3000:])
            runs = [p for p in (work / "runs").iterdir() if p.is_dir()]
            self.assertEqual(len(runs), 1, runs)
            run = runs[0]
            if not with_check:
                print("check: skipped — Playwright's browser is missing (npm --prefix tools install)", file=sys.stderr)
                r = subprocess.run([sys.executable, str(KIT / "segmodel.py"), "report", "--run", run.name,
                                    "--work-dir", str(work)], cwd=REPO, capture_output=True, text=True,
                                   encoding="utf-8", errors="replace", timeout=LIMIT_S)
                self.assertEqual(r.returncode, 0, r.stdout[-3000:] + r.stderr[-3000:])
            elapsed = time.time() - t0
            print(f"smoke: {elapsed:.0f} s in all ({step_times(work, run, t0)})", file=sys.stderr)
            self.assertLessEqual(elapsed, LIMIT_S)
            cfg = config.load([run / "config.toml"])
            self.assertEqual(cfg["run"]["device"], "cpu")
            model = run / "export" / f"{cfg['model']['id']}-{cfg['model']['version']}.safetensors"
            self.assertTrue(model.is_file(), model)
            self.assertTrue((run / "report.html").is_file())
            if with_check:
                out = json.loads((run / "check.json").read_text(encoding="utf-8"))
                self.assertTrue(out["pass"] and out["contract"]["ok"] and out["rows"], out.get("contract"))
                self.assertEqual({row["path"] for row in out["rows"]}, {"cpu"})


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""tools/segmodel entry point (spec §13.1). Phase 1 has `fixtures` and `test`; the other commands arrive
with Phase 2. Stdlib only until it re-executes itself inside the training venv (run with python -I there,
so it puts its own folder on sys.path)."""
import argparse
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]


def venv_dir():
    if os.environ.get("WEBSMLM_SEGMODEL_VENV"):
        return Path(os.environ["WEBSMLM_SEGMODEL_VENV"])
    if os.name == "nt":
        return Path(os.environ["LOCALAPPDATA"]) / "webSMLM" / "segmodel" / "venv-train"
    return Path.home() / ".local" / "share" / "webSMLM" / "segmodel" / "venv-train"


def main(argv):
    p = argparse.ArgumentParser(prog="segmodel")
    sub = p.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fixtures", help="write the browser test fixtures (spec §14)")
    f.add_argument("--out", type=Path)
    f.add_argument("--bench", action="store_true")
    f.add_argument("--trained", action="store_true")
    sub.add_parser("test", help="run the kit's unit tests")
    a = p.parse_args(argv)
    v = venv_dir()
    if Path(sys.prefix).resolve() != v.resolve():
        py = v / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        if not py.exists():
            sys.exit(f"segmodel {a.cmd}: no training environment at {v} — set WEBSMLM_SEGMODEL_VENV to a Python 3.12 "
                     "venv with torch 2.15.0, numpy, scipy and safetensors (the setup command arrives in Phase 2).")
        sys.exit(subprocess.call([str(py), "-I", str(Path(__file__).resolve()), *argv]))
    sys.path.insert(0, str(HERE))
    for s in (sys.stdout, sys.stderr):
        s.reconfigure(encoding="utf-8")
    if a.cmd == "test":
        import unittest
        suite = unittest.defaultTestLoader.discover(str(HERE / "tests"), top_level_dir=str(HERE))
        sys.exit(0 if unittest.TextTestRunner(verbosity=1).run(suite).wasSuccessful() else 1)
    if a.trained:
        sys.exit("segmodel fixtures: --trained needs the training pipeline (Phase 2) — run without it.")
    if not a.out and not a.bench:
        sys.exit("segmodel fixtures: give --out DIR and/or --bench — see spec §14.")
    from segmodel.export import cases
    cases.make_fixtures(a.out, a.bench, REPO)


if __name__ == "__main__":
    main(sys.argv[1:])

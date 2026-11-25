#!/usr/bin/env python3
"""tools/segmodel entry point (spec §13.1). Standard library only. `setup`, and the setup part of `all`, run in
the launching interpreter (they create the training venv, ruling F-5); every other command re-executes this file
inside that venv (with python -I, so this file puts its own folder on sys.path) and runs segmodel.cli.main there."""
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOO_OLD = "segmodel: needs Python 3.11 or newer to start — run it with python 3.12 or 3.13."


def venv_dir():
    if os.environ.get("WEBSMLM_SEGMODEL_VENV"):
        return Path(os.environ["WEBSMLM_SEGMODEL_VENV"])
    if os.name == "nt":
        return Path(os.environ["LOCALAPPDATA"]) / "webSMLM" / "segmodel" / "venv-train"
    return Path.home() / ".local" / "share" / "webSMLM" / "segmodel" / "venv-train"


def _take_venv(argv):
    """--venv DIR (anywhere on the line) becomes WEBSMLM_SEGMODEL_VENV, which the re-executed command inherits."""
    out, i = [], 0
    while i < len(argv):
        if argv[i] == "--venv" and i + 1 < len(argv):
            os.environ["WEBSMLM_SEGMODEL_VENV"] = argv[i + 1]
            i += 2
            continue
        if argv[i].startswith("--venv="):
            os.environ["WEBSMLM_SEGMODEL_VENV"] = argv[i][len("--venv="):]
        else:
            out.append(argv[i])
        i += 1
    return out


def main(argv, call=subprocess.call):
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, "reconfigure"):
            s.reconfigure(encoding="utf-8")
    argv = _take_venv(argv)
    cmd = argv[0] if argv else ""
    v = venv_dir()
    inside = Path(sys.prefix).resolve() == v.resolve()
    if inside or cmd in ("setup", "all", "", "-h", "--help"):
        if sys.version_info < (3, 11):  # tomllib
            print(TOO_OLD, file=sys.stderr)
            return 1
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
        from segmodel import cli
        if inside and cmd == "setup" and "--recreate" in argv:
            print(f"segmodel setup: --recreate cannot rebuild the venv it runs in ({v}) — run it with another "
                  "Python 3.11 or newer: python tools/segmodel/segmodel.py setup --recreate.", file=sys.stderr)
            return 1
        if inside or cmd != "all":
            return cli.main(argv)
        here, argv = cli.split_all(argv)
        code = cli.main(here) if here else 0
        if code or argv is None:
            return code
    py = v / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not py.exists():
        print(f"segmodel {cmd}: no training environment at {v} — run \"python tools/segmodel/segmodel.py setup\", "
              "or point --venv or WEBSMLM_SEGMODEL_VENV at a Python 3.12 venv with torch 2.15.0, numpy, scipy and "
              "safetensors.", file=sys.stderr)
        return 1
    return call([str(py), "-I", str(Path(__file__).resolve()), *argv])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

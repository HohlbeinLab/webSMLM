"""`python -m segmodel.gate4 export|score ...` from tools/segmodel, with the kit's training venv. Exit codes as
cli.main: 0 done, 1 a refusal printed as `segmodel <step>: <what> — <todo>`, 2 usage."""
import argparse
import sys
from pathlib import Path

from .. import paths
from ..cli import REPO
from ..log import SegmodelError
from . import fields, score as gate4_score


def _parser():
    p = argparse.ArgumentParser(prog="python -m segmodel.gate4", description="Gate 4: blind annotation of real fields.")
    sub = p.add_subparsers(dest="cmd", required=True, metavar="export|score")
    e = sub.add_parser("export", help="write the blind handout for the annotators and the private key")
    e.add_argument("--out", required=True, metavar="DIR", help="new folder; gets handout/ and key/ (never reused)")
    e.add_argument("--set", action="append", metavar="NAME",
                   help="prepared set to export (repeat; replaces the default: " + ", ".join(fields.DEFAULT_SETS) + ")")
    e.add_argument("--image", action="append", metavar="FILE", help="an extra raw 2D TIFF (repeat; needs --pixel-nm)")
    e.add_argument("--pixel-nm", type=float, metavar="N", help="pixel size of the --image files, in nm")
    e.add_argument("--seed", type=int, default=fields.DEFAULT_SEED, help="seed of the blind order (default %(default)s)")
    e.add_argument("--protocol", type=Path, default=fields.PROTOCOL_PATH, metavar="FILE",
                   help="annotation protocol copied into the handout (default %(default)s)")
    e.add_argument("--prepared", type=Path, metavar="DIR",
                   help="the kit's prepared/ folder (default: <repo>/temp/segmodel/data/prepared)")
    s = sub.add_parser("score", help="score the annotators' label TIFFs against the methods' masks, with intervals")
    s.add_argument("--key", required=True, type=Path, metavar="KEY.json", help="the exporter's key/key.json")
    s.add_argument("--annotator", action="append", required=True, metavar="NAME=DIR",
                   help="an annotator (give it once or twice): the folder of <blind id>.tif label images")
    s.add_argument("--run", type=Path, metavar="RUN_DIR",
                   help="a kit run folder: scores model, omnipose_tuned, watershed_tuned and fiji from it")
    s.add_argument("--pred", action="append", metavar="NAME=DIR",
                   help="a method (repeat; adds or replaces one of --run): a folder of <image id>.npy or .tif masks")
    s.add_argument("--out", required=True, type=Path, metavar="DIR", help="folder for gate4_report.json and .md")
    s.add_argument("--prepared", type=Path, metavar="DIR",
                   help="the kit's prepared/ folder, for the Fiji regions (default: <repo>/temp/segmodel/data/prepared)")
    s.add_argument("--seed", type=int, default=gate4_score.DEFAULT_SEED, help="bootstrap seed (default %(default)s)")
    s.add_argument("--boot", type=int, default=gate4_score.DEFAULT_BOOT, help="bootstrap draws (default %(default)s)")
    s.add_argument("--grid", type=int, default=gate4_score.DEFAULT_GRID,
                   help="blocks per field side of the bootstrap (default %(default)s)")
    return p


def main(argv):
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, "reconfigure"):
            s.reconfigure(encoding="utf-8")
    try:
        a = _parser().parse_args(argv)
    except SystemExit as e:  # argparse exits 2 on a usage error (usage printed) and 0 after --help
        return e.code
    try:
        if a.cmd == "export":
            fields.export_fields(a.out, a.prepared or paths.Work(REPO / "temp" / "segmodel").prepared,
                                 sets=tuple(a.set) if a.set else fields.DEFAULT_SETS, images=a.image or (),
                                 pixel_nm=a.pixel_nm, seed=a.seed, protocol_path=a.protocol)
        else:
            gate4_score.score(a.key, gate4_score.parse_named(a.annotator, "annotator"), a.out, run_dir=a.run,
                              preds=gate4_score.parse_named(a.pred, "method"), prepared_root=a.prepared, seed=a.seed,
                              boot=a.boot, grid=a.grid)
    except SegmodelError as e:
        print(e, file=sys.stderr)
        return 1
    except paths.PathRuleError as e:
        print(f"segmodel gate4 {a.cmd}: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

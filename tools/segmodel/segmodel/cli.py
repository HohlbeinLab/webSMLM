"""The kit's command line (spec §13.1): global options, runs and their stored configuration, step markers and
`all`. Standard library only: `setup`, and the setup part of `all`, run here in the launching interpreter; the
launcher (segmodel.py) re-executes every other command inside the training venv before calling main()."""
import argparse
import dataclasses
import datetime
import hashlib
import importlib
import json
import shutil
import sys
import uuid
from pathlib import Path

from . import config, env, log, paths
from .log import SegmodelError

KIT = Path(__file__).resolve().parents[1]
REPO = KIT.parents[1]

STEPS = ["setup", "download", "prepare", "synth", "baseline", "train", "tune", "eval", "downstream", "export",
         "check", "report"]
RUN_STEPS = STEPS[STEPS.index("baseline"):]  # these live in runs/<id>/ and need a run

# step: ("module:function", what it reads, the steps whose markers it consumes). A read is a config section
# ("train"), one key ("synth.seed"), a kit file ("file:datasets.toml": its sha256, CRLF read as LF) or a hook
# ("hook:synth": READ_HOOKS; setup's "hook:venv" is the venv's place and whether its interpreter exists, so a
# deleted venv makes setup out of date). A later task replaces only its own row's target. Consumes are direct data
# dependencies; markers chain them, so a re-run step makes every step downstream of it out of date.
# A target is cmd_<step>(ctx): it returns None, or False for a check-only call that must keep the step's marker
# (synth --verify N); it raises log.SegmodelError on failure (see run_step).
COMMANDS = {
    "setup": ("segmodel.env:cmd_setup",
              ["file:requirements/train.txt", "file:requirements/torch.toml", "hook:venv"], []),
    "download": ("segmodel.download:cmd_download", ["data", "file:datasets.toml"], []),
    # prepare reads only the split-defining synth keys (ruling F-12), so a generator-only arm reuses its data.
    "prepare": ("segmodel.prepare:cmd_prepare",
                ["data", "file:datasets.toml", "file:deepbacs-ecoli-bf-split.json", "file:segmodel/train/targets.py",
                 "file:segmodel/train/instance_targets.py", "file:segmodel/train/real_data.py", "synth.seed", "synth.test_seed", "synth.n_train", "synth.n_val",
                 "synth.n_test"], ["download"]),
    # The vendor module's sha256 reaches synth through its hook, not through download's marker (ruling F-12).
    "synth": ("segmodel.synth.generate:cmd_synth", ["synth", "hook:synth"], []),
    "baseline": ("segmodel.eval.baselines:cmd_baseline", ["data", "eval", "synth.width_um"], ["prepare", "synth"]),
    "train": ("segmodel.train.loop:cmd_train", ["run", "model", "input", "train", "augment", "tune.min_area_um2", "postprocess",
              "data.train_sets", "data.real_presentation", "file:datasets.toml", "file:deepbacs-ecoli-bf-split.json"], ["synth", "prepare"]),
    "tune": ("segmodel.eval.tune:cmd_tune", ["tune", "ood", "eval", "export", "data.train_sets", "data.real_presentation",
             "train.real_ratio", "train.validation_set", "file:deepbacs-ecoli-bf-split.json"], ["train", "prepare"]),
    "eval": ("segmodel.eval.evaluate:cmd_eval", ["data", "eval", "synth.width_um"], ["tune", "prepare"]),
    "downstream": ("segmodel.eval.downstream:cmd_downstream", ["data", "model.id", "model.version"], ["eval", "baseline", "prepare"]),
    "export": ("segmodel.export.cases:cmd_export", ["model", "input", "export", "ood", "data.train_sets",
               "train.real_ratio", "file:datasets.toml", "file:deepbacs-ecoli-bf-split.json"], ["tune", "eval"]),
    "check": ("segmodel.check:cmd_check", [], ["export"]),   # every [check] key is execution-only (HASH_EXCLUDED)
    "report": ("segmodel.report.html:cmd_report", [],
               ["train", "tune", "eval", "baseline", "downstream", "export", "check"]),
}


_SYNTH_MEMO = {}


def _stat(p):
    try:
        s = Path(p).stat()
        return s.st_mtime_ns, s.st_size
    except FileNotFoundError:
        return None


def synth_inputs(ctx):
    """synth's marker key (ruling F-12): the synth hash, which covers the [synth] text, [model]'s pixel-size range,
    GENERATOR_VERSION, the inSiliScope module's sha256 and the websmlm bridge's sliced_sha256 (spec §13.9.2), so a
    generator or camera change makes synth out of date. Without the module or Node it names what is missing (synth
    cannot run then). Memoised per configuration text, module and webSMLM.html (it runs several times per step; the
    slice hash needs Node)."""
    module = ctx.work.vendor / "insiliscope_module.js"
    if not module.is_file():
        return "insiliscope module absent"
    if not shutil.which("node"):
        return "node absent"
    from .synth.manifest import config_text
    key = (str(module), _stat(module), _stat(REPO / "webSMLM.html"), config_text(ctx.cfg))
    if key not in _SYNTH_MEMO:
        from .bridge import Bridge
        from .synth.manifest import file_sha256, synth_hash
        with Bridge() as wb:
            _SYNTH_MEMO[key] = synth_hash(ctx.cfg, file_sha256(module), wb.info["sliced_sha256"])
    return _SYNTH_MEMO[key]


READ_HOOKS = {"synth": synth_inputs, "venv": env.venv_state}
_GLOBAL = ("config", "set", "run", "work_dir", "force")
_now = datetime.datetime.now


@dataclasses.dataclass(frozen=True)
class Ctx:
    cfg: dict
    args: argparse.Namespace
    work: paths.Work
    run_id: str | None
    run_dir: Path | None
    repo: Path
    kit: Path


def _parser():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--config", action="append", default=[], metavar="FILE",
                        help="overlay on config/default.toml, key by key (repeatable, in order)")
    common.add_argument("--set", action="append", default=[], metavar="SECTION.KEY=VALUE",
                        help="one key, VALUE a TOML value, applied last (repeatable)")
    common.add_argument("--run", metavar="ID", help="an existing runs/<ID>/; its stored config.toml is used")
    common.add_argument("--work-dir", metavar="DIR", help="default: [run] work_dir, else <repo>/temp/segmodel")
    common.add_argument("--force", action="append", default=[], choices=STEPS, metavar="STEP",
                        help="all: rerun STEP even when it is up to date (repeatable)")
    p = argparse.ArgumentParser(prog="segmodel", description="webSMLM segmentation training kit (spec §13)")
    sub = p.add_subparsers(dest="cmd", required=True, metavar="command")

    def add(name, text):
        return sub.add_parser(name, parents=[common], help=text)

    s = add("setup", "the training venv and env.json")
    s.add_argument("--torch", metavar="TAG", help="cpu or a CUDA tag instead of the one nvidia-smi selects")
    s.add_argument("--recreate", action="store_true", help="rebuild the venv from scratch")
    d = add("download", "the sources of datasets.toml, verified")
    d.add_argument("--only", action="append", default=[], metavar="NAME")
    add("prepare", "the real test sets, splits and the leakage check")
    add("synth", "the synthetic scenes").add_argument("--verify", type=int, metavar="N")
    add("baseline", "Omnipose and watershed baselines").add_argument("--setup", action="store_true")
    add("train", "train the network").add_argument("--resume", action="store_true")
    add("tune", "post-processing defaults and the OOD reference")
    add("eval", "the metrics on the test sets")
    add("downstream", "per-cell tracking on Cas12a (gate 5)").add_argument(
        "--no-baseline", action="store_true",
        help="skip the Omnipose comparison: the model is compared with the Fiji masks only "
             "(all --no-baseline passes it)")
    add("export", "the model file and its parity cases")
    add("check", "the browser parity test").add_argument("--headless", action="store_true")
    add("report", "runs/<id>/report.html").add_argument("--compare", nargs="+", metavar="RUN")
    a = add("all", "every step in order, skipping those up to date")
    a.add_argument("--from", dest="from_step", choices=STEPS, metavar="STEP")
    a.add_argument("--to", dest="to_step", choices=STEPS, metavar="STEP")
    no_baseline = {d: "neither fetch nor verify the Omnipose weights (all --no-baseline passes it)",
                   a: "skip the baseline step (Omnipose and the watershed baselines); downstream then compares the "
                      "model with the Fiji masks only"}
    for q in (d, a):
        q.add_argument("--accept-licences", action="store_true")
        q.add_argument("--allow-missing", action="append", default=[], metavar="NAME")
        q.add_argument("--offline", action="store_true", help="verify only what is present")
        q.add_argument("--ca-bundle", type=Path, metavar="FILE", help="PEM file of the certificates to trust")
        q.add_argument("--no-baseline", action="store_true", help=no_baseline[q])
    _timelapse_args(add("timelapse", "a growing and dividing cell movie (the simulated live experiment's data)"))
    f = sub.add_parser("fixtures", help="the browser test fixtures (spec §14)")
    f.add_argument("--out", type=Path)
    f.add_argument("--bench", action="store_true")
    f.add_argument("--trained", action="store_true")
    f.add_argument("--contract2", action="store_true", help="the random-weight contract-2 fixtures (six static, c2-tattn with its cases) into --out")
    f.add_argument("--work-dir", metavar="DIR", help="default: [run] work_dir, else <repo>/temp/segmodel")
    sub.add_parser("test", help="the kit's unit tests")
    return p


TIMELAPSE_SEED_HELP = (
    "dataset seed (default 424242): the same seed and settings give exactly the same movie, frame for frame. Do NOT "
    "use 20261110 or 20261111: the training and validation scenes of the models were made from the first and the test "
    "scenes from the second, so a movie made with either can repeat a scene the models saw and flatter the score "
    "(one warning line is printed). Any other number is fine.")


def _timelapse_args(t):
    """timelapse's flags; the defaults named in the help are synth/timelapse.py DEFAULTS (a test keeps them in step;
    this module cannot import it: it must load without numpy)."""
    t.description = ("Makes a movie of rod cells that grow, divide and push each other, rendered by the same optics and "
                     "camera as the training scenes, with the per-frame ground truth (labels, lineage). Prints "
                     "'timelapse: ready <folder>' last; a movie already made is reused.")
    t.add_argument("--seed", type=int, help=TIMELAPSE_SEED_HELP)
    t.add_argument("--frames", type=int, help="number of frames (default 120)")
    t.add_argument("--out", type=Path, metavar="DIR", help="folder of the movie (default: <work>/data/timelapse/s<seed>-<hash>)")
    t.add_argument("--dt-min", dest="dt_min", type=float, help="biology minutes between two frames (default 2.0); "
                                                               "the playback rate belongs to the harness")
    t.add_argument("--doubling-min", dest="doubling_min", type=float,
                   help="mean minutes a cell takes to double its length (default 60.0)")
    t.add_argument("--rate-cv", dest="rate_cv", type=float, help="cell-to-cell sd of the growth rate (default 0.15)")
    t.add_argument("--founders", type=int, help="cells in frame 0 (default 4)")
    t.add_argument("--pixel-nm", "--px-nm", dest="pixel_nm", type=float,
                   help="camera pixel size in nm, 65-160 (default: drawn from the seed like a training scene's)")
    t.add_argument("--pad-um", dest="pad_um", type=float,
                   help="cells whose centre is further outside the canvas than this are washed out (default 8.0)")
    t.add_argument("--relax-iters", dest="relax_iters", type=int, help="push-apart rounds per frame, at most (default 60)")
    t.add_argument("--focus-drift-um", dest="focus_drift_um", type=float,
                   help="the focus moves this far over the movie (default 0.0: none)")
    t.add_argument("--illum-drift-deg", dest="illum_drift_deg", type=float,
                   help="the illumination ramp turns this much over the movie (default 0.0: none)")
    t.add_argument("--flux", action="store_true", help="also write flux/NNNNN.f32, the expected electrons per pixel of every frame "
                   "before the camera's noise (the simulated microscope's sample; the movie gets its own folder and hash)")
    t.add_argument("--workers", type=int, help="render processes (default: the [synth] node_workers rule, at most 8)")


def main(argv):
    """Run one command; returns the exit code (1 after printing `segmodel <step>: <what> — <todo>`)."""
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, "reconfigure"):
            s.reconfigure(encoding="utf-8")
    a = _parser().parse_args(argv)
    try:
        if a.cmd == "test":
            return _test()
        if a.cmd == "fixtures":
            return _fixtures(a)
        ctx = context(a)
        if a.cmd == "timelapse":
            from .synth.timelapse import cmd_timelapse
            cmd_timelapse(ctx)
            return 0
        if a.cmd == "report" and a.compare:
            from .report.html import compare
            compare(ctx.work, a.compare)
            return 0
        if a.cmd == "all":
            run_all(ctx)
        else:
            run_step(ctx, a.cmd)
    except SegmodelError as e:
        print(e, file=sys.stderr)
        return 1
    except (config.ConfigError, paths.PathRuleError) as e:
        print(f"segmodel {a.cmd}: {e}", file=sys.stderr)
        return 1
    return 0


def split_all(argv):
    """`all` started outside the training venv (ruling F-5): (argv that runs its setup part in this interpreter,
    argv that runs the rest inside the venv); either may be None."""
    a = _parser().parse_args(argv)
    try:
        lo, hi = _range(a)
    except SegmodelError:
        return argv, None  # main() reports it, here
    if lo > 0:
        return None, argv
    return [*argv, "--to", "setup"], ([*argv, "--from", "download"] if hi > 0 else None)


def _config_file(name):
    """--config FILE: relative to the current folder, else to the kit (config/smoke.toml)."""
    p = Path(name)
    for c in (p, KIT / p):
        if c.is_file():
            return c
    raise config.ConfigError(f"config file {name} not found in the current folder or in {KIT}", "check the path")


def context(a):
    files = [_config_file(f) for f in a.config]
    cfg = config.load(files, a.set)
    wd = cfg["run"]["work_dir"]  # relative to the repo; --work-dir is relative to the current folder
    work = paths.Work(Path(a.work_dir) if a.work_dir else REPO / wd if wd else REPO / "temp" / "segmodel")
    run_dir = None
    if a.run:
        run_dir = work.run(paths.safe_component(a.run))  # one name: --run ../x is refused
        cfg = _run_config(a, run_dir, files)
    elif a.cmd in RUN_STEPS and not (a.cmd == "report" and getattr(a, "compare", None)):
        raise SegmodelError(a.cmd, "no run given", "pass --run <id> (see temp/segmodel/runs/).")
    return Ctx(cfg, a, work, a.run, run_dir, REPO, KIT)


def _run_config(a, run_dir, files):
    """The run's stored configuration (ruling F-1). An overlay or --set may change it only where no finished step
    of the run read it (train --resume may change [train] steps); an accepted change is stored."""
    stored = run_dir / "config.toml"
    if not stored.is_file():
        raise SegmodelError(a.cmd, f"there is no run {a.run} in {run_dir.parent}",
                            "pass an id listed there, or omit --run so that all starts a new run")
    cfg = config.load([stored])
    if not files and not a.set:
        return cfg
    new = config.load([stored, *files], a.set)
    changed = [(s, k) for s in config.SCHEMA for k in config.SCHEMA[s] if new[s][k] != cfg[s][k]]
    if not changed:
        return cfg
    read = _finished_reads(run_dir)
    resume = a.cmd == "train" and getattr(a, "resume", False)
    for s, k in changed:
        step = read.get(f"{s}.{k}") or read.get(s)
        if step and (s, k) not in config.HASH_EXCLUDED and not (resume and (s, k) == ("train", "steps")):
            raise SegmodelError(a.cmd, f"[{s}] {k} differs from run {a.run}'s stored configuration, and its "
                                f"finished step {step} read it", "start a new run (omit --run), or drop that "
                                "--config/--set (only train --resume may change [train] steps)")
    paths.atomic_write(stored, config.dumps(new))
    log.info(a.cmd, f"run {a.run}: stored configuration updated ({', '.join(f'[{s}] {k}' for s, k in changed)})")
    return new


def _finished_reads(run_dir):
    """Every read (section or section.key) of the run's finished steps, directly or through the steps they
    consumed, mapped to the finished step."""
    read = {}

    def walk(step, owner):
        _, reads, consumes = COMMANDS[step]
        for r in reads:
            read.setdefault(r, owner)
        for c in consumes:
            walk(c, owner)

    for s in RUN_STEPS:
        if "config_sha256" in (_read_json(run_dir / "steps" / f"{s}.json") or {}):
            walk(s, s)
    return read


# --- step markers (spec §13.1 "Up-to-date checks"; ruling 14) ---------------------------------------------------

def sha256_file(p):
    """sha256 of a file; None if there is none."""
    try:
        return hashlib.sha256(Path(p).read_bytes()).hexdigest() if p else None
    except FileNotFoundError:
        return None


def _text_sha256(p):
    """sha256 of a kit text file with CRLF read as LF, so a CRLF and an LF checkout hash alike; None if absent."""
    try:
        return hashlib.sha256(Path(p).read_bytes().replace(b"\r\n", b"\n")).hexdigest()
    except FileNotFoundError:
        return None


def _read_json(p):
    try:
        return json.loads(Path(p).read_text(encoding="utf-8")) if p else None
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def reads_sha256(ctx, step):
    """Hash of what `step` reads. Data are never hashed for this, only configuration, kit files and hooks."""
    reads = COMMANDS[step][1]
    parts = [config.sections_sha256(ctx.cfg, [r for r in reads if ":" not in r])]
    for r in reads:
        kind, _, name = r.partition(":")
        if kind == "file":
            parts.append(f"{r} {_text_sha256(ctx.kit / name)}")
        elif kind == "hook":
            parts.append(f"{r} {READ_HOOKS[name](ctx)}")
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()


def marker_path(ctx, step):
    """runs/<id>/steps/<step>.json for a run step (None without a run); <work>/steps/<step>-<reads hash>.json for a
    run-independent one, so an ablation arm and the default never overwrite each other's marker."""
    if step in RUN_STEPS:
        return ctx.run_dir / "steps" / f"{step}.json" if ctx.run_dir else None
    return ctx.work.steps / f"{step}-{reads_sha256(ctx, step)[:12]}.json"


def write_marker(ctx, step):
    m = {"config_sha256": reads_sha256(ctx, step),
         "consumed": {c: sha256_file(marker_path(ctx, c)) for c in COMMANDS[step][2]},
         "finished": datetime.datetime.now().astimezone().isoformat(),
         "write_id": uuid.uuid4().hex}  # a re-run within one clock tick still changes the marker's sha256
    return paths.atomic_write(marker_path(ctx, step), json.dumps(m, indent=1) + "\n")


def up_to_date(ctx, step):
    """The marker exists, what the step reads is unchanged and every consumed marker still has its recorded hash."""
    m = _read_json(marker_path(ctx, step))
    if not m or m.get("config_sha256") != reads_sha256(ctx, step):
        return False
    return all(m["consumed"].get(c, "absent") == sha256_file(marker_path(ctx, c)) for c in COMMANDS[step][2])


def skip_step(ctx, step, reason):
    """Log a skipped step and record why (ruling F-30); an earlier finished result is kept."""
    log.skip(step, reason)
    p = marker_path(ctx, step)
    if "config_sha256" not in (_read_json(p) or {}):
        paths.atomic_write(p, json.dumps({"skipped": reason}) + "\n")


def _target(step):
    target = COMMANDS[step][0]
    if callable(target):
        return target
    mod, _, fn = target.partition(":")
    todo = f"{target} is not available in this version of the kit"
    try:
        m = importlib.import_module(mod)
    except ModuleNotFoundError as e:
        if e.name and (mod + ".").startswith(e.name + "."):
            raise SegmodelError(step, "not built yet", todo) from None
        raise SegmodelError(step, f"cannot import {e.name}",
                            "run it through segmodel.py, which uses the training venv, or rerun setup") from None
    if not hasattr(m, fn):
        raise SegmodelError(step, "not built yet", todo)
    return getattr(m, fn)


def run_step(ctx, step):
    """Run a step and write its marker. The old marker is removed first, so a re-run that fails or is interrupted
    leaves the step (and everything consuming it) out of date. A target that returns False is a check-only call
    (synth --verify N): its old marker is put back and nothing downstream goes out of date. Targets return None."""
    fn = _target(step)
    p = marker_path(ctx, step)
    old = p.read_bytes() if p and p.is_file() else None
    if p:
        p.unlink(missing_ok=True)
    # An interrupted check-only call also loses the marker (the step then re-runs); a per-step "check only"
    # flag known before the call would avoid that, if it ever costs a real re-run.
    if fn(ctx) is False:
        if old is not None:
            paths.atomic_write(p, old)
        return
    write_marker(ctx, step)


# --- all -------------------------------------------------------------------------------------------------------

def _range(a):
    lo = STEPS.index(a.from_step) if a.from_step else 0
    hi = STEPS.index(a.to_step) if a.to_step else len(STEPS) - 1
    if lo > hi:
        raise SegmodelError("all", f"--from {a.from_step} comes after --to {a.to_step}", "swap them")
    return lo, hi


def step_args(a, step):
    """The options `step` gets inside all: its own defaults, the global options, and what spec §13.1 forwards
    (--accept-licences, --allow-missing, --offline and --ca-bundle to download only; --no-baseline to download and
    downstream, which then logs it as the reason the Omnipose comparison is skipped; --setup to baseline)."""
    fwd = []
    if step == "download":
        fwd += ["--accept-licences"] * a.accept_licences + ["--offline"] * a.offline + ["--no-baseline"] * a.no_baseline
        fwd += ["--ca-bundle", str(a.ca_bundle)] * (a.ca_bundle is not None)
        for name in a.allow_missing:
            fwd += ["--allow-missing", name]
    elif step == "downstream":
        fwd += ["--no-baseline"] * a.no_baseline
    elif step == "baseline":
        fwd.append("--setup")
    ns = _parser().parse_args([step, *fwd])
    for k in _GLOBAL:
        setattr(ns, k, getattr(a, k))
    return ns


def _new_run(ctx):
    rid = paths.run_id(ctx.cfg["run"]["name"], _now())
    run_dir = ctx.work.run(rid)
    if run_dir.exists():
        raise SegmodelError("all", f"run {rid} exists already",
                            "wait a minute, or name this run with --set run.name=<name>")
    paths.atomic_write(run_dir / "config.toml", config.dumps(ctx.cfg))
    log.info("all", f"new run {rid} (later commands on it take --run {rid})")
    return dataclasses.replace(ctx, run_id=rid, run_dir=run_dir)


def run_all(ctx):
    a = ctx.args
    lo, hi = _range(a)
    for s in STEPS[:lo]:
        # setup's product is the training venv this process runs in (the launcher re-executes only into an existing
        # one), not a file of the work dir, so --from download also starts in a fresh work dir (spec §14 smoke run).
        if s == "setup" or (s == "baseline" and a.no_baseline) or _read_json(marker_path(ctx, s)) is not None:
            continue
        if s in RUN_STEPS and ctx.run_dir is None:
            raise SegmodelError("all", f"--from {a.from_step} continues an existing run ({s} comes before it), and "
                                "no run was given",
                                f"pass --run <id> (see temp/segmodel/runs/), or start with --from {s}")
        again = f"--run {ctx.run_id} " if ctx.run_id and s in RUN_STEPS else ""  # else a NEW run would start
        raise SegmodelError("all", f"--from {a.from_step} needs {s} to have run for this configuration, and it "
                            "has not", f'run "segmodel.py all {again}--to {s}" first, or start with --from {s}')
    if ctx.run_dir is None and any(s in RUN_STEPS for s in STEPS[lo:hi + 1]):
        ctx = _new_run(ctx)
    for s in STEPS[lo:hi + 1]:
        sctx = dataclasses.replace(ctx, args=step_args(a, s))
        if s == "baseline" and a.no_baseline:
            skip_step(sctx, s, "--no-baseline")
        elif s not in a.force and up_to_date(sctx, s):
            log.info(s, "up to date")
        else:
            try:
                run_step(sctx, s)
            except (config.ConfigError, paths.PathRuleError) as e:  # §13.1: the message names the step
                raise SegmodelError(s, e.what, e.todo) from e


# --- fixtures and test (Phase 1 commands, unchanged) -----------------------------------------------------------

def _test():
    import unittest
    suite = unittest.defaultTestLoader.discover(str(KIT / "tests"), top_level_dir=str(KIT))
    return 0 if unittest.TextTestRunner(verbosity=1).run(suite).wasSuccessful() else 1


def _fixtures(a):
    if a.contract2:
        if not a.out or a.bench or a.trained:
            raise SegmodelError("fixtures", "--contract2 takes --out DIR only", "drop --bench and --trained.")
        from .export import c2fixtures
        paths = c2fixtures.make_c2_fixtures(a.out)
        for p in paths.values():
            print(f"{p}  {p.stat().st_size:,} bytes")
        print(f"total {sum(p.stat().st_size for p in paths.values()):,} bytes")
        return 0
    if not a.out and not a.bench:
        raise SegmodelError("fixtures", "give --out DIR and/or --bench", "see spec §14.")
    from .export import cases
    cases.make_fixtures(a.out, a.bench, REPO, trained=a.trained, work_dir=getattr(a, "work_dir", None))
    return 0

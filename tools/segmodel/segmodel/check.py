"""`check` (spec §13.15): the bridge contract test (§13.9.1) first, then the browser parity test on the run's exported
model and its parity cases, run from the repository root. runs/<id>/check.json holds the parity test's per-case
table plus the contract result under "contract" (a failed contract writes only itself, with no rows). [check]
headless (or --headless) runs the browser headless; [check] gpu "auto" lets the test add GPU rows when WebGPU
exists, "on" also requires one, "off" passes --no-gpu: the page never opens a WebGPU device (no adapter probe, Use
GPU unticked before Load model, so no GPU self-test) and only CPU rows run. Both keys are execution-only
(config.HASH_EXCLUDED)."""
import json
import math
import shutil
import subprocess

from . import bridge, paths, registry
from .log import SegmodelError

PARITY = ("tests", "cpu", "test-segmodel-parity.mjs")


def _contract(ctx, out):
    try:
        r = bridge.contract_check(ctx.work, registry.load(ctx.kit / "datasets.toml"))
    except bridge.BridgeError as e:
        raise SegmodelError("check", f"the bridge contract test could not run: {e}",
                            "run download (the pinned module), check Node, then rerun check") from None
    if r["failed"]:
        # check.json is strict JSON (the report refuses NaN): a non-finite measurement is written as null.
        table = {k: None if isinstance(v, float) and not math.isfinite(v) else v for k, v in r.items()}
        paths.atomic_write(out, json.dumps({"pass": False, "contract": table, "rows": []}, indent=2,
                                           allow_nan=False) + "\n")
        raise SegmodelError("check", f"the bridge contract failed: {', '.join(r['failed'])} "
                            f"({json.dumps({k: r[k] for k in r['failed']})})",
                            "the inSiliScope module, the camera chain or webSMLM.html changed: see spec §13.9.1")
    return r


def cmd_check(ctx):
    out = ctx.run_dir / "check.json"
    out.unlink(missing_ok=True)   # whatever stops this check, the report must not show an older table
    if not shutil.which("node"):
        raise SegmodelError("check", "needs Node.js 20+", "install it from nodejs.org, then rerun.")
    if not (ctx.repo / "tools" / "node_modules" / "playwright").is_dir():
        raise SegmodelError("check", "needs the test tools", 'run "npm --prefix tools install".')
    m = ctx.cfg["model"]
    model = ctx.run_dir / "export" / f"{m['id']}-{m['version']}.safetensors"
    cases = ctx.run_dir / "export" / "parity-cases.safetensors"
    for f in (model, cases):
        if not f.is_file():
            raise SegmodelError("check", f"{f.name} is missing in {f.parent}", "run export first")
    contract = _contract(ctx, out)
    argv = ["node", str(ctx.repo.joinpath(*PARITY)), "--model", str(model.resolve()), "--cases", str(cases.resolve()),
            "--json", str(out.resolve())]
    if ctx.cfg["check"]["headless"] or getattr(ctx.args, "headless", False):
        argv.append("--headless")
    if ctx.cfg["check"]["gpu"] == "off":
        argv.append("--no-gpu")
    code = subprocess.run(argv, cwd=ctx.repo).returncode   # its table goes straight to the console
    try:
        result = json.loads(out.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise SegmodelError("check", f"the parity test wrote no table (exit code {code})",
                            "see its output above") from None
    result["contract"] = contract
    paths.atomic_write(out, json.dumps(result, indent=2) + "\n")
    rows = result.get("rows", [])
    if code != 0:
        failed = sum(not r.get("pass") for r in rows)
        raise SegmodelError("check", f"{failed} of {len(rows)} parity rows failed (exit code {code})",
                            f"see the table above and {out}")
    if ctx.cfg["check"]["gpu"] == "on" and not any(r.get("path") == "gpu" for r in rows):
        raise SegmodelError("check", '[check] gpu = "on" and no GPU row ran (the browser has no WebGPU adapter)',
                            'run check where WebGPU works, or set [check] gpu = "auto"')

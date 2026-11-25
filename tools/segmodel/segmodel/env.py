"""Environments and `setup` (spec §13.3, §13.4): where the venvs live, discovery of Python 3.12 and of the PyTorch
build, creation and repair of the training venv, `env.json`. Standard library only: `setup` runs in the launching
interpreter before any venv exists, and the launcher imports `venv_dir` from here before it checks the Python version,
so the syntax stays Python 3.8 compatible (`tomllib` is imported where it is used)."""
from __future__ import annotations

import json
import os
import platform
import re
import shutil
import subprocess
import sys
from pathlib import Path

from . import log, paths
from .log import SegmodelError

MIN_FREE_GB = 20
NODE_MIN = 20
STEP = "setup"
BASELINE_HINT = 'run "python tools/segmodel/segmodel.py baseline --setup" (or all)'


# --- the machine: one seam per call that touches it, so the tests can replace each -------------------------------

def _run(argv, **kw):
    return subprocess.run(argv, **kw)


def _which(name):
    return shutil.which(name)


def _current():
    return sys.version_info[:2], sys.executable


def _free_gb(path):
    p = Path(path)
    while not p.exists() and p != p.parent:
        p = p.parent
    return shutil.disk_usage(p).free / 2**30


def _long_paths_enabled():
    """HKLM\\...\\FileSystem LongPathsEnabled on Windows (an absent value means off); None elsewhere or unreadable."""
    if os.name != "nt":
        return None
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\FileSystem") as k:
            return bool(winreg.QueryValueEx(k, "LongPathsEnabled")[0])
    except FileNotFoundError:
        return False
    except OSError:
        return None


def _capture(argv, timeout=120):
    """Run argv and return the finished process with text output; OSError and SubprocessError pass through."""
    return _run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)


# --- where the venvs are ----------------------------------------------------------------------------------------

def venv_dir(baseline=False):
    """The training venv (WEBSMLM_SEGMODEL_VENV, set by the launcher's --venv) or the baseline one
    (WEBSMLM_SEGMODEL_BASELINE_VENV); default under %LOCALAPPDATA% or ~/.local/share."""
    var = "WEBSMLM_SEGMODEL_BASELINE_VENV" if baseline else "WEBSMLM_SEGMODEL_VENV"
    if os.environ.get(var):
        return Path(os.environ[var])
    home = (Path(os.environ["LOCALAPPDATA"]) if os.name == "nt" else Path.home() / ".local" / "share")
    return home / "webSMLM" / "segmodel" / ("venv-baseline" if baseline else "venv-train")


def venv_python(venv):
    return Path(venv) / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def venv_state(ctx):
    """cli.READ_HOOKS["venv"]: setup's marker follows the venv's place and whether its interpreter exists, so a
    deleted venv makes the step out of date. Not memoised: the answer changes while setup itself runs."""
    v = venv_dir()
    return f"{v} {'present' if venv_python(v).is_file() else 'missing'}"


# --- nvidia-smi and the PyTorch build ---------------------------------------------------------------------------

GPU_QUERY = "--query-gpu=name,driver_version,memory.total,memory.free"


def _mib(s):
    m = re.match(r"\d+", s)
    return int(m.group(0)) if m else None


def parse_nvidia_smi(plain, query):
    """The CUDA version of plain `nvidia-smi` output and the first GPU of its --query-gpu CSV (`name, driver, total,
    free`, values with units). Anything missing is None."""
    m = re.search(r"CUDA Version:\s*(\d+)\.(\d+)", plain or "")
    out = {"cuda": (int(m.group(1)), int(m.group(2))) if m else None, "name": None, "driver": None, "total_mib": None,
           "free_mib": None}
    line = next((ln for ln in (query or "").splitlines() if ln.strip()), "")
    parts = [p.strip() for p in line.split(",")]
    if len(parts) >= 4:
        out.update(name=", ".join(parts[:-3]), driver=parts[-3], total_mib=_mib(parts[-2]), free_mib=_mib(parts[-1]))
    return out


def query_gpu(run=None, which=None):
    """parse_nvidia_smi of the real tool; all None without nvidia-smi or when it fails."""
    run, which = run or _run, which or _which
    exe = which("nvidia-smi")
    if not exe:
        return parse_nvidia_smi(None, None)
    texts = []
    for extra in ([], [GPU_QUERY, "--format=csv,noheader"]):
        try:
            r = run([exe, *extra], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
            texts.append(r.stdout if r.returncode == 0 else "")
        except (OSError, subprocess.SubprocessError):
            texts.append("")
    return parse_nvidia_smi(*texts)


def load_torch_table(kit):
    """requirements/torch.toml: {"torch", "torchvision", "tags": {tag: index url}}."""
    import tomllib
    d = tomllib.loads((Path(kit) / "requirements" / "torch.toml").read_text(encoding="utf-8"))
    return {"torch": d["torch"], "torchvision": d["torchvision"], "tags": dict(d["index"])}


def _tag_cuda(tag):
    """`cu132` -> (13, 2); None for cpu."""
    m = re.fullmatch(r"cu(\d+)(\d)", tag)
    return (int(m.group(1)), int(m.group(2))) if m else None


def _cuda_text(tag):
    v = _tag_cuda(tag)
    return f"{v[0]}.{v[1]}" if v else None


def pick_torch(cuda, tags):
    """(tag, reason): the highest CUDA build whose CUDA version is at most the driver's (cuda: (major, minor) or
    None), else cpu. `tags` are the keys of torch.toml's [index]."""
    builds = sorted((_tag_cuda(t), t) for t in tags if _tag_cuda(t))
    if cuda is None:
        return "cpu", "no NVIDIA driver found (nvidia-smi is missing or reports no CUDA version)"
    have = f"{cuda[0]}.{cuda[1]}"
    fits = [t for v, t in builds if v <= tuple(cuda)]
    if not fits:
        return "cpu", f"nvidia-smi reports CUDA {have}, older than the oldest CUDA build ({builds[0][1]})"
    return fits[-1], f"nvidia-smi reports CUDA {have}; {fits[-1]} is the highest build not above it"


def select_torch(ctx, table):
    """(tag, gpu): --torch TAG, else pick_torch of what nvidia-smi says; logged."""
    gpu = query_gpu()
    want = getattr(ctx.args, "torch", None)
    tags = table["tags"]
    if want:
        if want not in tags:
            raise SegmodelError(STEP, f"--torch {want} is not a known build",
                                f"use one of {', '.join(tags)} (the table is requirements/torch.toml)")
        tag, why = want, "chosen with --torch"
    else:
        tag, why = pick_torch(gpu["cuda"], tags)
    log.info(STEP, f"PyTorch build {tag} — {why}")
    return tag, gpu


# --- Python 3.12 ------------------------------------------------------------------------------------------------

_PROBE = "import sys; print(sys.version_info[0], sys.version_info[1], sys.executable)"


def _py312(run, argv):
    """sys.executable of the Python 3.12 that `argv` starts; None if it does not start or is another version."""
    try:
        r = run([*argv, "-c", _PROBE], capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.SubprocessError):
        return None
    parts = r.stdout.split(None, 2) if r.returncode == 0 else []
    return Path(parts[2].strip()) if len(parts) == 3 and parts[:2] == ["3", "12"] else None


def find_python312(run=None, which=None, current=None):
    """The interpreter that creates the venvs, in the order of spec §13.4: the current one if it is 3.12, `py -3.12`,
    `python3.12`, `uv python find 3.12`. Every launcher is started by the path `which` resolves (on Windows a bare
    "python3.12" cannot be started: PATHEXT does not apply to a name with a dot) and must report 3.12 itself."""
    run, which = run or _run, which or _which
    version, exe = current or _current()
    if tuple(version[:2]) == (3, 12):
        return Path(exe)
    py, p312, uv = which("py"), which("python3.12"), which("uv")
    for argv in ([py, "-3.12"] if py else None, [p312] if p312 else None):
        found = _py312(run, argv) if argv else None
        if found:
            return found
    if uv:
        try:
            r = run([uv, "python", "find", "3.12"], capture_output=True, text=True, timeout=60)
            line = r.stdout.strip().splitlines()[0].strip() if r.returncode == 0 and r.stdout.strip() else ""
        except (OSError, subprocess.SubprocessError):
            line = ""
        found = _py312(run, [line]) if line else None
        if found:
            return found
    raise SegmodelError(STEP, "Python 3.12 not found", 'install it from python.org (Windows: tick "py launcher") or '
                        'run "uv python install 3.12", then rerun.')


# --- requirement files ------------------------------------------------------------------------------------------

# Never in a requirement file (torch comes from the PyTorch index, in one pip call of its own): exact names only,
# so torch-optimizer, torchvf and the like stay.
_NOT_PINNED = {"torch", "torchvision", "torchaudio", "triton"}


def norm_name(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def filter_freeze(lines):
    """`pip freeze` lines without blanks, comments, torch, torchvision, torchaudio, triton and nvidia-*."""
    out = []
    for ln in (x.strip() for x in lines):
        if not ln or ln.startswith("#"):
            continue
        name = norm_name(re.split(r"[=<>!~@ \[;]", ln, 1)[0])
        if name not in _NOT_PINNED and not name.startswith("nvidia-"):
            out.append(ln)
    return out


def _canon(line):
    name, sep, ver = line.partition("==")
    return f"{norm_name(name)}=={ver}" if sep else line


def read_requirements(kit, name):
    p = Path(kit) / "requirements" / name
    return [ln.strip() for ln in p.read_text(encoding="utf-8").splitlines() if ln.strip() and not ln.startswith("#")]


# --- one venv: inspect, create, repair --------------------------------------------------------------------------

_INSPECT = """import json, sys
try:
    import torch
    t = [torch.__version__, torch.version.cuda]
except ImportError:
    t = [None, None]
try:
    import torchvision
    v = torchvision.__version__
except ImportError:
    v = None
print(json.dumps({"python": list(sys.version_info[:3]), "torch": t[0], "cuda": t[1], "torchvision": v}))
"""

_GPU = """import json
import torch
r = {"available": bool(torch.cuda.is_available())}
if r["available"]:
    try:
        x = torch.randn(1, 1, 64, 64, device="cuda")
        w = torch.randn(1, 1, 3, 3, device="cuda")
        torch.nn.functional.conv2d(x, w, padding=1).sum().item()
        r["device"] = torch.cuda.get_device_name(0)
    except Exception as e:
        r["available"], r["error"] = False, str(e)
print(json.dumps(r))
"""


def _probe(py, script):
    """Run `script` in the venv's interpreter (isolated mode); its last output line is JSON."""
    try:
        r = _capture([str(py), "-I", "-c", script], timeout=900)
    except (OSError, subprocess.SubprocessError) as e:
        raise SegmodelError(STEP, f"cannot run {py} ({e})", "rerun with --recreate to rebuild the venv") from None
    if r.returncode:
        tail = (r.stderr.strip().splitlines() or ["no message"])[-1]
        raise SegmodelError(STEP, f"cannot run {py} ({tail})", "rerun with --recreate to rebuild the venv")
    return json.loads(r.stdout.strip().splitlines()[-1])


def inspect_venv(venv):
    """What the venv holds: python, torch, cuda, torchvision and `freeze` (filtered); None without an interpreter."""
    py = venv_python(venv)
    if not py.is_file():
        return None
    info = _probe(py, _INSPECT)
    try:
        r = _capture([str(py), "-m", "pip", "freeze"])
    except (OSError, subprocess.SubprocessError) as e:
        raise SegmodelError(STEP, f"pip freeze failed in {venv} ({e})", "rerun with --recreate") from None
    if r.returncode:
        raise SegmodelError(STEP, f"pip freeze failed in {venv}", "rerun with --recreate to rebuild the venv")
    info["freeze"] = filter_freeze(r.stdout.splitlines())
    return info


def _release(version):
    """`2.15.0+cu132` -> `2.15.0`."""
    return version.split("+")[0] if version else None


def _few(items):
    return ", ".join(sorted(items)[:5]) + (", ..." if len(items) > 5 else "")


def _problems(info, tag, table, req, vision):
    """What differs from the wanted venv: {"python", "torch", "reqs"}, each None or a sentence."""
    out = {"python": None, "torch": None, "reqs": None}
    if tuple(info["python"][:2]) != (3, 12):
        out["python"] = "Python " + ".".join(str(x) for x in info["python"])
    if info["torch"] is None:
        out["torch"] = "torch is not installed"
    elif _release(info["torch"]) != table["torch"] or info["cuda"] != _cuda_text(tag):
        out["torch"] = f"torch {info['torch']} (CUDA {info['cuda'] or 'none'}) is not the {tag} build"
    elif vision and _release(info["torchvision"]) != table["torchvision"]:
        out["torch"] = f"torchvision {info['torchvision']} is not {table['torchvision']}"
    have, want = {_canon(x) for x in info["freeze"]}, {_canon(x) for x in req}
    if have != want:
        out["reqs"] = "packages differ from the requirement file (" + "; ".join(
            f"{k}: {_few(v)}" for k, v in (("missing", want - have), ("extra", have - want)) if v) + ")"
    return out


def _pip_install(py, what, args):
    """pip install in the venv, showing pip's own output; a failure names `what`."""
    try:
        r = _run([str(py), "-m", "pip", "install", "--disable-pip-version-check", *args])
    except OSError as e:
        raise SegmodelError(STEP, f"cannot start pip ({e})", "rerun with --recreate to rebuild the venv") from None
    if r.returncode:
        raise SegmodelError(STEP, f"pip failed (exit {r.returncode}) while installing {what}",
                            "check the network connection, then rerun setup (it continues where it stopped)")


def _create(venv):
    py312 = find_python312()
    cmd = [str(py312), "-m", "venv"]
    if venv.exists() and any(venv.iterdir()):
        if not (venv / "pyvenv.cfg").is_file():  # `--clear` empties the folder: only ever a venv
            raise SegmodelError(STEP, f"{venv} exists and is not a virtual environment",
                                "choose another folder with --venv, or move it away")
        cmd.append("--clear")
    log.info(STEP, f"creating {venv} with {py312}")
    try:
        r = _run([*cmd, str(venv)])
    except OSError as e:
        raise SegmodelError(STEP, f"cannot start {py312} ({e})", "check the Python 3.12 installation") from None
    if r.returncode or not venv_python(venv).is_file():
        raise SegmodelError(STEP, f"could not create the virtual environment at {venv}",
                            "see the message above; with --recreate, close whatever uses the folder")


def _build(label, venv, req_name, tag, table, vision, kit, recreate):
    """Create, verify or repair one venv; returns what inspect_venv finds at the end. Never touches a venv that is
    up to date (ruling 10): Python 3.12, torch (and torchvision) of the selected build, and `pip freeze` equal to the
    requirement file, torch, torchvision, nvidia-* and triton lines left out of both."""
    req = read_requirements(kit, req_name)
    if recreate or not venv_python(venv).is_file():
        _create(venv)
    info = inspect_venv(venv)
    bad = _problems(info, tag, table, req, vision)
    if bad["python"]:
        raise SegmodelError(STEP, f"{venv} holds {bad['python']}, not Python 3.12",
                            "rerun with --recreate (a Python 3.11 or newer outside this venv) to rebuild it")
    if not (bad["torch"] or bad["reqs"]):
        log.info(STEP, f"{label} up to date")
        return info
    for why in (bad["torch"], bad["reqs"]):
        if why:
            log.info(STEP, f"{label}: {why}")
    py, url = venv_python(venv), table["tags"][tag]
    if bad["torch"]:
        pins = [f"torch=={table['torch']}"] + ([f"torchvision=={table['torchvision']}"] if vision else [])
        _pip_install(py, f"{' '.join(pins)} from {url}",
                     (["--force-reinstall"] if info["torch"] else []) + [*pins, "--index-url", url])
        got = _problems(inspect_venv(venv), tag, table, req, vision)["torch"]
        if got:
            raise SegmodelError(STEP, f"pip installed a torch that is not the {tag} build ({got})",
                                f"check that {url} offers torch {table['torch']} for this Python and platform")
    if bad["reqs"]:
        _pip_install(py, req_name, ["-r", str(Path(kit) / "requirements" / req_name)])
    info = inspect_venv(venv)
    if _problems(info, tag, table, req, vision)["torch"]:
        raise SegmodelError(STEP, f"installing {req_name} replaced the {tag} build of torch",
                            "report the requirement that pulls torch.")
    return info


def _report_baseline(kit, tag, table):
    """Say how the baseline env stands; setup never creates or repairs it (`baseline --setup` and `all` do)."""
    venv = venv_dir(baseline=True)
    if not venv_python(venv).is_file():
        log.info(STEP, f"venv-baseline missing at {venv} — {BASELINE_HINT} creates it")
        return
    try:
        info = inspect_venv(venv)
    except SegmodelError as e:
        log.info(STEP, f"venv-baseline cannot be inspected ({e.what}) — {BASELINE_HINT} rebuilds it")
        return
    bad = [m for m in _problems(info, tag, table, read_requirements(kit, "baseline.txt"), True).values() if m]
    if bad:
        log.info(STEP, f"venv-baseline differs: {'; '.join(bad)} — {BASELINE_HINT} repairs it")
    else:
        log.info(STEP, "venv-baseline up to date")


def ensure_baseline(ctx):
    """The baseline env's interpreter: the env is created or checked first. A failure is SegmodelError("baseline",
    "Omnipose skipped — <reason>", <todo>); the caller logs it and goes on without Omnipose."""
    try:
        table = load_torch_table(ctx.kit)
        tag, _ = select_torch(ctx, table)
        _build("venv-baseline", venv_dir(baseline=True), "baseline.txt", tag, table, True, ctx.kit, False)
    except SegmodelError as e:
        raise SegmodelError("baseline", f"Omnipose skipped — {e.what}", e.todo) from e
    return venv_python(venv_dir(baseline=True))


def check_gpu(py):
    """A 64x64 convolution on the CUDA device of the venv's torch; returns the device name."""
    r = _probe(py, _GPU)
    if not r.get("available"):
        why = r.get("error") or "torch.cuda.is_available() is False"
        raise SegmodelError(STEP, f"the CUDA build of torch cannot use the GPU ({why})",
                            "update the NVIDIA driver, or rerun with --torch cpu.")
    return r.get("device")


# --- work dir, Node, env.json -----------------------------------------------------------------------------------

def _in_onedrive(root):
    r = Path(root).resolve()
    for k in ("OneDrive", "OneDriveConsumer", "OneDriveCommercial"):
        v = os.environ.get(k)
        if v:
            try:
                r.relative_to(Path(v).resolve())
                return v
            except ValueError:
                pass
    return None


def check_work_dir(root):
    """Refuse with less than 20 GB free; warn about Windows long paths being off and about a OneDrive work dir."""
    free = _free_gb(root)
    if free < MIN_FREE_GB:
        raise SegmodelError(STEP, f"only {free:.1f} GB free at {root}",
                            f"setup, the data and a run need at least {MIN_FREE_GB} GB; free some space or pass "
                            "--work-dir on a bigger disk")
    if _long_paths_enabled() is False:
        log.warn(STEP, "LongPathsEnabled is 0 in the Windows registry, and pip's torch install writes long paths — "
                 "if it fails, set HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\\LongPathsEnabled to 1 and "
                 "restart")
    od = _in_onedrive(root)
    if od:
        log.warn(STEP, f"the work dir {root} lies in OneDrive ({od}), which syncs and locks files while a run writes "
                 "them — use --work-dir outside it")


def node_status(repo, run=None, which=None):
    """{"node": version or None, "node_ok": Node >= 20, "playwright": version or None, "browser": Playwright's own
    Chromium is installed} for tools/node_modules/playwright under `repo`."""
    run, which = run or _run, which or _which
    exe = which("node")
    out = {"node": None, "node_ok": False, "playwright": None, "browser": False}
    pw = Path(repo) / "tools" / "node_modules" / "playwright"
    try:
        out["playwright"] = json.loads((pw / "package.json").read_text(encoding="utf-8")).get("version")
    except (OSError, ValueError):
        pass
    if not exe:
        return out
    try:
        r = run([exe, "--version"], capture_output=True, text=True, timeout=60)
        m = re.match(r"v?(\d+)\.[\d.]+", r.stdout.strip()) if r.returncode == 0 else None
        if m:
            out["node"], out["node_ok"] = m.group(0).lstrip("v"), int(m.group(1)) >= NODE_MIN
        if out["playwright"]:
            js = ("const {chromium}=require(process.argv[1]);"
                  "console.log(require('fs').existsSync(chromium.executablePath())?'1':'0')")
            # require() takes an absolute path
            r = run([exe, "-e", js, str(pw.resolve())], capture_output=True, text=True, timeout=60)
            out["browser"] = r.returncode == 0 and r.stdout.strip() == "1"
    except (OSError, subprocess.SubprocessError):
        pass
    return out


def _report_node(node):
    if not node["node"]:
        log.warn(STEP, "Node.js was not found on the PATH — synth, baseline, train, tune, eval, downstream, export "
                 "and check need Node 20 or newer (nodejs.org)")
    elif not node["node_ok"]:
        log.warn(STEP, f"Node.js {node['node']} is older than {NODE_MIN} — the steps that use the bridge need "
                 f"Node {NODE_MIN} or newer (nodejs.org)")
    else:
        log.info(STEP, f"Node.js {node['node']}")
    if not node["playwright"] or not node["browser"]:
        log.warn(STEP, "Playwright " + ("is missing" if not node["playwright"] else "has no browser installed")
                 + ' — check needs the test tools: run "npm --prefix tools install"')
    else:
        log.info(STEP, f"Playwright {node['playwright']} with its browser")


def cmd_setup(ctx):
    """The training venv (created, checked or repaired), the GPU check, a report on the baseline env and Node, and
    <work>/env.json. Run from the launching interpreter; never repairs the baseline env."""
    a = ctx.args
    check_work_dir(ctx.work.root)
    table = load_torch_table(ctx.kit)
    tag, gpu = select_torch(ctx, table)
    if gpu["name"]:
        log.info(STEP, f"GPU {gpu['name']}, driver {gpu['driver']}, {gpu['total_mib']} MiB, {gpu['free_mib']} MiB free")
    venv = venv_dir()
    info = _build("venv-train", venv, "train.txt", tag, table, False, ctx.kit, getattr(a, "recreate", False))
    _report_baseline(ctx.kit, tag, table)
    cuda_ok = None
    if tag == "cpu":
        log.skip(STEP, "GPU check (the cpu build of torch was selected)")
    else:
        device = check_gpu(venv_python(venv))
        cuda_ok = True
        log.info(STEP, f"GPU check passed ({device}: a 64x64 convolution ran on it)")
    node = node_status(ctx.repo)
    _report_node(node)
    data = {"python": ".".join(str(x) for x in info["python"]), "venv": str(venv), "torch": info["torch"],
            "cuda": info["cuda"], "torch_tag": tag,
            "gpu": {"name": gpu["name"], "driver": gpu["driver"], "vram_total_mib": gpu["total_mib"],
                    "vram_free_mib": gpu["free_mib"], "cuda_ok": cuda_ok} if gpu["name"] else None,
            "node": node["node"], "playwright": node["playwright"], "playwright_browser": node["browser"],
            "os": platform.platform(), "cpu_count": os.cpu_count() or 1}
    text = json.dumps(data, indent=1) + "\n"
    log.info(STEP, f"wrote {paths.atomic_write(ctx.work.root / 'env.json', text)}")

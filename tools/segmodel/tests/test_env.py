"""Environments and `setup` (spec §13.3, §13.4; test plan §14 test_env.py). Everything runs against a fake machine
(nvidia-smi, the Python launchers, uv, pip, the venvs, Node): no subprocess starts, nothing is downloaded and no GPU
is touched."""
import argparse
import ast
import contextlib
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from segmodel import cli, config, env, paths
from segmodel.log import SegmodelError

KIT = Path(__file__).resolve().parents[1]
SMI = KIT / "tests" / "fixtures" / "nvidia-smi"
URL = {t: f"https://download.pytorch.org/whl/{t}" for t in ("cpu", "cu132", "cu134")}
CUDA = {"cpu": None, "cu132": "13.2", "cu134": "13.4"}


def plain(name):
    return (SMI / f"{name}.txt").read_text(encoding="utf-8")


def done(argv, rc=0, out="", err=""):
    return subprocess.CompletedProcess(argv, rc, out, err)


def requirement_lines(name):
    return [ln for ln in (KIT / "requirements" / name).read_text(encoding="utf-8").splitlines() if ln.strip()]


class World:
    """The fake machine behind env._run and env._which."""

    def __init__(self, tmp):
        self.smi = "cuda132"  # nvidia-smi fixture name; None = no nvidia-smi on the PATH
        self.py312 = str(tmp / "py312" / "python")  # what the launchers find; None = no Python 3.12
        self.node = "v24.21.0"
        self.free_gb = 500.0
        self.gpu_error = None
        self.pip_fail = None
        self.replace_torch = False  # a requirement file that pulls the CPU build of torch
        self.drift = {}  # name -> version that `pip install --force-reinstall torch` leaves behind (dependencies)
        self.drop_pin = None  # a package that `pip install -r` fails to install
        self.garbage = None  # what the venv's inspection probe prints instead of JSON
        self.commands = []
        self.venvs = {}  # interpreter path -> {"python", "torch", "cuda", "tv", "freeze"}

    # --- what is on the PATH ---
    def which(self, name):
        found = {"nvidia-smi": "/fake/nvidia-smi" if self.smi else None, "node": "/fake/node" if self.node else None,
                 "python3.12": self.py312}
        return found.get(name)

    def make_venv(self, venv, req="train.txt", tag="cu132", python=(3, 12, 15), extra=(), torchvision=False):
        py = env.venv_python(Path(venv))
        py.parent.mkdir(parents=True, exist_ok=True)
        py.write_bytes(b"")
        (Path(venv) / "pyvenv.cfg").write_text("home = fake\n", encoding="utf-8")
        freeze = [f"torch==2.15.0+{tag}", "nvidia-cudnn-cu13==9.20.0", "triton==3.7.0", *requirement_lines(req), *extra]
        if torchvision:
            freeze.append(f"torchvision==0.29.2+{tag}")
        self.venvs[str(py)] = {"python": list(python), "torch": f"2.15.0+{tag}", "cuda": CUDA[tag],
                               "tv": f"0.29.2+{tag}" if torchvision else None, "freeze": freeze}
        return py

    # --- the runner ---
    def run(self, argv, **kw):
        a = [str(x) for x in argv]
        self.commands.append(a)
        exe = a[0]
        if exe == "/fake/nvidia-smi":
            return done(a, out=(plain(self.smi) if len(a) == 1 else (SMI / "query.csv").read_text(encoding="utf-8")))
        if exe == "/fake/node":
            return done(a, out=self.node + "\n" if a[1] == "--version" else "1\n")
        if self.py312 and exe == self.py312:
            if a[1:3] == ["-m", "venv"]:
                self._new_venv(a[-1])
                return done(a)
            return done(a, out=f"3 12 {self.py312}\n")
        if exe in self.venvs:
            return self._venv_command(exe, a)
        raise FileNotFoundError(exe)

    def _new_venv(self, venv):
        py = env.venv_python(Path(venv))
        py.parent.mkdir(parents=True, exist_ok=True)
        py.write_bytes(b"")
        (Path(venv) / "pyvenv.cfg").write_text("home = fake\n", encoding="utf-8")
        self.venvs[str(py)] = {"python": [3, 12, 15], "torch": None, "cuda": None, "tv": None, "freeze": []}

    def _venv_command(self, exe, a):
        st = self.venvs[exe]
        if a[1:3] == ["-I", "-c"]:
            if "cuda.is_available" in a[3]:
                if self.gpu_error:
                    return done(a, out=json.dumps({"available": False, "error": self.gpu_error}))
                return done(a, out=json.dumps({"available": True, "device": "NVIDIA RTX 4500 Ada Generation"}))
            if self.garbage is not None:
                return done(a, out=self.garbage)
            return done(a, out=json.dumps({"python": st["python"], "torch": st["torch"], "cuda": st["cuda"],
                                           "torchvision": st["tv"]}))
        if a[1:3] != ["-m", "pip"]:
            raise AssertionError(a)
        if a[3] == "freeze":
            return done(a, out="\n".join(st["freeze"]) + "\n")
        if self.pip_fail:
            return done(a, rc=1, err=self.pip_fail)
        if "-r" in a:
            lines = [ln for ln in Path(a[a.index("-r") + 1]).read_text(encoding="utf-8").splitlines() if ln.strip()]
            lines = [ln for ln in lines if ln.split("==")[0] != self.drop_pin]
            names = {env.norm_name(ln.split("==")[0]) for ln in lines}
            # pip replaces what the file names and leaves everything else (torch, nvidia-*, extra packages) alone
            st["freeze"] = [x for x in st["freeze"] if env.norm_name(x.split("==")[0]) not in names] + lines
            if self.replace_torch:
                st["torch"], st["cuda"] = "2.15.0+cpu", None
        else:
            tag = a[a.index("--index-url") + 1].rsplit("/", 1)[1]
            st["torch"], st["cuda"] = f"2.15.0+{tag}", CUDA[tag]
            st["freeze"] = [x for x in st["freeze"] if not x.startswith("torch==")] + [f"torch==2.15.0+{tag}"]
            if any(x.startswith("torchvision==") for x in a):
                st["tv"] = f"0.29.2+{tag}"
            if "--force-reinstall" in a:  # pip takes the whole dependency tree from the PyTorch index
                st["freeze"] = [f"{x.split('==')[0]}=={self.drift[x.split('==')[0]]}" if x.split("==")[0] in self.drift
                                else x for x in st["freeze"]]
        return done(a)

    def installs(self):
        """The arguments of every `pip install`, without the version-check flag."""
        return [[x for x in c[4:] if x != "--disable-pip-version-check"] for c in self.commands
                if c[1:3] == ["-m", "pip"] and c[3:4] == ["install"]]

    def creations(self):
        return [c for c in self.commands if c[1:3] == ["-m", "venv"]]


class EnvCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.world = World(self.tmp)
        self.train, self.base = self.tmp / "venv-train", self.tmp / "venv-baseline"
        self.repo = self.tmp / "repo"
        pw = self.repo / "tools" / "node_modules" / "playwright"
        pw.mkdir(parents=True)
        (pw / "package.json").write_text('{"name": "playwright", "version": "1.62.1"}', encoding="utf-8")
        environ = {k: v for k, v in os.environ.items() if not k.startswith("OneDrive")}
        environ.update(WEBSMLM_SEGMODEL_VENV=str(self.train), WEBSMLM_SEGMODEL_BASELINE_VENV=str(self.base))
        for p in (mock.patch.object(env, "_run", self.world.run), mock.patch.object(env, "_which", self.world.which),
                  mock.patch.object(env, "_current", lambda: ((3, 13), "/fake/py313")),
                  mock.patch.object(env, "_free_gb", lambda p: self.world.free_gb),
                  mock.patch.object(env, "_long_paths_enabled", lambda: True),
                  mock.patch.object(sys, "stdout", io.StringIO()),  # the log lines of the steps under test
                  mock.patch.dict(os.environ, environ, clear=True)):
            p.start()
            self.addCleanup(p.stop)

    def ctx(self, **args):
        ns = argparse.Namespace(**{"torch": None, "recreate": False, **args})
        return cli.Ctx(config.load([], []), ns, paths.Work(self.tmp / "work"), None, None, self.repo, KIT)

    def setup(self, **args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            env.cmd_setup(self.ctx(**args))
        return out.getvalue()

    def env_json(self):
        return json.loads((self.tmp / "work" / "env.json").read_text(encoding="utf-8"))

    def ready(self, tag="cu132"):
        """Both venvs exist and match their requirement files."""
        self.world.make_venv(self.train, tag=tag)
        self.world.make_venv(self.base, req="baseline.txt", tag=tag, torchvision=True)


class TestNvidiaSmi(unittest.TestCase):
    def test_the_four_outputs_select_cpu_cpu_cu132_cu134(self):
        table = env.load_torch_table(KIT)["tags"]
        got = {}
        for name in ("none", "cuda126", "cuda132", "cuda134"):
            got[name] = env.pick_torch(env.parse_nvidia_smi(plain(name), None)["cuda"], table)
        self.assertEqual({k: v[0] for k, v in got.items()},
                         {"none": "cpu", "cuda126": "cpu", "cuda132": "cu132", "cuda134": "cu134"})
        for name, text in (("none", "nvidia-smi"), ("cuda126", "12.6"), ("cuda132", "13.2"), ("cuda134", "13.4")):
            self.assertIn(text, got[name][1], name)

    def test_no_nvidia_smi_at_all_is_cpu_with_a_reason(self):
        tag, why = env.pick_torch(env.parse_nvidia_smi(None, None)["cuda"], env.load_torch_table(KIT)["tags"])
        self.assertEqual(tag, "cpu")
        self.assertIn("nvidia-smi", why)

    def test_a_newer_driver_still_gets_the_highest_listed_build(self):
        tags = {"cpu": "u", "cu132": "u", "cu134": "u"}
        self.assertEqual(env.pick_torch((13, 3), tags)[0], "cu132")
        self.assertEqual(env.pick_torch((14, 0), tags)[0], "cu134")
        self.assertEqual(env.pick_torch((13, 10), {"cpu": "u", "cu132": "u"})[0], "cu132")

    def test_a_table_without_a_cuda_build_is_an_error_not_an_index_error(self):
        with self.assertRaises(SegmodelError) as cm:
            env.pick_torch((13, 2), {"cpu": "u"})
        self.assertTrue(str(cm.exception).startswith("segmodel setup: no CUDA build is listed in "), cm.exception)
        self.assertIn("torch.toml", str(cm.exception))
        self.assertEqual(env.pick_torch(None, {"cpu": "u"})[0], "cpu")  # no driver needs no CUDA build

    def test_the_whole_table_is_accepted_as_well_as_its_tags(self):
        table = env.load_torch_table(KIT)
        self.assertEqual(env.pick_torch((13, 2), table), env.pick_torch((13, 2), table["tags"]))
        self.assertEqual(env.pick_torch((13, 2), table)[0], "cu132")

    def test_the_query_gives_name_driver_and_memory(self):
        q = (SMI / "query.csv").read_text(encoding="utf-8")
        smi = env.parse_nvidia_smi(plain("cuda132"), q)
        self.assertEqual((smi["cuda"], smi["name"], smi["driver"], smi["total_mib"], smi["free_mib"]),
                         ((13, 2), "NVIDIA RTX 4500 Ada Generation", "596.71", 24570, 1378))
        none = env.parse_nvidia_smi(plain("none"), "")
        self.assertEqual((none["cuda"], none["name"], none["total_mib"]), (None, None, None))


class TestPythonDiscovery(unittest.TestCase):
    def finder(self, answers, found=()):
        """A runner that answers by the first argument; which() finds only `found`."""
        calls = []

        def run(argv, **kw):
            calls.append([str(a) for a in argv])
            r = answers.get(str(argv[0]))
            if isinstance(r, Exception):
                raise r
            if r is None:
                raise FileNotFoundError(argv[0])
            return done(argv, *r)
        return run, (lambda n: found.get(n) if isinstance(found, dict) else None), calls

    def test_the_current_interpreter_if_it_is_3_12(self):
        def boom(*a, **k):
            raise AssertionError("nothing should run")
        self.assertEqual(env.find_python312(boom, boom, ((3, 12), "/opt/py312/python")), Path("/opt/py312/python"))

    def test_python312_found_with_which_is_run_by_its_resolved_path(self):
        # On Windows a bare "python3.12" cannot be started (PATHEXT does not apply to a name with a dot).
        shim = "C:/Users/me/.local/bin/python3.12.EXE"
        run, which, calls = self.finder({shim: (0, f"3 12 /real/python312\n", "")}, {"python3.12": shim})
        self.assertEqual(env.find_python312(run, which, ((3, 13), "/opt/py313/python")), Path("/real/python312"))
        self.assertTrue(all(c[0] == shim for c in calls), calls)

    def test_py_launcher_first_then_uv_when_the_others_fail(self):
        run, which, calls = self.finder(
            {"/bin/py": (103, "", "No suitable Python runtime found"),
             "/bin/uv": (0, "/uv/cpython-3.12/python\n", ""),
             "/uv/cpython-3.12/python": (0, "3 12 /uv/cpython-3.12/python\n", "")},
            {"py": "/bin/py", "uv": "/bin/uv"})
        self.assertEqual(env.find_python312(run, which, ((3, 13), "/x")), Path("/uv/cpython-3.12/python"))
        self.assertEqual(calls[0][:2], ["/bin/py", "-3.12"])
        self.assertEqual(calls[1][:4], ["/bin/uv", "python", "find", "--system"])  # never an active virtual env

    def test_py_launcher_wins_over_python312(self):
        run, which, _ = self.finder({"/bin/py": (0, "3 12 /from/py\n", "")},
                                    {"py": "/bin/py", "python3.12": "/bin/p"})
        self.assertEqual(env.find_python312(run, which, ((3, 11), "/x")), Path("/from/py"))

    def test_a_launcher_that_cannot_start_or_is_the_wrong_version_is_passed_over(self):
        run, which, _ = self.finder({"/bin/py": OSError("WinError 2"), "/bin/p": (0, "3 11 /old\n", ""),
                                     "/bin/uv": (0, "/uv/p\n", ""), "/uv/p": (0, "3 12 /uv/p\n", "")},
                                    {"py": "/bin/py", "python3.12": "/bin/p", "uv": "/bin/uv"})
        self.assertEqual(env.find_python312(run, which, ((3, 13), "/x")), Path("/uv/p"))

    def test_nothing_found_gives_the_message_of_the_spec(self):
        run, which, _ = self.finder({})
        with self.assertRaises(SegmodelError) as cm:
            env.find_python312(run, which, ((3, 13), "/x"))
        self.assertEqual(str(cm.exception),
                         'segmodel setup: Python 3.12 not found — install it from python.org (Windows: tick "py '
                         'launcher") or run "uv python install 3.12", then rerun.')


class TestRequirementFiles(unittest.TestCase):
    def test_no_torch_torchvision_nvidia_or_triton_line_and_every_line_is_pinned(self):
        for name in ("train.txt", "baseline.txt"):
            lines = requirement_lines(name)
            self.assertTrue(lines, name)
            for ln in lines:
                self.assertRegex(ln, r"^[A-Za-z0-9][A-Za-z0-9._-]*==[0-9][^\s=]*$", f"{name}: {ln}")
                pkg = env.norm_name(ln.split("==")[0])
                self.assertNotIn(pkg, ("torch", "torchvision", "torchaudio", "triton"), f"{name}: {ln}")
                self.assertFalse(pkg.startswith("nvidia-"), f"{name}: {ln}")

    def test_the_pins_of_the_spec_are_there(self):
        train = set(requirement_lines("train.txt"))
        self.assertLessEqual({"numpy==2.5.4", "scipy==1.18.1", "scikit-image==0.26.0", "tifffile==2026.10.15",
                              "safetensors==0.8.0"}, train)
        base = set(requirement_lines("baseline.txt"))
        self.assertLessEqual({"omnipose==1.1.4", "numpy==1.26.4", "tifffile==2023.2.28", "ncolor==1.5.3"}, base)

    def test_the_filter_drops_exact_names_only(self):
        freeze = ["numpy==2.5.4", "torch==2.15.0+cu132", "torchvision==0.29.2+cu132", "torchaudio==2.15.0",
                  "nvidia-cudnn-cu13==9.2", "nvidia_cublas_cu13==13.0", "triton==3.7.0", "torch-optimizer==0.3.0",
                  "torchvf==0.1.4", "pytorch-ranger==0.1.1", "triton-windows==3.7.0.post1", ""]
        self.assertEqual(env.filter_freeze(freeze), ["numpy==2.5.4", "torch-optimizer==0.3.0", "torchvf==0.1.4",
                                                     "pytorch-ranger==0.1.1", "triton-windows==3.7.0.post1"])
        self.assertIn("torch-optimizer==0.3.0", requirement_lines("baseline.txt"))
        self.assertIn("torchvf==0.1.4", requirement_lines("baseline.txt"))

    def test_torch_toml_lists_the_builds(self):
        t = env.load_torch_table(KIT)
        self.assertEqual((t["torch"], t["torchvision"]), ("2.15.0", "0.29.2"))
        self.assertEqual(t["tags"], URL)


class TestGuards(unittest.TestCase):
    # The launcher imports segmodel/__init__.py and env.py before its Python-version gate, and env.py imports log.py
    # and paths.py: all of them stay standard library only and parse as Python 3.8.
    PRE_GATE = ("__init__.py", "env.py", "log.py", "paths.py")

    def imports(self, name, seen=None):
        """(top-level modules imported, files visited) of segmodel/<name>, following `from . import x`."""
        seen = set() if seen is None else seen
        seen.add(name)
        tree = ast.parse((KIT / "segmodel" / name).read_text(encoding="utf-8"))
        names = set()
        for n in ast.walk(tree):
            if isinstance(n, ast.Import):
                names |= {a.name.split(".")[0] for a in n.names}
            elif isinstance(n, ast.ImportFrom) and n.level == 0:
                names.add(n.module.split(".")[0])
            elif isinstance(n, ast.ImportFrom) and n.level == 1:
                for local in [n.module] if n.module else [a.name for a in n.names]:
                    if f"{local}.py" not in seen:
                        names |= self.imports(f"{local}.py", seen)[0]
        return names, seen

    @unittest.skipIf(sys.version_info < (3, 10), "sys.stdlib_module_names")
    def test_what_the_launcher_imports_first_is_standard_library_only(self):
        names, seen = self.imports("env.py")
        self.assertLessEqual({"env.py", "log.py", "paths.py"}, seen)  # the relative imports were followed
        self.assertTrue(names)
        self.assertEqual(sorted(names - set(sys.stdlib_module_names)), [])

    def test_what_the_launcher_imports_first_parses_as_python_3_8(self):
        for name in self.PRE_GATE:
            ast.parse((KIT / "segmodel" / name).read_text(encoding="utf-8"), feature_version=(3, 8))

    def test_omnipose_is_not_in_the_training_env(self):
        self.assertIsNone(importlib.util.find_spec("cellpose_omni"))


class TestSetup(EnvCase):
    def test_up_to_date_venvs_are_kept_and_the_gpu_is_checked(self):
        self.ready()
        out = self.setup()
        self.assertIn("setup: venv-train up to date", out)
        self.assertIn("setup: venv-baseline up to date", out)
        self.assertIn("setup: GPU check passed", out)
        self.assertEqual(self.world.installs(), [])
        self.assertEqual(self.world.creations(), [])

    def test_env_json_describes_the_machine(self):
        self.ready()
        self.setup()
        j = self.env_json()
        self.assertEqual((j["python"], j["torch"], j["cuda"], j["torch_tag"]),
                         ("3.12.15", "2.15.0+cu132", "13.2", "cu132"))
        self.assertEqual(j["gpu"], {"name": "NVIDIA RTX 4500 Ada Generation", "driver": "596.71",
                                    "vram_total_mib": 24570, "vram_free_mib": 1378, "cuda_ok": True})
        self.assertEqual((j["node"], j["playwright"], j["playwright_browser"]), ("24.21.0", "1.62.1", True))
        self.assertEqual(j["venv"], str(self.train))
        self.assertIn("os", j)
        self.assertGreaterEqual(j["cpu_count"], 1)

    def test_a_missing_venv_is_created_then_torch_then_the_requirements_and_a_second_run_changes_nothing(self):
        self.world.make_venv(self.base, req="baseline.txt", torchvision=True)
        out = self.setup()
        self.assertEqual(self.world.creations(), [[self.world.py312, "-m", "venv", str(self.train)]])
        self.assertEqual(self.world.installs(), [["torch==2.15.0", "--index-url", URL["cu132"]],
                                                 ["-r", str(KIT / "requirements" / "train.txt")]])
        self.assertIn("setup: PyTorch build cu132", out)
        self.assertNotIn("venv-train up to date", out)
        before, ran = json.dumps(self.world.venvs, sort_keys=True), len(self.world.commands)
        out = self.setup()
        self.assertIn("setup: venv-train up to date", out)
        self.assertEqual(json.dumps(self.world.venvs, sort_keys=True), before)
        self.assertFalse([c for c in self.world.commands[ran:] if c[1:2] == ["-m"] and c[2] != "pip"
                          or c[3:4] == ["install"]])
        self.assertEqual(len(self.world.creations()), 1)

    def test_setup_reports_the_baseline_env_but_never_creates_or_repairs_it(self):
        self.world.make_venv(self.train)
        out = self.setup()
        self.assertIn("setup: venv-baseline missing", out)
        self.assertIn("baseline --setup", out)
        self.assertFalse(self.base.exists())
        self.world.make_venv(self.base, req="baseline.txt", torchvision=True, extra=["stray==1.0"])
        out = self.setup()
        self.assertIn("venv-baseline differs", out)
        self.assertEqual(self.world.installs(), [])

    def test_another_torch_build_is_replaced(self):
        self.world.make_venv(self.train, tag="cpu")
        self.world.make_venv(self.base, req="baseline.txt", torchvision=True)
        self.setup()
        self.assertEqual(self.world.installs(), [["--force-reinstall", "torch==2.15.0", "--index-url", URL["cu132"]]])
        self.assertEqual(self.world.venvs[str(env.venv_python(self.train))]["cuda"], "13.2")

    def test_a_changed_requirement_file_is_installed_without_touching_torch(self):
        self.world.make_venv(self.train, extra=["leftover==9.9"])
        self.world.venvs[str(env.venv_python(self.train))]["freeze"].remove("numpy==2.5.4")
        self.world.make_venv(self.base, req="baseline.txt", torchvision=True)
        out = self.setup()
        self.assertEqual(self.world.installs(), [["-r", str(KIT / "requirements" / "train.txt")]])
        self.assertIn("numpy==2.5.4", out)
        # pip cannot remove a package: the leftover is named once, with the way out, instead of silently each time
        self.assertIn("warning", out)
        self.assertIn("leftover==9.9", out)
        self.assertIn("--recreate", out)

    def test_a_torch_switch_that_changes_other_pins_is_followed_by_the_requirement_file(self):
        self.world.make_venv(self.train)
        self.world.make_venv(self.base, req="baseline.txt", tag="cpu", torchvision=True)
        self.world.drift = {"filelock": "4.3.0"}  # --force-reinstall takes the dependencies from the PyTorch index
        out = self.setup(torch="cpu")
        self.assertEqual(self.world.installs(), [["--force-reinstall", "torch==2.15.0", "--index-url", URL["cpu"]],
                                                 ["-r", str(KIT / "requirements" / "train.txt")]])
        freeze = self.world.venvs[str(env.venv_python(self.train))]["freeze"]
        self.assertEqual(sorted(env.filter_freeze(freeze)), sorted(requirement_lines("train.txt")))
        self.assertIn("filelock==4.2.4", out)  # the log says what the torch install changed

    def test_a_pin_that_pip_leaves_out_is_an_error_naming_it(self):
        self.world.make_venv(self.train)
        self.world.venvs[str(env.venv_python(self.train))]["freeze"].remove("numpy==2.5.4")
        self.world.make_venv(self.base, req="baseline.txt", torchvision=True)
        self.world.drop_pin = "numpy"
        with self.assertRaises(SegmodelError) as cm:
            self.setup()
        self.assertTrue(str(cm.exception).startswith("segmodel setup: "), cm.exception)
        self.assertIn("numpy==2.5.4", str(cm.exception))
        self.assertIn("train.txt", str(cm.exception))

    def test_unusable_output_of_a_venv_is_a_message_not_a_traceback(self):
        self.ready()
        for junk in ("", "no json here\n", "[1, 2]\n", '{"python": [3, 12, 15]}\n'):
            self.world.garbage = junk
            with self.assertRaises(SegmodelError) as cm:
                self.setup()
            self.assertTrue(str(cm.exception).startswith("segmodel setup: "), (junk, cm.exception))
            self.assertIn("--recreate", str(cm.exception))

    def test_a_venv_path_that_is_a_file_is_a_message_not_a_traceback(self):
        afile = self.tmp / "afile"
        afile.write_bytes(b"x")
        with mock.patch.dict(os.environ, {"WEBSMLM_SEGMODEL_VENV": str(afile)}):
            with self.assertRaises(SegmodelError) as cm:
                self.setup()
        self.assertTrue(str(cm.exception).startswith("segmodel setup: "), cm.exception)
        self.assertEqual(self.world.creations(), [])

    def test_a_python_that_lives_in_the_venv_is_not_used_to_rebuild_it(self):
        self.ready()
        self.world.py312 = str(self.train / "sub" / "python")  # e.g. an active virtual environment
        with self.assertRaises(SegmodelError) as cm:
            self.setup(recreate=True)
        self.assertIn("inside", str(cm.exception))
        self.assertEqual(self.world.creations(), [])

    def test_a_venv_of_another_python_asks_for_recreate(self):
        self.world.make_venv(self.train, python=(3, 11, 9))
        with self.assertRaises(SegmodelError) as cm:
            self.setup()
        self.assertTrue(str(cm.exception).startswith("segmodel setup: "), cm.exception)
        self.assertIn("3.11", str(cm.exception))
        self.assertIn("--recreate", str(cm.exception))

    def test_recreate_rebuilds_a_venv_and_leaves_a_folder_that_is_not_one_alone(self):
        self.ready()
        self.setup(recreate=False)
        self.world.commands.clear()
        self.setup(recreate=True)
        self.assertEqual(self.world.creations(), [[self.world.py312, "-m", "venv", "--clear", str(self.train)]])
        self.assertEqual(len(self.world.installs()), 2)
        folder = self.tmp / "not-a-venv"
        folder.mkdir()
        (folder / "thesis.docx").write_bytes(b"x")
        self.world.commands.clear()
        with mock.patch.dict(os.environ, {"WEBSMLM_SEGMODEL_VENV": str(folder)}):
            with self.assertRaises(SegmodelError) as cm:
                self.setup(recreate=True)
        self.assertIn("not a virtual environment", str(cm.exception))
        self.assertEqual(self.world.creations(), [])

    def test_a_requirement_that_replaces_torch_is_reported_with_the_spec_text(self):
        self.world.make_venv(self.base, req="baseline.txt", torchvision=True)
        self.world.replace_torch = True
        with self.assertRaises(SegmodelError) as cm:
            self.setup()
        self.assertEqual(str(cm.exception), "segmodel setup: installing train.txt replaced the cu132 build of "
                                            "torch — report the requirement that pulls torch.")

    def test_a_cuda_build_that_cannot_use_the_gpu_says_so(self):
        self.ready()
        self.world.gpu_error = "CUDA error: no kernel image"
        with self.assertRaises(SegmodelError) as cm:
            self.setup()
        self.assertEqual(str(cm.exception), "segmodel setup: the CUDA build of torch cannot use the GPU (CUDA error: "
                                            "no kernel image) — update the NVIDIA driver, or rerun with --torch cpu.")
        gpu = self.env_json()["gpu"]  # written before the error, so the free-VRAM figure survives
        self.assertEqual((gpu["cuda_ok"], gpu["vram_free_mib"]), (False, 1378))

    def test_without_nvidia_smi_the_cpu_build_is_installed_and_no_gpu_is_checked(self):
        self.world.smi = None
        self.world.make_venv(self.base, req="baseline.txt", tag="cpu", torchvision=True)
        out = self.setup()
        self.assertEqual(self.world.installs()[0], ["torch==2.15.0", "--index-url", URL["cpu"]])
        self.assertIn("PyTorch build cpu", out)
        self.assertNotIn("GPU check passed", out)
        self.assertIn("skipped — GPU check", out)
        self.assertIsNone(self.env_json()["gpu"])

    def test_torch_option_overrides_and_an_unknown_build_is_refused(self):
        self.world.make_venv(self.base, req="baseline.txt", tag="cpu", torchvision=True)
        out = self.setup(torch="cpu")
        self.assertEqual(self.world.installs()[0], ["torch==2.15.0", "--index-url", URL["cpu"]])
        self.assertIn("setup: venv-baseline up to date", out)  # the baseline report follows this run's build
        with self.assertRaises(SegmodelError) as cm:
            self.setup(torch="cu999")
        self.assertIn("cu999", str(cm.exception))
        self.assertIn("cu132", str(cm.exception))

    def test_a_pip_failure_names_what_was_installed(self):
        self.world.pip_fail = "ERROR: could not connect"
        with self.assertRaises(SegmodelError) as cm:
            self.setup()
        self.assertTrue(str(cm.exception).startswith("segmodel setup: pip failed"), cm.exception)
        self.assertIn("torch==2.15.0", str(cm.exception))

    def test_less_than_20_gb_free_refuses_before_anything_runs(self):
        self.world.free_gb = 12.0
        with self.assertRaises(SegmodelError) as cm:
            self.setup()
        self.assertIn("12.0 GB free", str(cm.exception))
        self.assertIn("20 GB", str(cm.exception))
        self.assertEqual(self.world.commands, [])

    def test_long_paths_off_and_a_onedrive_work_dir_warn(self):
        self.ready()
        with mock.patch.object(env, "_long_paths_enabled", lambda: False):
            out = self.setup()
        self.assertIn("LongPathsEnabled", out)
        self.assertIn("warning", out)
        self.assertNotIn("OneDrive", out)
        with mock.patch.dict(os.environ, {"OneDrive": str(self.tmp)}):
            out = self.setup()
        self.assertIn("OneDrive", out)
        self.assertNotIn("LongPathsEnabled", out)


class TestMarker(EnvCase):
    def test_the_setup_marker_is_stale_when_the_venvs_python_is_missing(self):
        self.ready()
        ctx = self.ctx()
        cli.write_marker(ctx, "setup")
        self.assertTrue(cli.up_to_date(ctx, "setup"))
        env.venv_python(self.train).unlink()
        self.assertFalse(cli.up_to_date(ctx, "setup"))
        env.venv_python(self.train).write_bytes(b"")
        self.assertTrue(cli.up_to_date(ctx, "setup"))
        with mock.patch.dict(os.environ, {"WEBSMLM_SEGMODEL_VENV": str(self.tmp / "other")}):
            self.assertFalse(cli.up_to_date(ctx, "setup"))

    def test_a_setup_that_creates_the_venv_leaves_an_up_to_date_marker(self):
        self.world.make_venv(self.base, req="baseline.txt", torchvision=True)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cli.run_step(self.ctx(), "setup")
        self.assertTrue(cli.up_to_date(self.ctx(), "setup"))


class TestEnsureBaseline(EnvCase):
    def baseline(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            py = env.ensure_baseline(self.ctx())
        return py, out.getvalue()

    def record_tag(self, text):
        (self.tmp / "work").mkdir(exist_ok=True)
        (self.tmp / "work" / "env.json").write_text(text, encoding="utf-8")

    def test_a_torch_switch_that_changes_a_dependency_is_followed_by_the_requirement_file(self):
        self.world.make_venv(self.base, req="baseline.txt", tag="cpu", torchvision=True)
        self.world.drift = {"numpy": "2.3.0"}  # omnipose 1.1.4 needs numpy 1.26.4
        self.baseline()
        self.assertEqual(self.world.installs(),
                         [["--force-reinstall", "torch==2.15.0", "torchvision==0.29.2", "--index-url", URL["cu132"]],
                          ["-r", str(KIT / "requirements" / "baseline.txt")]])
        freeze = self.world.venvs[str(env.venv_python(self.base))]["freeze"]
        self.assertIn("numpy==1.26.4", freeze)
        self.assertEqual(sorted(env.filter_freeze(freeze)), sorted(requirement_lines("baseline.txt")))

    def test_the_build_setup_recorded_in_env_json_wins_over_nvidia_smi(self):
        self.record_tag('{"torch_tag": "cpu"}')
        _, out = self.baseline()
        self.assertEqual(self.world.installs()[0], ["torch==2.15.0", "torchvision==0.29.2", "--index-url", URL["cpu"]])
        self.assertIn("baseline: PyTorch build cpu", out)

    def test_an_unreadable_or_unknown_recorded_build_is_ignored(self):
        for text in ("{not json", '{"torch_tag": "cu999"}', "[]", "{}"):
            self.record_tag(text)
            self.world.commands.clear()
            self.baseline()
            self.assertEqual(self.world.installs()[0][-1], URL["cu132"], text)  # nvidia-smi's choice
            self.world.venvs.clear()
            env.venv_python(self.base).unlink()

    def test_the_baseline_step_logs_under_its_own_name(self):
        _, out = self.baseline()
        self.assertTrue(out.strip())
        self.assertNotIn("setup:", out)
        self.assertIn("baseline: PyTorch build cu132", out)
        self.ready()
        _, out = self.baseline()
        self.assertIn("baseline: venv-baseline up to date", out)
        self.assertNotIn("setup:", out)

    def test_remedies_for_the_baseline_env_can_be_followed(self):
        # only `setup` has --recreate and it rebuilds the training venv: the baseline env is deleted by hand
        self.world.make_venv(self.base, req="baseline.txt", python=(3, 11, 9), torchvision=True)
        with self.assertRaises(SegmodelError) as cm:
            self.baseline()
        todo = cm.exception.todo
        self.assertNotIn("--recreate", todo)
        self.assertIn(str(self.base), todo)
        self.assertIn("baseline --setup", todo)
        self.world.make_venv(self.train)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            env.cmd_setup(self.ctx())
        line = next(ln for ln in out.getvalue().splitlines() if "venv-baseline" in ln)
        self.assertIn(str(self.base), line)
        self.assertIn("baseline --setup", line)
        self.assertNotIn("--recreate", line)
        self.world.garbage = "oops"
        with self.assertRaises(SegmodelError) as cm:
            self.baseline()
        self.assertTrue(cm.exception.what.startswith("Omnipose skipped — "), cm.exception.what)
        self.assertNotIn("--recreate", cm.exception.todo)

    def test_leftover_packages_in_the_baseline_env_are_warned_about(self):
        self.world.make_venv(self.base, req="baseline.txt", torchvision=True, extra=["stray==1.0"])
        _, out = self.baseline()
        self.assertIn("baseline: warning", out)
        self.assertIn("stray==1.0", out)
        self.assertIn(str(self.base), out)

    def test_a_missing_env_is_built_with_torchvision_and_returns_its_interpreter(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            py = env.ensure_baseline(self.ctx())
        self.assertEqual(py, env.venv_python(self.base))
        self.assertEqual(self.world.creations(), [[self.world.py312, "-m", "venv", str(self.base)]])
        self.assertEqual(self.world.installs(),
                         [["torch==2.15.0", "torchvision==0.29.2", "--index-url", URL["cu132"]],
                          ["-r", str(KIT / "requirements" / "baseline.txt")]])

    def test_an_env_that_is_up_to_date_is_only_verified(self):
        self.ready()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            py = env.ensure_baseline(self.ctx())
        self.assertEqual(py, env.venv_python(self.base))
        self.assertEqual((self.world.installs(), self.world.creations()), ([], []))
        self.assertIn("baseline: venv-baseline up to date", out.getvalue())

    def test_every_failure_becomes_omnipose_skipped(self):
        self.world.py312 = None
        with self.assertRaises(SegmodelError) as cm:
            env.ensure_baseline(self.ctx())
        self.assertEqual((cm.exception.step, cm.exception.what),
                         ("baseline", "Omnipose skipped — Python 3.12 not found"))
        self.world.py312 = str(self.tmp / "py312" / "python")
        self.world.pip_fail = "no network"
        with self.assertRaises(SegmodelError) as cm:
            env.ensure_baseline(self.ctx())
        self.assertEqual(cm.exception.step, "baseline")
        self.assertTrue(cm.exception.what.startswith("Omnipose skipped — pip failed"), cm.exception.what)


class TestNodeStatus(EnvCase):
    def test_node_playwright_and_its_browser(self):
        self.assertEqual(env.node_status(self.repo), {"node": "24.21.0", "node_ok": True, "playwright": "1.62.1",
                                                      "browser": True})

    def test_playwright_is_required_by_an_absolute_path(self):
        with contextlib.chdir(self.repo):
            self.assertTrue(env.node_status(Path("."))["browser"])
        self.assertTrue(os.path.isabs(self.world.commands[-1][-1]), self.world.commands[-1])

    def test_an_old_node_a_missing_node_and_a_missing_playwright(self):
        self.world.node = "v18.19.0"
        s = env.node_status(self.repo)
        self.assertEqual((s["node"], s["node_ok"]), ("18.19.0", False))
        self.world.node = None
        s = env.node_status(self.repo)
        self.assertEqual((s["node"], s["node_ok"], s["browser"]), (None, False, False))
        self.assertEqual(s["playwright"], "1.62.1")
        s = env.node_status(self.tmp)
        self.assertIsNone(s["playwright"])


class TestLauncherHome(unittest.TestCase):
    def test_venv_dir_has_one_home(self):
        with mock.patch.dict(os.environ, {"WEBSMLM_SEGMODEL_VENV": "/a/b", "WEBSMLM_SEGMODEL_BASELINE_VENV": "/c/d"}):
            self.assertEqual((env.venv_dir(), env.venv_dir(baseline=True)), (Path("/a/b"), Path("/c/d")))
        scrubbed = {k: v for k, v in os.environ.items() if not k.startswith("WEBSMLM_SEGMODEL")}
        with mock.patch.dict(os.environ, scrubbed, clear=True):
            self.assertEqual(env.venv_dir().name, "venv-train")
            self.assertEqual(env.venv_dir(baseline=True).name, "venv-baseline")
            self.assertEqual(env.venv_dir().parent.parts[-2:], ("webSMLM", "segmodel"))
        exe = "Scripts/python.exe" if os.name == "nt" else "bin/python"
        self.assertEqual(env.venv_python(Path("v")), Path("v") / exe)


if __name__ == "__main__":
    unittest.main()

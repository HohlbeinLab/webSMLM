"""Names and paths of the kit (spec §13.4). Standard library only: `setup` imports it before the venv exists."""
import contextlib
import os
import tempfile
from pathlib import Path

MAX_COMPONENT = 64
MAX_PATH = 240
MAX_RUN_NAME = 16
RESERVED_CHARS = '<>:"/\\|?*'
RESERVED_NAMES = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}


class PathRuleError(ValueError):
    """A name or path that breaks a §13.4 rule; `cli.main` prints `segmodel <command>: <what> — <todo>`."""

    def __init__(self, what, todo="choose another name (the rules are in spec §13.4)"):
        super().__init__(f"{what} — {todo}")
        self.what, self.todo = what, todo


def safe_component(s):
    """s, if it is a legal file or folder name on Windows as well as elsewhere; else PathRuleError naming the rule."""
    if not s:
        raise PathRuleError("an empty name is not allowed")
    for c in s:
        if c in RESERVED_CHARS:
            raise PathRuleError(f"{s!r} contains the reserved character {c} (Windows forbids {RESERVED_CHARS})")
        if ord(c) < 32 or ord(c) == 127:
            raise PathRuleError(f"{s!r} contains the control character U+{ord(c):04X}")
    if s.endswith("."):
        raise PathRuleError(f"{s!r} ends with a dot (a trailing dot is dropped by Windows)")
    if s.endswith(" "):
        raise PathRuleError(f"{s!r} ends with a space (a trailing space is dropped by Windows)")
    if s.split(".")[0].rstrip(" ").upper() in RESERVED_NAMES:
        raise PathRuleError(f"{s!r} is a reserved name on Windows (CON, PRN, AUX, NUL, COM1-9, LPT1-9, with or "
                            "without an extension)")
    if len(s) > MAX_COMPONENT:
        raise PathRuleError(f"{s[:20]!r}… has {len(s)} characters; a path component is at most {MAX_COMPONENT} "
                            "characters")
    return s


def check_len(p):
    """p, after checking every component below its anchor (`.` and `..` are navigation, not names) and its length."""
    p = Path(p)
    for part in p.parts[1:] if p.anchor else p.parts:
        if part not in (".", ".."):
            safe_component(part)
    if len(str(p)) > MAX_PATH:
        raise PathRuleError(f"{p} has {len(str(p))} characters; a path is at most {MAX_PATH} characters",
                            "use a shorter --work-dir")
    return p


def slug(method):
    """Folder name of a method: `model:rod-bf-unet16-1.0.0` → `model__rod-bf-unet16-1.0.0` (ruling 1)."""
    return safe_component(method.replace(":", "__"))


def run_id(name, now):
    """`<yyyymmdd-hhmm>-<name>`, name at most 16 characters."""
    if len(name) > MAX_RUN_NAME:
        raise PathRuleError(f"run name {name!r} has {len(name)} characters; it is at most {MAX_RUN_NAME} characters",
                            "choose a shorter one with --set run.name=<name>")
    return safe_component(f"{now:%Y%m%d-%H%M}-{name}")


def refuse_baseline(p, root=None):
    """p, unless it lies under a `baseline` folder: Omnipose outputs (NonCommercial) never feed prepare or train.
    With `root` (the work dir) only the components below it count, so a checkout under D:/baseline/ still works."""
    p = Path(p)
    parts = p.relative_to(root).parts if root is not None and p.is_relative_to(root) else p.parts
    if any(part.lower() == "baseline" for part in parts):
        raise PathRuleError(f"{p} lies under a baseline/ folder, which holds Omnipose outputs (NonCommercial licence)",
                            "use inputs outside runs/<id>/baseline/")
    return p


def atomic_write(p, data):
    """Write bytes (or str, as UTF-8 with the newlines given) to p through a temp file and os.replace."""
    p = check_len(p)
    p.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, str):
        data = data.encode("utf-8")
    fd, tmp = tempfile.mkstemp(dir=p.parent, prefix=p.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, p)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    return p


class Work:
    """The work dir's layout (spec §13.1 outputs, §13.4 "Work dir")."""

    def __init__(self, root):
        self.root = check_len(Path(root).resolve())

    def raw(self, name):
        return check_len(self.root / "data" / "raw" / name)

    def synth(self, synth_hash):
        return check_len(self.root / "data" / "synth" / synth_hash)

    def run(self, run_id):
        return check_len(self.root / "runs" / run_id)

    @property
    def prepared(self):
        return self.root / "data" / "prepared"

    @property
    def vendor(self):
        return self.root / "vendor"

    @property
    def runs(self):
        return self.root / "runs"

    @property
    def licences(self):
        return self.root / "data" / "licences_accepted.json"

    @property
    def steps(self):
        """Markers of the run-independent steps (ruling 14)."""
        return self.root / "steps"

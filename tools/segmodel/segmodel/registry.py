"""Source registry and licence rules (spec §13.6): `datasets.toml`, the allowed-use enforcement, and the record of
accepted licences. Standard library only (download.py runs before the training venv matters)."""
import dataclasses
import hashlib
import json
import re
import tomllib
from datetime import datetime
from pathlib import Path

from . import paths
from .config import ConfigError
from .log import SegmodelError

KIT = Path(__file__).resolve().parents[1]
DEFAULT = KIT / "datasets.toml"

KINDS = ("file", "websmlm-dataset")
ALLOWED_USES = ("train", "test", "baseline", "generator", "ood-negative")
# A "train" source needs licence_verified = true and a licence from this list (spec §13.6 "Enforcement").
TRAIN_LICENCES = frozenset({"MIT", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "CC0-1.0", "CC-BY-4.0"})

_NAME = re.compile(r"[a-z0-9-]{1,32}")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_COMMON = ("name", "kind", "licence", "licence_url", "allowed_use", "citation", "doi", "licence_verified",
           "labels", "pixel_size_nm")
_FILE = ("url", "sha256", "size_bytes", "dest")
_DATASET = ("js_name", "expect")
_EXPECT = ("path", "size_bytes", "sha256")


@dataclasses.dataclass(frozen=True)
class Expect:
    """One file a websmlm-dataset source provides: `path` relative to <repo>/temp; size and sha256 where registered
    (a file with neither is only checked for existence)."""
    path: str
    size_bytes: int | None = None
    sha256: str | None = None


@dataclasses.dataclass(frozen=True)
class Source:
    name: str
    kind: str
    licence: str
    licence_url: str
    allowed_use: str
    citation: str = ""
    doi: str = ""
    licence_verified: bool = False
    url: str = ""                 # kind file: where, what (sha256, size_bytes) and where to (dest, under the work dir)
    sha256: str = ""
    size_bytes: int = 0
    dest: str = ""
    js_name: str = ""             # kind websmlm-dataset: its name in tests/lib/datasets.mjs, and the files it leaves
    expect: tuple = ()
    labels: str = ""              # either kind: "human:..." / "synthetic:..." score as accuracy, "algorithm:..." as agreement
    pixel_size_nm: float | None = None   # either kind: the native pixel size of the images as the source gives them

    def expect_paths(self, repo):
        """The expected files as absolute paths under <repo>/temp (where tests/data/download.mjs puts them)."""
        return [Path(repo) / "temp" / Path(e.path) for e in self.expect]

    @property
    def record_sha256(self):
        """The sha256 of the acceptance record. A file source: its registered sha256. A websmlm-dataset source:
        the sha256 of its registered per-file lines "<sha256>  <path>", sorted, each ended by LF; "" when no file
        of the source has a registered sha256. Each line is the 64-digit sha256, two spaces, then the path exactly as
        datasets.toml gives it (relative to temp/, forward slashes); lines are sorted as strings and every line,
        also the last, ends in LF; the text is UTF-8."""
        if self.kind == "file":
            return self.sha256
        lines = sorted(f"{e.sha256}  {e.path}" for e in self.expect if e.sha256)
        return hashlib.sha256("".join(ln + "\n" for ln in lines).encode("utf-8")).hexdigest() if lines else ""

    @property
    def size_text(self):
        if self.kind == "file":
            return f"{self.size_bytes:,} bytes"
        known = [e.size_bytes for e in self.expect if e.size_bytes is not None]
        if not known:
            return "size not registered"
        return f"{sum(known):,} bytes" + ("" if len(known) == len(self.expect) else " and files of unknown size")


def _bad(where, field, what, todo="correct it in datasets.toml (the fields are described at its top)"):
    raise ConfigError(f"datasets.toml, {where}: field {field} {what}", todo)


def _text(raw, key, where, required=True):
    if key not in raw:
        if required:
            _bad(where, key, "is missing")
        return ""
    v = raw[key]
    if not isinstance(v, str) or not v:
        _bad(where, key, "must be a non-empty string")
    return v


def _relpath(v, field, where):
    """v, if it is a relative path of legal, plain components written with forward slashes."""
    if not isinstance(v, str) or not v:
        _bad(where, field, "must be a non-empty string")
    parts = v.split("/")
    if "\\" in v or ":" in v or any(p in ("", ".", "..") for p in parts):
        _bad(where, field, f"is {v!r}: it must be a relative path with forward slashes and no empty, . or .. parts")
    for p in parts:
        try:
            paths.safe_component(p)
        except paths.PathRuleError as e:
            _bad(where, field, f"is {v!r}: {e.what}", e.todo)
    return v


def _int(raw, key, where, positive=True):
    v = raw[key]
    if isinstance(v, bool) or not isinstance(v, int) or (positive and v <= 0):
        _bad(where, key, f"is {v!r}: it must be a positive integer")
    return v


def _sha(v, field, where):
    if not isinstance(v, str) or not _SHA256.fullmatch(v):
        _bad(where, field, f"is {v!r}: it must be 64 lower-case hex digits")
    return v


def _expect(raw, where):
    items = raw.get("expect")
    if not isinstance(items, list) or not items:
        _bad(where, "expect", "must be a non-empty list of {path = ..., size_bytes = ..., sha256 = ...} tables")
    out = []
    for item in items:
        if not isinstance(item, dict):
            _bad(where, "expect", "must hold tables like {path = ..., size_bytes = ..., sha256 = ...}")
        for k in item:
            if k not in _EXPECT:
                _bad(where, "expect", f"has an entry with the unknown key {k}")
        if "path" not in item:
            _bad(where, "expect", "has an entry without path")
        out.append(Expect(_relpath(item["path"], "expect path", where),
                          _int(item, "size_bytes", where) if "size_bytes" in item else None,
                          _sha(item["sha256"], "expect sha256", where) if "sha256" in item else None))
    paths_ = [e.path for e in out]
    if len(set(paths_)) != len(paths_):
        _bad(where, "expect", "lists a path twice")
    return tuple(out)


def _source(raw, i):
    name = raw.get("name")
    where = f"[[source]] #{i}" + (f" {name!r}" if isinstance(name, str) else "")
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        _bad(where, "name", f"is {name!r}: it must match ^[a-z0-9-]{{1,32}}$")
    kind = raw.get("kind")
    if kind not in KINDS:
        _bad(where, "kind", f"is {kind!r}: it must be one of {', '.join(KINDS)}")
    own, other = (_FILE, _DATASET) if kind == "file" else (_DATASET, _FILE)
    for k in raw:
        if k in other:
            _bad(where, k, f"does not apply to kind {kind}")
        if k not in _COMMON and k not in own:
            _bad(where, k, "is not a known field")
    use = raw.get("allowed_use")
    if use not in ALLOWED_USES:
        _bad(where, "allowed_use", f"is {use!r}: it must be one of {', '.join(ALLOWED_USES)}")
    verified = raw.get("licence_verified", False)
    if not isinstance(verified, bool):
        _bad(where, "licence_verified", f"is {verified!r}: it must be true or false")
    px = raw.get("pixel_size_nm")
    if px is not None and (isinstance(px, bool) or not isinstance(px, (int, float)) or px <= 0):
        _bad(where, "pixel_size_nm", f"is {px!r}: it must be a positive number")
    common = dict(name=name, kind=kind, allowed_use=use, licence_verified=verified,
                  licence=_text(raw, "licence", where), licence_url=_text(raw, "licence_url", where),
                  citation=_text(raw, "citation", where, False), doi=_text(raw, "doi", where, False),
                  labels=_text(raw, "labels", where, False), pixel_size_nm=px)
    if kind == "file":
        for k in _FILE:
            if k not in raw:
                _bad(where, k, "is missing")
        url = _text(raw, "url", where)
        if not re.match(r"^https?://", url):
            _bad(where, "url", f"is {url!r}: it must start with https:// (or http://)")
        return Source(**common, url=url, sha256=_sha(raw["sha256"], "sha256", where),
                      size_bytes=_int(raw, "size_bytes", where), dest=_relpath(raw["dest"], "dest", where))
    return Source(**common, js_name=_text(raw, "js_name", where), expect=_expect(raw, where))


def load(path=None):
    """datasets.toml as {name: Source} in file order; anything malformed is a ConfigError naming source and field."""
    path = Path(path) if path else DEFAULT
    try:
        with open(path, "rb") as f:
            data = tomllib.load(f)
    except OSError as e:
        raise ConfigError(f"cannot read {path} ({e.strerror})", "check the path") from None
    except tomllib.TOMLDecodeError as e:
        raise ConfigError(f"{path} is not valid TOML ({e})", "fix its syntax") from None
    for k in data:
        if k != "source":
            raise ConfigError(f"datasets.toml has the unknown top-level key {k}", "write every source as [[source]]")
    reg = {}
    for i, raw in enumerate(data.get("source", []), 1):
        src = _source(raw, i)
        if src.name in reg:
            raise ConfigError(f"datasets.toml lists the source {src.name!r} twice", "give each source its own name")
        reg[src.name] = src
    return reg


def require_use(src, use):
    """src, if it may be used for `use`; else ConfigError. A source has one registered use, and "train" data also
    need a verified licence from TRAIN_LICENCES."""
    if use not in ALLOWED_USES:
        raise ValueError(f"unknown use {use!r}")
    if src.allowed_use != use:
        raise ConfigError(f"source {src.name} is registered for {src.allowed_use} use only, not {use}",
                          "use it only for that (a changed use needs its licence checked and datasets.toml edited)")
    if use == "train":
        if not src.licence_verified:
            raise ConfigError(f"source {src.name} cannot be used for training: its licence {src.licence!r} is not "
                              "verified", "check its terms and set licence_verified = true in datasets.toml")
        if src.licence not in TRAIN_LICENCES:
            raise ConfigError(f"source {src.name} cannot be used for training: its licence {src.licence!r} is not "
                              f"one of {', '.join(sorted(TRAIN_LICENCES))}", "choose another source")
    return src


def attribution(src):
    """The `citation` entry {"text", "doi"} that credits `src` in the header of a model file trained on it: the
    registered citation, its licence with the link, and (for training data) the note that the material was changed,
    as CC BY 4.0 asks. Built from the registry's own fields so the credit cannot drift from the licence record."""
    text = f"{src.citation}. Licence: {src.licence} ({src.licence_url})."
    if src.allowed_use == "train":
        text += " Used as training data: the images were resampled and the model weights are derived from them."
    return {"text": text, "doi": src.doi or None}


def _accepted(path):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return {r["name"]: r for r in data}
    except FileNotFoundError:
        return {}
    except (ValueError, KeyError, TypeError):
        raise SegmodelError("download", f"{path} is not a list of licence records", "delete it; you are asked again") \
            from None


def _block(s):
    return (f"download: {s.name}\n  licence:     {s.licence}\n  url:         {s.url or s.licence_url}\n"
            f"  allowed use: {s.allowed_use}\n  citation:    {s.citation or '(none registered)'}"
            + (f" (doi {s.doi})" if s.doi else "") + f"\n  size:        {s.size_text}"
            + ("" if s.record_sha256 else "\n  checksum:    none registered (existence only; the record keeps an "
               "empty sha256)"))


def accept(sources, path, flag, ask, interactive):
    """Record the acceptance of each source's licence in `path` (JSON list of {name, licence, sha256, accepted_at})
    and return the records written. Each source whose name, licence and sha256 are not recorded yet (a changed
    licence or sha256 asks again) is shown; all of them then need `flag` (--accept-licences) or, when `interactive`,
    a typed "yes" from `ask` each. Otherwise SegmodelError, and nothing is written."""
    have = _accepted(path)
    pending = [s for s in sources if (have.get(s.name) or {}).get("licence") != s.licence
               or have[s.name].get("sha256") != s.record_sha256]
    for s in pending:
        print(_block(s), flush=True)
    if pending and not flag:
        if not interactive:
            raise SegmodelError("download", "the licence of " + ", ".join(f"{s.name} ({s.licence})" for s in pending)
                                + " is not accepted yet, and there is no terminal to ask",
                                "read it above, then rerun with --accept-licences")
        for s in pending:
            if ask(f"Accept the licence of {s.name} ({s.licence}) for {s.allowed_use} use? Type yes: "
                   ).strip().lower() != "yes":
                raise SegmodelError("download", f"the licence of {s.name} was not accepted",
                                    "type yes at the prompt, pass --accept-licences, or leave the source out "
                                    "with --only")
    now = datetime.now().astimezone().isoformat(timespec="seconds")
    new = [{"name": s.name, "licence": s.licence, "sha256": s.record_sha256, "accepted_at": now} for s in pending]
    if new:
        have.update({r["name"]: r for r in new})
        paths.atomic_write(path, json.dumps(list(have.values()), indent=1) + "\n")
    return new

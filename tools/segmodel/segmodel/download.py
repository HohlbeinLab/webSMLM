"""Downloads and the `download` step (spec §13.6, "Download behaviour").

fetch() resumes into <file>.part with an HTTP Range request, retries 3 times with backoff, verifies size and sha256
before the final rename, and moves a mismatching file to <file>.bad. fetch_websmlm_dataset() leaves a
`websmlm-dataset` source's files to tests/data/download.mjs. cmd_download() applies both to the sources the
configuration needs and ends in a summary table. Standard library only.
"""
import hashlib
import http.client
import json
import os
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from . import log as kitlog, paths, registry
from .log import SegmodelError

CHUNK = 1 << 20
GENERATOR = "insiliscope-viewer-module"      # synth cannot run without it, so --allow-missing never covers it
BASELINE = "omnipose-bact-phase"             # needed unless --no-baseline
BUILTIN_SETS = ("synth-test",)               # [data] test sets that synth makes: nothing to download
SUMMARY = Path("data") / "download_summary.json"


class DownloadError(RuntimeError):
    pass


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(CHUNK), b""):
            h.update(b)
    return h.hexdigest()


def _opener(ca_bundle=None):
    """A urllib opener with the default handlers (they honour HTTPS_PROXY, HTTP_PROXY and NO_PROXY); with a
    ca_bundle (a PEM file) the TLS context trusts only the certificates in it."""
    if not ca_bundle:
        return urllib.request.build_opener()
    try:
        ctx = ssl.create_default_context(cafile=str(ca_bundle))
    except (OSError, ssl.SSLError) as e:
        raise DownloadError(f"cannot use the CA bundle {ca_bundle}: {e} — give a PEM file of trusted certificates.") \
            from None
    return urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx))


def fetch(url, dest, sha256=None, size=None, retries=3, timeout=60, log=print, ca_bundle=None, sleep=None):
    """Download url to dest unless a verified copy exists; returns the file's sha256.

    sha256/size of None skip that check (trust on first use: the caller records the returned hash). A response
    that ends before its Content-Length counts as a failed attempt, and the next one resumes from the bytes kept.
    """
    dest = Path(dest)
    if dest.exists():
        got = sha256_file(dest)
        if sha256 in (None, got) and size in (None, dest.stat().st_size):
            return got
        raise DownloadError(f"{dest} exists but does not match the registry (sha256 {got}) — delete it and rerun.")
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    opener = _opener(ca_bundle)
    err = None
    for attempt in range(1, retries + 1):
        have = part.stat().st_size if part.exists() else 0
        req = urllib.request.Request(url, headers={"Range": f"bytes={have}-"} if have else {})
        try:
            with opener.open(req, timeout=timeout) as r:
                if have and r.status != 206:      # server ignored the range: start over
                    have = 0
                want, n = r.headers.get("Content-Length"), 0
                with open(part, "ab" if have else "wb") as f:
                    for b in iter(lambda: r.read(CHUNK), b""):
                        f.write(b)
                        n += len(b)
            if want is not None and n < int(want):
                raise ConnectionError(f"the connection closed after {n} of {want} bytes")
            break
        except urllib.error.HTTPError as e:
            e.close()
            if e.code == 416 and have:            # already complete
                break
            if 400 <= e.code < 500 and e.code not in (408, 429):   # the server will not change its mind
                raise DownloadError(f"{url}: HTTP {e.code} {e.reason} — check the URL in datasets.toml; the file "
                                    "may have moved.") from None
            err = e
        except (urllib.error.URLError, http.client.HTTPException, ConnectionError, TimeoutError, ssl.SSLError) as e:
            err = e
        if attempt == retries:
            raise DownloadError(f"{url}: {err} — check the network or proxy (HTTPS_PROXY), then rerun to resume.")
        log(f"  retry {attempt}/{retries - 1} after: {err}")
        (sleep or time.sleep)(2 ** attempt)
    got_size, got = part.stat().st_size, sha256_file(part)
    if (size is not None and got_size != size) or (sha256 is not None and got != sha256):
        bad = dest.with_name(dest.name + ".bad")
        os.replace(part, bad)
        raise DownloadError(f"{url}: got {got_size} bytes, sha256 {got}; expected {size} bytes, sha256 {sha256} "
                            f"— kept as {bad.name}; the file changed upstream or the download was corrupted.")
    os.replace(part, dest)
    return got


def _verify_expect(src, repo, log):
    """Check the files of a websmlm-dataset source: present, then size and sha256 where registered. A file with
    no registered checksum is only checked for existence, and the log says so."""
    pairs = list(zip(src.expect, src.expect_paths(repo)))
    missing = [e.path for e, p in pairs if not p.is_file()]
    if missing:
        raise DownloadError(f"{src.name}: missing under temp/: {', '.join(missing)}")
    for e, p in pairs:
        if e.size_bytes is not None and p.stat().st_size != e.size_bytes:
            raise DownloadError(f"{p} has {p.stat().st_size} bytes, the registry says {e.size_bytes} bytes — delete it "
                                f"so that node tests/data/download.mjs {src.js_name} fetches it again.")
        if e.sha256 is not None:
            got = sha256_file(p)
            if got != e.sha256:
                raise DownloadError(f"{p} has sha256 {got}, the registry says {e.sha256} — delete it so that node "
                                    f"tests/data/download.mjs {src.js_name} fetches it again.")
        else:
            log(f"  {e.path}: present, no sha256 registered "
                f"({'size checked' if e.size_bytes is not None else 'existence only'})")


def fetch_websmlm_dataset(src, repo, run=None, log=print):
    """Make the registered files of a websmlm-dataset source exist and match. Files already present are reused;
    otherwise `node tests/data/download.mjs <js_name>` runs in the repo (it verifies what it fetches) and the files
    are checked again. Returns "present" or "downloaded"."""
    repo = Path(repo)
    if all(p.exists() for p in src.expect_paths(repo)):
        _verify_expect(src, repo, log)
        return "present"
    cmd = ["node", "tests/data/download.mjs", src.js_name]
    try:
        r = (run or subprocess.run)(cmd, cwd=repo)
    except FileNotFoundError:
        raise DownloadError(f"{src.name}: Node.js was not found — install Node 18 or newer (nodejs.org) and rerun.") \
            from None
    if r.returncode:
        raise DownloadError(f"{src.name}: `{' '.join(cmd)}` failed (exit {r.returncode}) — read its output above, "
                            "then rerun.")
    _verify_expect(src, repo, log)
    return "downloaded"


# --- the download step ------------------------------------------------------------------------------------------

def _select(reg, a, cfg):
    """The sources to handle: those named by --only, else what the configuration needs (the generator module, the
    Omnipose weights unless --no-baseline, every [data] test and OOD set)."""
    for n in [*a.only, *a.allow_missing]:
        if n not in reg:
            raise SegmodelError("download", f"{n} is not a source in datasets.toml",
                                f"the sources are {', '.join(reg)}")
    if a.only:
        return [reg[n] for n in dict.fromkeys(a.only)]
    need = [(GENERATOR, "generator")]
    if not a.no_baseline:
        need.append((BASELINE, "baseline"))
    sets = [(n, use) for key, use in (("test_sets", "test"), ("ood_negatives", "ood-negative"))
            for n in cfg["data"][key]]
    for n, use in need + sets:
        if n in BUILTIN_SETS:
            kitlog.info("download", f"{n}: made by synth, nothing to download")
        elif n not in reg:
            raise SegmodelError("download", f"{n} is not a source in datasets.toml (it is in [data] or needed by "
                                f"the kit)", f"the sources are {', '.join(reg)}")
    return [registry.require_use(reg[n], use) for n, use in dict.fromkeys(need + sets) if n not in BUILTIN_SETS]


def _present(src, work, repo):
    if src.kind == "file":
        return (work.root / src.dest).exists()
    return all(p.exists() for p in src.expect_paths(repo))


def _one(src, work, repo, a, log):
    """Fetch or verify one source: (status, detail). status is "downloaded" or "verified"; DownloadError otherwise."""
    had = _present(src, work, repo)
    if a.offline and not had:
        where = src.dest if src.kind == "file" else "under temp/ " + ", ".join(
            e.path for e, p in zip(src.expect, src.expect_paths(repo)) if not p.exists())
        raise DownloadError(f"missing: {where} (--offline fetches nothing; rerun without it)")
    if src.kind == "file":
        dest = paths.check_len(work.root / src.dest)
        fetch(src.url, dest, src.sha256, src.size_bytes, log=log, ca_bundle=a.ca_bundle)
        return ("verified" if had else "downloaded"), src.dest
    got = fetch_websmlm_dataset(src, repo, log=log)
    return ("verified" if got == "present" else "downloaded"), f"{len(src.expect)} file(s) under temp/"


def _write_summary(work, rows, allowed):
    """data/download_summary.json: the last status of every source this run handled (earlier ones are kept)."""
    p = work.root / SUMMARY
    try:
        old = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        old = {}
    for name, status, detail in rows:
        old[name] = {"status": status, "detail": detail, "allowed_missing": status == "failed" and name in allowed}
    paths.atomic_write(p, json.dumps(old, indent=1) + "\n")


def allowed_missing(work):
    """{name: reason} of the sources whose last download failed under --allow-missing: the steps after `download`
    log these as skips instead of failing on them."""
    try:
        rows = json.loads((work.root / SUMMARY).read_text(encoding="utf-8"))
        return {n: r["detail"] for n, r in rows.items() if r.get("allowed_missing")}
    except (OSError, ValueError, AttributeError, KeyError):
        return {}


def cmd_download(ctx):
    """Fetch and verify the sources the configuration needs (F-3): --only NAME picks others, --offline verifies what
    is present and fetches nothing (and needs no licence acceptance, which only governs fetching), --allow-missing
    NAME lets a failure of that source end the step with exit 0 (never for the generator module). Always ends in a
    summary table; any other failure exits non-zero after every source was tried. Returns False (no marker, an old
    one is kept) for a partial call: an --only run, or one where a source failed under --allow-missing, so that a
    later run without the flag is not "up to date"."""
    a, work = ctx.args, ctx.work
    if a.ca_bundle and not Path(a.ca_bundle).is_file():
        raise SegmodelError("download", f"the CA bundle {a.ca_bundle} was not found", "give the path of a PEM file")
    if GENERATOR in a.allow_missing:
        raise SegmodelError("download", f"--allow-missing {GENERATOR} is not accepted: synth cannot run without it",
                            "fix its download instead (rerun resumes)")
    reg = registry.load(ctx.kit / "datasets.toml")
    sources = _select(reg, a, ctx.cfg)
    if not a.offline:
        # Acceptance is required only for what is about to be fetched; an explicit --accept-licences also records
        # (and shows) the sources already on disk.
        asked = sources if a.accept_licences else [s for s in sources if not _present(s, work, ctx.repo)]
        registry.accept(asked, work.licences, a.accept_licences, input, sys.stdin.isatty())
    rows = []
    for s in sources:
        verifying = a.offline or _present(s, work, ctx.repo)
        kitlog.info("download", f"{s.name}: {'verifying' if verifying else 'fetching'}")
        try:
            status, detail = _one(s, work, ctx.repo, a, lambda m: print(m, flush=True))
        except (DownloadError, OSError) as e:
            status, detail = "failed", str(e)
        rows.append((s.name, status, detail))
    w = max((len(r[0]) for r in rows), default=0)
    print("download: summary", flush=True)
    for name, status, detail in rows:
        print(f"  {name:<{w}}  {status:<10}  {detail}", flush=True)
    _write_summary(work, rows, a.allow_missing)
    failed = [r for r in rows if r[1] == "failed"]
    for name, _, detail in failed:
        if name in a.allow_missing:
            kitlog.skip("download", f"{name}: {detail} (--allow-missing)")
    fatal = [r[0] for r in failed if r[0] not in a.allow_missing]
    if fatal:
        raise SegmodelError("download", f"{len(fatal)} source(s) failed: {', '.join(fatal)}",
                            "see the table above; fix the cause and rerun (a partial download resumes), or name "
                            "a source you can do without with --allow-missing")
    return False if a.only or any(r[0] in a.allow_missing for r in failed) else None

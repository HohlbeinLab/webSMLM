"""Resumable HTTP(S) download with size and sha256 verification (spec §13.6, "Download behaviour").

fetch() resumes into <file>.part with an HTTP Range request, retries 3 times with backoff, verifies size
and sha256 before the final rename, and moves a mismatching file to <file>.bad. Stdlib only.
"""
import hashlib
import os
import time
import urllib.error
import urllib.request
from pathlib import Path

CHUNK = 1 << 20


class DownloadError(RuntimeError):
    pass


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(CHUNK), b""):
            h.update(b)
    return h.hexdigest()


def fetch(url, dest, sha256=None, size=None, retries=3, timeout=60, log=print):
    """Download url to dest unless a verified copy exists; returns the file's sha256.

    sha256/size of None skip that check (trust on first use: the caller records the returned hash).
    """
    dest = Path(dest)
    if dest.exists():
        got = sha256_file(dest)
        if sha256 in (None, got) and size in (None, dest.stat().st_size):
            return got
        raise DownloadError(f"{dest} exists but does not match the registry (sha256 {got}) — delete it and rerun.")
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    err = None
    for attempt in range(1, retries + 1):
        have = part.stat().st_size if part.exists() else 0
        req = urllib.request.Request(url, headers={"Range": f"bytes={have}-"} if have else {})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                if have and r.status != 206:      # server ignored the range: start over
                    have = 0
                with open(part, "ab" if have else "wb") as f:
                    for b in iter(lambda: r.read(CHUNK), b""):
                        f.write(b)
            break
        except urllib.error.HTTPError as e:
            if e.code == 416 and have:            # already complete
                break
            err = e
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            err = e
        if attempt == retries:
            raise DownloadError(f"{url}: {err} — check the network or proxy (HTTPS_PROXY), then rerun to resume.")
        log(f"  retry {attempt}/{retries - 1} after: {err}")
        time.sleep(2 ** attempt)
    got_size, got = part.stat().st_size, sha256_file(part)
    if (size is not None and got_size != size) or (sha256 is not None and got != sha256):
        bad = dest.with_name(dest.name + ".bad")
        os.replace(part, bad)
        raise DownloadError(f"{url}: got {got_size} bytes, sha256 {got}; expected {size} bytes, sha256 {sha256} "
                            f"— kept as {bad.name}; the file changed upstream or the download was corrupted.")
    os.replace(part, dest)
    return got

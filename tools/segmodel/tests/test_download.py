"""Downloads (spec §13.6 "Download behaviour"): resumable fetch against a local fixture server (no real network),
delegation to tests/data/download.mjs with an injected runner, and the `download` step's selection, licence
acceptance, summary and exit behaviour."""
import contextlib
import dataclasses
import hashlib
import http.server
import io
import json
import os
import re
import ssl
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

from segmodel import cli, download, registry
from segmodel.config import ConfigError
from segmodel.log import SegmodelError

DATA = b"0123456789abcdef" * 160_000      # 2.56 MB: more than one read chunk
GEN = b"// generator module " * 100
WEIGHTS = b"weights " * 500
SUMMARY = Path("data") / "download_summary.json"


def sha(b):
    return hashlib.sha256(b).hexdigest()


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        srv = self.server
        srv.requests.append((self.path, self.headers.get("Range")))
        body = srv.files.get(self.path)
        if body is None:
            self.send_error(404)
            return
        if srv.fail.get(self.path, 0) > 0:
            srv.fail[self.path] -= 1
            self.send_error(503)
            return
        start, rng = 0, self.headers.get("Range")
        if rng and srv.ranges:
            start = int(re.match(r"bytes=(\d+)-", rng).group(1))
            if start >= len(body):
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{len(body)}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{len(body) - 1}/{len(body)}")
        else:
            self.send_response(200)
        chunk = body[start:]
        self.send_header("Content-Length", str(len(chunk)))
        self.end_headers()
        if srv.cut.pop(self.path, False):      # close the connection halfway, once
            chunk = chunk[:len(chunk) // 2]
        self.wfile.write(chunk)
        srv.sent += len(chunk)


class Fixture(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.files, self.fail, self.cut, self.requests = {}, {}, {}, []
        self.ranges, self.sent = True, 0
        threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    @property
    def base(self):
        return f"http://127.0.0.1:{self.server_address[1]}"


class FixtureCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.srv = Fixture()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        # The fixture is local: whatever proxy the machine sets must not catch it.
        env = mock.patch.dict(os.environ, {"NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"})
        env.start()
        self.addCleanup(env.stop)
        self.sleeps, self.logs = [], []


class TestFetch(FixtureCase):
    def fetch(self, name="a.bin", url_path="/a.bin", **kw):
        kw.setdefault("log", self.logs.append)
        kw.setdefault("sleep", self.sleeps.append)
        return download.fetch(self.srv.base + url_path, self.tmp / name, **kw)

    def test_download_verifies_and_leaves_no_part(self):
        self.srv.files["/a.bin"] = DATA
        got = self.fetch(sha256=sha(DATA), size=len(DATA))
        self.assertEqual(got, sha(DATA))
        self.assertEqual((self.tmp / "a.bin").read_bytes(), DATA)
        self.assertFalse((self.tmp / "a.bin.part").exists())

    def test_resume_from_a_part_file(self):
        self.srv.files["/a.bin"] = DATA
        (self.tmp / "a.bin.part").write_bytes(DATA[:1000])
        self.fetch(sha256=sha(DATA), size=len(DATA))
        self.assertEqual(self.srv.requests, [("/a.bin", "bytes=1000-")])
        self.assertEqual(self.srv.sent, len(DATA) - 1000)
        self.assertEqual((self.tmp / "a.bin").read_bytes(), DATA)

    def test_a_server_that_ignores_range_restarts_from_zero(self):
        self.srv.files["/a.bin"] = DATA
        self.srv.ranges = False
        (self.tmp / "a.bin.part").write_bytes(b"x" * 100)
        self.fetch(sha256=sha(DATA), size=len(DATA))
        self.assertEqual((self.tmp / "a.bin").read_bytes(), DATA)

    def test_a_complete_part_file_is_verified_and_renamed(self):
        self.srv.files["/a.bin"] = DATA
        (self.tmp / "a.bin.part").write_bytes(DATA)  # the server answers 416: already complete
        self.fetch(sha256=sha(DATA), size=len(DATA))
        self.assertEqual((self.tmp / "a.bin").read_bytes(), DATA)

    def test_a_connection_closed_halfway_is_resumed(self):
        self.srv.files["/a.bin"] = DATA
        self.srv.cut["/a.bin"] = True
        self.fetch(sha256=sha(DATA), size=len(DATA))
        self.assertEqual(len(self.srv.requests), 2)
        self.assertIsNone(self.srv.requests[0][1])
        self.assertRegex(self.srv.requests[1][1], r"^bytes=\d+-$")
        self.assertEqual((self.tmp / "a.bin").read_bytes(), DATA)
        self.assertEqual(len(self.sleeps), 1)

    def test_a_server_failing_twice_is_retried_with_backoff(self):
        self.srv.files["/a.bin"] = DATA
        self.srv.fail["/a.bin"] = 2
        self.fetch(sha256=sha(DATA), size=len(DATA))
        self.assertEqual(len(self.srv.requests), 3)
        self.assertEqual(len(self.sleeps), 2)
        self.assertLess(self.sleeps[0], self.sleeps[1])
        self.assertEqual(len(self.logs), 2)
        self.assertEqual((self.tmp / "a.bin").read_bytes(), DATA)

    def test_three_failures_end_in_an_error_naming_the_url(self):
        self.srv.files["/a.bin"] = DATA
        self.srv.fail["/a.bin"] = 99
        with self.assertRaises(download.DownloadError) as cm:
            self.fetch()
        self.assertIn(self.srv.base + "/a.bin", str(cm.exception))
        self.assertEqual(len(self.srv.requests), 3)
        self.assertFalse((self.tmp / "a.bin").exists())

    def test_a_missing_file_is_not_retried(self):
        with self.assertRaises(download.DownloadError) as cm:
            self.fetch(url_path="/absent")
        self.assertIn("404", str(cm.exception))
        self.assertEqual(len(self.srv.requests), 1)
        self.assertEqual(self.sleeps, [])

    def test_size_mismatch_moves_the_file_to_bad(self):
        self.srv.files["/a.bin"] = DATA
        with self.assertRaises(download.DownloadError) as cm:
            self.fetch(sha256=sha(DATA), size=len(DATA) + 7)
        self.assertIn("a.bin.bad", str(cm.exception))
        self.assertFalse((self.tmp / "a.bin").exists())
        self.assertFalse((self.tmp / "a.bin.part").exists())
        self.assertEqual((self.tmp / "a.bin.bad").read_bytes(), DATA)

    def test_sha256_mismatch_moves_the_file_to_bad(self):
        self.srv.files["/a.bin"] = DATA
        with self.assertRaises(download.DownloadError) as cm:
            self.fetch(sha256=sha(b"other"), size=len(DATA))
        self.assertIn(sha(DATA), str(cm.exception))
        self.assertFalse((self.tmp / "a.bin").exists())
        self.assertEqual((self.tmp / "a.bin.bad").read_bytes(), DATA)

    def test_without_sha256_and_size_the_hash_is_returned_unchecked(self):
        self.srv.files["/a.bin"] = DATA
        self.assertEqual(self.fetch(), sha(DATA))

    def test_a_matching_existing_file_is_not_fetched(self):
        (self.tmp / "a.bin").write_bytes(DATA)
        self.assertEqual(self.fetch(sha256=sha(DATA), size=len(DATA)), sha(DATA))
        self.assertEqual(self.srv.requests, [])

    def test_a_mismatching_existing_file_is_reported_and_kept(self):
        (self.tmp / "a.bin").write_bytes(b"old")
        with self.assertRaises(download.DownloadError) as cm:
            self.fetch(sha256=sha(DATA), size=len(DATA))
        self.assertIn("delete it", str(cm.exception))
        self.assertEqual((self.tmp / "a.bin").read_bytes(), b"old")
        self.assertEqual(self.srv.requests, [])


class TestOpener(unittest.TestCase):
    def test_https_proxy_from_the_environment_is_honoured(self):
        with mock.patch.dict(os.environ, {"HTTPS_PROXY": "http://proxy.example:3128"}):
            opener = download._opener(None)
        proxies = [h for h in opener.handlers if isinstance(h, urllib.request.ProxyHandler)]
        self.assertEqual(proxies[0].proxies["https"], "http://proxy.example:3128")

    def test_ca_bundle_builds_the_ssl_context(self):
        with mock.patch("ssl.create_default_context", return_value=ssl.create_default_context()) as m:
            opener = download._opener(Path("bundle.pem"))
        m.assert_called_once_with(cafile="bundle.pem")
        self.assertTrue([h for h in opener.handlers if isinstance(h, urllib.request.HTTPSHandler)])

    def test_an_unusable_ca_bundle_is_a_download_error(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(download.DownloadError) as cm:
                download._opener(Path(d) / "absent.pem")
        self.assertIn("absent.pem", str(cm.exception))


def registry_text(base):
    """A registry shaped like the shipped one, with the fixture server's URLs and the test files' checksums."""
    def entry(rel, body):
        return f'{{path = "{rel}", size_bytes = {len(body)}, sha256 = "{sha(body)}"}}'

    cas = [("sptPALM-Python/x/Cas_bf.tif", b"bf"), ("sptPALM-Python/x/Cas_mask.tif", b"mask")]
    out = f"""
[[source]]
name = "insiliscope-viewer-module"
kind = "file"
url = "{base}/gen.js"
sha256 = "{sha(GEN)}"
size_bytes = {len(GEN)}
dest = "vendor/insiliscope_module.js"
licence = "BSD-3-Clause; embeds FPbase data CC BY-SA 4.0"
licence_url = "https://example.org/isc"
allowed_use = "generator"
citation = "inSiliScope"

[[source]]
name = "omnipose-bact-phase"
kind = "file"
url = "{base}/weights"
sha256 = "{sha(WEIGHTS)}"
size_bytes = {len(WEIGHTS)}
dest = "data/baseline-models/bact_phase_omnitorch_0"
licence = "LicenseRef-Omnipose-NonCommercial"
licence_url = "https://example.org/omnipose"
allowed_use = "baseline"
citation = "Cutler et al."

[[source]]
name = "cas12a-targeting"
kind = "websmlm-dataset"
js_name = "cas12a-segmentation"
expect = [{", ".join(entry(r, b) for r, b in cas)}]
labels = "algorithm:fiji-watershed-macro"
pixel_size_nm = 119
licence = "CC-BY-4.0"
licence_url = "https://example.org/cas"
licence_verified = true
allowed_use = "test"
citation = "sptPALM-Python"

[[source]]
name = "epfl-extra"
kind = "websmlm-dataset"
js_name = "epfl-extra"
expect = [{{path = "extra/stack.tif"}}]
pixel_size_nm = 100
licence = "LicenseRef-EPFL-SMLM-2016 (terms on the challenge page; not verified)"
licence_url = "https://example.org/epfl"
allowed_use = "ood-negative"
citation = "Sage et al."

[[source]]
name = "epfl-dh"
kind = "websmlm-dataset"
js_name = "epfl-dh"
expect = [{{path = "dh/stack.tif"}}]
pixel_size_nm = 100
licence = "LicenseRef-EPFL-SMLM-2016 (terms on the challenge page; not verified)"
licence_url = "https://example.org/epfl"
allowed_use = "ood-negative"
citation = "Sage et al."
"""
    return out


NODE_FILES = {"cas12a-segmentation": {"sptPALM-Python/x/Cas_bf.tif": b"bf", "sptPALM-Python/x/Cas_mask.tif": b"mask"},
              "epfl-dh": {"dh/stack.tif": b"movie"}, "epfl-extra": {"extra/stack.tif": b"extra"}}


class Done:
    def __init__(self, code=0):
        self.returncode = code


class NodeFake:
    """Stands in for `node tests/data/download.mjs <js_name>`: writes the files that name produces under <cwd>/temp."""

    def __init__(self, files=None, code=0, skip=()):
        self.files, self.code, self.skip, self.calls = files or NODE_FILES, code, set(skip), []

    def __call__(self, cmd, cwd=None, **kw):
        self.calls.append((list(cmd), Path(cwd)))
        for rel, body in self.files[cmd[-1]].items():
            if rel not in self.skip:
                p = Path(cwd) / "temp" / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(body)
        return Done(self.code)


class TestWebsmlmDataset(FixtureCase):
    def setUp(self):
        super().setUp()
        p = self.tmp / "datasets.toml"
        p.write_text(registry_text(self.srv.base), encoding="utf-8", newline="\n")
        self.reg = registry.load(p)
        self.repo = self.tmp / "repo"

    def put(self, rel, body):
        p = self.repo / "temp" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(body)

    def test_missing_files_run_the_js_downloader_then_check_them(self):
        node = NodeFake()
        got = download.fetch_websmlm_dataset(self.reg["cas12a-targeting"], self.repo, run=node, log=self.logs.append)
        self.assertEqual(got, "downloaded")
        self.assertEqual(node.calls, [(["node", "tests/data/download.mjs", "cas12a-segmentation"], self.repo)])
        self.assertTrue((self.repo / "temp" / "sptPALM-Python" / "x" / "Cas_mask.tif").is_file())

    def test_present_files_are_reused_without_running_node(self):
        for rel, body in NODE_FILES["cas12a-segmentation"].items():
            self.put(rel, body)
        node = NodeFake()
        got = download.fetch_websmlm_dataset(self.reg["cas12a-targeting"], self.repo, run=node, log=self.logs.append)
        self.assertEqual(got, "present")
        self.assertEqual(node.calls, [])

    def test_a_file_the_downloader_did_not_make_is_named(self):
        node = NodeFake(skip=["sptPALM-Python/x/Cas_mask.tif"])
        with self.assertRaises(download.DownloadError) as cm:
            download.fetch_websmlm_dataset(self.reg["cas12a-targeting"], self.repo, run=node, log=self.logs.append)
        self.assertIn("Cas_mask.tif", str(cm.exception))
        self.assertNotIn("Cas_bf.tif", str(cm.exception))

    def test_a_failing_downloader_is_an_error(self):
        with self.assertRaises(download.DownloadError) as cm:
            download.fetch_websmlm_dataset(self.reg["cas12a-targeting"], self.repo, run=NodeFake(code=3),
                                           log=self.logs.append)
        self.assertIn("exit 3", str(cm.exception))
        self.assertIn("cas12a-segmentation", str(cm.exception))

    def test_a_missing_node_is_explained(self):
        def no_node(cmd, cwd=None, **kw):
            raise FileNotFoundError("node")
        with self.assertRaises(download.DownloadError) as cm:
            download.fetch_websmlm_dataset(self.reg["cas12a-targeting"], self.repo, run=no_node, log=self.logs.append)
        self.assertIn("Node", str(cm.exception))

    def test_a_present_file_with_the_wrong_checksum_or_size_is_refused(self):
        self.put("sptPALM-Python/x/Cas_bf.tif", b"bf")
        self.put("sptPALM-Python/x/Cas_mask.tif", b"MASK")   # same size as "mask", other content
        with self.assertRaises(download.DownloadError) as cm:
            download.fetch_websmlm_dataset(self.reg["cas12a-targeting"], self.repo, run=NodeFake(),
                                           log=self.logs.append)
        self.assertIn("sha256", str(cm.exception))
        self.assertIn("Cas_mask.tif", str(cm.exception))
        self.put("sptPALM-Python/x/Cas_mask.tif", b"longer than registered")
        with self.assertRaises(download.DownloadError) as cm:
            download.fetch_websmlm_dataset(self.reg["cas12a-targeting"], self.repo, run=NodeFake(),
                                           log=self.logs.append)
        self.assertIn("bytes", str(cm.exception))

    def test_a_file_without_a_registered_checksum_is_checked_for_existence_only_and_says_so(self):
        self.put("dh/stack.tif", b"movie")
        got = download.fetch_websmlm_dataset(self.reg["epfl-dh"], self.repo, run=NodeFake(), log=self.logs.append)
        self.assertEqual(got, "present")
        self.assertTrue([m for m in self.logs if "dh/stack.tif" in m and "existence only" in m], self.logs)


class StepCase(FixtureCase):
    def setUp(self):
        super().setUp()
        self.kit, self.repo, self.work = self.tmp / "kit", self.tmp / "repo", self.tmp / "work"
        self.kit.mkdir()
        (self.kit / "datasets.toml").write_text(registry_text(self.srv.base), encoding="utf-8", newline="\n")
        self.srv.files.update({"/gen.js": GEN, "/weights": WEIGHTS})
        self.node = NodeFake()
        patch = mock.patch.object(download.subprocess, "run", self.node)
        patch.start()
        self.addCleanup(patch.stop)
        stdin = mock.patch("sys.stdin", io.StringIO())     # no terminal: acceptance needs the flag
        stdin.start()
        self.addCleanup(stdin.stop)
        # The sleeps of retries are not under test here.
        slow = mock.patch.object(download.time, "sleep", lambda s: None)
        slow.start()
        self.addCleanup(slow.stop)

    def ctx(self, *argv):
        extra = ["--set", 'data.test_sets=["synth-test", "cas12a-targeting"]',
                 "--set", 'data.ood_negatives=["epfl-dh"]']
        a = cli._parser().parse_args(["download", "--work-dir", str(self.work), *extra, *argv])
        return dataclasses.replace(cli.context(a), kit=self.kit, repo=self.repo)

    def step(self, *argv, **kw):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            try:
                result = download.cmd_download(self.ctx(*argv, **kw))
            except Exception as e:
                e.out = out.getvalue()
                raise
        return result, out.getvalue()

    def fails(self, *argv, exc=SegmodelError, **kw):
        with self.assertRaises(exc) as cm:
            self.step(*argv, **kw)
        return str(cm.exception), getattr(cm.exception, "out", "")

    def place_everything(self):
        for rel, body in (("vendor/insiliscope_module.js", GEN),
                          ("data/baseline-models/bact_phase_omnitorch_0", WEIGHTS)):
            p = self.work / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(body)
        for files in NODE_FILES.values():
            for rel, body in files.items():
                p = self.repo / "temp" / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(body)

    def table_row(self, out, name):
        rows = [ln for ln in out.splitlines() if ln.startswith("  " + name)]
        self.assertEqual(len(rows), 1, f"{name} in {out}")
        return rows[0]

    def summary(self):
        return json.loads((self.work / SUMMARY).read_text(encoding="utf-8"))


class TestStepDownloads(StepCase):
    def test_every_needed_source_is_fetched_recorded_and_summarised(self):
        result, out = self.step("--accept-licences")
        self.assertIsNone(result)
        self.assertEqual((self.work / "vendor" / "insiliscope_module.js").read_bytes(), GEN)
        self.assertEqual((self.work / "data" / "baseline-models" / "bact_phase_omnitorch_0").read_bytes(), WEIGHTS)
        self.assertTrue((self.repo / "temp" / "dh" / "stack.tif").is_file())
        for name in ("insiliscope-viewer-module", "omnipose-bact-phase", "cas12a-targeting", "epfl-dh"):
            self.assertIn("downloaded", self.table_row(out, name))
        recs = json.loads((self.work / "data" / "licences_accepted.json").read_text(encoding="utf-8"))
        self.assertEqual({r["name"]: r["sha256"] for r in recs if r["name"] == "insiliscope-viewer-module"},
                         {"insiliscope-viewer-module": sha(GEN)})
        self.assertEqual(sorted(r["name"] for r in recs),
                         ["cas12a-targeting", "epfl-dh", "insiliscope-viewer-module", "omnipose-bact-phase"])
        self.assertIn("BSD-3-Clause; embeds FPbase data CC BY-SA 4.0", out)
        self.assertIn("existence only", out)
        self.assertEqual({k: v["status"] for k, v in self.summary().items()},
                         {"insiliscope-viewer-module": "downloaded", "omnipose-bact-phase": "downloaded",
                          "cas12a-targeting": "downloaded", "epfl-dh": "downloaded"})

    def test_the_selection_follows_the_configuration(self):
        _, out = self.step("--accept-licences", "--no-baseline")
        self.assertNotIn("omnipose-bact-phase", out)
        self.assertNotIn("/weights", [p for p, _ in self.srv.requests])
        self.assertIn("synth-test", out)                     # made by synth: said, not fetched
        self.assertFalse((self.work / "data" / "baseline-models").exists())

    def test_a_set_the_registry_does_not_know_is_named(self):
        msg, _ = self.fails("--accept-licences", "--set", 'data.test_sets=["synth-test", "nope"]')
        self.assertIn("nope", msg)
        self.assertEqual(self.srv.requests, [])

    def test_a_source_listed_for_the_wrong_use_is_refused(self):
        msg, _ = self.fails("--accept-licences", "--set", 'data.test_sets=["omnipose-bact-phase"]', exc=ConfigError)
        self.assertIn("baseline", msg)
        self.assertEqual(self.srv.requests, [])

    def test_only_restricts_the_run_and_writes_no_marker(self):
        result, out = self.step("--accept-licences", "--only", "insiliscope-viewer-module")
        self.assertIs(result, False)
        self.assertEqual([p for p, _ in self.srv.requests], ["/gen.js"])
        self.assertEqual(self.node.calls, [])
        self.assertNotIn("omnipose-bact-phase", out)
        self.assertEqual(list(self.summary()), ["insiliscope-viewer-module"])

    def test_non_interactive_without_the_flag_fails_before_any_download(self):
        msg, out = self.fails()
        self.assertIn("--accept-licences", msg)
        self.assertEqual(self.srv.requests, [])
        self.assertEqual(self.node.calls, [])
        self.assertFalse((self.work / "data" / "licences_accepted.json").exists())
        self.assertIn("LicenseRef-Omnipose-NonCommercial", out)   # the licences were shown

    def test_a_terminal_session_accepts_by_typing_yes(self):
        class Tty(io.StringIO):
            def isatty(self):
                return True

        with mock.patch("sys.stdin", Tty("yes\n" * 4)):
            self.step()
        records = (self.work / "data" / "licences_accepted.json").read_text(encoding="utf-8")
        self.assertEqual(len(json.loads(records)), 4)
        self.assertTrue((self.work / "vendor" / "insiliscope_module.js").is_file())
        with mock.patch("sys.stdin", Tty("yes\nno\n")):
            (self.work / "data" / "licences_accepted.json").unlink()
            (self.work / "vendor" / "insiliscope_module.js").unlink()
            (self.work / "data" / "baseline-models" / "bact_phase_omnitorch_0").unlink()
            msg, _ = self.fails()
        self.assertIn("omnipose-bact-phase", msg)

    def test_an_explicit_flag_records_present_sources_too_and_shows_their_licences(self):
        self.place_everything()
        result, out = self.step("--accept-licences")
        self.assertIsNone(result)
        self.assertEqual(self.srv.requests, [])
        records = json.loads((self.work / "data" / "licences_accepted.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(r["name"] for r in records),
                         ["cas12a-targeting", "epfl-dh", "insiliscope-viewer-module", "omnipose-bact-phase"])
        self.assertIn("LicenseRef-Omnipose-NonCommercial", out)
        self.assertIn("CC-BY-4.0", out)

    def test_offline_never_records_even_with_the_flag(self):
        self.place_everything()
        self.step("--offline", "--accept-licences")
        self.assertFalse((self.work / "data" / "licences_accepted.json").exists())

    def test_the_narrow_config_decides_what_is_fetched(self):
        # the registry also holds epfl-extra, which the configuration does not name
        _, out = self.step("--accept-licences")
        self.assertNotIn("epfl-extra", out)
        self.assertNotIn("epfl-extra", [c[0][-1] for c in self.node.calls])
        self.assertFalse((self.repo / "temp" / "extra").exists())

    def test_present_and_verified_sources_need_neither_acceptance_nor_network(self):
        self.place_everything()
        result, out = self.step()
        self.assertIsNone(result)
        self.assertEqual(self.srv.requests, [])
        self.assertEqual(self.node.calls, [])
        for name in ("insiliscope-viewer-module", "omnipose-bact-phase", "cas12a-targeting", "epfl-dh"):
            self.assertIn("verified", self.table_row(out, name))
        self.assertFalse((self.work / "data" / "licences_accepted.json").exists())

    def test_a_present_file_that_does_not_match_the_registry_is_a_failure(self):
        self.place_everything()
        (self.work / "vendor" / "insiliscope_module.js").write_bytes(b"tampered")
        msg, out = self.fails()
        self.assertIn("insiliscope-viewer-module", msg)
        self.assertIn("failed", self.table_row(out, "insiliscope-viewer-module"))
        self.assertEqual((self.work / "vendor" / "insiliscope_module.js").read_bytes(), b"tampered")

    def test_the_ca_bundle_reaches_fetch_and_a_missing_one_fails_first(self):
        bundle = self.tmp / "bundle.pem"
        bundle.write_text("x", encoding="utf-8")
        with mock.patch.object(download, "fetch", wraps=download.fetch) as spy:
            with self.assertRaises(SegmodelError):
                self.step("--accept-licences", "--ca-bundle", str(bundle), "--only", "omnipose-bact-phase")
        self.assertEqual(spy.call_args.kwargs["ca_bundle"], bundle)
        self.srv.requests.clear()
        msg, _ = self.fails("--accept-licences", "--ca-bundle", str(self.tmp / "absent.pem"))
        self.assertIn("absent.pem", msg)
        self.assertEqual(self.srv.requests, [])


class TestStepFailures(StepCase):
    def corrupt_weights(self):
        self.srv.files["/weights"] = b"W" * len(WEIGHTS)         # right size, other content

    def test_a_failure_is_a_row_with_a_reason_and_a_non_zero_exit_after_the_others_finish(self):
        self.corrupt_weights()
        msg, out = self.fails("--accept-licences")
        self.assertIn("omnipose-bact-phase", msg)
        self.assertNotIn("cas12a-targeting", msg)
        self.assertIn("failed", self.table_row(out, "omnipose-bact-phase"))
        self.assertIn("downloaded", self.table_row(out, "cas12a-targeting"))
        self.assertTrue((self.work / "data" / "baseline-models" / "bact_phase_omnitorch_0.bad").exists())
        self.assertTrue((self.work / "vendor" / "insiliscope_module.js").exists())

    def test_allow_missing_lets_the_run_finish_with_the_failure_in_the_table(self):
        self.corrupt_weights()
        result, out = self.step("--accept-licences", "--allow-missing", "omnipose-bact-phase")
        self.assertIs(result, False)       # no marker: the step did not finish for every needed source
        self.assertIn("failed", self.table_row(out, "omnipose-bact-phase"))
        self.assertIn("skipped", out)
        self.assertIn("--allow-missing", out)
        self.assertEqual(list(download.allowed_missing(self.step_ctx_work())), ["omnipose-bact-phase"])
        self.assertTrue(self.summary()["omnipose-bact-phase"]["allowed_missing"])

    def test_an_allowed_failure_leaves_the_step_out_of_date_and_the_unflagged_run_fails(self):
        self.corrupt_weights()
        with contextlib.redirect_stdout(io.StringIO()):
            cli.run_step(self.ctx("--accept-licences", "--allow-missing", "omnipose-bact-phase"), "download")
        self.assertEqual(list((self.work / "steps").glob("download-*.json")), [])
        self.assertFalse(cli.up_to_date(self.ctx(), "download"))
        msg, _ = self.fails("--accept-licences")
        self.assertIn("omnipose-bact-phase", msg)

    def test_a_later_good_run_clears_the_allowed_failure(self):
        self.corrupt_weights()
        self.step("--accept-licences", "--allow-missing", "omnipose-bact-phase")
        self.srv.files["/weights"] = WEIGHTS
        (self.work / "data" / "baseline-models" / "bact_phase_omnitorch_0.bad").unlink()
        self.step("--accept-licences")
        self.assertEqual(download.allowed_missing(self.step_ctx_work()), {})

    def step_ctx_work(self):
        return self.ctx().work

    def test_allow_missing_is_never_accepted_for_the_generator_module(self):
        msg, _ = self.fails("--accept-licences", "--allow-missing", "insiliscope-viewer-module")
        self.assertIn("insiliscope-viewer-module", msg)
        self.assertIn("synth", msg)
        self.assertEqual(self.srv.requests, [])

    def test_unknown_only_and_allow_missing_names_are_refused(self):
        for opt in ("--only", "--allow-missing"):
            msg, _ = self.fails("--accept-licences", opt, "nope")
            self.assertIn("nope", msg)
        self.assertEqual(self.srv.requests, [])

    def test_a_failing_js_downloader_is_a_failure_row(self):
        self.node.code = 1
        msg, out = self.fails("--accept-licences")
        self.assertIn("cas12a-targeting", msg)
        self.assertIn("epfl-dh", msg)
        self.assertIn("downloaded", self.table_row(out, "omnipose-bact-phase"))


class TestStepOffline(StepCase):
    def test_offline_with_nothing_present_fails_listing_the_sources_and_touches_no_network(self):
        msg, out = self.fails("--offline")
        for name in ("insiliscope-viewer-module", "omnipose-bact-phase", "cas12a-targeting", "epfl-dh"):
            self.assertIn(name, msg)
            self.assertIn("failed", self.table_row(out, name))
        self.assertEqual(self.srv.requests, [])
        self.assertEqual(self.node.calls, [])

    def test_a_smoke_like_config_needs_only_the_vendor_module(self):
        p = self.work / "vendor" / "insiliscope_module.js"
        p.parent.mkdir(parents=True)
        p.write_bytes(GEN)
        result, out = self.step("--offline", "--no-baseline", "--set", 'data.test_sets=["synth-test"]',
                                "--set", "data.ood_negatives=[]")
        self.assertIsNone(result)
        rows = out.split("download: summary")[1].strip().splitlines()
        self.assertEqual(len(rows), 1)
        self.assertIn("insiliscope-viewer-module", rows[0])
        self.assertEqual(self.srv.requests, [])
        self.assertEqual(self.node.calls, [])

    def test_a_source_outside_the_config_is_not_listed_missing_offline(self):
        msg, out = self.fails("--offline")
        self.assertIn("epfl-dh", msg)
        self.assertNotIn("epfl-extra", msg + out)

    def test_a_partly_present_dataset_names_its_missing_files(self):
        base = self.repo / "temp" / "sptPALM-Python" / "x"
        base.mkdir(parents=True)
        (base / "Cas_bf.tif").write_bytes(b"bf")
        msg, out = self.fails("--offline", "--only", "cas12a-targeting")
        row = self.table_row(out, "cas12a-targeting")
        self.assertIn("Cas_mask.tif", row)
        self.assertNotIn("Cas_bf.tif", row)

    def test_the_generator_module_cannot_be_allowed_missing_even_offline(self):
        msg, _ = self.fails("--offline", "--allow-missing", "omnipose-bact-phase")
        self.assertIn("insiliscope-viewer-module", msg)

    def test_offline_verifies_what_is_present_and_needs_no_acceptance(self):
        self.place_everything()
        result, out = self.step("--offline")
        self.assertIsNone(result)
        for name in ("insiliscope-viewer-module", "omnipose-bact-phase", "cas12a-targeting", "epfl-dh"):
            self.assertIn("verified", self.table_row(out, name))
        self.assertFalse((self.work / "data" / "licences_accepted.json").exists())

    def test_offline_checks_checksums_too(self):
        self.place_everything()
        (self.work / "data" / "baseline-models" / "bact_phase_omnitorch_0").write_bytes(b"Q" * len(WEIGHTS))
        msg, out = self.fails("--offline", "--only", "omnipose-bact-phase")
        self.assertIn("failed", self.table_row(out, "omnipose-bact-phase"))

    def test_offline_allows_a_missing_non_generator_source_when_named(self):
        self.place_everything()
        (self.repo / "temp" / "dh" / "stack.tif").unlink()
        result, out = self.step("--offline", "--allow-missing", "epfl-dh")
        self.assertIs(result, False)
        self.assertIn("failed", self.table_row(out, "epfl-dh"))
        self.assertIn("verified", self.table_row(out, "cas12a-targeting"))


class TestCliOptions(unittest.TestCase):
    def test_download_takes_ca_bundle_and_no_baseline(self):
        a = cli._parser().parse_args(["download", "--ca-bundle", "c.pem", "--no-baseline", "--only", "a",
                                      "--only", "b"])
        self.assertEqual((a.ca_bundle, a.no_baseline, a.only), (Path("c.pem"), True, ["a", "b"]))
        d = cli._parser().parse_args(["download"])
        self.assertEqual((d.ca_bundle, d.no_baseline, d.only), (None, False, []))

    def test_all_forwards_both_to_download_only(self):
        all_ns = cli._parser().parse_args(["all", "--no-baseline", "--ca-bundle", "c.pem", "--offline"])
        ns = cli.step_args(all_ns, "download")
        self.assertEqual((ns.no_baseline, ns.ca_bundle, ns.offline), (True, Path("c.pem"), True))
        for step in ("setup", "prepare", "synth"):
            other = cli.step_args(all_ns, step)
            self.assertIsNone(getattr(other, "ca_bundle", None), step)
        plain = cli.step_args(cli._parser().parse_args(["all"]), "download")
        self.assertEqual((plain.no_baseline, plain.ca_bundle), (False, None))


if __name__ == "__main__":
    unittest.main()

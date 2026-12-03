"""Source registry (spec §13.6): schema errors name the field, the enforcement of allowed use, the licence
acceptance record, and the shipped datasets.toml. No network, no data files."""
import contextlib
import hashlib
import io
import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

from segmodel import registry
from segmodel.config import ConfigError
from segmodel.log import SegmodelError

KIT = Path(__file__).resolve().parents[1]
SHA = "ab" * 32
SHA2 = "cd" * 32

FILE_SOURCE = f"""
[[source]]
name = "a-file"
kind = "file"
url = "https://example.org/a.bin"
sha256 = "{SHA}"
size_bytes = 10
dest = "vendor/a.bin"
licence = "MIT"
licence_url = "https://example.org/licence"
allowed_use = "generator"
citation = "Example et al. 2026"
doi = "10.1/x"
"""

DATASET_SOURCE = f"""
[[source]]
name = "a-set"
kind = "websmlm-dataset"
js_name = "js-a-set"
expect = [
  {{path = "x/a.tif", size_bytes = 3, sha256 = "{SHA}"}},
  {{path = "x/b.csv", size_bytes = 5, sha256 = "{SHA2}"}},
  {{path = "x/c.csv"}},
]
labels = "algorithm:fiji-watershed-macro"
pixel_size_nm = 119
licence = "CC-BY-4.0"
licence_url = "https://example.org/set"
licence_verified = true
allowed_use = "test"
citation = "Set authors"
"""


def lines_sha256(lines):
    return hashlib.sha256("".join(line + "\n" for line in sorted(lines)).encode()).hexdigest()


class RegistryCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)

    def load(self, text):
        p = self.tmp / "datasets.toml"
        p.write_text(text, encoding="utf-8", newline="\n")
        return registry.load(p)

    def one(self, text=FILE_SOURCE):
        return next(iter(self.load(text).values()))

    def refused(self, text, *fragments):
        with self.assertRaises(ConfigError) as cm:
            self.load(text)
        for f in fragments:
            self.assertIn(f, str(cm.exception))
        return str(cm.exception)


class TestSchema(RegistryCase):
    def test_both_kinds_load(self):
        reg = self.load(FILE_SOURCE + DATASET_SOURCE)
        self.assertEqual(list(reg), ["a-file", "a-set"])
        f, d = reg["a-file"], reg["a-set"]
        self.assertEqual((f.kind, f.url, f.sha256, f.size_bytes, f.dest), ("file", "https://example.org/a.bin", SHA, 10,
                                                                          "vendor/a.bin"))
        self.assertEqual((f.licence, f.allowed_use, f.citation, f.doi, f.licence_verified),
                         ("MIT", "generator", "Example et al. 2026", "10.1/x", False))
        self.assertEqual((d.kind, d.js_name, d.labels, d.pixel_size_nm, d.licence_verified),
                         ("websmlm-dataset", "js-a-set", "algorithm:fiji-watershed-macro", 119, True))
        self.assertEqual([(e.path, e.size_bytes, e.sha256) for e in d.expect],
                         [("x/a.tif", 3, SHA), ("x/b.csv", 5, SHA2), ("x/c.csv", None, None)])

    def test_expect_paths_lie_under_temp_of_the_repo(self):
        d = self.one(DATASET_SOURCE)
        base = self.tmp / "temp" / "x"
        self.assertEqual(d.expect_paths(self.tmp), [base / "a.tif", base / "b.csv", base / "c.csv"])

    def test_bad_name_pattern(self):
        for bad in ("Bad_Name", "", "x" * 33, "has space", "abc\\n"):
            self.refused(FILE_SOURCE.replace('name = "a-file"', f'name = "{bad}"'), "name")

    def test_unknown_kind(self):
        self.refused(FILE_SOURCE.replace('kind = "file"', 'kind = "archive"'), "kind", "archive")

    def test_unknown_allowed_use(self):
        self.refused(FILE_SOURCE.replace('"generator"', '"publish"'), "allowed_use", "publish")

    def test_missing_sha256_for_a_file(self):
        self.refused(FILE_SOURCE.replace(f'sha256 = "{SHA}"\n', ""), "sha256", "a-file")

    def test_malformed_sha256(self):
        self.refused(FILE_SOURCE.replace(SHA, "XYZ"), "sha256")
        self.refused(FILE_SOURCE.replace(SHA, SHA.upper()), "sha256")

    def test_missing_required_fields_each_named(self):
        for key in ("url", "size_bytes", "dest", "licence", "licence_url", "allowed_use"):
            text = "\n".join(line for line in FILE_SOURCE.splitlines() if not line.startswith(key + " ="))
            self.refused(text, key)

    def test_a_file_source_may_carry_labels_and_pixel_size(self):
        f = self.one(FILE_SOURCE + 'labels = "human:masks"\npixel_size_nm = 79\n')
        self.assertEqual((f.kind, f.labels, f.pixel_size_nm), ("file", "human:masks", 79))
        self.assertEqual((self.one(FILE_SOURCE).labels, self.one(FILE_SOURCE).pixel_size_nm), ("", None))
        self.refused(FILE_SOURCE + "pixel_size_nm = -1\n", "pixel_size_nm")
        self.refused(FILE_SOURCE + 'labels = ""\n', "labels")

    def test_a_field_of_the_other_kind_is_refused(self):
        self.refused(DATASET_SOURCE.replace('js_name = "js-a-set"', 'js_name = "js-a-set"\nurl = "https://x.org/a"'),
                     "url", "websmlm-dataset")
        self.refused(FILE_SOURCE + 'js_name = "x"\n', "js_name", "file")

    def test_unknown_field_and_unknown_top_level_key(self):
        self.refused(FILE_SOURCE + 'colour = "red"\n', "colour")
        self.refused('version = 1\n' + FILE_SOURCE, "version")

    def test_wrong_types(self):
        self.refused(FILE_SOURCE.replace("size_bytes = 10", 'size_bytes = "10"'), "size_bytes")
        self.refused(FILE_SOURCE.replace("size_bytes = 10", "size_bytes = 0"), "size_bytes")
        self.refused(FILE_SOURCE + "licence_verified = 1\n", "licence_verified")
        self.refused(DATASET_SOURCE.replace("pixel_size_nm = 119", "pixel_size_nm = -1"), "pixel_size_nm")

    def test_duplicate_names(self):
        self.refused(FILE_SOURCE + FILE_SOURCE, "a-file", "twice")

    def test_dest_and_expect_paths_stay_relative_and_legal(self):
        for bad in ("../x.bin", "/abs.bin", "a\\\\b.bin", "a/../../b", "con.bin", "a//b"):
            self.refused(FILE_SOURCE.replace("vendor/a.bin", bad), "dest")
        for bad in ("../x.tif", "/abs.tif", "x/NUL"):
            self.refused(DATASET_SOURCE.replace("x/c.csv", bad), "expect")

    def test_dataset_needs_js_name_and_expect(self):
        self.refused(DATASET_SOURCE.replace('js_name = "js-a-set"\n', ""), "js_name")
        text = DATASET_SOURCE.replace(DATASET_SOURCE[DATASET_SOURCE.index("expect = ["):DATASET_SOURCE.index("labels")],
                                      "expect = []\n")
        self.refused(text, "expect")
        self.refused(DATASET_SOURCE.replace('{path = "x/c.csv"}', '{sha256 = "' + SHA + '"}'), "expect", "path")

    def test_unreadable_and_invalid_files(self):
        with self.assertRaises(ConfigError):
            registry.load(self.tmp / "absent.toml")
        self.refused("[[source]\n", "TOML")


class TestShippedRegistry(unittest.TestCase):
    def setUp(self):
        self.reg = registry.load(KIT / "datasets.toml")

    def test_the_sources(self):
        self.assertEqual(list(self.reg), ["insiliscope-viewer-module", "omnipose-bact-phase", "cas12a-targeting",
                                          "cas12a-scrambled", "epfl-as-ld", "epfl-as-hd", "epfl-dh",
                                          "deepbacs-ecoli-bf-train", "deepbacs-ecoli-bf-test"])
        self.assertEqual({n: s.allowed_use for n, s in self.reg.items()},
                         {"insiliscope-viewer-module": "generator", "omnipose-bact-phase": "baseline",
                          "cas12a-targeting": "test", "cas12a-scrambled": "test", "epfl-as-ld": "ood-negative",
                          "epfl-as-hd": "ood-negative", "epfl-dh": "ood-negative",
                          "deepbacs-ecoli-bf-train": "train", "deepbacs-ecoli-bf-test": "test"})
        self.assertEqual([n for n, s in self.reg.items() if s.allowed_use == "train"], ["deepbacs-ecoli-bf-train"])

    def test_deepbacs_is_one_pinned_zip_listed_once_per_use(self):
        t, s = self.reg["deepbacs-ecoli-bf-train"], self.reg["deepbacs-ecoli-bf-test"]
        for src in (t, s):
            self.assertEqual((src.kind, src.licence, src.licence_verified, src.labels, src.pixel_size_nm),
                             ("file", "CC-BY-4.0", True, "human:manual-instance-masks", 79))
            self.assertEqual(src.licence_url, "https://creativecommons.org/licenses/by/4.0/legalcode")
            self.assertEqual(src.doi, "10.1038/s42003-022-03634-z")
            self.assertIn("Spahn et al.", src.citation)
            self.assertIn("Commun. Biol. 5:688 (2022)", src.citation)
            self.assertIn("10.5281/zenodo.5550935", src.citation)
        self.assertEqual((t.url, t.sha256, t.size_bytes, t.dest), (s.url, s.sha256, s.size_bytes, s.dest))
        self.assertEqual(t.sha256, "f812a2f814c3875c78fcc1609a2e9b34c916c7a9911abbf8117f423536ef1c17")
        self.assertEqual(t.size_bytes, 555573806)
        self.assertEqual(t.dest, "data/raw/deepbacs-ecoli-bf/DeepBacs_Data_Segmentation_E.coli_Brightfield_dataset.zip")

    def test_the_credit_for_the_model_file_comes_from_the_registry(self):
        a = registry.attribution(self.reg["deepbacs-ecoli-bf-train"])
        self.assertEqual(a["doi"], "10.1038/s42003-022-03634-z")
        for part in ("Spahn", "Heilemann", "10.5281/zenodo.5550935", "CC-BY-4.0",
                     "https://creativecommons.org/licenses/by/4.0/legalcode", "derived"):
            self.assertIn(part, a["text"])
        # a test-only source is credited too, but is not described as training data
        self.assertNotIn("derived", registry.attribution(self.reg["deepbacs-ecoli-bf-test"])["text"])

    def test_the_generator_module_is_pinned(self):
        s = self.reg["insiliscope-viewer-module"]
        self.assertEqual(s.kind, "file")
        self.assertEqual(s.url, "https://raw.githubusercontent.com/kjamartens/insiliscope/"
                                "a3088e84d7ad170df08068bcde8d890aa11b299e/web/insiliscope_module.js")
        self.assertEqual(s.sha256, "2187b88e841cf9eb9e9f5536d7ea6a844e315ca032372dba4e60ffbec255c2a5")
        self.assertEqual((s.size_bytes, s.dest), (3351627, "vendor/insiliscope_module.js"))
        self.assertEqual(s.licence, "BSD-3-Clause; embeds FPbase data CC BY-SA 4.0")

    def test_omnipose_weights(self):
        s = self.reg["omnipose-bact-phase"]
        self.assertEqual(s.url, "https://raw.githubusercontent.com/kevinjohncutler/omnipose-models/main/"
                                "bact_phase_omnitorch_0")
        self.assertEqual((s.size_bytes, s.dest, s.licence), (26556243, "data/baseline-models/bact_phase_omnitorch_0",
                                                             "LicenseRef-Omnipose-NonCommercial"))
        self.assertRegex(s.sha256, r"^[0-9a-f]{64}$")
        self.assertEqual(s.doi, "10.1038/s41592-022-01639-4")

    def test_cas12a_delegation_names_and_facts(self):
        t, s = self.reg["cas12a-targeting"], self.reg["cas12a-scrambled"]
        self.assertEqual((t.js_name, s.js_name), ("cas12a-segmentation", "cas12a-scrambled"))
        for src in (t, s):
            self.assertEqual((src.kind, src.licence, src.licence_verified, src.pixel_size_nm, src.labels),
                             ("websmlm-dataset", "CC-BY-4.0", True, 119, "algorithm:fiji-watershed-macro"))
            names = [Path(e.path).name for e in src.expect]
            self.assertEqual(len(names), 4)
            self.assertTrue(all(e.path.startswith("sptPALM-Python/experimental_data/") for e in src.expect))
            self.assertTrue(any("procBrightfield.tif" in n for n in names))
            self.assertTrue(any("segm.tif" in n for n in names))
            self.assertEqual(sum("localisations_part" in n for n in names), 2)
            self.assertTrue(all(e.sha256 and e.size_bytes for e in src.expect))

    def test_epfl_movies_are_out_of_distribution_negatives_with_an_unverified_licence(self):
        for name in ("epfl-as-ld", "epfl-as-hd", "epfl-dh"):
            s = self.reg[name]
            self.assertEqual((s.js_name, s.pixel_size_nm, s.licence_verified), (name, 100, False))
            self.assertEqual(s.licence, "LicenseRef-EPFL-SMLM-2016 (terms on the challenge page; not verified)")
            self.assertEqual(s.doi, "10.1038/s41592-019-0364-4")
            self.assertEqual(len(s.expect), 1)
        self.assertEqual(self.reg["epfl-as-ld"].expect[0].sha256,
                         "324724e4d8015614c88e674cd7438fb0f5e1092b3d5b53ece033c6e774c01977")
        self.assertEqual(self.reg["epfl-as-hd"].expect[0].sha256,
                         "7a3aff3fdffde322c094d9c86c34dd26da9c79cecc7fab4bccf868eb46f78e60")
        self.assertIsNone(self.reg["epfl-dh"].expect[0].sha256)  # the JS registry has none: existence only

    def test_every_source_carries_its_citation_data(self):
        for s in self.reg.values():
            self.assertTrue(s.licence_url.startswith("https://"), s.name)
            self.assertTrue(s.citation, s.name)

    def test_only_the_deepbacs_train_source_is_trainable(self):
        for name, s in self.reg.items():
            if name == "deepbacs-ecoli-bf-train":
                self.assertIs(registry.require_use(s, "train"), s)
                with self.assertRaises(ConfigError):     # one registered use: never as a test set
                    registry.require_use(s, "test")
                continue
            with self.assertRaises(ConfigError):
                registry.require_use(s, "train")
        with self.assertRaises(ConfigError):             # the held-out frames can never be a train source
            registry.require_use(self.reg["deepbacs-ecoli-bf-test"], "train")


class TestRequireUse(RegistryCase):
    def src(self, use, licence, verified):
        return self.one(FILE_SOURCE.replace('"generator"', f'"{use}"').replace('"MIT"', f'"{licence}"')
                        + f"licence_verified = {str(verified).lower()}\n")

    def test_the_registered_use_is_allowed_and_returns_the_source(self):
        for use in ("test", "baseline", "generator", "ood-negative"):
            s = self.src(use, "GPL-2.0", False)
            self.assertIs(registry.require_use(s, use), s)

    def test_another_use_is_refused_naming_both(self):
        s = self.src("baseline", "MIT", True)
        with self.assertRaises(ConfigError) as cm:
            registry.require_use(s, "train")
        self.assertIn("baseline", str(cm.exception))
        self.assertIn("train", str(cm.exception))

    def test_train_needs_a_verified_licence_from_the_allow_list(self):
        for lic in ("MIT", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "CC0-1.0", "CC-BY-4.0"):
            s = self.src("train", lic, True)
            self.assertIs(registry.require_use(s, "train"), s)
            with self.assertRaises(ConfigError) as cm:
                registry.require_use(self.src("train", lic, False), "train")
            self.assertIn("verified", str(cm.exception))
        for lic in ("GPL-2.0", "CC-BY-NC-4.0", "BSD-3-Clause; embeds CC BY-SA 4.0",
                    "LicenseRef-Omnipose-NonCommercial"):
            with self.assertRaises(ConfigError) as cm:
                registry.require_use(self.src("train", lic, True), "train")
            self.assertIn(lic, str(cm.exception))

    def test_an_unknown_use_is_a_programming_error(self):
        with self.assertRaises(ValueError):
            registry.require_use(self.src("test", "MIT", True), "publish")


class TestAccept(RegistryCase):
    def setUp(self):
        super().setUp()
        self.path = self.tmp / "data" / "licences_accepted.json"
        reg = self.load(FILE_SOURCE + DATASET_SOURCE)
        self.f, self.d = reg["a-file"], reg["a-set"]
        self.asked = []

    def ask(self, answer="yes"):
        def ask(prompt):
            self.asked.append(prompt)
            return answer
        return ask

    def run_accept(self, sources, flag=False, interactive=False, answer="yes"):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            new = registry.accept(sources, self.path, flag, self.ask(answer), interactive)
        return new, out.getvalue()

    def records(self):
        return json.loads(self.path.read_text(encoding="utf-8"))

    def test_non_interactive_without_the_flag_fails_and_writes_nothing(self):
        with self.assertRaises(SegmodelError) as cm:
            self.run_accept([self.f])
        self.assertIn("a-file", str(cm.exception))
        self.assertIn("--accept-licences", str(cm.exception))
        self.assertFalse(self.path.exists())
        self.assertEqual(self.asked, [])

    def test_the_flag_records_name_licence_sha256_and_time(self):
        new, out = self.run_accept([self.f, self.d], flag=True)
        recs = self.records()
        self.assertEqual(recs, new)
        self.assertEqual([r["name"] for r in recs], ["a-file", "a-set"])
        self.assertEqual(recs[0]["licence"], "MIT")
        self.assertEqual(recs[0]["sha256"], SHA)
        self.assertEqual(recs[1]["licence"], "CC-BY-4.0")
        self.assertEqual(set(recs[0]), {"name", "licence", "sha256", "accepted_at"})
        self.assertIsNotNone(datetime.fromisoformat(recs[0]["accepted_at"]).tzinfo)
        self.assertEqual(self.asked, [])

    def test_a_dataset_records_the_sha256_of_its_sorted_registered_file_lines(self):
        self.run_accept([self.d], flag=True)
        want = lines_sha256([f"{SHA}  x/a.tif", f"{SHA2}  x/b.csv"])  # x/c.csv has no sha256: not in the lines
        self.assertEqual(self.records()[0]["sha256"], want)
        self.assertEqual(self.d.record_sha256, want)

    def test_a_dataset_with_no_checksum_at_all_records_an_empty_sha256(self):
        d = self.one(DATASET_SOURCE.replace(f', sha256 = "{SHA}"', "").replace(f', sha256 = "{SHA2}"', ""))
        self.assertEqual(d.record_sha256, "")
        _, out = self.run_accept([d], flag=True)
        self.assertEqual(self.records()[0]["sha256"], "")
        self.assertIn("none registered", out)

    def test_the_licence_block_names_licence_url_use_citation_and_size(self):
        _, out = self.run_accept([self.f, self.d], flag=True)
        for text in ("a-file", "MIT", "https://example.org/a.bin", "generator", "Example et al. 2026", "10 bytes",
                     "a-set", "CC-BY-4.0", "https://example.org/set", "test", "Set authors", "8 bytes"):
            self.assertIn(text, out)

    def test_an_accepted_source_is_not_asked_again(self):
        self.run_accept([self.f], flag=True)
        before = self.path.read_text(encoding="utf-8")
        new, out = self.run_accept([self.f], interactive=False)  # no flag, no terminal: nothing to accept
        self.assertEqual(new, [])
        self.assertEqual(self.asked, [])
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)

    def test_a_changed_licence_or_sha256_asks_again_and_replaces_the_record(self):
        self.run_accept([self.f], flag=True)
        other = self.one(FILE_SOURCE.replace('"MIT"', '"Apache-2.0"'))
        with self.assertRaises(SegmodelError):
            self.run_accept([other])
        new, _ = self.run_accept([other], interactive=True)
        self.assertEqual(len(self.asked), 1)
        self.assertIn("a-file", self.asked[0])
        recs = self.records()
        self.assertEqual([(r["name"], r["licence"]) for r in recs], [("a-file", "Apache-2.0")])
        self.assertEqual(new, recs)
        again = self.one(FILE_SOURCE.replace('"MIT"', '"Apache-2.0"').replace(SHA, SHA2))
        with self.assertRaises(SegmodelError):
            self.run_accept([again])
        self.run_accept([again], interactive=True)
        self.assertEqual(self.records()[0]["sha256"], SHA2)
        self.assertEqual(len(self.asked), 2)

    def test_interactive_yes_records_and_anything_else_refuses(self):
        new, _ = self.run_accept([self.f], interactive=True, answer=" YES ")
        self.assertEqual([r["name"] for r in new], ["a-file"])
        self.path.unlink()
        for answer in ("no", "", "y"):
            with self.assertRaises(SegmodelError) as cm:
                self.run_accept([self.f], interactive=True, answer=answer)
            self.assertIn("a-file", str(cm.exception))
            self.assertFalse(self.path.exists())

    def test_only_the_sources_that_need_it_are_asked(self):
        self.run_accept([self.f], flag=True)
        self.run_accept([self.f, self.d], interactive=True)
        self.assertEqual(len(self.asked), 1)
        self.assertIn("a-set", self.asked[0])
        self.assertEqual([r["name"] for r in self.records()], ["a-file", "a-set"])

    def test_a_damaged_record_file_is_reported(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_text("{not json", encoding="utf-8")
        with self.assertRaises(SegmodelError) as cm:
            self.run_accept([self.f], flag=True)
        self.assertIn("licences_accepted.json", str(cm.exception))


if __name__ == "__main__":
    unittest.main()

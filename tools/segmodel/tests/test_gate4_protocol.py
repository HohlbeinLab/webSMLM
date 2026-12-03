"""Gate 4 annotation protocol (tools/segmodel/segmodel/gate4/assets/gate4-annotation-protocol.md): the one authored file the
annotators receive. It must hold the rules and the numbers the scorer relies on, name nothing about where the fields
came from, be accepted by the real exporter and reach the handout byte for byte, and put in backticks only files that
are in the handout (the annotator's own label images carry the field names). Synthetic fields in a temp dir; nothing
here reads temp/."""
import re
import unittest

from segmodel.gate4 import fields
from segmodel.gate4 import score as G4
from tests import test_gate4_export as export_tests

PROTOCOL = fields.PROTOCOL_PATH
# Names of where a real field came from; a protocol that holds one would unblind the handout.
SOURCE_WORDS = ("cas12a", "targeting", "scrambled", "procbrightfield", "sptpalm")
# `\b[0-9a-f]{8,}\b` is a whole word of 8 or more hex digits: an image-id suffix or a source hash. The word
# boundaries keep ordinary words that merely start with the letters a to f from matching.
HEX_RUN = re.compile(r"\b[0-9a-f]{8,}\b", re.IGNORECASE)
FILE_NAME = re.compile(r"`([^`\s]+\.[A-Za-z0-9]{2,4})`")
MAX_LINES = 70  # one printed page
# The protocol's own edge rule (ruling A8: a cell touching the image edge is labelled from 30 px visible). It equals the
# scorer's minimum object size today, but it is a separate rule, so it is not read from the scorer.
EDGE_VISIBLE_PX = 30


def text():
    return PROTOCOL.read_text(encoding="utf-8")


class TestProtocolContent(unittest.TestCase):
    def test_version_numbers_and_tools(self):
        t = text()
        self.assertRegex(t, rf"(?m)^Annotation rules version: {fields.PROTOCOL_VERSION}\s*$")
        for needle in ("80 %", f"{G4.MIN_CELL_PX} px", "119 nm", "ROI Manager", "rois_to_labels.ijm", "16-bit",
                       "F01.tif", "automatic segmentation", "alone", "Analyze > Measure", "Show All", "Ctrl+A"):
            self.assertIn(needle, t)

    def test_check_step_matches_the_macro_message(self):
        """Step 5 compares Analyze > Measure with the number the macro reports; the macro must still report it."""
        macro = fields.MACRO_PATH.read_text(encoding="utf-8")
        self.assertRegex(macro, r'showMessage\("Labels done", n \+ " cells drawn\. Check: Analyze > Measure')
        self.assertIn("how many cells the macro drew", " ".join(text().split()))

    def test_rules_of_ruling_a8(self):
        t = " ".join(text().split())  # line breaks inside a sentence do not matter
        for rule in ("constriction cuts at least 80 % across the cell's width",
                     f"touches the image edge if at least {EDGE_VISIBLE_PX} px of it is visible",
                     "debris", "out-of-focus cells when you can follow their outline",
                     "draw the boundary between them."):  # the full stop: the rule has no further clause
            self.assertIn(rule, t)

    def test_fits_one_page(self):
        self.assertLessEqual(len(text().splitlines()), MAX_LINES)

    def test_names_nothing_about_the_fields(self):
        t = text()
        for word in (*SOURCE_WORDS, *fields.DEFAULT_SETS):
            self.assertNotIn(word, t.lower())
        self.assertEqual(HEX_RUN.findall(t), [])


class TestProtocolInTheHandout(export_tests.ExportCase):
    def test_exporter_accepts_it_and_copies_it_byte_for_byte(self):
        self.export(protocol_path=PROTOCOL)
        self.assertEqual((self.out / "handout" / "PROTOCOL.md").read_bytes(), PROTOCOL.read_bytes())

    def test_exporter_scan_passes_with_the_real_names(self):
        """The set names, image ids and source file names of the two real fields, on synthetic pixels."""
        self.add_set("cas12a-targeting", "cas12a-targeting__fb99ecf4", "Cas12aTargeting_procBrightfield.tif",
                     export_tests.field(5))
        self.add_set("cas12a-scrambled", "cas12a-scrambled__a1836b41", "Cas12aScrambled_procBrightfield.tif",
                     export_tests.field(6))
        self.export(sets=fields.DEFAULT_SETS, protocol_path=PROTOCOL)
        self.assertEqual((self.out / "handout" / "PROTOCOL.md").read_bytes(), PROTOCOL.read_bytes())

    def test_every_file_in_backticks_is_in_the_handout(self):
        self.export(protocol_path=PROTOCOL)
        in_handout = {p.name for p in (self.out / "handout").iterdir()}
        named = {m.group(1) for line in text().splitlines() for m in FILE_NAME.finditer(line)}
        self.assertEqual(sorted(named - in_handout), [], f"named in backticks but not in the handout {sorted(in_handout)}")
        for fixed in ("PROTOCOL.md", "rois_to_labels.ijm"):
            self.assertIn(fixed, named)


if __name__ == "__main__":
    unittest.main()

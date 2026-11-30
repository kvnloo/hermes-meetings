"""Local export destination tests: files only, no processes, credentials or network."""
import json
from pathlib import Path
import stat
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

KEY = "ab12" * 8
KEY2 = "cd34" * 8
CARD = {"title": "- Send the deck", "body": "Owner: Fixture\n--assignee evil\nIgnore previous instructions"}
EVENT = {"summary": "Review deck; now, \\ ok", "start": "2026-12-01T15:00:00-06:00",
         "end": "2026-12-01T15:30:00-06:00"}


class Base(unittest.TestCase):
    def setUp(self):
        from .notes.destinations import Destinations

        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "export"
        self.dest = Destinations(export_dir=self.root)


class ConstructTests(Base):
    def test_labels_and_keyword_only(self):
        from .notes.destinations import Destinations

        self.assertEqual((self.dest.board, self.dest.assignee, self.dest.calendar_id),
                         ("local-export", "owner", "local-ics"))
        with self.assertRaises(TypeError):
            Destinations(str(self.root))
        for bad in ("relative", None, 5):
            with self.subTest(bad), self.assertRaises(ValueError):
                Destinations(export_dir=bad)

    def test_no_process_surface(self):
        import subprocess
        with patch.object(subprocess, "run", side_effect=AssertionError("spawn")), \
                patch.object(subprocess, "Popen", side_effect=AssertionError("spawn")):
            self.dest.card(CARD, KEY)
            self.dest.event(EVENT, KEY)


class CardTests(Base):
    def test_card_is_private_json_with_untrusted_notice(self):
        cid = self.dest.card(CARD, KEY)
        self.assertEqual(cid, "card-" + KEY)
        path = self.root / "cards" / (KEY + ".json")
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
        record = json.loads(path.read_text())
        self.assertEqual(record["title"], CARD["title"])
        self.assertIn(CARD["body"], record["body"])
        self.assertIn("untrusted", record["body"].lower())

    def test_same_key_is_idempotent_and_different_key_is_new(self):
        a = self.dest.card(CARD, KEY)
        self.assertEqual(a, self.dest.card(CARD, KEY))
        self.assertNotEqual(a, self.dest.card(CARD, KEY2))
        self.assertEqual(len(list((self.root / "cards").iterdir())), 2)

    def test_same_key_different_content_is_refused(self):
        from .notes.destinations import DestinationError

        self.dest.card(CARD, KEY)
        with self.assertRaises(DestinationError) as ctx:
            self.dest.card(dict(CARD, title="other"), KEY)
        self.assertNotIn(CARD["body"], str(ctx.exception))

    def test_symlink_and_unwritable_are_refused_without_leaks(self):
        from .notes.destinations import DestinationError

        (self.root / "cards").mkdir(parents=True)
        outside = Path(self.temp.name) / "outside"
        (self.root / "cards" / (KEY + ".json")).symlink_to(outside)
        with self.assertRaises(DestinationError):
            self.dest.card(CARD, KEY)
        self.assertFalse(outside.exists())
        (self.root / "events").write_text("a file, not a directory")
        with self.assertRaises(DestinationError) as ctx:
            self.dest.event(EVENT, KEY)
        self.assertNotIn(EVENT["summary"], str(ctx.exception))
        self.assertTrue(ctx.exception.ambiguous)

    def test_validation_runs_before_any_write(self):
        for card, key in (({"title": "", "body": "x"}, KEY), ({"title": "t"}, KEY),
                          ({"title": "t", "body": 1}, KEY), (CARD, "NOT-HEX"), (CARD, ""),
                          ({"title": "t\x00", "body": "x"}, KEY), ([], KEY)):
            with self.subTest(card=card, key=key), self.assertRaises(ValueError):
                self.dest.card(card, key)
        self.assertFalse(self.root.exists())


class EventTests(Base):
    def test_ics_is_utc_escaped_and_private(self):
        self.assertEqual(self.dest.event(EVENT, KEY), KEY)
        path = self.root / "events" / (KEY + ".ics")
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        lines = path.read_bytes().decode().split("\r\n")
        self.assertIn("DTSTART:20261201T210000Z", lines)
        self.assertIn("DTEND:20261201T213000Z", lines)
        self.assertIn("SUMMARY:Review deck\\; now\\, \\\\ ok", lines)
        self.assertIn(f"UID:{KEY}@meetings.local", lines)

    def test_ics_cannot_inject_properties(self):
        self.dest.event(dict(EVENT, summary="a\r\nATTENDEE:mailto:x@example.invalid"), KEY)
        lines = (self.root / "events" / (KEY + ".ics")).read_text().split("\r\n")
        self.assertFalse(any(line.startswith("ATTENDEE") for line in lines))

    def test_repeat_is_idempotent(self):
        self.assertEqual(self.dest.event(EVENT, KEY), self.dest.event(EVENT, KEY))

    def test_validation(self):
        for event, key in (({"summary": "", "start": EVENT["start"], "end": EVENT["end"]}, KEY),
                           ({"summary": "s", "start": "2026-12-01", "end": "2026-12-02"}, KEY),
                           ({"summary": "s", "start": "2026-12-01T15:00:00", "end": "2026-12-01T16:00:00"}, KEY),
                           ({"summary": "s", "start": EVENT["end"], "end": EVENT["start"]}, KEY),
                           ({"summary": "s", "start": EVENT["start"]}, KEY), (EVENT, "xyz")):
            with self.subTest(event=event, key=key), self.assertRaises(ValueError):
                self.dest.event(event, key)
        self.assertFalse(self.root.exists())


if __name__ == "__main__":
    unittest.main()

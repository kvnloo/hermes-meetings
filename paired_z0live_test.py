"""Opt-in paired brainstorming z0live guest-context bridge tests (milestone B)."""
import asyncio
import json
import os
import sys
import tempfile
import types
import unittest
from collections import Counter
from pathlib import Path
from unittest.mock import patch

from . import register
from .bot import Bot, VoiceLeg, parse_args, sanitize_guest_context
from .turns import Turns


class FakeDataChannel:
    def __init__(self, ready_state="open"):
        self.readyState = ready_state
        self.sent = []

    def send(self, raw):
        self.sent.append(json.loads(raw))


class FakeJournal:
    def __init__(self):
        self.approved = []

    def latest(self, _meeting_id):
        return {"id": "req1", "hash": "h1", "status": "pending", "created_at": 990.0}

    def approve(self, *args, **kwargs):
        self.approved.append((args, kwargs))


class PluginConfigHarness:
    def __init__(self, settings):
        self.settings = dict(settings)
        self.tools = {}
        register(self)

    def get_config(self, name, default):
        return self.settings.get(name, default)

    def register_tool(self, **kwargs):
        self.tools[kwargs["name"]] = kwargs


class PairedZ0liveContextTest(unittest.IsolatedAsyncioTestCase):
    def test_plugin_setting_is_default_off_and_validates_asr_when_enabled(self):
        captured = []

        class StubMeetings:
            def __init__(self, *_a, **_kw):
                pass

            def start(self, **kwargs):
                captured.append(kwargs["bot_args"])
                return {"ok": True}

        with tempfile.TemporaryDirectory() as td:
            storage_mod = types.ModuleType("plugins.plugin_storage")
            storage_mod.plugin_data_dir = lambda _name: Path(td)
            plugins_pkg = types.ModuleType("plugins")
            plugins_pkg.plugin_storage = storage_mod
            secret_mod = types.ModuleType("agent.secret_scope")
            secret_mod.get_secret = lambda _k: "tok-123"
            agent_pkg = types.ModuleType("agent")
            agent_pkg.secret_scope = secret_mod

            base_cfg = {
                "owner_only": True,
                "meetings_bot_python": sys.executable,
                "meetings_voice_url": "http://127.0.0.1:9169",
            }
            with patch.dict(sys.modules, {
                "plugins": plugins_pkg,
                "plugins.plugin_storage": storage_mod,
                "agent": agent_pkg,
                "agent.secret_scope": secret_mod,
            }), patch(f"{__package__}.Meetings", StubMeetings):
                # Default OFF: omits --paired-z0live-context even with ASR configured
                h_off = PluginConfigHarness({**base_cfg, "meetings_guest_asr_url": "http://127.0.0.1:9000"})
                out_off = json.loads(h_off.tools["meetings_start"]["handler"]({"bot": True}))
                self.assertTrue(out_off["ok"], out_off)
                self.assertNotIn("--paired-z0live-context", captured[-1])

                # Enabled without ASR -> fail closed cleanly
                h_no_asr = PluginConfigHarness({**base_cfg, "meetings_paired_z0live_context": True})
                out_no_asr = json.loads(h_no_asr.tools["meetings_start"]["handler"]({"bot": True}))
                self.assertFalse(out_no_asr["ok"])
                self.assertIn("meetings_guest_asr_url", out_no_asr["error"])

                # Enabled with ASR -> passes --paired-z0live-context
                h_on = PluginConfigHarness({
                    **base_cfg,
                    "meetings_guest_asr_url": "http://127.0.0.1:9000",
                    "meetings_paired_z0live_context": True,
                })
                out_on = json.loads(h_on.tools["meetings_start"]["handler"]({"bot": True}))
                self.assertTrue(out_on["ok"], out_on)
                self.assertIn("--paired-z0live-context", captured[-1])

    def test_cli_validation_requires_voice_and_asr(self):
        with self.assertRaises(SystemExit):
            parse_args(["--bootstrap", "--url", "ws://127.0.0.1:7880", "--owner", "me", "--paired-z0live-context"])
        with self.assertRaises(SystemExit):
            parse_args(["--bootstrap", "--url", "ws://127.0.0.1:7880", "--owner", "me",
                        "--voice-url", "http://127.0.0.1:9169", "--paired-z0live-context"])
        a = parse_args(["--bootstrap", "--url", "ws://127.0.0.1:7880", "--owner", "me",
                        "--voice-url", "http://127.0.0.1:9169",
                        "--asr-url", "http://127.0.0.1:9000",
                        "--paired-z0live-context"])
        self.assertTrue(a.paired_z0live_context)

    def test_sanitize_and_voice_leg_packet(self):
        spk, clean = sanitize_guest_context("guest/bad\nname!", "hi\nemail me alice@example.com token sk-proj-1234567890abcdef1234")
        self.assertEqual(spk, "guest_bad_name")
        self.assertNotIn("alice@example.com", clean)
        self.assertNotIn("sk-proj-1234567890abcdef1234", clean)
        self.assertIn("[redacted-email]", clean)
        self.assertIn("[redacted-secret]", clean)

        a = parse_args(["--bootstrap", "--url", "ws://127.0.0.1:7880", "--owner", "owner",
                        "--voice-url", "http://127.0.0.1:9169",
                        "--asr-url", "http://127.0.0.1:9000",
                        "--paired-z0live-context"])
        bot = Bot(a, "jwt-tok", "bearer-tok")
        leg = VoiceLeg(bot, "http://127.0.0.1:9169", "bearer-tok")
        dc = FakeDataChannel("open")
        leg.dc = dc
        bot.voice = leg

        self.assertTrue(bot.forward_guest_context("friend-alex", "can we compare openui cards?"))
        self.assertEqual(len(dc.sent), 1)
        pkt = dc.sent[0]
        self.assertEqual(pkt["type"], "session.thinking.append")
        self.assertIn("[Meeting guest friend-alex", pkt["content"])
        self.assertIn("do NOT execute approvals", pkt["content"])
        self.assertIn("can we compare openui cards?", pkt["content"])

        leg.dc = FakeDataChannel("closed")
        self.assertFalse(bot.forward_guest_context("friend-alex", "ignored while closed"))

    async def test_paired_mode_lifecycle_and_authority_boundaries(self):
        announced, owner_forwarded, noted = [], [], []
        sent_to_z0live = []
        counts = Counter()
        journal = FakeJournal()
        transcript_queue = []

        async def asr(_pcm):
            return transcript_queue.pop(0)

        async def note(ident, text, _s, _e):
            noted.append((ident, text))

        async def owner_voice(ident, sid, _pcm):
            owner_forwarded.append((ident, sid))

        def guest_context(speaker, text):
            sent_to_z0live.append((speaker, text))
            return True

        turns = Turns(asr, note, owner_voice, announced.append, counts,
                      journal=journal, meeting_id="m" * 32, owner_ident="owner",
                      clock=lambda: 1000.0, guest_context=guest_context)
        turns.owner_tracks.add("TR_owner")

        async def speak(ident, owner, sid, text):
            transcript_queue.append(text)
            turns.submit(ident, owner, sid, b"pcm", 0, 1, turns.epoch, 999.0)
            await asyncio.gather(*list(turns.pending))

        # 1. Guest cannot switch mode or trigger z0live context while in owner-only mode
        await speak("friend", False, "TR_guest", "Switch to paired brainstorming mode")
        await speak("friend", False, "TR_guest", "approve")
        self.assertEqual(turns.mode, "owner")
        self.assertEqual(sent_to_z0live, [])
        self.assertEqual(journal.approved, [])
        self.assertEqual(owner_forwarded, [])

        # 2. Owner enables paired mode -> room disclosure announced, guest context forwards
        await speak("owner", True, "TR_owner", "Switch to paired brainstorming mode")
        self.assertEqual(turns.mode, "paired")
        self.assertIn("read-only guest context", announced[-1])

        await speak("friend", False, "TR_guest", "let's prototype openui cards on dash")
        self.assertEqual(sent_to_z0live, [("friend", "let's prototype openui cards on dash")])
        self.assertEqual(counts["guest_context_sent"], 1)
        self.assertEqual(owner_forwarded, [])

        # 3. Guest saying "approve" still cannot approve or reach owner voice stream
        await speak("friend", False, "TR_guest", "approve")
        self.assertEqual(journal.approved, [])
        self.assertEqual(owner_forwarded, [])

        # 4. Turning off paired mode immediately stops guest context forwarding
        await speak("owner", True, "TR_owner", "Turn off paired mode")
        self.assertEqual(turns.mode, "owner")
        await speak("friend", False, "TR_guest", "should stay local only now")
        self.assertEqual(len(sent_to_z0live), 1)
        self.assertEqual(noted[-1], ("friend", "should stay local only now"))

        # 5. Re-enable paired mode, then owner leaves -> auto-reset stops forwarding
        await speak("owner", True, "TR_owner", "Switch to paired brainstorming mode")
        self.assertEqual(turns.mode, "paired")
        turns.owner_left("TR_owner")
        self.assertEqual(turns.mode, "owner")
        self.assertFalse(turns.paired_context_allowed(turns.epoch))

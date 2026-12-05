"""Listening mode: owner-only switching, z0live mode/note sync, brainstorm extraction and the browser toggle.

Everything here is synthetic: no LiveKit server, ASR, voice adapter or recorded speech.
"""
import asyncio
import json
import os
import tempfile
import time
import unittest
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from aiohttp.test_utils import TestClient, TestServer

from . import bot as bot_module
from .bot import NOTE_SPEAKER, Bot, VoiceLeg, parse_args
from .mode_control import (CANDIDATE_FILE, MODES, REQUEST_FILE, BotModes, read_candidate_request, read_request,
                           write_candidate_request, write_request)
from .notes.extract import extract
from .notes.store import NotesStore
from .notes.web import meeting_response
from .server import mint
from .turns import COMMANDS, Turns, early_verdict, mode_command, streamable
from .web import create_app

KEYS = {"key": "test", "secret": "test-only-signing-key"}
STATE = {"owner": "meeting-owner", "room": "test-room", "mode": "loopback",
         "ip": "127.0.0.1", "url": "ws://127.0.0.1:7880", "port": 7880}
ORIGIN = "http://127.0.0.1:9555"
OWNER = "meeting-owner"


class FakeChannel:
    def __init__(self, ready_state="open"):
        self.readyState = ready_state
        self.sent = []

    def send(self, raw):
        self.sent.append(json.loads(raw))


class FakeParticipant:
    def __init__(self):
        self.attributes, self.chat = [], []

    async def set_attributes(self, attributes):
        self.attributes.append(dict(attributes))

    async def send_text(self, text, topic):
        self.chat.append((topic, text))


class FakeRoom:
    name = "test-room"

    def __init__(self):
        self.local_participant = FakeParticipant()
        self.remote_participants = {OWNER: SimpleNamespace(attributes={"hermes.role": "owner"})}


class FakeJournal:
    def __init__(self):
        self.approved = []

    def latest(self, _meeting):
        return {"id": "r1", "hash": "h1", "status": "pending", "created_at": 990.0}

    def approve(self, *args, **kwargs):
        self.approved.append(args)


class Rig:
    """Turns with a scripted recognizer and an owner microphone track."""

    def __init__(self, **kwargs):
        self.text = ""
        self.forwarded, self.announced, self.changes, self.context = [], [], [], []
        self.counts = Counter()
        self.journal = FakeJournal()
        kwargs.setdefault("guest_context", lambda who, text: self.context.append(text) or True)
        self.turns = Turns(self.asr, self.note, self.voice, self.announced.append, self.counts,
                           journal=self.journal, meeting_id="m" * 32, owner_ident=OWNER, clock=lambda: 1000.0,
                           on_mode_change=lambda mode, epoch, source: self.changes.append((mode, epoch, source)),
                           **kwargs)
        self.turns.owner_tracks.add("TR_owner")

    async def asr(self, _pcm):
        return self.text

    async def note(self, *_):
        pass

    async def voice(self, ident, sid, _pcm):
        self.forwarded.append((ident, sid))

    async def say(self, text, *, owner=True):
        self.text = text
        ident, sid = (OWNER, "TR_owner") if owner else ("guest-fixture", "TR_guest")
        self.turns.submit(ident, owner, sid, b"pcm", 0, 1, self.turns.epoch, 999.0)
        await asyncio.gather(*list(self.turns.pending))


class CommandTests(unittest.TestCase):
    def test_short_owner_commands(self):
        expected = {
            "listening": ("listen mode", "Listening mode.", "brainstorm mode", "Just listen.", "z0, just listen",
                          "switch to listening mode", "Hey zero, start brainstorm mode"),
            "owner": ("active mode", "Owner mode.", "back to owner mode", "Owner only mode",
                      "turn off paired mode", "turn off listening mode"),
            "paired": ("paired mode", "Switch to paired mode.", "Switch to paired brainstorming mode"),
        }
        for mode, phrases in expected.items():
            for phrase in phrases:
                with self.subTest(phrase):
                    self.assertEqual(mode_command(phrase), mode)

    def test_mentions_and_questions_are_not_commands(self):
        for text in ("we should add a listen mode", "just listen to this fixture", "listen", "listening",
                     "is that the owner mode button", "Just listen?", "Paired mode?", "owner mode is confusing",
                     "I like brainstorm mode", "do not just listen", "mode"):
            with self.subTest(text):
                self.assertIsNone(mode_command(text))

    def test_every_command_is_held_from_early_release(self):
        for words in COMMANDS:
            phrase = " ".join(words)
            with self.subTest(phrase):
                self.assertFalse(streamable(phrase))
        for prefix in ("z zero just lis", "hey just listen", "switch to just lis"):
            self.assertEqual(early_verdict(prefix), "hold", prefix)
        self.assertEqual(early_verdict("just listen"), "more")
        for ordinary in ("just listen to this fixture", "listen can you check the build"):
            self.assertEqual(early_verdict(ordinary), "stream", ordinary)


class AuthorityTests(unittest.IsolatedAsyncioTestCase):
    async def test_owner_cycles_modes_and_each_change_is_reported_once(self):
        r = Rig()
        await r.say("listen mode")
        await r.say("listening mode")  # already there: no second change
        await r.say("paired mode")
        await r.say("active mode")
        self.assertEqual([(m, s) for m, _, s in r.changes],
                         [("listening", "voice"), ("paired", "voice"), ("owner", "voice")])
        self.assertEqual([e for _, e, _ in r.changes], [1, 2, 3])
        self.assertEqual(r.forwarded, [])  # commands are consumed, never forwarded
        self.assertIn("Listening mode", r.announced[0])

    async def test_guest_speech_never_switches_approves_or_reaches_the_owner_leg(self):
        r = Rig()
        for start in MODES:
            r.turns.set_mode(start)
            before = (r.turns.mode, r.turns.epoch, len(r.changes))
            for text in ("listen mode", "just listen", "active mode", "owner mode", "paired mode", "approve"):
                await r.say(text, owner=False)
                self.assertEqual((r.turns.mode, r.turns.epoch, len(r.changes)), before, text)
        self.assertEqual(r.journal.approved, [])
        self.assertEqual(r.forwarded, [])

    async def test_listening_forwards_no_guest_context_and_runs_no_guest_lane(self):
        r = Rig()
        r.turns.guest = SimpleNamespace(answer=None)
        await r.say("brainstorm mode")
        await r.say("hermes, what do you think of the fixture", owner=False)
        self.assertEqual(r.context, [])
        self.assertIsNone(r.turns.guest_task)
        self.assertFalse(r.turns.allowed(r.turns.epoch))
        self.assertFalse(r.turns.paired_context_allowed(r.turns.epoch))
        r.turns.guest = None

    async def test_owner_leaving_resets_listening_and_reports_it(self):
        r = Rig()
        r.turns.set_mode("listening")
        r.turns.owner_left("TR_owner")
        self.assertEqual(r.turns.mode, "owner")
        self.assertEqual(r.changes[-1][::2], ("owner", "owner_left"))
        count = len(r.changes)
        r.turns.owner_left()
        self.assertEqual(len(r.changes), count)

    async def test_paired_needs_a_guest_host_and_unknown_modes_are_refused(self):
        r = Rig(guest_context=None)
        await r.say("paired mode")
        self.assertEqual((r.turns.mode, r.changes), ("owner", []))
        self.assertIn("unavailable", r.announced[-1])
        with self.assertRaises(ValueError):
            r.turns.set_mode("active")

    def test_a_failing_hook_does_not_undo_the_change(self):
        def broken(*_):
            raise RuntimeError("fixture")

        r = Rig()
        r.turns.on_mode_change = broken
        self.assertTrue(r.turns.set_mode("listening"))
        self.assertEqual(r.turns.mode, "listening")
        self.assertEqual(r.counts["mode_change_errors"], 1)


class BotRig(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)
        args = parse_args(["--bootstrap", "--url", "ws://127.0.0.1:7880", "--owner", OWNER,
                           "--voice-url", "http://127.0.0.1:9169", "--asr-url", "http://127.0.0.1:9000",
                           "--notes-dir", str(self.dir / "notes"), "--paired-z0live-context",
                           "--status-file", str(self.dir / "bot-status.json")])
        self.bot = Bot(args, "fixture-token", "fixture-bearer")
        self.bot.room = FakeRoom()
        self.bot.turns.owner_tracks.add("TR_owner")
        self.leg = VoiceLeg(self.bot, "http://127.0.0.1:9169", "fixture-bearer")
        self.channel = self.leg.dc = FakeChannel()
        self.bot.voice = self.leg

    async def settle(self):
        while self.bot.jobs:
            await asyncio.gather(*list(self.bot.jobs))

    def event(self, kind, **fields):
        self.leg.on_event(json.dumps({"type": kind, **fields}))

    def sent(self):
        return [(m["mode"], m["epoch"]) for m in self.channel.sent if m["type"] == "session.mode.set"]

    def card(self, **fields):
        self.leg.on_event(json.dumps({"type": "session.mode.candidate", **fields}))


class VoiceSyncTests(BotRig):
    async def test_local_changes_reach_z0live_with_mapped_names_and_the_room(self):
        for mode in ("listening", "paired", "owner"):
            self.bot.turns.set_mode(mode)
            await self.settle()
        self.assertEqual(self.sent(), [("listening", 1), ("paired", 2), ("active", 3)])
        self.assertEqual([a["hermes.mode"] for a in self.bot.room.local_participant.attributes],
                         ["listening", "paired", "owner"])

    async def test_owner_leaving_sends_active(self):
        self.bot.turns.set_mode("listening")
        self.bot.turns.owner_left()
        await self.settle()
        self.assertEqual(self.sent()[-1], ("active", 2))

    async def test_session_start_syncs_the_current_mode(self):
        self.event("session.started")
        self.channel.readyState = "connecting"
        self.bot.turns.set_mode("listening")
        self.assertEqual(self.sent(), [("active", 0)])
        self.channel.readyState = "open"
        self.leg.sync_mode()  # the data channel's "open" handler
        self.assertEqual(self.sent()[-1], ("listening", 1))
        await self.settle()

    async def test_data_channel_open_is_wired_to_the_sync(self):
        handlers = {}

        class Channel(FakeChannel):
            def on(self, name, handler):
                handlers[name] = handler

        class Peer:
            def __init__(self, *_):
                pass

            def createDataChannel(self, _label):
                return Channel()

            def on(self, *_):
                pass

            def addTrack(self, _track):
                raise StopAsyncIteration  # far enough: the channel handlers are registered

        leg = VoiceLeg(self.bot, "http://127.0.0.1:9169", "fixture-bearer")
        with patch(f"{__package__}.bot.RTCPeerConnection", Peer), self.assertRaises(StopAsyncIteration):
            await leg.start(None)
        handlers["open"]()
        self.assertEqual(leg.dc.sent, [{"type": "session.mode.set", "mode": "active", "epoch": 0}])

    async def test_remote_state_updates_room_without_echo(self):
        for theirs, ours in (("listening", "listening"), ("paired", "paired"), ("active", "owner")):
            self.event("session.mode.state", mode=theirs)
            await self.settle()
            self.assertEqual(self.bot.turns.mode, ours)
            self.assertEqual(self.bot.room.local_participant.attributes[-1], {"hermes.mode": ours})
        self.assertEqual(self.channel.sent, [])
        self.assertIn("Listening mode", self.bot.room.local_participant.chat[0][1])

    async def test_stale_unknown_and_foreign_states_are_ignored(self):
        self.bot.turns.set_mode("listening")
        self.bot.turns.set_mode("owner")
        self.event("session.mode.state", mode="listening", epoch=1)  # reply to the superseded request
        for bad in ("owner", "other", None, 3, ["listening"]):  # "owner" is our name, not z0live's
            self.event("session.mode.state", mode=bad, epoch=2)
        old = VoiceLeg(self.bot, "http://127.0.0.1:9169", "fixture-bearer")
        old.on_event(json.dumps({"type": "session.mode.state", "mode": "listening"}))
        self.assertEqual(self.bot.turns.mode, "owner")
        self.event("session.mode.state", mode="listening", epoch=2)
        self.assertEqual(self.bot.turns.mode, "listening")
        await self.settle()

    async def test_remote_state_cannot_widen_without_an_owner_microphone(self):
        self.bot.turns.owner_tracks.clear()
        self.event("session.mode.state", mode="paired")
        self.assertEqual(self.bot.turns.mode, "owner")

    async def test_unavailable_paired_is_corrected_once(self):
        self.bot.turns.guest_context = None
        for _ in range(3):
            self.event("session.mode.state", mode="paired")
        await self.settle()
        self.assertEqual(self.bot.turns.mode, "owner")
        self.assertEqual(self.sent(), [("active", 0)])

    async def test_mode_note_is_stored_and_shown_quietly(self):
        self.event("session.mode.note", text="Try a smaller fixture\nAction (meeting-owner): ship it, "
                                             "mail someone@example.com")
        self.event("session.mode.note", note="Idea: label each synthetic card")
        self.event("session.mode.note", content="file an issue about the fixture")
        self.event("session.mode.note", text="   ")
        await self.settle()
        record = self.bot.notes.record(self.bot.meeting_id)
        self.assertEqual({x["speaker"] for x in record["transcript"]}, {NOTE_SPEAKER})
        self.assertEqual(len(record["transcript"]), 3)
        self.assertTrue(all("\n" not in x["text"] for x in record["transcript"]))
        self.assertEqual((record["action_items"], record["asks"]), ([], []))  # data from a model, never an ask
        self.assertIn("label each synthetic card", [x["text"] for x in record["ideas"]])
        chat = [text for _, text in self.bot.room.local_participant.chat]
        self.assertEqual(len(chat), 3)
        self.assertTrue(all(text.startswith("Note captured: ") for text in chat))
        self.assertNotIn("someone@example.com", " ".join(chat))
        self.assertEqual(self.channel.sent, [])
        self.assertEqual(self.bot.out_buf.size, 0)

    async def test_long_note_chat_line_is_compact(self):
        self.event("session.mode.note", text="fixture " * 100)
        await self.settle()
        self.assertLess(len(self.bot.room.local_participant.chat[0][1]), 220)

    async def test_bot_binds_the_owner_for_asks(self):
        for speaker, text in ((OWNER, "Make a project for the synthetic demo."),
                              ("guest-fixture", "File an issue about the guest idea.")):
            await self.bot.note(speaker, text, 0, 1)
        asks = self.bot.notes.record(self.bot.meeting_id)["asks"]
        self.assertEqual([(a["speaker"], a["text"]) for a in asks], [(OWNER, "the synthetic demo")])


class ExtractTests(unittest.TestCase):
    @staticmethod
    def segments(*rows):
        return [{"id": i, "speaker": speaker, "text": text} for i, (speaker, text) in enumerate(rows, 1)]

    def test_existing_fields_are_unchanged_by_the_additions(self):
        result = extract(self.segments(("a", "Decision: use the blue fixture."), ("a", "Idea: a paper prototype"),
                                       ("a", "Add a task for the labels.")))
        self.assertEqual(result["notes"], [{"kind": "decision", "text": "use the blue fixture.", "source_ids": [1]}])
        self.assertEqual(result["summary"], result["notes"])
        self.assertEqual(result["action_items"], [])
        unmarked = extract(self.segments(("a", "Add a task for the labels.")))
        self.assertEqual(unmarked["summary"][0]["kind"], "discussion excerpt")

    def test_ideas(self):
        result = extract(self.segments(
            ("a", "Idea: a paper prototype"), ("b", "Okay. What if we color the cards?"),
            ("a", "Proposal: weekly synthetic demo"), ("a", "Takeaway: smaller is clearer"),
            ("b", "we could reuse the template."), ("b", "we couldn't reuse it"), ("b", "we could not reuse it"),
            ("a", "my idea was bad"), ("a", "that is a good idea")))
        self.assertEqual([(x["kind"], x["text"], x["source_ids"]) for x in result["ideas"]], [
            ("idea", "a paper prototype", [1]), ("idea", "What if we color the cards?", [2]),
            ("proposal", "weekly synthetic demo", [3]), ("takeaway", "smaller is clearer", [4]),
            ("idea", "we could reuse the template", [5])])

    def test_explicit_asks(self):
        result = extract(self.segments(
            ("a", "Make a project for the synthetic demo."), ("a", "Hey z0, can you file an issue about the flaky card?"),
            ("a", "Good. Add a task for labeling."), ("a", "please open a ticket to check colors"),
            ("a", "add a task for labeling"), ("a", "don't make a project for that"),
            ("a", "I might file an issue about it"), ("a", "should we add a task for it?")))
        self.assertEqual([(x["kind"], x["text"], x["source_ids"]) for x in result["asks"]], [
            ("project", "the synthetic demo", [1]), ("issue", "the flaky card", [2]),
            ("task", "labeling", [3, 5]), ("issue", "check colors", [4])])

    def test_guest_asks_are_excluded_by_role_or_owner(self):
        rows = [{"id": 1, "speaker": "a", "role": "owner", "text": "add a task for one"},
                {"id": 2, "speaker": "b", "role": "full", "text": "add a task for two"},
                {"id": 3, "speaker": "c", "role": "guest", "text": "add a task for three"},
                {"id": 4, "speaker": "d", "role": None, "text": "add a task for four"}]
        self.assertEqual([x["text"] for x in extract(rows)["asks"]], ["one"])
        self.assertEqual(extract(rows, owner="b")["asks"], [])
        plain = self.segments(("a", "add a task for one"), ("b", "add a task for two"))
        self.assertEqual([x["text"] for x in extract(plain, owner="a")["asks"]], ["one"])
        self.assertEqual(extract(plain, owner="")["asks"], [])

    def test_store_without_a_bound_owner_has_no_asks_and_binding_is_permanent(self):
        with tempfile.TemporaryDirectory() as td:
            store = NotesStore(Path(td) / "notes")
            mid = store.create()
            store.append(mid, speaker="a", text="Add a task for <b>labels</b>", start_ms=0, end_ms=1)
            self.assertEqual(store.record(mid)["asks"], [])
            store.bind_owner(mid, "a")
            store.bind_owner(mid, "b")
            self.assertEqual([x["speaker"] for x in store.record(mid)["asks"]], ["a"])
            status, _, body = meeting_response(store, mid, authorize=lambda: True)
            self.assertEqual(status, 200)
            self.assertIn(b"Owner asks (recorded only, not run)", body)
            self.assertNotIn(b"<b>labels", body)
            with self.assertRaises(KeyError):
                store.bind_owner("f" * 32, "a")


def token(role, identity=OWNER):
    return mint(KEYS["key"], KEYS["secret"], identity, STATE["room"], role, ttl_s=300)


class GatewayRig(BotRig):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.alive = True
        self.bot.write_status()
        self.modes = BotModes(self.dir, self.status, wait=1.0)
        self.client = TestClient(TestServer(create_app(state=STATE, keys=KEYS, origin=ORIGIN, loopback=True,
                                                       modes=self.modes)))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        watcher = asyncio.create_task(self.bot.watch_mode_requests())

        async def stop():
            self.bot.stop.set()
            await watcher

        self.addAsyncCleanup(stop)

    def status(self):
        return json.loads((self.dir / "bot-status.json").read_text()) if self.alive else None

    def headers(self, bearer=None):
        base = {"Host": "127.0.0.1:9555"}
        return {**base, "Authorization": "Bearer " + bearer} if bearer else base

    async def post(self, body, bearer=None, **kwargs):
        return await self.client.post("/api/mode", headers=self.headers(bearer), json=body, **kwargs)


class ModeEndpointTests(GatewayRig):
    """Browser request -> gateway -> request file -> bot -> Turns -> z0live and room."""

    async def test_owner_switches_every_mode_through_to_z0live(self):
        for mode in ("listening", "paired", "owner"):
            response = await self.post({"mode": mode}, token("owner"))
            self.assertEqual((response.status, await response.json()), (200, {"mode": mode}))
            self.assertEqual(self.bot.turns.mode, mode)
            await self.settle()
            self.assertEqual(self.bot.room.local_participant.attributes[-1], {"hermes.mode": mode})
            session = await (await self.client.get("/api/session", headers=self.headers(token("owner")))).json()
            self.assertEqual((session["mode"], session["modeControl"]), (mode, True))
        self.assertEqual([m for m, _ in self.sent()], ["listening", "paired", "active"])

    async def test_guests_and_unauthenticated_callers_get_403(self):
        forged = mint(KEYS["key"], "wrong-secret", OWNER, STATE["room"], "owner")
        for bearer in (token("full", "guest-full"), token("view", "guest-view"), token("owner", "guest-forged"),
                       forged, "garbage", None):
            for body in ({"mode": "listening"}, {"mode": "bogus"}):
                self.assertEqual((await self.post(body, bearer)).status, 403)
        response = await self.client.post("/api/mode?role=owner", json={"mode": "listening"},
                                          headers={**self.headers(token("full", "guest-full")), "X-Hermes-Role": "owner"})
        self.assertEqual(response.status, 403)
        self.assertEqual((self.bot.turns.mode, self.channel.sent), ("owner", []))
        self.assertFalse((self.dir / REQUEST_FILE).exists())
        session = await (await self.client.get("/api/session",
                                               headers=self.headers(token("view", "guest-view")))).json()
        self.assertEqual(session["mode"], "owner")
        self.assertNotIn("modeControl", session)

    async def test_invalid_requests_are_400(self):
        for body in ({"mode": "active"}, {"mode": ""}, {"mode": None}, {"mode": ["owner"]}, {},
                     {"mode": "owner", "role": "owner"}, ["owner"], "owner"):
            self.assertEqual((await self.post(body, token("owner"))).status, 400, body)
        response = await self.client.post("/api/mode", data="{", headers={**self.headers(token("owner")),
                                          "Content-Type": "application/json"})
        self.assertEqual(response.status, 400)
        response = await self.client.post("/api/mode", data="mode=owner", headers=self.headers(token("owner")))
        self.assertEqual(response.status, 415)
        self.assertEqual(self.bot.turns.mode, "owner")

    async def test_cross_origin_post_is_refused(self):
        response = await self.client.post("/api/mode", json={"mode": "listening"},
                                          headers={**self.headers(token("owner")), "Origin": "http://evil.example"})
        self.assertEqual(response.status, 403)

    async def test_bot_refusals_are_409(self):
        self.bot.turns.guest_context = None
        self.assertEqual((await self.post({"mode": "paired"}, token("owner"))).status, 409)
        self.bot.room.remote_participants.clear()
        self.assertEqual((await self.post({"mode": "listening"}, token("owner"))).status, 409)
        self.assertEqual(self.bot.turns.mode, "owner")
        await self.settle()

    async def test_absent_or_silent_bot_is_503_and_leaves_no_request(self):
        self.alive = False
        self.assertEqual((await self.post({"mode": "listening"}, token("owner"))).status, 503)
        self.alive = True
        self.bot.instance = "0" * 32  # a restarted bot does not take the old instance's request
        self.modes.wait = 0.4
        self.assertEqual((await self.post({"mode": "listening"}, token("owner"))).status, 503)
        self.assertEqual(self.bot.turns.mode, "owner")
        self.assertFalse((self.dir / REQUEST_FILE).exists())

    async def test_request_file_must_be_private_fresh_and_well_formed(self):
        self.bot.stop.set()
        path = self.dir / REQUEST_FILE
        rid = write_request(self.dir, "listening", self.bot.instance)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(read_request(self.dir)["id"], rid)
        os.chmod(path, 0o644)
        self.assertIsNone(read_request(self.dir))
        os.chmod(path, 0o600)
        with patch("time.time", return_value=time.time() + 60):
            self.assertIsNone(read_request(self.dir))
        good = json.loads(path.read_text())
        for bad in ({**good, "mode": "active"}, {**good, "extra": 1}, {**good, "t": "now"}, [1]):
            path.write_text(json.dumps(bad))
            self.assertIsNone(read_request(self.dir), bad)
        target = self.dir / "elsewhere.json"
        path.rename(target)
        path.symlink_to(target)
        self.assertIsNone(read_request(self.dir))
        with self.assertRaises(ValueError):
            write_request(self.dir, "active", self.bot.instance)


def candidate(cid="c0a1b2c3d4e5f", status="shown", kind="answer", **extra):
    return {"id": cid, "status": status, "kind": kind, "preview": "The bracket draft is ready for review.",
            "request": "check the bracket draft", "epoch": 2, "ts": 1000.0, **extra}


class CandidateBotTests(BotRig):
    """z0live ghost cards reach the bot, are kept for the owner's browser, counted and logged, never shown in chat."""

    async def test_transitions_are_kept_counted_and_logged(self):
        self.card(**candidate(preview="Mail owner@example.com the bracket draft."))
        self.card(**candidate("c2", status="withheld", kind="ask",
                                                         preview="add a task for the bracket draft review"))
        pending = self.bot.pending_candidates()
        self.assertEqual([(c["id"], c["status"], c["kind"]) for c in pending],
                         [("c0a1b2c3d4e5f", "shown", "answer"), ("c2", "withheld", "ask")])
        self.assertNotIn("owner@example.com", pending[0]["preview"])
        self.card(**candidate("c2", status="shown", kind="ask", preview=""))
        self.assertEqual(self.bot.pending_candidates()[1]["preview"], "add a task for the bracket draft review")
        self.card(**candidate(status="accepted"))
        self.card(**candidate("c2", status="dismissed", kind="ask"))
        await self.settle()
        self.assertEqual(self.bot.pending_candidates(), [])
        self.assertEqual({k: v for k, v in self.bot.counts.items() if k.startswith("candidate:")},
                         {"candidate:shown": 2, "candidate:withheld": 1, "candidate:accepted": 1,
                          "candidate:dismissed": 1})
        logged = self.bot.notes.record(self.bot.meeting_id)["candidates"]
        self.assertEqual([(x["candidate"], x["status"]) for x in logged],
                         [("c0a1b2c3d4e5f", "shown"), ("c2", "withheld"), ("c2", "shown"),
                          ("c0a1b2c3d4e5f", "accepted"), ("c2", "dismissed")])
        self.assertEqual(self.bot.notes.record(self.bot.meeting_id)["transcript"], [])  # metadata only, no words
        self.assertEqual(self.bot.room.local_participant.chat, [])  # guests never see a card
        self.assertEqual(self.channel.sent, [])
        self.bot.write_status()
        self.assertEqual(json.loads((self.dir / "bot-status.json").read_text())["candidates"], [])

    async def test_an_update_keeps_the_card_where_z0live_made_it(self):
        self.card(**candidate("c1", status="withheld"))
        self.card(**candidate("c2"))
        self.card(**candidate("c1", status="shown"))
        self.assertEqual([c["id"] for c in self.bot.pending_candidates()], ["c1", "c2"])
        await self.settle()

    async def test_refusals_drop_mark_or_keep_the_card(self):
        for cid in ("c1", "c2", "c3"):
            self.card(**candidate(cid))
        self.card(**{"id": "c1", "status": "unknown", "refused": "unknown", "ts": 1})  # z0live has no such card
        self.card(**candidate("c2", status="dismissed", refused="final"))  # settled from another tab
        self.card(**candidate("c3", refused="epoch"))  # still pending
        self.assertEqual([(c["id"], c["status"]) for c in self.bot.pending_candidates()], [("c3", "shown")])
        self.assertNotIn("c1", self.bot.candidates)
        self.assertEqual(self.bot.candidates["c2"]["status"], "dismissed")
        self.assertEqual({k: v for k, v in self.bot.counts.items() if k.startswith("candidate_refused:")},
                         {"candidate_refused:unknown": 1, "candidate_refused:final": 1, "candidate_refused:epoch": 1})
        self.card(**{"id": "c3", "status": "unknown"})  # "unknown" only with a refusal
        self.card(**candidate("c3", refused="Not A Reason"))
        self.assertEqual(self.bot.counts["voice_candidate_ignored"], 2)
        await self.settle()
        logged = self.bot.notes.record(self.bot.meeting_id)["candidates"]
        self.assertEqual([x["status"] for x in logged], ["shown", "shown", "shown"])  # refusals are not transitions

    async def test_a_closed_or_new_call_has_no_cards(self):
        self.card(**candidate())
        self.leg.closed = True
        self.assertEqual(self.bot.pending_candidates(), [])
        self.leg.closed = False
        self.assertEqual(len(self.bot.pending_candidates()), 1)
        self.bot.http = None
        with patch.object(VoiceLeg, "start", lambda leg, http: asyncio.sleep(0)):
            await self.bot.open_voice()
        self.assertIsNot(self.bot.voice, self.leg)
        self.assertEqual(self.bot.candidates, {})
        self.assertEqual(self.bot.pending_candidates(), [])
        await self.settle()

    async def test_foreign_malformed_and_final_cards_are_ignored(self):
        self.card(**candidate(status="accepted"))
        self.card(**candidate(status="shown"))  # final stays final
        for bad in (candidate("c3", status="spoken"), candidate("c3", kind="lane"), candidate("../x"),
                    candidate("c3", epoch=True), candidate("c3", epoch="2"), {"id": 7, "status": "shown"}):
            self.card(**bad)
        old = VoiceLeg(self.bot, "http://127.0.0.1:9169", "fixture-bearer")
        old.on_event(json.dumps({"type": "session.mode.candidate", **candidate("c4")}))
        self.assertEqual(self.bot.pending_candidates(), [])
        self.assertEqual(self.bot.counts["voice_candidate_ignored"], 8)
        await self.settle()


class CandidateWaitTests(unittest.TestCase):
    """The bot's wait for z0live counts from the gateway's request time, so it always ends before the gateway's."""

    def test_wait_is_measured_from_the_request_and_never_outlives_the_gateway(self):
        wait = bot_module.candidate_wait_s
        self.assertEqual(wait(100.0, 100.0), bot_module.CANDIDATE_ANSWER_S)
        self.assertAlmostEqual(wait(100.0, 101.5), bot_module.CANDIDATE_ANSWER_S - 1.5)
        self.assertEqual(wait(100.0, 103.0), 0.0)  # picked up after the gateway gave up: no wait at all
        self.assertEqual(wait(100.0, 90.0), bot_module.CANDIDATE_ANSWER_S)  # clock skew never extends it
        self.assertEqual(wait("x", 100.0), 0.0)
        from .mode_control import REQUEST_FRESH_S
        self.assertLessEqual(bot_module.CANDIDATE_ANSWER_S + 0.2 + 0.5, REQUEST_FRESH_S)  # poll + loop-lag margin


class CandidateEndpointTests(GatewayRig):
    """Owner browser -> POST /api/candidate -> request file -> bot -> session.mode.candidate.act on the z0live leg."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.card(**candidate())
        self.bot.write_status()
        self.reply = self.z0live_reply
        rig = self

        class Z0live(FakeChannel):
            """Answers each act a moment later, as z0live does over the data channel."""
            def send(self, raw):
                super().send(raw)
                event = json.loads(raw)
                answer = rig.reply(event)
                if answer:
                    asyncio.get_running_loop().call_soon(lambda: rig.card(**answer))

        self.channel = self.leg.dc = Z0live()

    def z0live_reply(self, act):
        """z0live's book: the first act on a pending card settles it; any later act is refused as final."""
        card = self.bot.candidates.get(act["id"])
        done = {"accept": "accepted", "dismiss": "dismissed"}[act["action"]]
        if not card:
            return {"id": act["id"], "status": "unknown", "refused": "unknown", "ts": 1}
        settled = getattr(self, "settled", {})
        self.settled = settled
        if act["id"] in settled:
            return candidate(act["id"], status=settled[act["id"]], kind=card["kind"], refused="final")
        settled[act["id"]] = done
        return candidate(act["id"], status=done, kind=card["kind"], preview="")

    async def act(self, body, bearer=None):
        return await self.client.post("/api/candidate", headers=self.headers(bearer), json=body)

    def acts(self):
        return [m for m in self.channel.sent if m["type"] == "session.mode.candidate.act"]

    async def test_owner_lists_and_accepts_and_the_act_reaches_z0live(self):
        session = await (await self.client.get("/api/session", headers=self.headers(token("owner")))).json()
        self.assertTrue(session["candidateControl"])
        listed = await (await self.client.get("/api/candidate", headers=self.headers(token("owner")))).json()
        self.assertEqual([c["id"] for c in listed["candidates"]], ["c0a1b2c3d4e5f"])
        response = await self.act({"id": "c0a1b2c3d4e5f", "action": "accept"}, token("owner"))
        self.assertEqual((response.status, await response.json()), (200, {"id": "c0a1b2c3d4e5f", "action": "accept"}))
        self.assertEqual(self.acts(), [{"type": "session.mode.candidate.act", "id": "c0a1b2c3d4e5f",
                                        "action": "accept", "epoch": 2}])
        self.assertEqual(self.bot.candidates["c0a1b2c3d4e5f"]["status"], "accepted")  # z0live's answer came first
        listed = await (await self.client.get("/api/candidate", headers=self.headers(token("owner")))).json()
        self.assertEqual(listed["candidates"], [])
        self.assertEqual((await self.act({"id": "c0a1b2c3d4e5f", "action": "accept"}, token("owner"))).status, 409)
        self.assertEqual(len(self.acts()), 1)  # no double accept
        await self.settle()

    async def test_owner_dismisses(self):
        response = await self.act({"id": "c0a1b2c3d4e5f", "action": "dismiss"}, token("owner"))
        self.assertEqual(response.status, 200)
        self.assertEqual([a["action"] for a in self.acts()], ["dismiss"])
        await self.settle()

    async def test_guests_and_unauthenticated_callers_get_403(self):
        forged = mint(KEYS["key"], "wrong-secret", OWNER, STATE["room"], "owner")
        for bearer in (token("full", "guest-full"), token("view", "guest-view"), token("owner", "guest-forged"),
                       forged, "garbage", None):
            for body in ({"id": "c0a1b2c3d4e5f", "action": "accept"}, {"id": "c0a1b2c3d4e5f", "action": "dismiss"},
                         {"id": "bogus id", "action": "nope"}):
                self.assertEqual((await self.act(body, bearer)).status, 403)
            self.assertEqual((await self.client.get("/api/candidate", headers=self.headers(bearer))).status, 403)
        self.assertEqual(self.acts(), [])
        self.assertFalse((self.dir / CANDIDATE_FILE).exists())
        session = await (await self.client.get("/api/session",
                                               headers=self.headers(token("full", "guest-full")))).json()
        self.assertNotIn("candidateControl", session)
        self.assertNotIn("candidates", session)
        self.assertEqual([c["status"] for c in self.bot.pending_candidates()], ["shown"])
        await self.settle()

    async def test_invalid_unknown_and_unavailable(self):
        for body in ({"id": "c0a1b2c3d4e5f"}, {"id": "c0a1b2c3d4e5f", "action": "approve"},
                     {"id": "../c0", "action": "accept"}, {"id": 5, "action": "accept"},
                     {"id": "c0a1b2c3d4e5f", "action": "accept", "epoch": 2}, ["accept"]):
            self.assertEqual((await self.act(body, token("owner"))).status, 400, body)
        self.assertEqual((await self.act({"id": "c-unknown", "action": "accept"}, token("owner"))).status, 409)
        self.channel.readyState = "closed"
        self.assertEqual((await self.act({"id": "c0a1b2c3d4e5f", "action": "accept"}, token("owner"))).status, 503)
        self.channel.readyState = "open"
        self.bot.room.remote_participants.clear()
        self.assertEqual((await self.act({"id": "c0a1b2c3d4e5f", "action": "accept"}, token("owner"))).status, 409)
        self.alive = False
        self.assertEqual((await self.act({"id": "c0a1b2c3d4e5f", "action": "accept"}, token("owner"))).status, 503)
        self.assertEqual(self.acts(), [])
        await self.settle()

    async def test_a_refused_act_fails_with_the_reason_and_updates_the_card(self):
        self.reply = lambda act: candidate(act["id"], refused="unspoken")
        response = await self.act({"id": "c0a1b2c3d4e5f", "action": "accept"}, token("owner"))
        self.assertEqual((response.status, await response.json()), (409, {"error": "refused:unspoken"}))
        self.assertEqual([c["status"] for c in self.bot.pending_candidates()], ["shown"])  # still pending
        self.reply = lambda act: {"id": act["id"], "status": "unknown", "refused": "unknown", "ts": 1}
        response = await self.act({"id": "c0a1b2c3d4e5f", "action": "accept"}, token("owner"))
        self.assertEqual((response.status, await response.json()), (409, {"error": "refused:unknown"}))
        self.assertEqual(self.bot.pending_candidates(), [])  # z0live forgot it: dropped
        self.assertEqual(self.bot.counts["candidate_request:refused:unknown"], 1)
        await self.settle()

    async def test_no_answer_from_z0live_is_unavailable_not_ok(self):
        self.reply = lambda act: None
        with patch.object(bot_module, "CANDIDATE_ANSWER_S", 0.1):
            response = await self.act({"id": "c0a1b2c3d4e5f", "action": "accept"}, token("owner"))
        self.assertEqual(response.status, 503)
        self.assertEqual(self.bot.counts["candidate_request:no-answer"], 1)
        self.assertEqual([c["status"] for c in self.bot.pending_candidates()], ["shown"])
        await self.settle()

    async def test_two_tabs_accept_and_dismiss_one_card(self):
        first, second = await asyncio.gather(self.act({"id": "c0a1b2c3d4e5f", "action": "accept"}, token("owner")),
                                             self.act({"id": "c0a1b2c3d4e5f", "action": "dismiss"}, token("owner")))
        self.assertEqual(sorted([first.status, second.status]), [200, 409])
        self.assertEqual(len(self.acts()), 1)  # the bot never sends the second act
        self.assertEqual(self.bot.pending_candidates(), [])
        # a stale tab that still sends it after the bot forgot the call's book
        self.bot.candidates["c0a1b2c3d4e5f"]["status"] = "shown"
        response = await self.act({"id": "c0a1b2c3d4e5f", "action": "dismiss"}, token("owner"))
        self.assertEqual((response.status, await response.json()), (409, {"error": "refused:final"}))
        self.assertIn(self.bot.candidates["c0a1b2c3d4e5f"]["status"], ("accepted", "dismissed"))
        await self.settle()

    async def test_candidate_request_file_is_private_fresh_and_well_formed(self):
        self.bot.stop.set()
        rid = write_candidate_request(self.dir, "c0a1b2c3d4e5f", "accept", self.bot.instance)
        self.assertEqual((self.dir / CANDIDATE_FILE).stat().st_mode & 0o777, 0o600)
        self.assertEqual(read_candidate_request(self.dir)["id"], rid)
        os.chmod(self.dir / CANDIDATE_FILE, 0o644)
        self.assertIsNone(read_candidate_request(self.dir))
        for cid, action in (("c0", "approve"), ("bad id", "accept")):
            with self.assertRaises(ValueError):
                write_candidate_request(self.dir, cid, action, self.bot.instance)


class GatewayWiringTests(unittest.IsolatedAsyncioTestCase):
    async def test_public_guest_service_has_no_mode_control(self):
        cloud = {"mode": "cloud", "url": "wss://x-project.livekit.cloud", "room": "test-room", "owner": OWNER}
        with self.assertRaises(ValueError):
            create_app(state=cloud, keys=KEYS, origin="https://guests.example.com", public_guest=True,
                       modes=SimpleNamespace())
        app = create_app(state=cloud, keys=KEYS, origin="https://guests.example.com", public_guest=True)
        async with TestClient(TestServer(app)) as client:
            for role, identity in (("owner", OWNER), ("full", "guest-full")):
                response = await client.post("/api/mode", json={"mode": "listening"}, headers={
                    "Host": "guests.example.com", "Authorization": "Bearer " + token(role, identity)})
                self.assertEqual(response.status, 403)
                response = await client.post("/api/candidate", json={"id": "c0", "action": "accept"}, headers={
                    "Host": "guests.example.com", "Authorization": "Bearer " + token(role, identity)})
                self.assertEqual(response.status, 403)

    def test_page_has_a_badge_and_a_hidden_toggle(self):
        page = (Path(__file__).with_name("web_assets") / "index.html").read_text()
        self.assertIn('id="mode-badge"', page)
        self.assertRegex(page, r'id="mode-controls"[^>]*hidden')
        for mode in MODES:
            self.assertIn(f'data-mode="{mode}"', page)
        self.assertRegex(page, r'id="candidates"[^>]*hidden')


if __name__ == "__main__":
    unittest.main()

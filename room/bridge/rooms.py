"""Room state shared by the transports (WebSocket tab, headless link) and the agent tools.

A *link* is one connected end that speaks CONTRACT §5: ``send(message)`` and ``close(code, reason)``,
both callable from any thread. Nothing is ever sent while the hub lock is held, because the
WebSocket loop thread takes that lock to deliver inbound messages.
"""
from __future__ import annotations

import hmac
import logging
import secrets
import threading
import time
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from typing import Any, Optional, Protocol

from . import protocol
from .consent import Approver
from .envelope import defang

logger = logging.getLogger(__name__)

MAX_PENDING = 4
MAX_TRANSCRIPTS = 200
MAX_PEER_CARDS = 200
MAX_RUNS = 50
DENIAL_COOLDOWN = 60.0
FREEZE_SECONDS = 60.0  # an utterance that never turns final must not pin the selection forever


class LinkClosed(RuntimeError):
    pass


class Link(Protocol):
    def send(self, message: dict) -> None: ...

    def close(self, code: int, reason: str) -> None: ...


class Tab:
    def __init__(self, link: Link, hello: dict, *, require_token: bool = True):
        self.link = link
        self.room_id: str = hello["roomId"]
        self.peer_id: str = hello["peerId"]
        self.origin: str = hello["origin"]
        self.shell: str = hello["shell"]
        self.require_token = require_token
        self.token: str = ""
        self.ready = False  # consent delivered: eligible for agent -> page messages
        self.closed = False
        self.decided = threading.Event()

    @property
    def key(self) -> tuple[str, str, str]:
        return (self.room_id, self.origin, self.peer_id)


@dataclass
class Run:
    id: str
    state: str = "pending"  # pending | approved | denied | expired


@dataclass
class Room:
    key: tuple[str, str, str]
    tabs: list[Tab] = field(default_factory=list)
    context: Optional[dict] = None
    peer_cards: "OrderedDict[tuple[str, str], dict]" = field(default_factory=OrderedDict)
    transcripts: deque = field(default_factory=lambda: deque(maxlen=MAX_TRANSCRIPTS))
    frozen: Optional[dict] = None  # selection captured when the owner started speaking
    frozen_at: float = 0.0
    runs: "OrderedDict[str, Run]" = field(default_factory=OrderedDict)
    authored: "OrderedDict[str, dict]" = field(default_factory=OrderedDict)  # cards this agent proposed
    hand: Optional[str] = None
    seq: int = 0
    delivered_speech: int = 0
    version: int = 0
    delivered_version: int = 0
    touched: float = 0.0

    def tab(self) -> Optional[Tab]:
        return next((t for t in reversed(self.tabs) if t.ready and not t.closed), None)

    def selection_target(self) -> dict:
        cards = (self.context or {}).get("selection", [])
        return {"cardIds": [c["id"] for c in cards], "rev": max((c["rev"] for c in cards), default=0)}


class RoomHub:
    def __init__(self):
        self.changed = threading.Condition()
        self.rooms: dict[tuple, Room] = {}
        self._pending: "OrderedDict[tuple, list[Tab]]" = OrderedDict()
        self._asking: dict[tuple, list[Tab]] = {}
        self._granted: set[tuple] = set()
        self._denied: dict[tuple, float] = {}

    # ── pairing ──────────────────────────────────────────────────────────

    def hello(self, tab: Tab) -> None:
        """A new link said hello. Approved rooms get a token at once; others wait for the owner."""
        with self.changed:
            if tab.key in self._granted:
                decision: Optional[bool] = True
            elif time.monotonic() - self._denied.get(tab.key, -DENIAL_COOLDOWN) < DENIAL_COOLDOWN:
                decision = False
            else:
                decision = None
                if tab.key in self._asking:
                    self._asking[tab.key].append(tab)
                elif tab.key in self._pending:
                    self._pending[tab.key].append(tab)
                elif len(self._pending) + len(self._asking) >= MAX_PENDING:
                    raise protocol.ProtocolError("too many rooms are waiting for approval", protocol.CLOSE_TOO_MANY)
                else:
                    self._pending[tab.key] = [tab]
                self.changed.notify_all()
        if decision is True:
            self._grant(tab)
        elif decision is False:
            self._refuse(tab)

    def has_pending(self) -> bool:
        with self.changed:
            return bool(self._pending)

    def process_pending(self, approver: Approver) -> list[dict]:
        """Ask the owner about every waiting room, on the calling thread (the approval context)."""
        results = []
        while True:
            with self.changed:
                if not self._pending:
                    return results
                key, tabs = self._pending.popitem(last=False)
                self._asking[key] = tabs
            first = tabs[0]
            description = (
                f"Pair this Hermes with Room {first.room_id}. The page at {first.origin} "
                f"(shell: {first.shell}, your peer id: {first.peer_id}) will send your agent the board and "
                "your transcript, and show what your agent posts."
            )
            decision = None
            try:
                decision = approver.approve("room_pair", description,
                                            f"hermes-room:pair:{first.room_id}:{first.peer_id}:{first.origin}")
            finally:
                with self.changed:
                    waiting = self._asking.pop(key, [])
                    if decision is not None and decision.approved:
                        self._granted.add(key)
                        self._denied.pop(key, None)
                    else:
                        self._denied[key] = time.monotonic()
                for tab in waiting:
                    if decision is not None and decision.approved:
                        self._grant(tab)
                    else:
                        self._refuse(tab)
            results.append({"roomId": first.room_id, "origin": first.origin, "granted": decision.approved,
                            "reason": decision.reason})

    def _grant(self, tab: Tab) -> None:
        with self.changed:
            if tab.closed:
                tab.decided.set()
                return
            tab.token = secrets.token_urlsafe(32)
            room = self.rooms.setdefault(tab.key, Room(tab.key))
            room.tabs.append(tab)
            room.touched = time.monotonic()
        tab.decided.set()
        try:
            tab.link.send(protocol.message("consent", granted=True, token=tab.token, scopes=list(protocol.SCOPES)))
        except LinkClosed:
            self.drop(tab)
            return
        with self.changed:
            tab.ready = True
            self.changed.notify_all()

    def _refuse(self, tab: Tab) -> None:
        tab.decided.set()
        try:
            tab.link.send(protocol.message("consent", granted=False, token="", scopes=[]))
        except LinkClosed:
            pass
        tab.link.close(protocol.CLOSE_FORBIDDEN, "consent denied")

    def drop(self, tab: Tab) -> None:
        with self.changed:
            tab.closed = True
            tab.ready = False
            for store in (self._pending, self._asking):
                waiting = store.get(tab.key)
                if waiting and tab in waiting:
                    waiting.remove(tab)
            if not self._pending.get(tab.key):
                self._pending.pop(tab.key, None)
            room = self.rooms.get(tab.key)
            if room and tab in room.tabs:
                room.tabs.remove(tab)
            self.changed.notify_all()

    # ── page -> agent ────────────────────────────────────────────────────

    def receive(self, tab: Tab, msg: dict) -> None:
        """Handle one validated page→agent message from a link that has already said hello."""
        if msg["type"] == "hello":
            raise protocol.ProtocolError("hello may only be sent once")
        with self.changed:
            if not tab.token:
                raise protocol.ProtocolError("message before consent", protocol.CLOSE_UNAUTHORIZED)
            supplied = msg.get("token")
            if supplied is None:
                if tab.require_token:
                    raise protocol.ProtocolError("missing token", protocol.CLOSE_UNAUTHORIZED)
            elif not hmac.compare_digest(supplied.encode("utf-8", "replace"), tab.token.encode()):
                raise protocol.ProtocolError("wrong token", protocol.CLOSE_UNAUTHORIZED)
            room = self.rooms.get(tab.key)
            if room is None or tab not in room.tabs:
                raise protocol.ProtocolError("connection is not paired", protocol.CLOSE_UNAUTHORIZED)
            getattr(self, f"_on_{msg['type']}")(room, tab, msg)
            room.touched = time.monotonic()
            self.changed.notify_all()

    def _on_context(self, room: Room, tab: Tab, msg: dict) -> None:
        room.context = {k: msg[k] for k in ("selection", "viewport", "offscreen", "finishLine", "phase", "decisions")}
        room.version += 1

    def _on_transcript(self, room: Room, tab: Tab, msg: dict) -> None:
        is_owner = msg["isOwner"] and msg["speakerPeerId"] == tab.peer_id
        if tab.shell == "meet" and not is_owner:
            raise protocol.ProtocolError("meet shell may send the owner's microphone only", protocol.CLOSE_FORBIDDEN)
        if is_owner and (room.frozen is None or time.monotonic() - room.frozen_at > FREEZE_SECONDS):
            room.frozen, room.frozen_at = room.selection_target(), time.monotonic()  # speaking freezes it
        if not msg["final"]:
            return
        room.seq += 1
        entry = {"seq": room.seq, "speakerPeerId": msg["speakerPeerId"], "isOwner": is_owner,
                 "text": msg["text"], "ts": msg["ts"]}
        if is_owner:
            entry["target"], room.frozen = room.frozen, None
        room.transcripts.append(entry)
        room.version += 1

    def _on_peer_content(self, room: Room, tab: Tab, msg: dict) -> None:
        envelope = msg["envelope"]
        for card in envelope["cards"]:
            key = (envelope["source"], card["id"])
            room.peer_cards.pop(key, None)
            room.peer_cards[key] = card
        while len(room.peer_cards) > MAX_PEER_CARDS:
            room.peer_cards.popitem(last=False)
        room.version += 1

    def _on_hand(self, room: Room, tab: Tab, msg: dict) -> None:
        # A hand is a floor signal from a web page. It can void a run; it can never approve one.
        room.hand = msg["state"]
        run = room.runs.get(msg.get("id", ""))
        if run is not None and msg["state"] == "expired":
            run.state = "expired"
        room.version += 1

    # ── agent -> page ────────────────────────────────────────────────────

    def select(self, room_id: str = "") -> Room:
        """The connected room the agent means: ``room_id``, or the only one."""
        with self.changed:
            live = [r for r in self.rooms.values() if r.tab() and (not room_id or r.key[0] == room_id)]
            if not live:
                raise ValueError("No paired Room tab is connected" + (" with that roomId." if room_id else "."))
            if not room_id and len({r.key[0] for r in live}) > 1:
                ids = ", ".join(sorted({r.key[0] for r in live}))
                raise ValueError(f"Several rooms are connected; pass roomId. Connected: {ids}")
            return max(live, key=lambda r: r.touched)

    def send(self, room: Room, built: dict) -> None:
        with self.changed:
            tab = room.tab()
        if tab is None:
            raise ValueError("The Room tab disconnected; nothing was sent.")
        try:
            tab.link.send(built)
        except LinkClosed:
            self.drop(tab)
            raise ValueError("The Room tab disconnected; nothing was sent.") from None

    def new_run(self, room: Room) -> Run:
        run = Run("run_" + secrets.token_hex(8))
        with self.changed:
            room.runs[run.id] = run
            while len(room.runs) > MAX_RUNS:
                room.runs.popitem(last=False)
        return run

    def remember_authored(self, room: Room, card: dict) -> None:
        with self.changed:
            room.authored[card["id"]] = card
            while len(room.authored) > MAX_PEER_CARDS:
                room.authored.popitem(last=False)

    # ── agent reads ──────────────────────────────────────────────────────

    def has_news(self, room_id: str = "") -> bool:
        return any(r.tab() and r.version > r.delivered_version and (not room_id or r.key[0] == room_id)
                   for r in self.rooms.values())

    def snapshot(self, room: Room) -> tuple[dict, dict]:
        """``(trusted, untrusted)`` views of a room, marking them delivered. ``trusted`` holds only bridge
        facts, pattern-checked ids and the owner's own speech; everything else goes in ``untrusted``."""
        with self.changed:
            speech = [
                {"seq": t["seq"], "text": defang(t["text"]), "ts": t["ts"], "new": t["seq"] > room.delivered_speech,
                 "target": t["target"]}
                for t in room.transcripts if t["isOwner"]
            ][-10:]
            tab = room.tab()
            trusted = {
                "roomId": room.key[0], "peerId": room.key[2], "shell": tab.shell if tab else None,
                "connected": tab is not None, "hand": room.hand,
                "runs": [{"id": r.id, "state": r.state} for r in room.runs.values()][-10:],
                "owner_speech": speech,
            }
            peers: dict[str, list] = {}
            for (source, _card_id), card in room.peer_cards.items():
                peers.setdefault(source, []).append(_compact(card))
            context: dict[str, Any] = {}
            if room.context is not None:
                context = {**room.context, "selection": [_compact(c) for c in room.context["selection"]]}
            untrusted = {
                "context": context,
                "peer_content": [{"source": s, "cards": c} for s, c in peers.items()],
                "other_speech": [{"speakerPeerId": t["speakerPeerId"], "text": t["text"], "ts": t["ts"]}
                                 for t in room.transcripts if not t["isOwner"]][-40:],
            }
            room.delivered_speech = room.seq
            room.delivered_version = room.version
            return trusted, untrusted


def _compact(card: dict) -> dict:
    """Stroke point lists are noise to a model; send their size instead."""
    points = card["data"].get("points") if card["type"] == "stroke" else None
    if isinstance(points, list):
        return {**card, "data": {**card["data"], "points": f"[{len(points)} points]"}}
    return card

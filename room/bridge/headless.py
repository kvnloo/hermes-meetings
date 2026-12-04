"""``hermes room join <link>``: the §5 protocol without a browser tab.

A :class:`Transport` stands where the tab's WebSocket would: it delivers page→agent frames and takes
agent→page messages. ``stdio`` (one JSON message per line) is complete. ``p2p``, which would join the
room itself, is a stub: it needs lane L2's transport in Python (see :data:`P2P_MISSING`).
"""
from __future__ import annotations

import abc
import base64
import binascii
import hashlib
import hmac
import secrets
import sys
from dataclasses import dataclass, field
from typing import Iterable, Iterator, Optional, TextIO

from . import protocol
from .consent import Approver
from .rooms import LinkClosed, RoomHub, Tab
from .server import normalize_origin

P2P_MISSING = (
    "The p2p transport is not implemented. It needs lane L2 in Python: (1) Trystero-compatible Nostr signalling "
    "(appId hermes-room, password HKDF(secret, 'hermes-room/pw')) and WebRTC data channels with the TURN "
    "worker's ICE servers; (2) a Loro document mapping 'doc'/'presence' actions to context and peer_content, "
    "and applying propose/artifact/echo/status/run_request; (3) an Ed25519 peer identity and signed agent "
    "sub-identity; (4) 64 KiB chunked blob transfer; (5) a source of the owner's own transcript."
)


class TransportUnavailable(RuntimeError):
    pass


def hkdf(secret: bytes, info: str, length: int = 32, salt: bytes = b"") -> bytes:
    """RFC 5869 HKDF-SHA256."""
    prk = hmac.new(salt or bytes(32), secret, hashlib.sha256).digest()
    block, out = b"", b""
    for counter in range(1, (length + 31) // 32 + 1):
        block = hmac.new(prk, block + info.encode() + bytes([counter]), hashlib.sha256).digest()
        out += block
    return out[:length]


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


@dataclass(frozen=True)
class RoomLink:
    origin: str
    secret: bytes = field(repr=False)  # never logged, never sent anywhere

    @property
    def room_id(self) -> str:
        return _b64url(hkdf(self.secret, "hermes-room/id"))[:22]

    @property
    def password(self) -> bytes:
        return hkdf(self.secret, "hermes-room/pw")


def parse_link(text: str, origins: Iterable[str]) -> RoomLink:
    """``https://<room-origin>/r#<secret>``. Errors never repeat the link: it contains the secret."""
    base, marker, fragment = (text or "").strip().partition("#")
    if not marker or not base.endswith("/r"):
        raise ValueError("An invite link looks like https://<room-origin>/r#<secret>.")
    try:
        origin = normalize_origin(base[:-2])
    except ValueError:
        raise ValueError("The invite link's origin is not an https (or loopback http) origin.") from None
    if origin not in {normalize_origin(o) for o in origins}:
        raise ValueError(f"{origin} is not in room_origins; add it if you trust that Room.")
    try:
        secret = base64.b64decode(fragment + "=", altchars=b"-_", validate=True) if len(fragment) == 43 else b""
    except (binascii.Error, ValueError):
        secret = b""
    if len(secret) != 32:
        raise ValueError("The invite secret must be 32 bytes, base64url.")
    return RoomLink(origin, secret)


class Transport(abc.ABC):
    """A link (see ``rooms.Link``) that is also the source of page→agent frames."""

    @abc.abstractmethod
    def open(self, link: RoomLink) -> None: ...

    @abc.abstractmethod
    def frames(self) -> Iterator[str]: ...

    @abc.abstractmethod
    def send(self, message: dict) -> None: ...

    @abc.abstractmethod
    def close(self, code: int, reason: str) -> None: ...


class StdioTransport(Transport):
    def __init__(self, source: Optional[TextIO] = None, sink: Optional[TextIO] = None):
        self.source, self.sink = source or sys.stdin, sink or sys.stdout
        self.closed: Optional[tuple[int, str]] = None

    def open(self, link: RoomLink) -> None:
        self.closed = None

    def frames(self) -> Iterator[str]:
        while self.closed is None:
            line = self.source.readline(protocol.MAX_INBOUND_BYTES + 2)
            if not line:
                return
            if line.strip():
                yield line.rstrip("\r\n")

    def send(self, message: dict) -> None:
        if self.closed:
            raise LinkClosed("transport closed")
        try:
            print(protocol.encode(message), file=self.sink, flush=True)
        except (OSError, ValueError):
            raise LinkClosed("output closed") from None

    def close(self, code: int, reason: str) -> None:
        self.closed = (code, reason)


class P2PTransport(Transport):
    def open(self, link: RoomLink) -> None:
        raise TransportUnavailable(P2P_MISSING)

    def frames(self) -> Iterator[str]:
        raise TransportUnavailable(P2P_MISSING)

    def send(self, message: dict) -> None:
        raise TransportUnavailable(P2P_MISSING)

    def close(self, code: int, reason: str) -> None:
        pass


TRANSPORTS = {"p2p": P2PTransport, "stdio": StdioTransport}


def join(link_text: str, *, origins: Iterable[str], approver: Approver, transport: Transport,
         peer_id: str = "", hub: Optional[RoomHub] = None, log: Optional[TextIO] = None) -> int:
    """Exit status: 0 ended cleanly, 1 not approved, 2 cannot join, 3 protocol violation."""
    log = log or sys.stderr
    hub = hub or RoomHub()
    try:
        link = parse_link(link_text, origins)
        hello = protocol.validate({"v": protocol.VERSION, "type": "hello", "roomId": link.room_id,
                                   "peerId": peer_id or _b64url(secrets.token_bytes(12)),
                                   "origin": link.origin, "shell": "own"}, "page")
        transport.open(link)
    except (ValueError, TransportUnavailable) as exc:
        print(f"hermes room: {exc}", file=log)
        return 2
    tab = Tab(transport, hello, require_token=False)  # in-process: there is no other tab to tell apart
    try:
        hub.hello(tab)
        results = hub.process_pending(approver)
        if not tab.token or not all(r["granted"] for r in results):
            print("hermes room: not approved", file=log)
            return 1
        print(f"hermes room: joined {link.room_id}", file=log)
        for raw in transport.frames():
            hub.receive(tab, protocol.decode(raw))
    except protocol.ProtocolError as exc:
        transport.close(exc.code, str(exc))
        print(f"hermes room: protocol violation ({exc.code}): {exc}", file=log)
        return 3
    except KeyboardInterrupt:
        pass
    finally:
        room = hub.rooms.get(tab.key)
        if room is not None:
            print(f"hermes room: left; received {room.seq} utterances, {len(room.peer_cards)} peer cards, "
                  f"context {'yes' if room.context else 'no'}", file=log)
        hub.drop(tab)
    return 0

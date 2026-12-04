"""``ws://127.0.0.1:8797/bridge``, in a daemon thread of the owner's Hermes process.

Refused before the WebSocket opens: any path but ``/bridge``, a ``Host`` other than the loopback
address itself (DNS rebinding), and an ``Origin`` that is not exactly one of ``room_origins``.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import threading
from http import HTTPStatus
from typing import Iterable
from urllib.parse import urlsplit

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from . import protocol
from .rooms import LinkClosed, RoomHub, Tab

logger = logging.getLogger(__name__)

HOST = "127.0.0.1"
PORT = 8797
PATH = "/bridge"
MAX_CONNECTIONS = 16
HELLO_TIMEOUT = 10.0
CONSENT_TIMEOUT = 600.0


def normalize_origin(value: str) -> str:
    """An exact web origin, ``https://host[:port]`` (or ``http`` on loopback). No wildcards, paths or ``null``."""
    if not isinstance(value, str) or not value or value != value.strip():
        raise ValueError("room origin must be a non-empty string")
    parsed = urlsplit(value)
    host = parsed.hostname or ""
    port = parsed.port  # raises ValueError on junk
    rebuilt = f"{parsed.scheme}://{f'[{host}]' if ':' in host else host}" + (f":{port}" if port else "")
    if (parsed.scheme not in ("https", "http") or not host or "*" in value
            or value.rstrip("/").lower() != rebuilt.lower()
            or (parsed.scheme == "http" and host not in ("127.0.0.1", "localhost", "::1"))):
        raise ValueError(f"not an exact https (or loopback http) origin: {value!r}")
    # Browsers leave the default port out of the Origin header.
    return rebuilt.removesuffix(":443") if parsed.scheme == "https" else rebuilt.removesuffix(":80")


class _TabLink:
    def __init__(self, server: "BridgeServer", websocket):
        self.server = server
        self.websocket = websocket

    def _run(self, coro) -> None:
        loop = self.server.loop
        if loop is None or loop.is_closed():
            coro.close()
            raise LinkClosed("bridge stopped")
        if threading.current_thread() is self.server.thread:
            task = loop.create_task(coro)
            task.add_done_callback(lambda t: t.cancelled() or t.exception())
            return
        future = asyncio.run_coroutine_threadsafe(coro, loop)
        try:
            future.result(timeout=30)
        except (ConnectionClosed, OSError, concurrent.futures.TimeoutError, concurrent.futures.CancelledError):
            future.cancel()
            raise LinkClosed("tab disconnected") from None

    def send(self, message: dict) -> None:
        self._run(self.websocket.send(protocol.encode(message)))

    def close(self, code: int, reason: str) -> None:
        try:
            self._run(self.websocket.close(code, reason[:120]))
        except LinkClosed:
            pass


class BridgeServer:
    def __init__(self, hub: RoomHub, origins: Iterable[str], *, host: str = HOST, port: int = PORT,
                 hello_timeout: float = HELLO_TIMEOUT, consent_timeout: float = CONSENT_TIMEOUT):
        if host != HOST:
            raise ValueError(f"refusing to bind {host!r}: the Room bridge listens on {HOST} only")
        if isinstance(origins, str):
            raise ValueError("room_origins must be a list of origins")
        self.origins = frozenset(normalize_origin(o) for o in origins)
        if not self.origins:
            raise ValueError("Set room_origins to the exact origin(s) of your Room page; none are allowed by default.")
        self.hub, self.host, self.port = hub, host, port
        self.hello_timeout, self.consent_timeout = hello_timeout, consent_timeout
        self.loop: asyncio.AbstractEventLoop | None = None
        self.thread: threading.Thread | None = None
        self._stop: asyncio.Event | None = None
        self._connections = 0

    @property
    def url(self) -> str:
        return f"ws://{self.host}:{self.port}{PATH}"

    @property
    def running(self) -> bool:
        return bool(self.thread and self.thread.is_alive())

    def start(self) -> None:
        if self.running:
            return
        ready: concurrent.futures.Future = concurrent.futures.Future()

        async def main():
            try:
                server = await serve(self._handle, self.host, self.port, process_request=self._gate,
                                     max_size=protocol.MAX_INBOUND_BYTES, max_queue=8, server_header=None,
                                     close_timeout=2)
            except BaseException as exc:
                ready.set_exception(exc)
                return
            self.loop, self._stop = asyncio.get_running_loop(), asyncio.Event()
            self.port = server.sockets[0].getsockname()[1]
            ready.set_result(None)
            try:
                await self._stop.wait()
            finally:
                server.close()
                await server.wait_closed()

        self.thread = threading.Thread(target=lambda: asyncio.run(main()), name="hermes-room-bridge", daemon=True)
        self.thread.start()
        try:
            ready.result(timeout=15)
        except OSError as exc:
            raise RuntimeError(f"Cannot listen on {self.host}:{self.port} ({exc.strerror or type(exc).__name__}). "
                               "Another Hermes process may already run the Room bridge.") from None

    def stop(self) -> None:
        if self.loop and self._stop and self.running:
            self.loop.call_soon_threadsafe(self._stop.set)
            self.thread.join(timeout=10)

    def _gate(self, connection, request):
        def refuse(status: HTTPStatus, why: str):
            logger.warning("hermes-room: refused connection: %s", why)
            return connection.respond(status, why + "\n")

        if request.path != PATH:
            return refuse(HTTPStatus.NOT_FOUND, "unknown path")
        if request.headers.get_all("Host") != [f"{self.host}:{self.port}"]:
            return refuse(HTTPStatus.FORBIDDEN, "unexpected Host header")
        origins = request.headers.get_all("Origin")
        if len(origins) != 1 or origins[0] not in self.origins:
            return refuse(HTTPStatus.FORBIDDEN, "origin not in room_origins")
        if self._connections >= MAX_CONNECTIONS:
            return refuse(HTTPStatus.SERVICE_UNAVAILABLE, "too many connections")
        return None

    async def _handle(self, websocket) -> None:
        self._connections += 1
        tab = None
        watchdog = None
        try:
            origin = websocket.request.headers["Origin"]
            try:
                first = await asyncio.wait_for(websocket.recv(), self.hello_timeout)
            except asyncio.TimeoutError:
                await websocket.close(protocol.CLOSE_TIMEOUT, "no hello")
                return
            hello = protocol.decode(first)
            if hello["type"] != "hello":
                raise protocol.ProtocolError("the first message must be hello", protocol.CLOSE_UNAUTHORIZED)
            if hello["origin"] != origin:
                raise protocol.ProtocolError("hello.origin does not match the Origin header",
                                             protocol.CLOSE_FORBIDDEN)
            tab = Tab(_TabLink(self, websocket), hello)
            self.hub.hello(tab)
            watchdog = asyncio.create_task(self._expire(websocket, tab))
            async for raw in websocket:
                self.hub.receive(tab, protocol.decode(raw))
        except protocol.ProtocolError as exc:
            logger.warning("hermes-room: closing tab: %s", exc)
            await websocket.close(exc.code, str(exc)[:120])
        except ConnectionClosed:
            pass
        finally:
            self._connections -= 1
            if watchdog:
                watchdog.cancel()
            if tab:
                self.hub.drop(tab)

    async def _expire(self, websocket, tab: Tab) -> None:
        await asyncio.sleep(self.consent_timeout)
        if not tab.decided.is_set():
            await websocket.close(protocol.CLOSE_TIMEOUT, "consent not answered")

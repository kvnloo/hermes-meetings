"""A fake Room page (real WebSocket client), a scripted owner and a recording plugin context."""
import json
import secrets
import time

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

ORIGIN = "https://room.example.test"
ROOM = "R" * 22
PEER = "P" * 16
OTHER = "Q" * 16


class FakeApprover:
    def __init__(self, answers=()):
        self.answers = list(answers)
        self.default = True
        self.asked = []
        self.on_ask = None

    def approve(self, action, description, rule_key):
        from hermes_room.consent import Decision
        self.asked.append((action, description, rule_key))
        if self.on_ask:
            self.on_ask(action, description, rule_key)
        answer = self.answers.pop(0) if self.answers else self.default
        return Decision(answer, "owner approved" if answer else "the owner did not approve")


def card(card_id="c1", kind="sticky", text="hello", rev=1, **extra):
    return {"id": card_id, "type": kind, "x": 10, "y": 20, "w": 200, "h": 100,
            "author": {"peerId": OTHER, "kind": "human", "name": "Sam"}, "createdAt": 1700000000000,
            "rev": rev, "state": "live", "data": {"text": text}, **extra}


def context(selection=(), **extra):
    return {"type": "context", "selection": list(selection), "viewport": {"x": 0, "y": 0, "zoom": 1},
            "offscreen": [{"id": "far", "type": "frame", "bounds": {"x": 1, "y": 2, "w": 3, "h": 4}}],
            "finishLine": {"question": "Ship what?", "doneWhen": "demo runs"}, "phase": "build",
            "decisions": [{"id": "d1", "text": "use Loro", "by": OTHER, "at": 1, "cardIds": ["c1"]}], **extra}


def transcript(text, speaker=PEER, owner=True, final=True, ts=1.0):
    return {"type": "transcript", "speakerPeerId": speaker, "isOwner": owner, "text": text, "final": final, "ts": ts}


def peer_content(cards, source=f"peer:{OTHER}"):
    return {"type": "peer_content", "envelope": {"untrusted": True, "source": source, "cards": list(cards)}}


class FakePage:
    def __init__(self, server, origin=ORIGIN, path="/bridge", **kwargs):
        self.origin = origin
        extra = {} if origin is None else {"origin": origin}
        self.ws = connect(f"ws://127.0.0.1:{server.port}{path}", open_timeout=5, close_timeout=2,
                          max_size=None, **extra, **kwargs)
        self.token = ""

    def raw(self, text):
        self.ws.send(text)

    def send(self, message, token=True):
        body = {"v": 0, **message}
        if token and self.token and "token" not in body and body["type"] != "hello":
            body["token"] = self.token
        self.raw(json.dumps(body))

    def hello(self, room=ROOM, peer=PEER, origin=None, shell="own"):
        self.send({"type": "hello", "roomId": room, "peerId": peer, "origin": origin or self.origin, "shell": shell})

    def recv(self, timeout=5):
        from hermes_room import protocol
        message = json.loads(self.ws.recv(timeout=timeout))
        protocol.validate(message, "agent")  # everything the bridge says obeys the schema
        if message["type"] == "consent":
            self.token = message["token"]
        return message

    def silent(self, timeout=0.3):
        try:
            self.ws.recv(timeout=timeout)
        except TimeoutError:
            return True
        return False

    def approve(self, service):
        deadline = time.time() + 5
        while not service.hub.has_pending():
            assert time.time() < deadline, "hello never became a pending pairing"
            time.sleep(0.01)
        service.hub.process_pending(service.approver)
        message = self.recv()
        assert message["type"] == "consent" and message["granted"] is True
        return message

    def sync(self, service, message, **kwargs):
        """Send and wait until the bridge has applied it."""
        room = next(r for r in service.hub.rooms.values() if r.tab())
        before = (room.version, bool(room.frozen))
        self.send(message, **kwargs)
        deadline = time.time() + 5
        while (room.version, bool(room.frozen)) == before:
            assert time.time() < deadline, f"bridge never applied {message['type']}"
            time.sleep(0.01)

    def close_code(self, timeout=5):
        try:
            while True:
                self.ws.recv(timeout=timeout)
        except ConnectionClosed as exc:
            return exc.rcvd.code if exc.rcvd else None

    def close(self):
        self.ws.close()


class FakeCtx:
    """Records everything a plugin could do to Hermes."""

    def __init__(self, config=None):
        self.config = config or {}
        self.tools, self.hooks, self.cli, self.calls = {}, {}, {}, []

    def get_config(self, key, default=None):
        return self.config.get(key, default)

    def register_tool(self, name, toolset, schema, handler, check_fn=None, **_kw):
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler, "check_fn": check_fn}

    def register_hook(self, name, callback):
        self.hooks[name] = callback

    def register_cli_command(self, name, help, setup_fn, handler_fn=None, **_kw):
        self.cli[name] = (setup_fn, handler_fn)

    def on_unload(self, callback):
        self.unload = callback

    def __getattr__(self, name):
        # register_system_prompt_section, inject_message, dispatch_tool, llm ...: any use is recorded.
        if name in ("session_cwd",):
            raise AttributeError(name)

        def record(*args, **kwargs):
            self.calls.append((name, args, kwargs))

        return record

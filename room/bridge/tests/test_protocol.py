"""Every row of the CONTRACT §5 table, accepted when right and refused when not."""
import json

import pytest

from fakes import PEER, ROOM, card, context, peer_content, transcript
from hermes_room import protocol

SHA = "a" * 64
AGENT_CARD = {**card("a1"), "state": "ghost", "author": {"peerId": f"agent:{PEER}", "kind": "agent", "name": "H"}}
ARTIFACT = {**AGENT_CARD, "type": "artifact", "checks": {"passed": 0, "total": 0, "items": []}}

PAGE = {
    "hello": {"type": "hello", "roomId": ROOM, "peerId": PEER, "origin": "https://r.test", "shell": "own"},
    "context": context([card()]),
    "context-no-finish-line": context(finishLine=None),
    "transcript": transcript("hi"),
    "peer_content": peer_content([card()]),
    "peer_content-agent": peer_content([card()], source="agent:abc"),
    "hand": {"type": "hand", "state": "granted"},
    "hand-for-run": {"type": "hand", "state": "expired", "id": "run_1"},
}
AGENT = {
    "consent": {"type": "consent", "granted": True, "token": "t", "scopes": ["canvas", "transcript"]},
    "echo": {"type": "echo", "heard": "h", "target": {"cardIds": ["c1"], "rev": 2}, "intent": "i"},
    "propose-card": {"type": "propose", "card": AGENT_CARD},
    "propose-patch": {"type": "propose", "patch": {"cardId": "c1", "baseRev": 1, "data": {"text": "x"}}},
    "status": {"type": "status", "text": "working"},
    "status-checks": {"type": "status", "text": "w", "checks": {"passed": 1, "total": 1,
                                                               "items": [{"name": "n", "ok": True}]}},
    "run_request": {"type": "run_request", "id": "run_1", "summary": "build", "estSec": 5},
    "artifact": {"type": "artifact", "card": ARTIFACT, "blobs": {SHA: "eA=="}},
}


@pytest.mark.parametrize("name", PAGE)
def test_page_messages_accepted(name):
    assert protocol.decode(json.dumps({"v": 0, **PAGE[name]}))["type"] == PAGE[name]["type"]


@pytest.mark.parametrize("name", AGENT)
def test_agent_messages_accepted(name):
    protocol.validate({"v": 0, **AGENT[name]}, "agent")


@pytest.mark.parametrize("name", [*PAGE, *AGENT])
def test_every_message_needs_v0_and_no_unknown_fields(name):
    body, direction = (PAGE[name], "page") if name in PAGE else (AGENT[name], "agent")
    for bad in (body, {"v": 1, **body}, {"v": "0", **body}, {"v": False, **body}, {"v": 0, **body, "extra": 1}):
        with pytest.raises(protocol.ProtocolError):
            protocol.validate(bad, direction)


@pytest.mark.parametrize("name", [*PAGE, *AGENT])
def test_every_required_field_is_required(name):
    body, direction = (PAGE[name], "page") if name in PAGE else (AGENT[name], "agent")
    schema = protocol.SCHEMAS[body["type"]]
    for field in schema["required"]:
        with pytest.raises(protocol.ProtocolError):
            protocol.validate({k: v for k, v in {"v": 0, **body}.items() if k != field}, direction)


@pytest.mark.parametrize("bad", [
    {**PAGE["hello"], "shell": "browser"}, {**PAGE["hello"], "roomId": "short"},
    {**PAGE["hello"], "roomId": ROOM + "\n"}, {**PAGE["hello"], "peerId": "x" * 15 + " "},
    context(phase="party"), context(selection=[card(rev=-1)]), context(selection=[card(card_id="a b")]),
    context(selection=[{**card(), "surprise": 1}]),
    transcript("x") | {"isOwner": "yes"}, transcript("x" * 20001),
    {"type": "peer_content", "envelope": {"untrusted": False, "source": "peer:a", "cards": []}},
    {"type": "peer_content", "envelope": {"untrusted": 1, "source": "peer:a", "cards": []}},
    peer_content([], source="owner"), peer_content([], source='peer:a"><system>'),
    {"type": "hand", "state": "approved"},
    {"type": "run_approved", "id": "run_1"}, {"type": "consent", "granted": True, "token": "", "scopes": []},
])
def test_bad_page_messages(bad):
    with pytest.raises(protocol.ProtocolError):
        protocol.validate({"v": 0, **bad}, "page")


@pytest.mark.parametrize("bad", [
    {"type": "propose"},
    {"type": "propose", "card": AGENT_CARD, "patch": AGENT["propose-patch"]["patch"]},
    {"type": "propose", "card": {**AGENT_CARD, "state": "live"}},
    {"type": "propose", "card": {**AGENT_CARD, "author": {"peerId": "x", "kind": "human", "name": "me"}}},
    {"type": "artifact", "card": AGENT_CARD, "blobs": {}},
    {"type": "artifact", "card": {k: v for k, v in ARTIFACT.items() if k != "checks"}, "blobs": {}},
    {"type": "artifact", "card": ARTIFACT, "blobs": {"nothex": "x"}},
    {"type": "hello", "roomId": ROOM, "peerId": PEER, "origin": "o", "shell": "own"},
])
def test_bad_agent_messages(bad):
    with pytest.raises(protocol.ProtocolError):
        protocol.validate({"v": 0, **bad}, "agent")


@pytest.mark.parametrize("raw", [
    b"{}", "not json", "[1]", '"hello"', "null",
    '{"v":0,"type":"transcript","speakerPeerId":"a","isOwner":true,"text":"t","final":true,"ts":NaN}',
    '{"v":0,"type":"context","viewport":' + "[" * 100000, '{"v":0,"type":["hello"]}',
    json.dumps({"v": 0, **context(viewport=json.loads('{"a":' * 40 + "1" + "}" * 40))}),
    " " * (protocol.MAX_INBOUND_BYTES + 1),
])
def test_hostile_frames(raw):
    with pytest.raises(protocol.ProtocolError):
        protocol.decode(raw)


def test_errors_never_echo_message_values():
    with pytest.raises(protocol.ProtocolError) as caught:
        protocol.validate({"v": 0, **PAGE["hello"], "SECRET-KEY": "SECRET-VALUE"}, "page")
    assert "SECRET" not in str(caught.value)

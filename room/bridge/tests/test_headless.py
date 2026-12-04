"""``hermes room join``: the protocol without a tab."""
import base64
import io
import json

import pytest

from fakes import ORIGIN, PEER, FakeApprover, context, transcript
from hermes_room import headless, protocol

SECRET = bytes(range(32))
FRAGMENT = base64.urlsafe_b64encode(SECRET).rstrip(b"=").decode()
LINK = f"{ORIGIN}/r#{FRAGMENT}"


def test_hkdf_rfc5869_case_3():
    okm = headless.hkdf(bytes.fromhex("0b" * 22), "", 42)  # RFC 5869 test case 3: empty salt and info
    assert okm.hex() == ("8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d"
                         "9d201395faa4b61a96c8")


def test_link():
    link = headless.parse_link(LINK, [ORIGIN])
    assert link.origin == ORIGIN and link.secret == SECRET and len(link.room_id) == 22 and len(link.password) == 32
    assert link.room_id == base64.urlsafe_b64encode(headless.hkdf(SECRET, "hermes-room/id")).decode()[:22]
    assert FRAGMENT not in repr(link) and str(SECRET) not in repr(link)


@pytest.mark.parametrize("text", [
    "", ORIGIN + "/r", ORIGIN + "/x#" + FRAGMENT, "https://evil.test/r#" + FRAGMENT, f"{ORIGIN}/r#{FRAGMENT[:-1]}",
    f"{ORIGIN}/r#{FRAGMENT}A", f"{ORIGIN}/r#" + "!" * 43, "http://room.example.test/r#" + FRAGMENT,
    f"{ORIGIN}/r?q=1#{FRAGMENT}"])
def test_bad_links_never_echo_the_secret(text):
    with pytest.raises(ValueError) as caught:
        headless.parse_link(text, [ORIGIN])
    assert FRAGMENT[:20] not in str(caught.value)


def run(frames, approve=True, link=LINK, transport=None):
    sink, log = io.StringIO(), io.StringIO()
    transport = transport or headless.StdioTransport(io.StringIO("".join(f + "\n" for f in frames)), sink)
    approver = FakeApprover()
    approver.default = approve
    status = headless.join(link, origins=[ORIGIN], approver=approver, transport=transport, peer_id=PEER, log=log)
    sent = [protocol.validate(json.loads(line), "agent") for line in sink.getvalue().splitlines()]
    assert FRAGMENT not in sink.getvalue() + log.getvalue()
    return status, sent, log.getvalue(), approver


def frame(message):
    return json.dumps({"v": 0, **message})


def test_join_speaks_the_protocol():
    status, sent, log, approver = run([frame(context()), frame(transcript("hello")),
                                       frame({"type": "hand", "state": "expired"})])
    assert status == 0 and [m["type"] for m in sent] == ["consent"] and sent[0]["granted"]
    assert "received 1 utterances, 0 peer cards, context yes" in log
    assert approver.asked[0][0] == "room_pair"


def test_join_denied():
    status, sent, _log, _a = run([frame(context())], approve=False)
    assert status == 1 and sent == [{"v": 0, "type": "consent", "granted": False, "token": "", "scopes": []}]


@pytest.mark.parametrize("bad", ["junk", frame({"type": "propose"}), frame(context(token="wrong")),
                                 frame({"type": "hello", "roomId": "R" * 22, "peerId": PEER, "origin": ORIGIN,
                                        "shell": "own"})])
def test_join_protocol_violation(bad):
    status, _sent, log, _a = run([bad])
    assert status == 3 and "protocol violation" in log


def test_p2p_is_a_documented_stub():
    status, sent, log, approver = run([], transport=headless.P2PTransport())
    assert status == 2 and "needs lane L2" in log and sent == [] and approver.asked == []


def test_bad_peer_id():
    log = io.StringIO()
    assert headless.join(LINK, origins=[ORIGIN], approver=FakeApprover(), transport=headless.StdioTransport(),
                         peer_id="nope", log=log) == 2


def test_command_requires_owner_only(capsys):
    import argparse
    from hermes_room import command
    parser = argparse.ArgumentParser()
    command.setup(parser)
    args = parser.parse_args(["join", LINK, "--transport", "stdio"])
    with pytest.raises(SystemExit) as caught:
        command.handler(lambda name, default=None: default)(args)
    assert caught.value.code == 2 and "owner_only" in capsys.readouterr().err


def test_command_reads_link_from_environment(monkeypatch, capsys):
    import argparse
    from hermes_room import command
    parser = argparse.ArgumentParser()
    command.setup(parser)
    monkeypatch.setenv("HERMES_ROOM_LINK", LINK)
    values = {"owner_only": True, "room_origins": [ORIGIN]}
    monkeypatch.setattr("sys.stdin", io.StringIO("y\n" + frame(context()) + "\n"))
    command.handler(lambda name, default=None: values.get(name, default))(
        parser.parse_args(["join", "-", "--transport", "stdio"]))
    out = capsys.readouterr()
    assert json.loads(out.out.splitlines()[0])["granted"] is True and "context yes" in out.err

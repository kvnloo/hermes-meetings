"""Who may talk to the bridge: loopback bind, Origin, Host, path, consent and the per-tab token."""
import socket
import threading
import time

import pytest
from websockets.exceptions import InvalidStatus

from fakes import ORIGIN, OTHER, PEER, ROOM, FakePage, context, transcript
from hermes_room import protocol
from hermes_room.rooms import RoomHub
from hermes_room.server import HOST, PORT, BridgeServer, normalize_origin


def test_contract_address():
    assert (HOST, PORT) == ("127.0.0.1", 8797)
    assert BridgeServer(RoomHub(), [ORIGIN]).url == "ws://127.0.0.1:8797/bridge"


@pytest.mark.parametrize("host", ["0.0.0.0", "", "::", "::1", "localhost", "192.168.1.5", "127.0.0.2", "100.64.0.1"])
def test_refuses_any_other_bind(host):
    with pytest.raises(ValueError, match="refusing to bind"):
        BridgeServer(RoomHub(), [ORIGIN], host=host)


def test_listens_on_loopback_only(service):
    sockets = [line.split() for line in open("/proc/net/tcp").read().splitlines()[1:]]
    listening = {s[1].split(":")[0] for s in sockets
                 if s[3] == "0A" and int(s[1].split(":")[1], 16) == service.server.port}
    assert listening == {"0100007F"}


@pytest.mark.parametrize("origins", [[], ["*"], ["null"], ["https://*.example.com"], ["http://room.example.com"],
                                     ["https://room.example.com/path"], ["file:///tmp"], [""],
                                     "https://a.test"])  # last: a bare string instead of a list
def test_origin_config_must_be_exact(origins):
    with pytest.raises(ValueError):
        BridgeServer(RoomHub(), origins)


def test_origin_normalization():
    assert normalize_origin("https://Room.Example.com") == "https://room.example.com"
    assert normalize_origin("https://room.example.com/") == "https://room.example.com"
    assert normalize_origin("https://room.example.com:443") == "https://room.example.com"
    assert normalize_origin("https://room.example.com:8443") == "https://room.example.com:8443"
    assert normalize_origin("http://localhost:80") == "http://localhost"
    assert normalize_origin("http://localhost:5173") == "http://localhost:5173"
    assert normalize_origin("http://127.0.0.1:5173") == "http://127.0.0.1:5173"


@pytest.mark.parametrize("origin", [
    None, "null", "https://evil.test", "http://room.example.test", ORIGIN + ".evil.test", ORIGIN + ":444",
    "https://sub.room.example.test", "https://room.example.tes", ORIGIN + "/", ORIGIN.upper()])
def test_origin_rejected_at_handshake(service, approver, origin):
    with pytest.raises(InvalidStatus) as caught:
        FakePage(service.server, origin=origin)
    assert caught.value.response.status_code == 403
    assert not service.hub.has_pending() and not approver.asked


def test_two_origin_headers_rejected(service):
    with pytest.raises(InvalidStatus):
        FakePage(service.server, additional_headers=[("Origin", "https://evil.test")])


@pytest.mark.parametrize("path", ["/", "/bridge/", "/bridge?x=1", "/other"])
def test_only_the_bridge_path(service, path):
    with pytest.raises(InvalidStatus) as caught:
        FakePage(service.server, path=path)
    assert caught.value.response.status_code == 404


@pytest.mark.parametrize("host", ["evil.test", "localhost:{port}", "127.0.0.1", "rebind.test:{port}"])
def test_dns_rebinding_host_rejected(service, host):
    port = service.server.port
    request = (f"GET /bridge HTTP/1.1\r\nHost: {host.format(port=port)}\r\nOrigin: {ORIGIN}\r\n"
               "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"
               "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n")
    with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
        sock.sendall(request.encode())
        assert sock.recv(100).startswith(b"HTTP/1.1 403")


def test_hello_origin_must_match_header(pages, approver):
    page = pages()
    page.hello(origin="https://other.test")
    assert page.close_code() == protocol.CLOSE_FORBIDDEN
    assert not approver.asked


def test_first_message_must_be_hello(pages):
    page = pages()
    page.send(context())
    assert page.close_code() == protocol.CLOSE_UNAUTHORIZED


def test_no_hello_times_out(service_factory):
    s = service_factory()
    server = BridgeServer(s.hub, [ORIGIN], port=0, hello_timeout=0.2)
    server.start()
    try:
        assert FakePage(server).close_code() == protocol.CLOSE_TIMEOUT
    finally:
        server.stop()


def test_unanswered_consent_times_out(service_factory):
    s = service_factory()
    server = BridgeServer(s.hub, [ORIGIN], port=0, consent_timeout=0.2)
    server.start()
    try:
        page = FakePage(server)
        page.hello()
        assert page.close_code() == protocol.CLOSE_TIMEOUT
        time.sleep(0.1)
        assert not s.hub.has_pending()
    finally:
        server.stop()


# ── consent ──────────────────────────────────────────────────────────────

def test_nothing_is_sent_until_the_owner_approves(service, pages, approver):
    page = pages()
    page.hello()
    assert page.silent()
    assert not approver.asked and not service.hub.rooms
    message = page.approve(service)
    assert message["scopes"] == ["canvas", "transcript"] and len(message["token"]) >= 32
    action, description, rule_key = approver.asked[0]
    assert action == "room_pair" and ROOM in description and ORIGIN in description and ROOM in rule_key


def test_message_while_waiting_for_consent_is_refused(service, pages):
    page = pages()
    page.hello()
    page.send(context())
    assert page.close_code() == protocol.CLOSE_UNAUTHORIZED
    assert not service.hub.rooms


def test_denied(service, pages, approver):
    approver.default = False
    page = pages()
    page.hello()
    while not service.hub.has_pending():
        time.sleep(0.01)
    service.hub.process_pending(approver)
    assert page.recv() == {"v": 0, "type": "consent", "granted": False, "token": "", "scopes": []}
    assert page.close_code() == protocol.CLOSE_FORBIDDEN
    assert not service.hub.rooms
    # a reconnect right after a refusal does not nag the owner again
    again = pages()
    again.hello()
    assert again.recv()["granted"] is False
    assert len(approver.asked) == 1


def test_one_approval_per_room(service, pages, approver):
    first, second = pages(), pages()
    first.hello()
    second.hello()
    time.sleep(0.2)
    first.approve(service)
    assert second.recv()["granted"] is True
    assert first.token != second.token
    first.close()
    third = pages()
    third.hello()
    assert third.recv()["granted"] is True
    assert len(approver.asked) == 1


@pytest.mark.parametrize("change", [{"room": "S" * 22}, {"peer": OTHER}])
def test_a_different_room_or_peer_asks_again(service, pages, approver, paired, change):
    page = pages()
    page.hello(**change)
    assert page.silent()
    page.approve(service)
    assert len(approver.asked) == 2


def test_pending_pairings_are_capped(service, pages):
    waiting = [pages() for _ in range(4)]
    for index, page in enumerate(waiting):
        page.hello(room=str(index) * 22)
    time.sleep(0.2)
    extra = pages()
    extra.hello(room="Z" * 22)
    assert extra.close_code() == protocol.CLOSE_TOO_MANY


def test_approver_crash_denies(service, pages):
    class Broken:
        def approve(self, *_a):
            raise RuntimeError("boom")

    page = pages()
    page.hello()
    while not service.hub.has_pending():
        time.sleep(0.01)
    with pytest.raises(RuntimeError):
        service.hub.process_pending(Broken())
    assert page.recv()["granted"] is False
    assert not service.hub.rooms


def test_tab_that_left_while_waiting_is_not_asked_about(service, pages, approver):
    page = pages()
    page.hello()
    while not service.hub.has_pending():
        time.sleep(0.01)
    page.close()
    deadline = time.time() + 5
    while service.hub.has_pending():
        assert time.time() < deadline
        time.sleep(0.01)
    assert service.hub.process_pending(approver) == []


# ── token ────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("token", [None, "", "wrong", "é" * 43])
def test_missing_or_wrong_token(service, paired, token):
    message = context() if token is None else context(token=token)
    paired.send(message, token=False)
    assert paired.close_code() == protocol.CLOSE_UNAUTHORIZED
    assert all(r.context is None for r in service.hub.rooms.values())


def test_token_is_bound_to_its_tab(service, pages, paired):
    other = pages()
    other.hello()
    assert other.recv()["granted"]
    other.send(context(token=paired.token))
    assert other.close_code() == protocol.CLOSE_UNAUTHORIZED


def test_old_token_dies_with_its_connection(service, pages, paired):
    old = paired.token
    paired.close()
    page = pages()
    page.hello()
    page.recv()
    page.send(context(token=old))
    assert page.close_code() == protocol.CLOSE_UNAUTHORIZED


def test_second_hello_and_bad_message_close(service, paired):
    paired.hello()
    assert paired.close_code() == protocol.CLOSE_BAD_MESSAGE


def test_schema_violation_closes(service, paired):
    paired.send({"type": "transcript", "text": "no speaker"})
    assert paired.close_code() == protocol.CLOSE_BAD_MESSAGE


def test_meet_shell_carries_owner_mic_only(service, pages):
    page = pages()
    page.hello(shell="meet")
    page.approve(service)
    page.sync(service, transcript("mine"))
    page.send(transcript("theirs", speaker=OTHER, owner=False))
    assert page.close_code() == protocol.CLOSE_FORBIDDEN
    assert [t["text"] for r in service.hub.rooms.values() for t in r.transcripts] == ["mine"]


def test_port_already_taken(service, service_factory):
    other = service_factory()
    other.port = service.server.port
    with pytest.raises(RuntimeError, match="Cannot listen"):
        other.ensure_server()


def test_stop_frees_the_port(service):
    port = service.server.port
    service.stop()
    with socket.socket() as sock:
        assert sock.connect_ex(("127.0.0.1", port)) != 0

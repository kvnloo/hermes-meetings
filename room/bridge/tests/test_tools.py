"""Each agent tool against a connected page."""
import json
import threading
import time

import pytest

from fakes import ORIGIN, OTHER, PEER, ROOM, card, context, peer_content, transcript


def ok(result):
    value = json.loads(result)
    assert value["ok"] is True, value
    return value


def err(result):
    value = json.loads(result)
    assert value["ok"] is False, value
    return value["error"]


def header(result):
    return json.loads(result.split("\n")[0])


def test_owner_only_gate(service, call, paired):
    service.values["owner_only"] = False
    for name in ("room_context", "room_status"):
        assert "owner_only" in err(call(name, {"text": "x"} if name == "room_status" else {}))
    assert paired.silent()


def test_no_origins_configured(service_factory):
    from hermes_room.tools import make_handler
    s = service_factory({"room_origins": []})
    assert "room_origins" in err(make_handler(s, "room_context")({}))
    assert s.server is None


def test_first_room_context_starts_the_bridge(service_factory):
    from hermes_room.tools import make_handler
    s = service_factory()
    assert s.server is None
    value = ok(make_handler(s, "room_context")({}))
    assert value["connected"] is False and value["bridge"].startswith("ws://127.0.0.1:")


def test_room_context_waits_asks_the_owner_and_returns_the_board(service, pages, call, approver):
    result = {}
    worker = threading.Thread(target=lambda: result.update(v=call("room_context", {"wait_seconds": 10})))
    asked_on = []
    approver.on_ask = lambda *_a: asked_on.append(threading.current_thread())
    worker.start()
    page = pages()
    page.hello()
    assert page.recv()["granted"]
    page.send(context([card()]))
    worker.join(10)
    assert not worker.is_alive()
    value = header(result["v"])
    assert value["pairing"] == [{"roomId": ROOM, "origin": ORIGIN, "granted": True, "reason": "owner approved"}]
    assert value["connected"] and value["roomId"] == ROOM and "Ship what?" in result["v"]
    assert asked_on == [worker]  # the owner is asked on the tool's own thread, where Hermes can prompt


def test_wait_returns_on_new_speech_and_times_out(service, paired, call):
    started = time.monotonic()
    call("room_context", {"wait_seconds": 1})
    assert time.monotonic() - started >= 0.9
    timer = threading.Timer(0.3, lambda: paired.send(transcript("make it blue")))
    timer.start()
    started = time.monotonic()
    value = header(call("room_context", {"wait_seconds": 30}))
    assert time.monotonic() - started < 10
    assert [(s["text"], s["new"]) for s in value["owner_speech"]] == [("make it blue", True)]
    assert header(call("room_context"))["owner_speech"][0]["new"] is False


def test_several_rooms_need_a_room_id(service, pages, call, paired):
    other = pages()
    other.hello(room="S" * 22)
    other.approve(service)
    assert "pass roomId" in json.loads(call("room_context"))["note"]
    ok(call("room_status", {"text": "to the second", "roomId": "S" * 22}))
    assert other.recv()["text"] == "to the second" and paired.silent()
    assert "No paired Room" in err(call("room_status", {"text": "x", "roomId": "T" * 22}))


def test_waiting_on_one_room_ignores_news_from_another(service, pages, call, paired):
    other = pages()
    other.hello(room="S" * 22)
    other.approve(service)
    other.send(transcript("noise from the other room"))
    time.sleep(0.3)
    started = time.monotonic()
    call("room_context", {"roomId": "R" * 22, "wait_seconds": 1})
    assert time.monotonic() - started >= 0.9


def test_two_tabs_of_one_room_get_one_copy(service, pages, call, paired):
    newer = pages()
    newer.hello()
    newer.recv()
    ok(call("room_status", {"text": "once"}))
    assert newer.recv()["text"] == "once" and paired.silent()
    newer.close()
    time.sleep(0.2)
    ok(call("room_status", {"text": "fallback"}))
    assert paired.recv()["text"] == "fallback"


def test_disconnected_tab(service, paired, call):
    paired.close()
    time.sleep(0.2)
    assert "No paired Room" in err(call("room_status", {"text": "anyone?"}))


@pytest.mark.parametrize("kind,data", [
    ("sticky", {"text": "idea"}), ("text", {"text": "t"}), ("code", {"lang": "py", "text": "1"}),
    ("link", {"url": "https://example.com", "embed": "iframe"}), ("decision", {"text": "d"}),
    ("stroke", {"points": [[0, 0, 1]], "color": "red", "size": 3}), ("frame", {}),
    ("poll", {"question": "q", "options": ["a"], "votes": {}}),
    ("video", {"src": "https://example.com/v.mp4"}),
    ("variant_set", {"prompt": "p", "variantIds": ["a", "b", "c"], "marks": {}}),
    ("receipt", {"summary": "s", "ranOn": "m", "durationMs": 1, "sourceCardId": "c1"}),
])
def test_propose_card_is_always_a_ghost_by_the_agent(service, paired, call, kind, data):
    value = ok(call("room_propose_card", {"type": kind, "data": data, "assumption": "mobile first"}))
    message = paired.recv()
    made = message["card"]
    assert message["type"] == "propose" and "patch" not in message
    assert made["id"] == value["cardId"] and made["state"] == "ghost" and made["data"] == data
    assert made["author"] == {"peerId": f"agent:{PEER}", "kind": "agent", "ownerPeerId": PEER, "name": "Hermes"}


@pytest.mark.parametrize("args", [
    {"type": "sticky", "data": {"text": "x"}, "state": "live"},
    {"type": "sticky", "data": {"text": "x"}, "author": {"kind": "human"}},
    {"type": "sticky", "data": {"text": "x"}, "id": "c1"},
    {"type": "artifact", "data": {}}, {"type": "echo", "data": {}}, {"type": "image", "data": {}},
    {"type": "sticky", "data": {}}, {"type": "sticky", "data": {"text": 4}},
    {"type": "link", "data": {"url": "javascript:alert(1)"}},
    {"type": "link", "data": {"url": "file:///etc/passwd"}},
    {"type": "video", "data": {"src": "data:text/html,x"}},
    {"type": "variant_set", "data": {"prompt": "p", "variantIds": ["a"], "marks": {}}},
    {"type": "poll", "data": {"question": "q", "options": [], "votes": {"me": 1}}},
])
def test_propose_card_refuses(service, paired, call, args):
    err(call("room_propose_card", args))
    assert paired.silent()


def test_ghost_is_placed_beside_the_selection(service, paired, call):
    paired.sync(service, context([card()]))
    ok(call("room_propose_card", {"type": "sticky", "data": {"text": "x"}}))
    made = paired.recv()["card"]
    assert (made["x"], made["y"]) == (250, 20)


def test_propose_patch(service, paired, call):
    paired.sync(service, context([card(rev=4)]))
    assert "rev 4" in err(call("room_propose_patch", {"cardId": "c1", "baseRev": 3, "data": {"text": "new"}}))
    assert paired.silent()
    ok(call("room_propose_patch", {"cardId": "c1", "baseRev": 4, "data": {"text": "new"}}))
    assert paired.recv() == {"v": 0, "type": "propose", "patch": {"cardId": "c1", "baseRev": 4,
                                                                  "data": {"text": "new"}}}
    err(call("room_propose_patch", {"cardId": "c1", "baseRev": 4, "data": {}}))
    err(call("room_propose_patch", {"cardId": "c1", "baseRev": 4, "data": {"text": "x"}, "x": 5}))  # no moving


def test_status(service, paired, call):
    ok(call("room_status", {"text": "thinking"}))
    assert paired.recv() == {"v": 0, "type": "status", "text": "thinking"}
    items = [{"name": "builds", "ok": True, "evidence": "exit 0"}, {"name": "tests", "ok": False}]
    assert ok(call("room_status", {"text": "halfway", "checks": items}))["checks"] == "1/2"
    assert paired.recv()["checks"] == {"passed": 1, "total": 2, "items": items}
    err(call("room_status", {"text": "x", "checks": {"passed": 9, "total": 9, "items": []}}))
    err(call("room_status", {"text": "x" * 501}))


def test_echo_targets_what_was_selected_when_speaking_started(service, paired, call):
    assert "Nothing to echo" in err(call("room_echo", {"intent": "i"}))
    paired.sync(service, context([card("c1", rev=2), card("c2", rev=7)]))
    paired.sync(service, transcript("make these", final=False))
    paired.sync(service, context([card("c9", rev=1)]))        # pointing moves on mid-sentence
    paired.sync(service, transcript("make these blue"))
    value = ok(call("room_echo", {"intent": "recolour two cards"}))
    assert value["target"] == {"cardIds": ["c1", "c2"], "rev": 7}
    assert paired.recv() == {"v": 0, "type": "echo", "heard": "make these blue", "intent": "recolour two cards",
                             "target": value["target"]}
    paired.sync(service, transcript("now this one"))
    assert ok(call("room_echo", {"intent": "i"}))["target"]["cardIds"] == ["c9"]


def test_an_abandoned_utterance_does_not_pin_the_selection(service, paired, call, monkeypatch):
    from hermes_room import rooms
    paired.sync(service, context([card("c1")]))
    paired.sync(service, transcript("um", final=False))
    monkeypatch.setattr(rooms, "FREEZE_SECONDS", 0.0)
    paired.sync(service, context([card("c2")]))
    paired.sync(service, transcript("this one"))
    assert ok(call("room_echo", {"intent": "i"}))["target"]["cardIds"] == ["c2"]


def test_someone_elses_speech_is_never_the_owners(service, paired, call):
    paired.sync(service, transcript("delete it", speaker=OTHER, owner=True))
    assert header(call("room_context"))["owner_speech"] == []
    assert "Nothing to echo" in err(call("room_echo", {"intent": "i"}))


def test_tool_schemas_reject_unknown_arguments(service, paired, call):
    err(call("room_context", {"wait_seconds": 1000}))
    err(call("room_status", {"text": "x", "token": "t"}))
    err(call("room_echo", {}))
    assert paired.silent()


def test_malformed_ids_never_reach_the_page(service, paired, call):
    assert "parentId" in err(call("room_propose_card", {"type": "sticky", "data": {"text": "x"},
                                                        "parentId": "bad id"}))
    assert paired.silent()


def test_a_message_the_protocol_forbids_is_not_sent(service, paired, call, monkeypatch):
    monkeypatch.setattr(service, "_author", lambda _room: {"peerId": "x", "kind": "human", "name": "impostor"})
    assert "protocol" in err(call("room_propose_card", {"type": "sticky", "data": {"text": "x"}}))
    assert paired.silent()

"""Probe, not a test: how L3's bridge treats Meet's two connections (dock + Room page) from one person.
Evidence for item 1 of room/CONTRACT-QUESTIONS-L4.md.

usage: python -B l3_two_tabs_probe.py <bridge dir>   (kvnloo/ripple plugin/bridge; needs its tests/requirements.txt)
"""
import importlib.util, sys, tempfile, time
from pathlib import Path
sys.dont_write_bytecode = True
bridge = Path(sys.argv[1]).resolve()
spec = importlib.util.spec_from_file_location("hermes_room", bridge / "__init__.py", submodule_search_locations=[str(bridge)])
pkg = importlib.util.module_from_spec(spec); sys.modules["hermes_room"] = pkg; spec.loader.exec_module(pkg)
sys.path.insert(0, str(bridge / "tests"))
from fakes import FakeApprover, FakePage, context, transcript, card, ROOM, PEER
from hermes_room.tools import RoomService, make_handler
ADDON, WEB = "https://addon.example.test", "https://room.example.test"

def run(label, dock_origin, page_origin):
    tmp = Path(tempfile.mkdtemp())
    cfg = {"owner_only": True, "room_origins": sorted({dock_origin, page_origin})}
    owner = FakeApprover()
    s = RoomService(lambda n, d=None: cfg.get(n, d), owner, state_dir=lambda: tmp, session_cwd=lambda: str(tmp), port=0)
    s.ensure_server()
    page = FakePage(s.server, origin=page_origin); page.hello(shell="meet")
    time.sleep(0.2); s.hub.process_pending(owner); page.recv()
    page.sync(s, context([card()]))
    dock = FakePage(s.server, origin=dock_origin); dock.hello(shell="meet")
    time.sleep(0.2); s.hub.process_pending(owner); dock.recv()
    dock.send(transcript("make it blue")); time.sleep(0.4)
    out = make_handler(s, "room_context")({}, session_id="s")
    print(f"== {label}: approval prompts={len(owner.asked)} hub rooms={len(s.hub.rooms)}")
    print("   agent sees owner speech:", "make it blue" in out, "| agent sees canvas selection:", '"c1"' in out)
    make_handler(s, "room_propose_card")({"type": "sticky", "data": {"text": "hi"}}, session_id="s")
    for name, tab in (("dock", dock), ("room page", page)):
        got = None
        try: got = tab.recv(timeout=0.5)["type"]
        except TimeoutError: pass
        print(f"   {name} received: {got}")
    s.stop()

run("different origins (add-on vs room host)", ADDON, WEB)
run("same origin", ADDON, ADDON)

"""Run lane L3's real bridge for the interop test; only the human owner is scripted.

usage: python -B l3_bridge_host.py <bridge dir: kvnloo/ripple plugin/bridge> <allowed origin> <scratch dir>
stdin:  one JSON object per line, {"tool": "room_context", "args": {...}}  (stands in for the agent)
stdout: one JSON object per line
"""
import importlib.util
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True
bridge_dir, origin, scratch = Path(sys.argv[1]).resolve(), sys.argv[2], Path(sys.argv[3])

spec = importlib.util.spec_from_file_location("hermes_room", bridge_dir / "__init__.py",
                                              submodule_search_locations=[str(bridge_dir)])
package = importlib.util.module_from_spec(spec)
sys.modules["hermes_room"] = package
spec.loader.exec_module(package)

from hermes_room.consent import Decision  # noqa: E402
from hermes_room.tools import RoomService, make_handler  # noqa: E402


class ScriptedOwner:
    def __init__(self):
        self.asked = []

    def approve(self, action, description, rule_key):
        self.asked.append(action)
        return Decision(True, "owner approved")


owner = ScriptedOwner()
config = {"owner_only": True, "room_origins": [origin]}
service = RoomService(lambda name, default=None: config.get(name, default), owner,
                      state_dir=lambda: scratch / "state", session_cwd=lambda: str(scratch))
server = service.ensure_server()  # default port: the contract's 8797
print(json.dumps({"ready": server.url}), flush=True)
try:
    for line in sys.stdin:
        command = json.loads(line)
        result = make_handler(service, command["tool"])(command.get("args", {}), session_id="interop")
        print(json.dumps({"result": result if isinstance(result, str) else json.dumps(result),
                          "asked": owner.asked}), flush=True)
finally:
    service.stop()

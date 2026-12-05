"""A backstop that does not depend on the model resisting prompt injection.

Once a session has been shown shared-room data, its calls to tools that run code, change files, write
memory or skills (which later reach the system prompt), spawn agents or send things out are escalated
to the owner through Hermes's approval gate (``approve``), or refused (``block``). Each distinct call
has its own rule key, so "approve for session" covers only that exact call again.
"""
from __future__ import annotations

import hashlib
import json
import threading
from typing import Callable, Optional

GUARDED_TOOLS = frozenset({
    "terminal", "process", "process_manage", "execute_code", "write_file", "patch", "delegate_task",
    "cronjob", "cronjob_manage", "send_message", "computer_use", "browser_exec", "browser_cdp",
    "memory", "skill_manage",
})
MODES = ("approve", "block", "off")


class ExecGuard:
    def __init__(self, mode: Callable[[], str], extra_tools: Callable[[], list] = lambda: []):
        self._mode, self._extra = mode, extra_tools
        self._lock = threading.Lock()
        self._tainted: set[str] = set()

    def taint(self, session_id: str = "", conversation_id: str = "") -> None:
        """``conversation_id`` survives compression's new session ids and is shared with delegated subagents.
        With neither id the caller is unknown, which taints every session (fail closed)."""
        with self._lock:
            self._tainted.update({i for i in (session_id, conversation_id) if i} or {""})

    def is_tainted(self, session_id: str = "", conversation_id: str = "") -> bool:
        ids = {i for i in (session_id, conversation_id) if i}
        with self._lock:
            if not self._tainted:
                return False
            return not ids or "" in self._tainted or bool(ids & self._tainted)

    def pre_tool_call(self, tool_name: str = "", args: Optional[dict] = None, session_id: str = "",
                      conversation_id: str = "", **_kw):
        mode = self._mode()
        if mode == "off":
            return None
        extra = self._extra()
        guarded = GUARDED_TOOLS | ({str(t) for t in extra} if isinstance(extra, list) else set())
        if tool_name not in guarded or not self.is_tainted(session_id, conversation_id):
            return None
        message = (f"This session has read shared Room content written by other people and agents. "
                   f"Confirm that you want {tool_name} to run.")
        if mode == "block":
            return {"action": "block", "message": f"BLOCKED by hermes-room (room_guard: block). {message}"}
        digest = hashlib.sha256(json.dumps(args or {}, sort_keys=True, default=repr).encode()).hexdigest()[:20]
        return {"action": "approve", "message": message, "rule_key": f"hermes-room:guard:{tool_name}:{digest}"}

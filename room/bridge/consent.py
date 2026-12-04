"""Asking the owner. Pairing a room and approving a run both go through an :class:`Approver`.

:class:`HermesApprover` uses Hermes's human-approval gate, but only counts an answer a person gave.
Hermes legitimately returns "approved" without asking under ``--yolo``, ``approvals.mode: off``,
single-query and cron auto-approve; none of those is the owner agreeing to a web page or a run, so
the approver requires the ``post_approval_response`` hook to have reported a human choice (or an
earlier human session/always answer on the same key) and otherwise denies.
"""
from __future__ import annotations

import importlib
import logging
import sys
import threading
from dataclasses import dataclass
from typing import Callable, Optional, Protocol

logger = logging.getLogger(__name__)

_HUMAN_YES = frozenset({"once", "session", "always", "approve", "approved", "allow"})


@dataclass(frozen=True)
class Decision:
    approved: bool
    reason: str = ""


class Approver(Protocol):
    def approve(self, action: str, description: str, rule_key: str) -> Decision: ...


def _load_gate():
    """``(gate, context)`` modules: ``approval.*`` on Hermes 0.23.6, ``tools.approval`` before the move."""
    try:
        return importlib.import_module("approval.gate"), importlib.import_module("approval.context")
    except ImportError:
        module = importlib.import_module("tools.approval")
        return module, module


class HermesApprover:
    def __init__(self, load_gate: Callable = _load_gate):
        self._load_gate = load_gate
        self._lock = threading.Lock()
        self._waiting: dict[str, Optional[str]] = {}

    def observe(self, pattern_key: str = "", choice: str = "", surface: str = "", decided_by: str = "", **_kw):
        """``post_approval_response`` hook: remember what a person answered for keys we are waiting on."""
        if surface == "smart" or decided_by or not isinstance(choice, str):
            return
        with self._lock:
            if pattern_key in self._waiting:
                self._waiting[pattern_key] = choice.strip().lower()

    def approve(self, action: str, description: str, rule_key: str) -> Decision:
        try:
            gate, context = self._load_gate()
            pattern_key = f"plugin_rule:{rule_key}"
            session_key = context.get_current_session_key()
            remembered = bool(gate.is_approved(session_key, pattern_key))
        except Exception as exc:
            logger.warning("hermes-room: approval gate unavailable (%s)", type(exc).__name__)
            return Decision(False, "the Hermes approval gate is unavailable")
        with self._lock:
            self._waiting[pattern_key] = None
        try:
            result = gate.request_tool_approval(action, description, rule_key=rule_key)
        except Exception as exc:
            logger.warning("hermes-room: approval request failed (%s)", type(exc).__name__)
            return Decision(False, "the approval request failed")
        finally:
            with self._lock:
                answer = self._waiting.pop(pattern_key, None)
        if not isinstance(result, dict) or result.get("approved") is not True:
            return Decision(False, "the owner did not approve")
        if answer in _HUMAN_YES:
            return Decision(True, "owner approved")
        if remembered and answer is None:
            return Decision(True, "owner approved earlier")
        logger.warning("hermes-room: Hermes approved %s without asking anyone; refusing", action)
        return Decision(False, "Hermes auto-approved without asking a person (yolo, approvals off, single-query "
                               "or cron mode); the Room needs the owner's own answer")


class ConsoleApprover:
    """Text fallback for ``hermes room join`` and tests: only a typed ``y``/``yes`` approves."""

    def __init__(self, read_line: Callable[[], str] | None = None, write: Callable[[str], None] | None = None):
        self._read_line = read_line or sys.stdin.readline
        self._write = write or (lambda text: print(text, end="", file=sys.stderr, flush=True))

    def approve(self, action: str, description: str, rule_key: str) -> Decision:
        self._write(f"\n{description}\nApprove {action}? [y/N] ")
        try:
            answer = self._read_line()
        except (EOFError, KeyboardInterrupt, OSError):
            answer = ""
        if answer.strip().lower() in ("y", "yes"):
            return Decision(True, "owner approved")
        return Decision(False, "the owner did not approve")

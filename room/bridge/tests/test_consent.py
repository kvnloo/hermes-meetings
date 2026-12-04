"""Only a person's yes counts."""
import io

import pytest

from hermes_room.consent import ConsoleApprover, HermesApprover


@pytest.mark.parametrize("typed,approved", [("y\n", True), (" YES \n", True), ("n\n", False), ("\n", False),
                                            ("", False), ("yeah\n", False), ("always\n", False)])
def test_console(typed, approved):
    shown = []
    result = ConsoleApprover(io.StringIO(typed).readline, shown.append).approve("room_pair", "Pair room", "k")
    assert result.approved is approved and "Pair room" in "".join(shown)


class FakeGate:
    """Behaves like Hermes: the post hook fires only when a person was actually asked."""

    def __init__(self, human=None, result=True, remembered=False, surface="gateway", extra=None):
        self.human, self.result, self.remembered, self.surface = human, result, remembered, surface
        self.extra = extra or {}
        self.approver = None
        self.requests = []

    def get_current_session_key(self):
        return "sess"

    def is_approved(self, session_key, pattern_key):
        return self.remembered

    def request_tool_approval(self, tool_name, reason, *, rule_key=""):
        self.requests.append((tool_name, reason, rule_key))
        if self.human is not None:
            self.approver.observe(pattern_key=f"plugin_rule:{rule_key}", choice=self.human, surface=self.surface,
                                  **self.extra)
        return {"approved": self.result}


def ask(**kwargs):
    gate = FakeGate(**kwargs)
    approver = HermesApprover(lambda: (gate, gate))
    gate.approver = approver
    return approver.approve("room_pair", "why", "rk"), gate


@pytest.mark.parametrize("choice", ["once", "session", "always", "approve"])
def test_person_says_yes(choice):
    decision, gate = ask(human=choice)
    assert decision.approved and gate.requests == [("room_pair", "why", "rk")]


@pytest.mark.parametrize("kwargs", [
    {"human": None},                                     # yolo, approvals off, single-query or cron auto-approve
    {"human": "deny", "result": False}, {"human": "timeout", "result": False}, {"human": "deny"},
    {"human": "timeout"}, {"human": "cancelled"},
    {"human": "once", "surface": "smart"},               # the guardian model is not the owner
    {"human": "once", "extra": {"decided_by": "aux"}},
    {"human": "once", "result": False},
    {"human": None, "result": "yes"},
])
def test_anything_else_is_no(kwargs):
    assert ask(**kwargs)[0].approved is False


def test_remembered_session_or_always_answer():
    assert ask(human=None, remembered=True)[0].approved is True
    assert ask(human=None, remembered=True, result=False)[0].approved is False


def test_gate_missing_or_failing():
    def missing():
        raise ImportError("no hermes")

    assert HermesApprover(missing).approve("a", "b", "c").approved is False
    gate = FakeGate()
    gate.request_tool_approval = lambda *a, **k: 1 / 0
    assert HermesApprover(lambda: (gate, gate)).approve("a", "b", "c").approved is False


def test_answer_for_another_key_is_ignored():
    gate = FakeGate()
    approver = HermesApprover(lambda: (gate, gate))

    def request(tool_name, reason, *, rule_key=""):
        approver.observe(pattern_key="plugin_rule:somebody-else", choice="once", surface="cli")
        return {"approved": True}

    gate.request_tool_approval = request
    assert approver.approve("a", "b", "mine").approved is False

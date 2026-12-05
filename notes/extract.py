"""Deterministic, extractive notes. Speech is data, never a command."""
import re

_NOTE = re.compile(r"(note|decision|question|blocker|proposal)\s*:\s*(.+)", re.I)
_ACTION = re.compile(r"action(?:\s*\(([^()]+)\))?\s*:\s*(.+)", re.I)
_COMMIT = re.compile(r"I(?:\s+will\b|['’]ll\b)\s+(.+)", re.I)
_HEDGE = re.compile(r"\b(not|never|if|unless|maybe|try|probably|might|possibly|perhaps)\b", re.I)
_LEAD = r"(?:(?:so|okay|ok|and|also|oh)\b[\s,]*)*"
_MARKED_IDEA = re.compile(r"(idea|takeaway|proposal)\s*:\s*(.+)", re.I)
_SPOKEN_IDEA = re.compile(
    _LEAD + r"(?:(?:what if|how about) we\b|we could\b(?!['’]|\s+not\b)|i propose\b"
    r"|(?:i have an|here['’]s an|my) idea(?:\s+is\b|\s*[:,])|(?:the|my|one|key) takeaway is\b)[\s,:]*\w.*", re.I)
# Only a request that opens its sentence counts, so "don't file an issue" or a passing mention is not an ask.
_ASK = re.compile(
    r"(?:(?:hey\s+)?(?:hermes|z0|z[ -]?zero|zero)\b[\s,:]*)?" + _LEAD +
    r"(?:(?:can|could|would|will) you\s+|can we\s+|let['’]?s\s+)?(?:please\s+)?"
    r"(?:make|create|start|set up|file|open|add|log)\s+(?:a|an)\s+(?:new\s+)?(project|issue|ticket|task)\s+"
    r"(?:for|about|on|to|called|named)\s+(.+)", re.I)
_SENTENCE = re.compile(r"(?<=[.!?])\s+")


def _collect(found, key, entry, source):
    entry = found.setdefault(key, {**entry, "source_ids": []})
    if not entry["source_ids"] or entry["source_ids"][-1] != source:
        entry["source_ids"].append(source)


def _ideas(found, segment, line):
    if match := _MARKED_IDEA.fullmatch(line):
        candidates = [(match[1].lower(), match[2])]
    else:
        candidates = [("idea", s) for s in _SENTENCE.split(line) if _SPOKEN_IDEA.fullmatch(s)]  # said as spoken
    for kind, text in candidates:
        text = text.strip().rstrip(".")
        if text:
            speaker = segment["speaker"]
            _collect(found, (speaker, text.casefold()), {"kind": kind, "text": text, "speaker": speaker}, segment["id"])


def _asks(found, segment, line):
    for sentence in _SENTENCE.split(line):
        if match := _ASK.fullmatch(sentence):
            kind = "issue" if match[1].lower() == "ticket" else match[1].lower()
            text = match[2].strip().rstrip(".!?")
            if text:
                speaker = segment["speaker"]
                _collect(found, (speaker, kind, text.casefold()),
                         {"kind": kind, "text": text, "speaker": speaker}, segment["id"])


def _may_ask(segment, owner):
    """Any attribution that is supplied (a segment's role, the caller's owner identity) must say 'owner'."""
    if segment.get("role", "owner") != "owner":
        return False
    return owner is None or segment["speaker"] == owner


def extract(segments, *, owner=None):
    """Derived records only: "ideas" and "asks" describe what was said and nothing here runs them.

    Asks are the owner's alone. A segment whose "role" is not "owner" never yields one, and neither does a speaker
    other than `owner` when that is given ('' when the owner is unknown: no asks at all)."""
    notes, actions, discussion, ideas, asks = [], {}, [], {}, {}
    for segment in segments:
        source = segment["id"]
        for line in segment["text"].splitlines():
            line = line.strip()
            if not line:
                continue
            _ideas(ideas, segment, line)
            if _may_ask(segment, owner):
                _asks(asks, segment, line)
            if match := _NOTE.fullmatch(line):
                notes.append({"kind": match[1].lower(), "text": match[2], "source_ids": [source]})
                continue
            if match := _ACTION.fullmatch(line):
                owner = (match[1] or "").strip() or None
                if owner and owner.casefold() in {"unassigned", "unknown", "tbd"}:
                    owner = None
                task = match[2]
            elif ((match := _COMMIT.fullmatch(line)) and "?" not in line and not _HEDGE.search(match[1])):
                owner, task = segment["speaker"], match[1]
            else:
                excerpt = line if len(line) <= 280 else line[:279] + "…"
                discussion.append({"kind": "discussion excerpt", "text": excerpt, "source_ids": [source]})
                continue
            entry = actions.setdefault((owner, task), {"owner": owner, "text": task, "source_ids": []})
            if not entry["source_ids"] or entry["source_ids"][-1] != source:
                entry["source_ids"].append(source)
    return {"notes": notes, "summary": (notes or discussion)[-5:], "action_items": list(actions.values()),
            "ideas": list(ideas.values()), "asks": list(asks.values())}

"""Private local record store. Only trusted bot/owner code may open it."""
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import os
from pathlib import Path
import re
import sqlite3
import stat
from uuid import uuid4

from .extract import extract

_ID = re.compile(r"[0-9a-f]{32}")
_MAX_TIME = 2**63 - 1


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _text(value, maximum):
    if type(value) is not str or not value.strip() or len(value) > maximum or "\x00" in value:
        raise ValueError("invalid text field")
    value.encode("utf-8")
    return value


class NotesStore:
    """One owner per store; meeting IDs are fresh for each call, not room names."""

    def __init__(self, root):
        self.root = Path(root).expanduser().absolute()
        self.path = self.root / "records.sqlite3"

    @staticmethod
    def _private(path, test):
        info = path.lstat()
        if not test(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError("meeting store must be private and owned by this user")

    @contextmanager
    def _db(self, *, write=False, initialize=False):
        if initialize:
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self._private(self.root, stat.S_ISDIR)
        if initialize:
            try:
                fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except FileExistsError:
                pass
            else:
                os.close(fd)
        self._private(self.path, stat.S_ISREG)
        mode = "rw" if write else "ro"
        with closing(sqlite3.connect(f"{self.path.as_uri()}?mode={mode}", uri=True)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys = ON")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            with db:
                yield db

    def create(self):
        """Start a fresh per-call record; persist the returned ID with bot state."""
        meeting_id = uuid4().hex
        with self._db(write=True, initialize=True) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS meetings (
                id TEXT PRIMARY KEY, created_at TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS segments (
                id INTEGER PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id),
                event_id TEXT, speaker TEXT NOT NULL, text TEXT NOT NULL,
                start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
                UNIQUE (meeting_id, event_id))""")
            db.execute("""CREATE INDEX IF NOT EXISTS segment_order
                ON segments (meeting_id, start_ms, id)""")
            db.execute("INSERT INTO meetings VALUES (?, ?)", (meeting_id, _now()))
        return meeting_id

    @staticmethod
    def _meeting(db, meeting_id):
        if not isinstance(meeting_id, str) or not _ID.fullmatch(meeting_id):
            raise KeyError("unknown meeting")
        row = db.execute("SELECT * FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        if row is None:
            raise KeyError("unknown meeting")
        return dict(row)

    def append(self, meeting_id, *, speaker, text, start_ms, end_ms, event_id=None):
        """Persist one final segment, returning its stable integer source ID."""
        fields = (_text(speaker, 256), _text(text, 16_384), start_ms, end_ms)
        if (type(start_ms) is not int or type(end_ms) is not int
                or not 0 <= start_ms <= end_ms <= _MAX_TIME):
            raise ValueError("invalid segment times")
        if event_id is not None:
            _text(event_id, 256)
        with self._db(write=True) as db:
            self._meeting(db, meeting_id)
            if event_id is not None:
                old = db.execute("""SELECT id, speaker, text, start_ms, end_ms FROM segments
                    WHERE meeting_id = ? AND event_id = ?""", (meeting_id, event_id)).fetchone()
                if old is not None:
                    if tuple(old)[1:] != fields:
                        raise ValueError("event ID reused with different segment data")
                    return old[0]
            return db.execute("""INSERT INTO segments (meeting_id, event_id, speaker, text, start_ms, end_ms)
                VALUES (?, ?, ?, ?, ?, ?) RETURNING id""", (meeting_id, event_id, *fields)).fetchone()[0]

    def bind_owner(self, meeting_id, identity):
        """Remember which speaker is the verified owner. The first binding of a meeting is permanent."""
        _text(identity, 256)
        with self._db(write=True) as db:
            self._meeting(db, meeting_id)
            db.execute("""CREATE TABLE IF NOT EXISTS meeting_owners (
                meeting_id TEXT PRIMARY KEY REFERENCES meetings(id), identity TEXT NOT NULL)""")
            db.execute("INSERT OR IGNORE INTO meeting_owners VALUES (?, ?)", (meeting_id, identity))

    def log_candidate(self, meeting_id, *, candidate, status, kind, at_ms):
        """Count one ghost-card transition (metadata only: never the card's words)."""
        _text(candidate, 64)
        if status not in ("shown", "withheld", "accepted", "dismissed") or kind not in ("answer", "ask"):
            raise ValueError("invalid candidate transition")
        if type(at_ms) is not int or not 0 <= at_ms <= _MAX_TIME:
            raise ValueError("invalid candidate time")
        with self._db(write=True) as db:
            self._meeting(db, meeting_id)
            db.execute("""CREATE TABLE IF NOT EXISTS candidate_events (
                id INTEGER PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id),
                candidate TEXT NOT NULL, status TEXT NOT NULL, kind TEXT NOT NULL, at_ms INTEGER NOT NULL)""")
            db.execute("INSERT INTO candidate_events (meeting_id, candidate, status, kind, at_ms) VALUES (?, ?, ?, ?, ?)",
                       (meeting_id, candidate, status, kind, at_ms))

    @staticmethod
    def _candidates(db, meeting_id):
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidate_events'").fetchone():
            return []
        return [dict(row) for row in db.execute("""SELECT candidate, status, kind, at_ms FROM candidate_events
            WHERE meeting_id = ? ORDER BY id""", (meeting_id,))]

    @staticmethod
    def _owner(db, meeting_id):
        """The bound owner identity, or '' (which matches no speaker, so nothing is treated as the owner's ask)."""
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meeting_owners'").fetchone():
            return ""
        row = db.execute("SELECT identity FROM meeting_owners WHERE meeting_id = ?", (meeting_id,)).fetchone()
        return row[0] if row else ""

    def record(self, meeting_id):
        """Read a snapshot of the private record. Never return this to a model or guest."""
        from .approvals import history
        with self._db() as db:
            record = self._meeting(db, meeting_id)
            record["transcript"] = [dict(row) for row in db.execute("""
                SELECT id, speaker, text, start_ms, end_ms FROM segments
                WHERE meeting_id = ? ORDER BY start_ms, id""", (meeting_id,))]
            approvals = history(db, meeting_id)
            owner = self._owner(db, meeting_id)
            if approvals:
                record['approvals'] = approvals
            candidates = self._candidates(db, meeting_id)
            if candidates:
                record['candidates'] = candidates
        record.update(extract(record["transcript"], owner=owner))
        return record

    def recall(self, query=None, *, limit=10):
        """Search text locally with a literal Unicode-casefolded match; return metadata only."""
        needle = _text(query, 256).strip().casefold() if query is not None else None
        if type(limit) is not int or not 1 <= limit <= 25:
            raise ValueError("limit must be between 1 and 25")
        try:
            with self._db() as db:
                if needle is None:
                    sql = "SELECT id, created_at FROM meetings ORDER BY created_at DESC, rowid DESC LIMIT ?"
                    return [dict(row) for row in db.execute(sql, (limit,))]
                db.create_function("casefold", 1, str.casefold, deterministic=True)
                return [dict(row) for row in db.execute("""
                    SELECT m.id, m.created_at FROM meetings AS m
                    WHERE EXISTS (SELECT 1 FROM segments AS s WHERE s.meeting_id = m.id
                                  AND instr(casefold(s.text), ?) > 0)
                    ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?""", (needle, limit))]
        except FileNotFoundError:
            return []

    def metadata(self, meeting_id):
        """Resolve a meeting without reading transcript content."""
        with self._db() as db:
            return self._meeting(db, meeting_id)

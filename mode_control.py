"""Room modes and ghost cards, and how the browser gateway asks the media bot to act on them. Stdlib only.

The gateway and the bot are separate processes that share the owner's private state directory. The gateway
authenticates the signed owner token and leaves one short-lived request file there; the bot applies it (a mode
through Turns, a ghost-card accept/dismiss over the z0live leg) and answers in its status file. Nothing here grants
authority: callers check the owner first.
"""
import asyncio
import json
import os
from pathlib import Path
import re
import secrets
import stat
import time

MODES = ('owner', 'paired', 'listening')
REQUEST_FILE = 'mode-request.json'
REQUEST_FRESH_S = 3.0  # a request the gateway has stopped waiting for is never applied
_ID = re.compile(r'[0-9a-f]{32}')
CANDIDATE_FILE = 'candidate-request.json'
CANDIDATE_ACTIONS = ('accept', 'dismiss')
CANDIDATE_ID = re.compile(r'[A-Za-z0-9_-]{1,40}')


class ModeRefused(Exception):
    """The bot received the request and did not apply it."""


class ModeUnavailable(Exception):
    """No live bot answered."""


def _write(directory, name, payload):
    rid = secrets.token_hex(16)
    path = Path(directory) / name
    tmp = path.with_name(f'{name}.{rid}.tmp')
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
        json.dump({'id': rid, **payload, 't': time.time()}, stream)
    try:
        os.replace(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise
    return rid


def _read(directory, name, keys, valid):
    """A fresh, well-formed, owner-only regular request file with exactly `keys`, or None."""
    try:
        fd = os.open(Path(directory) / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                return None
            data = json.loads(stream.read(1024))
        if (set(data) != keys or not _ID.fullmatch(data['id']) or not valid(data)
                or not 0 <= time.time() - data['t'] <= REQUEST_FRESH_S):
            return None
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        return None
    return data


def write_request(directory, mode, bot):
    """Atomically replace the pending request with one addressed to the bot instance `bot`; return its ID."""
    if mode not in MODES:
        raise ValueError('unknown meeting mode')
    return _write(directory, REQUEST_FILE, {'bot': bot, 'mode': mode})


def read_request(directory):
    """The pending request, or None. Only a fresh, well-formed, owner-only regular file counts."""
    return _read(directory, REQUEST_FILE, {'id', 'bot', 'mode', 't'}, lambda d: d['mode'] in MODES)


def is_candidate_id(value):
    return isinstance(value, str) and bool(CANDIDATE_ID.fullmatch(value))


def write_candidate_request(directory, candidate, action, bot):
    """Atomically replace the pending ghost-card request (accept or dismiss `candidate`); return its ID."""
    if action not in CANDIDATE_ACTIONS or not is_candidate_id(candidate):
        raise ValueError('unknown candidate action')
    return _write(directory, CANDIDATE_FILE, {'bot': bot, 'candidate': candidate, 'action': action})


def read_candidate_request(directory):
    """The pending ghost-card request, or None (same checks as read_request)."""
    return _read(directory, CANDIDATE_FILE, {'id', 'bot', 'candidate', 'action', 't'},
                 lambda d: d['action'] in CANDIDATE_ACTIONS and is_candidate_id(d['candidate']))


class BotModes:
    """The gateway's view of the running bot's mode. `status()` returns the live bot's status dict, or None."""

    def __init__(self, directory, status, *, wait=REQUEST_FRESH_S):
        self.directory, self.status, self.wait = Path(directory), status, wait
        self.lock = asyncio.Lock()  # the request file holds one request at a time
        self.candidate_lock = asyncio.Lock()

    def current(self):
        mode = (self.status() or {}).get('mode')
        return mode if mode in MODES else None

    def candidates(self):
        """The bot's pending ghost cards (owner-only data: never hand this to a guest)."""
        items = (self.status() or {}).get('candidates')
        return [c for c in items if isinstance(c, dict)][:32] if isinstance(items, list) else []

    async def _answer(self, key, rid):
        deadline = time.monotonic() + self.wait
        while time.monotonic() < deadline:
            result = (await asyncio.to_thread(self.status) or {}).get(key)
            if isinstance(result, dict) and result.get('id') == rid:
                if result.get('ok') is True:
                    return
                raise ModeRefused(str(result.get('error', '')))
            await asyncio.sleep(0.05)
        raise ModeUnavailable('the meeting bot did not answer')

    async def _bot(self):
        bot = (await asyncio.to_thread(self.status) or {}).get('instance')
        if not bot:
            raise ModeUnavailable('no live meeting bot')
        return bot

    async def set(self, mode):
        """Return the applied mode only once the bot has confirmed it."""
        async with self.lock:
            rid = await asyncio.to_thread(write_request, self.directory, mode, await self._bot())
            try:
                await self._answer('mode_result', rid)
            except ModeUnavailable:
                (self.directory / REQUEST_FILE).unlink(missing_ok=True)
                raise
            return mode

    async def act(self, candidate, action):
        """Accept or dismiss one ghost card; return once z0live has confirmed it (ModeRefused carries why not)."""
        async with self.candidate_lock:
            rid = await asyncio.to_thread(write_candidate_request, self.directory, candidate, action,
                                          await self._bot())
            try:
                await self._answer('candidate_result', rid)
            except ModeUnavailable:
                (self.directory / CANDIDATE_FILE).unlink(missing_ok=True)
                raise
            return action

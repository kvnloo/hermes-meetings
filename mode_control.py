"""Room modes, and how the browser gateway asks the media bot to change them. Stdlib only.

The gateway and the bot are separate processes that share the owner's private state directory. The gateway
authenticates the signed owner token and leaves one short-lived request file there; the bot applies it through
Turns and answers in its status file. Nothing here grants authority: callers check the owner first.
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


class ModeRefused(Exception):
    """The bot received the request and did not apply it."""


class ModeUnavailable(Exception):
    """No live bot answered."""


def write_request(directory, mode, bot):
    """Atomically replace the pending request with one addressed to the bot instance `bot`; return its ID."""
    if mode not in MODES:
        raise ValueError('unknown meeting mode')
    rid = secrets.token_hex(16)
    path = Path(directory) / REQUEST_FILE
    tmp = path.with_name(f'{REQUEST_FILE}.{rid}.tmp')
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
        json.dump({'id': rid, 'bot': bot, 'mode': mode, 't': time.time()}, stream)
    try:
        os.replace(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise
    return rid


def read_request(directory):
    """The pending request, or None. Only a fresh, well-formed, owner-only regular file counts."""
    try:
        fd = os.open(Path(directory) / REQUEST_FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                return None
            data = json.loads(stream.read(1024))
        if (set(data) != {'id', 'bot', 'mode', 't'} or not _ID.fullmatch(data['id']) or data['mode'] not in MODES
                or not 0 <= time.time() - data['t'] <= REQUEST_FRESH_S):
            return None
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        return None
    return data


class BotModes:
    """The gateway's view of the running bot's mode. `status()` returns the live bot's status dict, or None."""

    def __init__(self, directory, status, *, wait=REQUEST_FRESH_S):
        self.directory, self.status, self.wait = Path(directory), status, wait
        self.lock = asyncio.Lock()  # the request file holds one request at a time

    def current(self):
        mode = (self.status() or {}).get('mode')
        return mode if mode in MODES else None

    async def set(self, mode):
        """Return the applied mode only once the bot has confirmed it."""
        async with self.lock:
            bot = (await asyncio.to_thread(self.status) or {}).get('instance')
            if not bot:
                raise ModeUnavailable('no live meeting bot')
            rid = await asyncio.to_thread(write_request, self.directory, mode, bot)
            deadline = time.monotonic() + self.wait
            while time.monotonic() < deadline:
                result = (await asyncio.to_thread(self.status) or {}).get('mode_result')
                if isinstance(result, dict) and result.get('id') == rid:
                    if result.get('ok') is True:
                        return mode
                    raise ModeRefused(str(result.get('error', '')))
                await asyncio.sleep(0.05)
            (self.directory / REQUEST_FILE).unlink(missing_ok=True)
            raise ModeUnavailable('the meeting bot did not answer')

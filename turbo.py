"""Credential-free Meetings product binding and room-local Turbo state."""
from __future__ import annotations

import asyncio
import json
import re
import time
from dataclasses import dataclass, field
from urllib.parse import urlsplit

import aiohttp

OSS = 'oss_prototyping'
DISCLOSURE = ('Turbo · OSS prototyping only. Only text explicitly sent to Turbo goes to the configured '
              'model services, which may be free third-party hosts reached through the local gateway. '
              'Do not send private information or credentials.')
MAX_TEXT = 400
MAX_WIRE = 16384
FAST_SECONDS = 3.0
DEEP_SECONDS = 8.0
ATOM = re.compile(r'[a-z0-9][a-z0-9._/-]{0,79}\Z')
# A decline is a reply that *starts* with SKIP; a useful idea may mention the word ("add a skip button").
SKIP = re.compile(r'^\W*SKIP\b|^\W*(model guard|the hook flagged)', re.IGNORECASE)
SECRET = re.compile(r'\b(?:bearer\s+\S+|(?:api[_ -]?key|password|token|secret)\s*[:=]\s*\S+|'
                    r'(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}|'
                    r'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [A-Z ]*PRIVATE KEY)', re.I)


def atom(x):
    return type(x) is str and ATOM.fullmatch(x) is not None and x not in ('unknown', 'untyped')


def endpoint(value):
    parsed = urlsplit(value)
    if (parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or not parsed.port
            or parsed.netloc != f'127.0.0.1:{parsed.port}' or not parsed.path.startswith('/')
            or '?' in value or '#' in value):
        raise ValueError('Only explicit loopback fixture endpoints are admitted.')
    return value


def room_epoch(state):
    value = state.get('turbo_epoch')
    if (state.get('privacy') == OSS and state.get('mode') == 'loopback' and not state.get('bot_pid')
            and type(state.get('server_pid')) is int and state['server_pid'] > 0
            and type(value) is str and re.fullmatch('[a-f0-9]{32}', value)):
        return value
    return None


def shared_text(body):
    if not isinstance(body, dict) or set(body) != {'text'} or type(body['text']) is not str:
        raise ValueError('Expected explicitly shared text only.')
    text = body['text'].strip()
    if not 1 <= len(text) <= MAX_TEXT or not text.isprintable() or SECRET.search(text):
        raise ValueError('Turbo text is empty, too large, or unsuitable for sharing.')
    return text


@dataclass(frozen=True)
class Binding:
    alias: str
    url: str
    provider: str
    account: str
    model: str
    tier: str
    expires_at: int

    def __post_init__(self):
        if (not all(map(atom, (self.alias, self.provider, self.account, self.model, self.tier)))
                or type(self.expires_at) is not int):
            raise ValueError('Malformed fixture binding.')
        endpoint(self.url)

    def served(self, receipt):
        expected = {'provider': self.provider, 'account': self.account, 'model': self.model, 'tier': self.tier}
        return self.expires_at > time.time() and receipt == expected


@dataclass(frozen=True)
class Product:
    selector: str
    recipe: str
    decisions: tuple[str, ...]
    fast: tuple[Binding, ...]
    deep: Binding | None = None

    def __post_init__(self):
        endpoint(self.selector)
        lanes = self.fast + ((self.deep,) if self.deep is not None else ())
        if (not atom(self.recipe) or type(self.decisions) is not tuple or not self.decisions
                or len(self.decisions) > 16 or not all(atom(x) and not x.endswith('-untyped')
                for x in self.decisions) or not 1 <= len(self.fast) <= 2
                or any(type(lane) is not Binding for lane in lanes)
                or len({lane.alias for lane in lanes}) != len(lanes)
                or len({(lane.provider, lane.account) for lane in lanes}) != len(lanes)):
            raise ValueError('Malformed or duplicate Turbo fixture bindings.')

    @classmethod
    def parse(cls, data):
        try:
            if (type(data) is not dict or set(data) != {'selector', 'recipe', 'decisions', 'fast', 'deep'}
                    or type(data['decisions']) is not list or type(data['fast']) is not list
                    or (data['deep'] is not None and type(data['deep']) is not dict)):
                raise ValueError
            return cls(data['selector'], data['recipe'], tuple(data['decisions']),
                       tuple(Binding(**b) for b in data['fast']),
                       Binding(**data['deep']) if data['deep'] is not None else None)
        except (AttributeError, KeyError, TypeError, ValueError):
            raise ValueError('Invalid Turbo fixture product.') from None

    @property
    def ready(self):
        return all(lane.expires_at > time.time() for lane in (*self.fast, *((self.deep,) if self.deep else ())))

    async def select(self, http, text):
        async with http.post(self.selector, allow_redirects=False, json={
            'model': self.recipe, 'messages': [{'role': 'user', 'content': text}], 'max_tokens': 1,
        }) as response:
            if response.status != 200:
                return ()
            chosen = response.headers.getall('X-Vsr-Selected-Model', [])
            decision = response.headers.getall('X-Vsr-Selected-Decision', [])
            if len(chosen) != 1 or len(decision) != 1 or decision[0] not in self.decisions:
                return ()
            for lane in self.fast:
                if lane.alias == chosen[0]:
                    return (lane, *(b for b in self.fast if b != lane))
            return ()


@dataclass(frozen=True)
class Answer:
    text: str
    binding: Binding


async def ask(http, binding, text, context, *, deep=False):
    if binding.expires_at <= time.time():
        return None
    packet = {'model': binding.model, 'stream': True, 'max_tokens': 160 if deep else 80,
              'messages': [{'role': 'system', 'content': (
                  ('Offer one different actionable follow-up in at most three plain sentences under 560 characters, no markdown. '
                   if deep else
                   'Give one short actionable answer in at most two plain sentences under 280 characters, no markdown. ')
                  + context + ' Do not claim to have performed any actions. Reply SKIP if unsuitable.')},
                  {'role': 'user', 'content': text}]}
    try:
        async with http.post(binding.url, json=packet, allow_redirects=False) as response:
            if response.status != 200 or response.content_type != 'text/event-stream':
                return None
            wire, parts, chars, event = 0, [], 0, None
            async for line in response.content:
                wire += len(line)
                if wire > MAX_WIRE or len(line) > 2048:
                    return None
                line = line.rstrip(b'\r\n')
                if line.startswith(b':'):
                    continue
                if line.startswith(b'data:') and event is None:
                    event = line[5:].lstrip()
                elif not line and event is not None:
                    data, event = json.loads(event), None
                    if not isinstance(data, dict):
                        return None
                    if set(data) == {'served'}:
                        answer = ' '.join(''.join(parts).split())
                        if (binding.served(data['served']) and len(answer) >= 12
                                and any(c.isalpha() for c in answer) and not SKIP.search(answer)
                                and not SECRET.search(answer)):
                            return Answer(answer, binding)
                        return None
                    if set(data) != {'delta'} or type(data['delta']) is not str:
                        return None
                    chars += len(data['delta'])
                    if chars > (720 if deep else 360):
                        return None
                    parts.append(data['delta'])
                elif line:
                    return None
    except (aiohttp.ClientError, ValueError, RecursionError):
        return None
    return None


# Adapted from kvnloo/z0live voice-adapter/tiers.py::race at
# f8e34f3b2afe3faaf4fbc27f96b42a0ad24fcaa8 (GPL-3.0; see LICENSE).
async def race(http, bindings, text, context, deadline):
    jobs = [asyncio.create_task(ask(http, lane, text, context)) for lane in bindings]
    pending = set(jobs)
    try:
        async with asyncio.timeout_at(deadline):
            while pending:
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for job in jobs:
                    if job in done and job.result() is not None and asyncio.get_running_loop().time() < deadline:
                        return job.result()
    except TimeoutError:
        pass
    finally:
        for job in pending:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
    return None


@dataclass
class Turn:
    number: int
    author: str = field(repr=False)
    speaker: str
    text: str = field(repr=False)
    fast: str | None = None
    deep: str | None = None
    fast_done: bool = False
    deep_done: bool = False
    jobs: dict = field(default_factory=dict, repr=False)

    def public(self, epoch):
        return {'id': self.number, 'epoch': epoch, 'speaker': self.speaker, 'text': self.text,
                'fast': self.fast, 'deep': self.deep if self.fast_done else None,
                'fastDone': self.fast_done, 'deepDone': self.deep_done}


class RoomTurbo:
    def __init__(self, epoch, product, live):
        self.epoch, self.product, self.live = epoch, product, live
        self.consented = False
        self.closed = False
        self.turns = []
        self.speakers = {}
        self.members = {}
        self.next_turn = 1

    @property
    def available(self):
        return not self.closed and self.live() and self.product is not None and self.product.ready

    def state(self):
        available = self.available
        return {'epoch': self.epoch, 'available': available, 'on': available and self.consented,
                'disclosure': DISCLOSURE, 'turns': [turn.public(self.epoch) for turn in self.turns]}

    async def watch(self):
        while self.live():
            await asyncio.sleep(.1)
        await self.close()

    async def close(self):
        self.closed = True
        self.consented = False
        jobs = [j for turn in self.turns for j in turn.jobs.values()]
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
        self.turns.clear()
        self.speakers.clear()

    def cancel_deep(self, number, identity, owner):
        for turn in self.turns:
            if turn.number == number and (turn.author == identity or owner):
                job = turn.jobs.get('deep')
                if job is not None:
                    job.cancel()
                turn.deep_done = True
                return True
        return False

    def submit(self, http, identity, text):
        if not self.available or not self.consented or any(
                not job.done() for turn in self.turns for job in turn.jobs.values()):
            return None
        if identity not in self.speakers and len(self.speakers) >= 32:
            return None
        speaker = self.speakers.setdefault(identity, f'Speaker {len(self.speakers) + 1}')
        turn = Turn(self.next_turn, identity, speaker, text, deep_done=self.product.deep is None)
        self.next_turn += 1
        self.turns = self.turns[-15:] + [turn]
        loop = asyncio.get_running_loop()
        began = loop.time()
        context = f'OSS prototyping room. {speaker} asks on turn {turn.number}.'

        def deliver(stage, result, deadline):
            if (result is not None and loop.time() < deadline and self.available and self.consented
                    and turn in self.turns and self.members.get(identity)
                    and result.binding.expires_at > time.time()):
                setattr(turn, stage, result.text)

        async def deep():
            deadline = began + DEEP_SECONDS
            try:
                async with asyncio.timeout_at(deadline):
                    deliver('deep', await ask(http, self.product.deep, text, context, deep=True), deadline)
            except TimeoutError:
                pass
            finally:
                turn.deep_done = True

        async def fast():
            deadline = began + FAST_SECONDS
            try:
                async with asyncio.timeout_at(deadline):
                    bindings = await self.product.select(http, text)
                if not bindings or loop.time() >= deadline or not self.available or not self.members.get(identity):
                    return
                if not turn.deep_done:
                    turn.jobs['deep'] = asyncio.create_task(deep())
                deliver('fast', await race(http, bindings, text, context, deadline), deadline)
            except (TimeoutError, aiohttp.ClientError, ValueError):
                pass
            finally:
                turn.fast_done = True
                if 'deep' not in turn.jobs:
                    turn.deep_done = True

        turn.jobs['fast'] = asyncio.create_task(fast())
        return turn

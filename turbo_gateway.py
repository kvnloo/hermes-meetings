"""Loopback Turbo gateway: fronts one OpenAI-compatible router and speaks the Turbo binding protocol.

The Meetings plugin only admits loopback endpoints and never holds a provider credential. This
separate, operator-started process is the only thing that talks to an external router:

    python3 turbo_gateway.py --router http://HOST:PORT --fast PIN --deep PIN [--port N]

Each lane is a strict router pin (for example ``vllm-sr/b/groq-gpt-oss-20b``). The gateway forwards
only the plugin's bounded packet (two messages, max_tokens, stream), adds a fixed low reasoning
effort, strips every other field, never follows redirects, and attests what it *observed*
upstream (model id from the stream) so the plugin can drop a lane that served something else.
It stops a lane after a 402/429 or after ``--max-requests`` and never falls back to another host.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import re

import aiohttp
from aiohttp import web

LOG = logging.getLogger('turbo_gateway')
SAFE = re.compile(r'[a-z0-9][a-z0-9._/-]{0,79}\Z')


class Lane:
    def __init__(self, name, pin, model, provider, account, tier, effort, cap):
        self.model = model
        self.name, self.pin, self.provider, self.account, self.tier = name, pin, provider, account, tier
        self.effort, self.cap, self.used, self.stopped = effort, cap, 0, None

    def admit(self):
        if self.stopped or self.used >= self.cap:
            return False
        self.used += 1
        return True


def packet(lane, body):
    """Allowlisted forward: only a system+user message pair and a bounded token budget."""
    msgs = body.get('messages') if isinstance(body, dict) else None
    if (not isinstance(msgs, list) or len(msgs) != 2 or [m.get('role') for m in msgs] != ['system', 'user']
            or any(set(m) != {'role', 'content'} or type(m['content']) is not str or len(m['content']) > 2000 for m in msgs)):
        return None
    asked = body.get('max_tokens')
    asked = asked if type(asked) is int and 1 <= asked <= 256 else 80
    # Reasoning tokens count against max_tokens on gpt-oss lanes; give headroom, plugin caps visible chars.
    return {'model': lane.pin, 'stream': True, 'max_tokens': asked + 128, 'reasoning_effort': lane.effort,
            'messages': msgs}


def sse(obj):
    return ('data: ' + json.dumps(obj) + '\n\n').encode()


def make_app(router, lanes):
    async def selector(request):
        # Static pick: the typed selector recipe is not wired here (see README); admitted lane order only.
        return web.Response(headers={'X-Vsr-Selected-Model': 'turbo-fast', 'X-Vsr-Selected-Decision': 'turbo-ideation'})

    async def lane_route(request):
        lane = lanes[request.match_info['lane']]
        try:
            body = await request.json()
        except ValueError:
            return web.Response(status=400)
        out = packet(lane, body)
        if out is None or not lane.admit():
            return web.Response(status=503 if out is not None else 400)
        resp = web.StreamResponse(headers={'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store'})
        started = False
        observed = None
        try:
            async with request.app['http'].post(router + '/v1/chat/completions', json=out, allow_redirects=False,
                                                 timeout=aiohttp.ClientTimeout(total=10)) as up:
                if up.status in (402, 429):
                    lane.stopped = up.status
                    LOG.warning('lane %s stopped: router returned %s', lane.name, up.status)
                    return web.Response(status=503)
                if up.status != 200:
                    LOG.warning('lane %s: router returned %s', lane.name, up.status)
                    return web.Response(status=502)
                async for raw in up.content:
                    line = raw.strip()
                    if not line.startswith(b'data:') or line[5:].strip() == b'[DONE]':
                        continue
                    chunk = json.loads(line[5:])
                    if isinstance(chunk.get('model'), str):
                        observed = chunk['model']
                    for choice in chunk.get('choices') or []:
                        text = (choice.get('delta') or {}).get('content')
                        if text:
                            if not started:
                                await resp.prepare(request)
                                started = True
                            await resp.write(sse({'delta': text}))
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError):
            if not started:
                return web.Response(status=502)
            return resp
        if not started or not observed or observed.lower() != lane.model or not SAFE.fullmatch(observed.lower()):
            return resp if started else web.Response(status=502)
        LOG.info('lane %s served model %s', lane.name, observed)
        await resp.write(sse({'served': {'provider': lane.provider, 'account': lane.account,
                                         'model': observed.lower(), 'tier': lane.tier}}))
        await resp.write_eof()
        return resp

    async def start(app):
        app['http'] = aiohttp.ClientSession(trust_env=False)

    async def stop(app):
        await app['http'].close()

    app = web.Application(client_max_size=8192)
    app.on_startup.append(start)
    app.on_cleanup.append(stop)
    app.router.add_post('/selector', selector)
    app.router.add_post('/{lane}', lane_route)
    return app


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--router', required=True)
    ap.add_argument('--fast', required=True, help='strict router pin for the fast lane')
    ap.add_argument('--fast-model', required=True, help='native model id the fast pin must serve')
    ap.add_argument('--deep', required=True)
    ap.add_argument('--deep-model', required=True)
    ap.add_argument('--provider', default='groq')
    ap.add_argument('--tier', default='free')
    ap.add_argument('--port', type=int, default=0)
    ap.add_argument('--effort', default='low')
    ap.add_argument('--max-requests', type=int, default=300)
    a = ap.parse_args()
    lanes = {'fast': Lane('fast', a.fast, a.fast_model, a.provider, 'router-fast', a.tier, a.effort, a.max_requests),
             'deep': Lane('deep', a.deep, a.deep_model, a.provider, 'router-deep', a.tier, a.effort, a.max_requests)}
    web.run_app(make_app(a.router.rstrip('/'), lanes), host='127.0.0.1', port=a.port, access_log=None)


if __name__ == '__main__':
    main()

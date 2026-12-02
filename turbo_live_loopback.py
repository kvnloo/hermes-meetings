"""Live loopback Turbo session: real plugin gateway + local turbo gateway + a real router.

    python3 -B turbo_live_loopback.py ROUTER_URL OUT.json [CASES.json]

Synthetic text only (the frozen eval's fictional cases by default). An owner and a late guest
join the plugin's browser gateway over loopback; the owner enables Turbo; the guest sends turns;
both read the same fast reply and later deep follow-up. Stops on any non-synthetic input.
"""
import asyncio
import importlib.util
import json
import sys
import time
from pathlib import Path
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

root = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('meeting_live_package', root / '__init__.py')
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)
from meeting_live_package import turbo  # noqa: E402
from meeting_live_package.server import mint  # noqa: E402
from meeting_live_package.turbo_gateway import Lane, make_app as gateway_app  # noqa: E402
from meeting_live_package.web import create_app  # noqa: E402

FAST = ('vllm-sr/b/groq-gpt-oss-20b', 'openai/gpt-oss-20b')
# The 120b pin returned 429 (free-tier cap) during qualification and was stopped; the deep lane
# is the same 20b pin at medium reasoning effort: slower, independent request, cancellable.
DEEP = ('vllm-sr/b/groq-gpt-oss-20b', 'openai/gpt-oss-20b')
KEYS = {'key': 'live-fixture', 'secret': 'live-fixture-secret'}
EPOCH = 'b' * 32
STATE = {'owner': 'meeting-owner', 'room': 'synthetic', 'mode': 'loopback', 'ip': '127.0.0.1', 'port': 7880,
         'url': 'ws://127.0.0.1:7880', 'server_pid': 1, 'privacy': 'oss_prototyping', 'turbo_epoch': EPOCH}


async def main(router, out, cases_path):
    fixture = json.loads(Path(cases_path).read_text())
    assert fixture['synthetic_only'] is True
    cases = [c for c in fixture['cases'] if c['id'] in ('01', '03', '06')]
    gw = TestServer(gateway_app(router.rstrip('/'), {
        'fast': Lane('fast', FAST[0], FAST[1], 'groq', 'router-fast', 'free', 'low', 12),
        'deep': Lane('deep', DEEP[0], DEEP[1], 'groq', 'router-deep', 'free', 'medium', 12)}), port=0)
    await gw.start_server()
    expiry = int(time.time()) + 600
    fast = turbo.Binding('turbo-fast', str(gw.make_url('/fast')), 'groq', 'router-fast', FAST[1], 'free', expiry)
    deep = turbo.Binding('turbo-deep', str(gw.make_url('/deep')), 'groq', 'router-deep', DEEP[1], 'free', expiry)
    # Same router, same native model: attested separately per lane by the gateway's observed receipt.
    product = turbo.Product(str(gw.make_url('/selector')), 'static-allowlist', ('turbo-ideation',), (fast,), deep)

    async def rtc(request):
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        async for _ in ws:
            pass
        return ws
    upstream = web.Application()
    upstream.router.add_get('/rtc', rtc)
    up = TestServer(upstream)
    await up.start_server()
    origin = 'http://127.0.0.1:9999'
    transcript = {'router': 'vllm-sr strict pins via loopback gateway', 'privacy': 'oss_prototyping', 'turns': []}
    with patch('meeting_live_package.web._upstream', return_value=str(up.make_url('/')).rstrip('/')):
        app = create_app(state=STATE, keys=KEYS, origin=origin, loopback=True, turbo_product=product,
                         live_turbo_room=lambda: True)
        client = TestClient(TestServer(app))
        await client.start_server()

    def headers(role):
        who = STATE['owner'] if role == 'owner' else 'live-guest'
        return {'Host': '127.0.0.1:9999', 'Origin': origin,
                'Authorization': 'Bearer ' + mint(KEYS['key'], KEYS['secret'], who, STATE['room'], role)}

    try:
        sockets = [await client.ws_connect('/rtc', headers=headers('owner'))]
        before = await (await client.get('/api/session', headers=headers('owner'))).json()
        transcript['owner_sees'] = {'on': before['turbo']['on'], 'disclosure': before['turbo']['disclosure']}
        assert before['turbo']['on'] is False
        r = await client.post('/api/turbo/consent', headers=headers('owner'), json={'accept': True, 'epoch': EPOCH})
        assert r.status == 200 and (await r.json())['on'] is True
        sockets.append(await client.ws_connect('/rtc', headers=headers('full')))  # late guest
        late = await (await client.get('/api/session', headers=headers('full'))).json()
        transcript['late_guest_sees'] = {'on': late['turbo']['on'], 'disclosure': late['turbo']['disclosure']}
        assert late['turbo']['on'] is True
        for case in cases:
            text = ' '.join(f'{s}: {t}' for s, t in case['turns'])[:400]
            began = time.monotonic()
            r = await client.post('/api/turbo', headers=headers('full'), json={'epoch': EPOCH, 'text': text})
            assert r.status == 202, r.status
            turn_id = (await r.json())['id']
            seen = {}
            while time.monotonic() - began < 12:
                view = {}
                for who in ('owner', 'full'):
                    state = await (await client.get('/api/turbo', headers=headers(who))).json()
                    view[who] = next(t for t in state['turns'] if t['id'] == turn_id)
                now = (time.monotonic() - began) * 1000
                for who, t in view.items():
                    if t['fast'] and (who, 'fast_ms') not in seen:
                        seen[(who, 'fast_ms')] = round(now, 1)
                    if t['deep'] and (who, 'deep_ms') not in seen:
                        seen[(who, 'deep_ms')] = round(now, 1)
                if all(t['fastDone'] and t['deepDone'] for t in view.values()):
                    break
                await asyncio.sleep(.01)
            final = view['owner']
            assert view['owner']['fast'] == view['full']['fast'] and view['owner']['deep'] == view['full']['deep']
            transcript['turns'].append({'case': case['id'], 'asked': text, 'fast': final['fast'], 'deep': final['deep'],
                                        'fast_visible_ms': {k[0]: v for k, v in seen.items() if k[1] == 'fast_ms'},
                                        'deep_visible_ms': {k[0]: v for k, v in seen.items() if k[1] == 'deep_ms'}})
            print(case['id'], transcript['turns'][-1]['fast_visible_ms'], flush=True)
    finally:
        for ws in sockets:
            await ws.close()
        await client.close()
        await up.close()
        await gw.close()
    Path(out).write_text(json.dumps(transcript, indent=2) + '\n')


if __name__ == '__main__':
    import logging
    logging.basicConfig(level=logging.WARNING, stream=sys.stdout)
    logging.getLogger('turbo_gateway').setLevel(logging.INFO)
    asyncio.run(main(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else root / 'turbo-eval-v1.json'))

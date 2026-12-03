import json
import time
import unittest

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from . import turbo
from .turbo_gateway import Lane, make_app

SYSTEM = 'OSS prototyping room. Speaker 1 asks on turn 1. Do not claim to have performed any actions.'
ASK = 'Suggest one local experiment.'
FAST_MODEL = 'openai/gpt-oss-20b'


def packet(**extra):
    return {'model': 'ignored', 'stream': True, 'max_tokens': 80,
            'messages': [{'role': 'system', 'content': SYSTEM}, {'role': 'user', 'content': ASK}], **extra}


class GatewayTest(unittest.IsolatedAsyncioTestCase):
    async def rig(self, *, status=200, model=FAST_MODEL, cap=300):
        seen = []

        async def completions(request):
            seen.append((request.headers, await request.json()))
            if status != 200:
                return web.Response(status=status)
            resp = web.StreamResponse(headers={'Content-Type': 'text/event-stream'})
            await resp.prepare(request)
            for text in ('Run the linter on ', 'one sample file.'):
                chunk = {'model': model, 'choices': [{'delta': {'content': text}}]}
                await resp.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
            await resp.write(b'data: [DONE]\n\n')
            return resp

        router = web.Application()
        router.router.add_post('/v1/chat/completions', completions)
        rs = TestServer(router)
        await rs.start_server()
        self.addAsyncCleanup(rs.close)
        lane = Lane('fast', 'vllm-sr/b/groq-gpt-oss-20b', FAST_MODEL, 'groq', 'router-fast', 'free', 'low', cap)
        gw = TestClient(TestServer(make_app(str(rs.make_url('')).rstrip('/'), {'fast': lane})))
        await gw.start_server()
        self.addAsyncCleanup(gw.close)
        return gw, lane, seen

    async def test_translates_and_attests_observed_model(self):
        gw, lane, seen = await self.rig()
        res = await gw.post('/fast', json=packet())
        body = (await res.text())
        events = [json.loads(x[5:]) for x in body.split('\n\n') if x.startswith('data:')]
        self.assertEqual([e for e in events if 'delta' in e], [{'delta': 'Run the linter on '}, {'delta': 'one sample file.'}])
        self.assertEqual(events[-1], {'served': {'provider': 'groq', 'account': 'router-fast', 'model': FAST_MODEL, 'tier': 'free'}})
        headers, sent = seen[0]
        # Only the allowlisted fields leave; model is replaced by the strict pin, effort is fixed.
        self.assertEqual(set(sent), {'model', 'stream', 'max_tokens', 'reasoning_effort', 'messages'})
        self.assertEqual((sent['model'], sent['reasoning_effort'], sent['max_tokens']), ('vllm-sr/b/groq-gpt-oss-20b', 'low', 208))
        self.assertEqual(sent['messages'], packet()['messages'])
        self.assertNotIn('Authorization', headers)
        self.assertNotIn('Cookie', headers)

    async def test_product_binding_accepts_gateway_receipt(self):
        gw, lane, _ = await self.rig()
        url = str(gw.make_url('/fast'))
        binding = turbo.Binding('turbo-fast', url, 'groq', 'router-fast', FAST_MODEL, 'free', int(time.time()) + 60)
        result = await turbo.ask(gw.session, binding, ASK, 'OSS prototyping room. Speaker 1 asks on turn 1.')
        self.assertEqual(result.text, 'Run the linter on one sample file.')

    def test_skip_means_decline_not_the_word(self):
        self.assertIsNotNone(turbo.SKIP.search('SKIP'))
        self.assertIsNotNone(turbo.SKIP.search('  skip.'))
        self.assertIsNone(turbo.SKIP.search('Add a "Skip tutorial" button for returning users and a replay link in Help.'))

    async def test_other_model_is_never_attested(self):
        gw, lane, _ = await self.rig(model='some/other-model')
        res = await gw.post('/fast', json=packet())
        self.assertNotIn('served', await res.text())

    async def test_rejects_extra_context_and_fields(self):
        gw, lane, seen = await self.rig()
        for bad in ({'messages': packet()['messages'] + [{'role': 'user', 'content': 'x'}]},
                    {'messages': [{'role': 'system', 'content': SYSTEM, 'name': 'owner'}, {'role': 'user', 'content': ASK}]},
                    {'messages': [{'role': 'user', 'content': ASK}]}):
            res = await gw.post('/fast', json={**packet(), **bad})
            self.assertEqual(res.status, 400)
        self.assertEqual(seen, [])

    async def test_stops_lane_after_402_or_429(self):
        for code in (402, 429):
            gw, lane, seen = await self.rig(status=code)
            self.assertEqual((await gw.post('/fast', json=packet())).status, 503)
            self.assertEqual(lane.stopped, code)
            self.assertEqual((await gw.post('/fast', json=packet())).status, 503)
            self.assertEqual(len(seen), 1, 'no request after a billing or rate-limit response')

    async def test_request_cap(self):
        gw, lane, seen = await self.rig(cap=1)
        self.assertEqual((await gw.post('/fast', json=packet())).status, 200)
        self.assertEqual((await gw.post('/fast', json=packet())).status, 503)
        self.assertEqual(len(seen), 1)

    async def test_selector_shim_matches_product_contract(self):
        gw, lane, _ = await self.rig()
        res = await gw.post('/selector', json={'model': 'r', 'messages': [], 'max_tokens': 1})
        self.assertEqual((res.headers['X-Vsr-Selected-Model'], res.headers['X-Vsr-Selected-Decision']), ('turbo-fast', 'turbo-ideation'))

import asyncio
import json
import time
import unittest
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from .server import mint
from .web import create_app


KEYS = {'key': 'fixture', 'secret': 'only-for-test-room'}
STATE = {'owner': 'meeting-owner', 'room': 'synthetic', 'mode': 'loopback',
         'ip': '127.0.0.1', 'port': 7880, 'url': 'ws://127.0.0.1:7880', 'server_pid': 1}
ORIGIN = 'http://127.0.0.1:9999'
EPOCH = 'a' * 32
OSS = {**STATE, 'privacy': 'oss_prototyping', 'turbo_epoch': EPOCH}
QUESTION = 'What should the synthetic parser test cover?'
SHORT = 'Test one nested list and verify its parsed output.'
DEEP = 'Add a malformed separator fixture and check the reported line.'
PACKAGE = __package__ or 'meeting_test_package'


def headers(role='full'):
    identity = STATE['owner'] if role == 'owner' else f'fixture-{role}'
    return {'Host': '127.0.0.1:9999', 'Origin': ORIGIN, 'Authorization': 'Bearer ' +
            mint(KEYS['key'], KEYS['secret'], identity, STATE['room'], role)}


class TurboTest(unittest.IsolatedAsyncioTestCase):
    async def client(self, **kwargs):
        app = create_app(state=kwargs.pop('state', STATE), keys=KEYS, origin=ORIGIN, loopback=True, **kwargs)
        client = TestClient(TestServer(app))
        await client.start_server()
        self.addAsyncCleanup(client.close)
        return client

    async def fixture(self):
        from .turbo import Binding, Product
        self.hits = []
        self.release = asyncio.Event()
        release = self.release
        self.live = True
        self.selection = ('first', 'known')
        self.mode = 'success'

        async def ws(request):
            response = web.WebSocketResponse()
            await response.prepare(request)
            async for _ in response:
                pass
            return response

        async def select(request):
            self.assertNotIn('Authorization', request.headers)
            self.assertEqual((await request.json())['messages'], [{'role': 'user', 'content': QUESTION}])
            self.hits.append('selector')
            return web.Response(headers=dict(zip(('X-Vsr-Selected-Model', 'X-Vsr-Selected-Decision'), self.selection)))

        async def ask(request):
            name = request.match_info['name']
            self.hits.append(name)
            self.assertNotIn('Authorization', request.headers)
            packet = await request.json()
            self.assertEqual(packet['messages'][1], {'role': 'user', 'content': QUESTION})
            self.assertIn('Speaker 1 asks on turn 1.', packet['messages'][0]['content'])
            self.assertNotIn('fixture-full', packet['messages'][0]['content'])
            lane = self.bindings[name]
            served = {k: getattr(lane, k) for k in ('provider', 'account', 'model', 'tier')}
            text = SHORT if name == 'second' else DEEP if name == 'deep' else 'SKIP'
            if name == 'deep' or self.mode == 'late':
                await release.wait()
            if self.mode == 'mismatch':
                text = SHORT
                served['tier'] = 'unknown'
            if self.mode == 'oversize':
                return web.Response(text=(': padding\n' * 2200), content_type='text/event-stream')
            body = ''.join(f'data: {json.dumps(data)}\n\n' for data in ({'delta': text}, {'served': served}))
            return web.Response(text=body, content_type='text/event-stream')

        app = web.Application()
        app.router.add_get('/rtc', ws)
        app.router.add_post('/selector', select)
        app.router.add_post('/{name}', ask)
        wire = TestServer(app)
        await wire.start_server()
        self.addAsyncCleanup(wire.close)
        async def unblock():
            release.set()
        self.addAsyncCleanup(unblock)
        expiry = int(time.time()) + 60
        self.bindings = {name: Binding(name, str(wire.make_url('/' + name)), name, 'account-' + name,
                                       'fixture-model', 'fixture-tier', expiry) for name in ('first', 'second', 'deep')}
        product = Product(str(wire.make_url('/selector')), 'fixture', ('known',),
                          (self.bindings['first'], self.bindings['second']), self.bindings['deep'])
        return product, str(wire.make_url('/')).rstrip('/')

    async def room(self, state=OSS):
        product, upstream = await self.fixture()
        with patch(PACKAGE + '.web._upstream', return_value=upstream):
            return await self.client(state=state, turbo_product=product, live_turbo_room=lambda: self.live)

    async def join(self, client, role):
        ws = await client.ws_connect('/rtc', headers=headers(role))
        self.addAsyncCleanup(ws.close)
        return ws

    async def post(self, client, suffix, role, data):
        response = await client.post('/api/turbo' + suffix, headers=headers(role), json={'epoch': EPOCH, **data})
        await response.read()
        return response.status

    async def turn(self, client, predicate):
        async with asyncio.timeout(2):
            while True:
                res = await client.get('/api/turbo', headers=headers())
                turn = (await res.json())['turns'][0]
                if predicate(turn):
                    return turn
                await asyncio.sleep(.01)

    async def test_oss_room_discloses_before_owner_consent(self):
        client = await self.client(state={**STATE, 'privacy': 'oss_prototyping', 'turbo_epoch': 'a' * 32})
        response = await client.get('/api/session', headers=headers())
        info = await response.json()
        self.assertIn('turbo', info)
        self.assertFalse(info['turbo']['on'])
        self.assertIn('explicitly', info['turbo']['disclosure'])

    async def test_private_room_ignores_turbo(self):
        for admission in ({'privacy': 'private', 'turbo_epoch': EPOCH}, {'privacy': 'oss_prototyping'},
                          {'privacy': 'oss_prototyping', 'turbo_epoch': 1}):
            client = await self.room({**STATE, **admission})
            response = await client.get('/api/session', headers=headers())
            self.assertNotIn('turbo', await response.json())
            self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION}), 404)
            self.assertEqual(self.hits, [])

    async def test_explicit_consent_and_scope_then_separate_results(self):
        client = await self.room()
        await self.join(client, 'full')
        await self.join(client, 'owner')
        await self.join(client, 'view')
        self.assertEqual(await self.post(client, '/consent', 'full', {'accept': True}), 403)
        self.assertEqual(await self.post(client, '/consent', 'owner', {'accept': 1}), 400)
        self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION}), 409)
        self.assertEqual(self.hits, [])
        self.assertEqual(await self.post(client, '/consent', 'owner', {'accept': True}), 200)
        self.assertEqual(await self.post(client, '', 'view', {'text': QUESTION}), 403)
        self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION, 'audio': 'synthetic'}), 400)
        self.assertEqual(await self.post(client, '', 'full', {'text': 'password: synthetic-sentinel'}), 400)
        self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION, 'epoch': 'b' * 32}), 400)
        self.assertEqual(self.hits, [])
        self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION}), 202)
        self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION}), 409)
        first = await self.turn(client, lambda t: t['fastDone'])
        self.assertEqual(first['fast'], SHORT)
        self.assertIsNone(first['deep'])
        self.release.set()
        final = await self.turn(client, lambda t: t['deepDone'])
        self.assertEqual((final['id'], final['epoch'], final['deep']), (first['id'], first['epoch'], DEEP))
        self.assertCountEqual(self.hits, ['selector', 'first', 'second', 'deep'])

    async def test_untyped_or_unallowlisted_never_calls_providers(self):
        for selected in (('first', 'fixture-untyped'), ('unknown-alias', 'known')):
            client = await self.room()
            self.selection = selected
            await self.join(client, 'full')
            await self.join(client, 'owner')
            self.assertEqual(await self.post(client, '/consent', 'owner', {'accept': True}), 200)
            self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION}), 202)
            result = await self.turn(client, lambda t: t['fastDone'])
            self.assertIsNone(result['fast'])
            self.assertEqual(self.hits, ['selector'])

    async def test_expiry_and_distinct_accounts(self):
        from dataclasses import replace
        product, _ = await self.fixture()
        assert product.deep is not None
        with self.assertRaises(ValueError):
            replace(product, deep=replace(product.deep, provider='first', account='account-first'))
        client = await self.client(state=OSS, live_turbo_room=lambda: True,
                                   turbo_product=replace(product, deep=replace(product.deep, expires_at=0)))
        res = await client.get('/api/session', headers=headers())
        self.assertFalse((await res.json())['turbo']['available'])
        self.assertEqual(self.hits, [])

    async def test_attestation_sse_budget_and_absolute_deadline(self):
        for mode in ('mismatch', 'oversize', 'late'):
            with self.subTest(mode=mode):
                client = await self.room()
                self.mode = mode
                await self.join(client, 'full')
                await self.join(client, 'owner')
                await self.post(client, '/consent', 'owner', {'accept': True})
                with patch(PACKAGE + '.turbo.FAST_SECONDS', .2), patch(PACKAGE + '.turbo.DEEP_SECONDS', .3):
                    self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION}), 202)
                    result = await self.turn(client, lambda t: t['fastDone'])
                    self.assertIsNone(result['fast'])
                    if mode == 'late':
                        self.assertFalse(result['deepDone'])
                    self.release.set()
                    await self.turn(client, lambda t: t['deepDone'])
                await client.close()

    async def test_cancel_deep_without_canceling_fast_and_fence_closed_room(self):
        client = await self.room()
        await self.join(client, 'full')
        await self.join(client, 'owner')
        await self.post(client, '/consent', 'owner', {'accept': True})
        self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION}), 202)
        self.assertEqual(await self.post(client, '/cancel-deep', 'owner', {'id': 1}), 200)
        first = await self.turn(client, lambda t: t['fastDone'])
        self.assertEqual(first['fast'], SHORT)
        self.assertTrue(first['deepDone'])
        self.release.set()
        self.assertIsNone((await self.turn(client, lambda t: t['deepDone']))['deep'])
        self.live = False
        self.assertEqual(await self.post(client, '', 'full', {'text': QUESTION}), 403)
        self.assertIsNone((await client.get('/api/session', headers=headers())).headers.get('Set-Cookie'))

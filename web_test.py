import hashlib
import importlib.util
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from .server import mint
from .web import _tailnet_request, create_app, issue_invite, start_web, verify_token

KEYS = {'key': 'test', 'secret': 'test-only-signing-key'}
FIXTURE_IP = str(__import__("ipaddress").IPv4Address(0x6440000b))
OTHER_IP = str(__import__("ipaddress").IPv4Address(0x6440000c))
STATE = {'owner': 'meeting-owner', 'room': 'test-room', 'mode': 'tailnet',
         'ip': FIXTURE_IP, 'url': f'ws://{FIXTURE_IP}:7880', 'port': 7880}
ORIGIN = 'https://fixture.example.ts.net:9443'


def token(role, *, identity='meeting-owner', room=STATE['room'], now=None, ttl_s=300):
    return mint(KEYS['key'], KEYS['secret'], identity, room, role, now=now, ttl_s=ttl_s)


class InviteTests(unittest.TestCase):
    def setUp(self):
        self.meeting = SimpleNamespace(state=lambda: STATE, owns=lambda *_: True, keys=lambda: KEYS)

    def test_view_link_has_signed_subscription_only_grant_and_fragment(self):
        result = issue_invite(self.meeting, ORIGIN, 'meeting-owner')
        link = urlsplit(result['link'])
        self.assertFalse(link.query)
        bearer = parse_qs(link.fragment)['token'][0]
        claims = verify_token(bearer, KEYS, STATE)
        self.assertEqual(claims['attributes']['hermes.role'], 'view')
        self.assertTrue(claims['video']['canSubscribe'])
        self.assertFalse(claims['video']['canPublish'])
        self.assertFalse(claims['video']['canPublishData'])
        self.assertNotEqual(claims['sub'], STATE['owner'])
        self.assertNotIn('token', result)

    def test_same_display_name_gets_distinct_full_identities(self):
        a = issue_invite(self.meeting, ORIGIN, 'Guest', 'full')
        b = issue_invite(self.meeting, ORIGIN, 'Guest', 'full')
        self.assertNotEqual(a['identity'], b['identity'])
        claims = verify_token(parse_qs(urlsplit(a['link']).fragment)['token'][0], KEYS, STATE)
        self.assertEqual(claims['name'], 'Guest')
        self.assertTrue(claims['video']['canPublish'])

    def test_owner_invites_and_non_private_origins_refused(self):
        with self.assertRaises(ValueError):
            issue_invite(self.meeting, ORIGIN, role='owner')
        for origin in ('http://fixture.example.ts.net', 'https://example.com',
                       'https://fixture.example.ts.net/#anything'):
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                issue_invite(self.meeting, origin)

    def test_owner_signature_identity_room_and_expiry_checked(self):
        good = token('owner', now=100)
        self.assertEqual(verify_token(good, KEYS, STATE, now=101)['sub'], 'meeting-owner')
        for bad in (good[:-2] + 'aa', token('owner', identity='guest-mallory', now=100),
                    token('view', now=100), token('owner', room='other', now=100),
                    token('owner', now=1000), token('owner', now=0, ttl_s=25), token('bot', now=100)):
            with self.subTest(last=bad[-5:]), self.assertRaises(ValueError):
                verify_token(bad, KEYS, STATE, now=101)


@unittest.skipUnless(importlib.util.find_spec('aiohttp'), 'run HTTP tests with meetings/requirements.txt')
class GatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from aiohttp import WSMsgType, web
        from aiohttp.test_utils import TestClient, TestServer

        self.headers = {'Host': urlsplit(ORIGIN).netloc}
        self.signals = []

        async def sfu(request):
            self.signals.append((request.path, dict(request.query), request.headers.get('Authorization')))
            if request.path.endswith('/validate'):
                return web.Response(text='LiveKit')
            socket = web.WebSocketResponse()
            await socket.prepare(request)
            async for message in socket:
                if message.type == WSMsgType.BINARY:
                    await socket.send_bytes(message.data[::-1])
                elif message.type == WSMsgType.TEXT:
                    await socket.send_str(message.data.upper())
            return socket

        upstream = web.Application()
        upstream.router.add_get('/rtc/v1', sfu)
        upstream.router.add_get('/rtc/v1/validate', sfu)
        backend = TestServer(upstream)
        await backend.start_server()
        self.addAsyncCleanup(backend.close)
        self.notes_reads = []

        def notes(claims):
            self.notes_reads.append(claims['sub'])
            return {'state': 'test-only'}

        # Substitute only the SFU address and transport check; exercise real HTTP and WS routes.
        with patch(__package__ + '.web._upstream', return_value=str(backend.make_url('/')).rstrip('/')):
            self.app = create_app(state=STATE, keys=KEYS, origin=ORIGIN, notes=notes)
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    def headers_for(self, bearer):
        return {**self.headers, 'Authorization': f'Bearer {bearer}'}

    async def test_lan_and_insecure_requests_are_denied(self):
        response = await self.client.get('/', headers={**self.headers, 'X-Forwarded-For': STATE['ip'],
                                                       'X-Forwarded-Proto': 'https'})
        self.assertEqual(response.status, 403)
        for secure, remote, expected in ((True, STATE['ip'], True), (False, STATE['ip'], False),
                                         (True, '198.51.100.4', False), (True, '127.0.0.1', False)):
            self.assertIs(_tailnet_request(SimpleNamespace(secure=secure, remote=remote)), expected)

    async def test_host_origin_and_pinned_local_sdk(self):
        with patch(__package__ + '.web._tailnet_request', return_value=True):
            response = await self.client.get('/', headers={'Host': 'example.com'})
            self.assertEqual(response.status, 403)
            response = await self.client.get('/', headers={**self.headers, 'Origin': 'https://example.com'})
            self.assertEqual(response.status, 403)
            response = await self.client.get('/livekit-client-2.18.5.umd.js', headers=self.headers)
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers['Referrer-Policy'], 'no-referrer')
            self.assertEqual(hashlib.sha256(await response.read()).hexdigest(),
                             '4d3190de3ff59244a0aa11a8389f576bc49ab3908c81047ebd9113ce89fd20f2')

    async def test_websocket_and_validate_forward_only_verified_token(self):
        with patch(__package__ + '.web._tailnet_request', return_value=True):
            response = await self.client.get('/rtc/v1/validate?access_token=bad', headers=self.headers)
            self.assertEqual(response.status, 401)
            self.assertEqual(self.signals, [])
            bearer = token('view', identity='guest-view')
            query = {'access_token': bearer, 'join_request': 'a+/='}
            path = '/rtc/v1/validate'
            response = await self.client.get(path, params=query, headers=self.headers)
            self.assertEqual(response.status, 200)
            self.assertEqual(self.signals[0], (path, {'join_request': 'a+/='}, f'Bearer {bearer}'))
            async with self.client.ws_connect('/rtc/v1', params=query, headers=self.headers) as ws:
                await ws.send_bytes(b'abc')
                self.assertEqual((await ws.receive(timeout=2)).data, b'cba')
                await ws.send_str('abc')
                self.assertEqual((await ws.receive(timeout=2)).data, 'ABC')
            response = await self.client.get('/twirp/livekit.RoomService/ListRooms', headers=self.headers)
            self.assertEqual(response.status, 404)

    async def test_session_role_and_owner_notes_ignore_caller_role(self):
        with patch(__package__ + '.web._tailnet_request', return_value=True):
            headers = {**self.headers_for(token('view', identity='guest-view')), 'X-Hermes-Role': 'owner'}
            response = await self.client.get('/api/session?role=owner', headers=headers)
            self.assertEqual(await response.json(), {'identity': 'guest-view', 'role': 'view', 'room': STATE['room'],
                                                     'canPublish': False, 'notes': False})
            response = await self.client.get('/api/notes', headers=headers)
            self.assertEqual(response.status, 403)
            self.assertEqual(self.notes_reads, [])
            response = await self.client.get('/api/notes', headers=self.headers_for(token('owner')))
            self.assertEqual(await response.json(), {'state': 'test-only'})
            self.assertEqual(self.notes_reads, ['meeting-owner'])

    async def test_web_start_rejects_another_tailnet_ip_before_touching_cert(self):
        with patch(__package__ + '.web.tailnet_ip', return_value=OTHER_IP):
            with self.assertRaisesRegex(ValueError, 'does not match'):
                await start_web(self.app, cert_file='not-a-cert', key_file='not-a-key')


@unittest.skipUnless(importlib.util.find_spec('aiohttp'), 'run HTTP tests with meetings/requirements.txt')
class LoopbackTests(unittest.IsolatedAsyncioTestCase):
    ORIGIN = 'http://127.0.0.1:9555'

    async def asyncSetUp(self):
        from aiohttp.test_utils import TestClient, TestServer

        self.client = TestClient(TestServer(create_app(
            state=STATE, keys=KEYS, origin=self.ORIGIN, notes=lambda _: {'ok': 1}, loopback=True)))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.headers = {'Host': '127.0.0.1:9555'}

    async def test_serves_over_plain_http_from_loopback_with_csp_and_still_needs_tokens(self):
        response = await self.client.get('/', headers=self.headers)
        self.assertEqual(response.status, 200)
        self.assertIn('connect-src \'self\' ws://127.0.0.1:9555', response.headers['Content-Security-Policy'])
        self.assertEqual((await self.client.get('/api/session', headers=self.headers)).status, 401)
        owner = {**self.headers, 'Authorization': 'Bearer ' + token('owner')}
        self.assertEqual((await self.client.get('/api/notes', headers=owner)).status, 200)
        guest = {**self.headers, 'Authorization': 'Bearer ' + token('view', identity='guest-v')}
        self.assertEqual((await self.client.get('/api/notes', headers=guest)).status, 403)

    async def test_host_origin_and_remote_are_still_checked(self):
        for headers in ({'Host': 'localhost:9555'}, {'Host': 'example.com'},
                        {**self.headers, 'Origin': 'http://evil.example'}):
            self.assertEqual((await self.client.get('/', headers=headers)).status, 403, headers)
        with patch(__package__ + '.web._loopback_request', return_value=False):
            self.assertEqual((await self.client.get('/', headers=self.headers)).status, 403)

    def test_origin_and_mode_validation(self):
        from .web import _loopback_origin, _loopback_key, _bind_key
        for ok in ('http://127.0.0.1:9555', 'http://localhost:9555/'):
            _loopback_origin(ok)
        for bad in ('https://127.0.0.1:9555', 'http://127.0.0.1', 'http://0.0.0.0:9555',
                    f'http://{FIXTURE_IP}:9555', 'http://fixture.example.ts.net:9555',
                    'http://127.0.0.1:9555/x', 'http://127.0.0.1:9555/#a'):
            with self.subTest(bad), self.assertRaises(ValueError):
                _loopback_origin(bad)
        with self.assertRaises(ValueError):
            create_app(state=STATE, keys=KEYS, origin=ORIGIN, loopback=True)  # TLS origin is not loopback
        with self.assertRaises(ValueError):
            create_app(state=STATE, keys=KEYS, origin=self.ORIGIN)  # tailnet mode never accepts HTTP
        app = create_app(state=STATE, keys=KEYS, origin=self.ORIGIN, loopback=True)
        self.assertEqual(app[_bind_key()], ('127.0.0.1', 9555))
        self.assertTrue(app[_loopback_key()])

    async def test_tls_start_refuses_loopback_apps_and_loopback_start_refuses_tailnet_apps(self):
        from .web import start_loopback
        app = create_app(state=STATE, keys=KEYS, origin=self.ORIGIN, loopback=True)
        with patch(__package__ + '.web.tailnet_ip', return_value=STATE['ip']):
            with self.assertRaisesRegex(ValueError, 'loopback'):
                await start_web(app, cert_file='x', key_file='y')
        with self.assertRaises(ValueError):
            await start_loopback(create_app(state=STATE, keys=KEYS, origin=ORIGIN))


@unittest.skipUnless(importlib.util.find_spec('aiohttp'), 'run HTTP tests with meetings/requirements.txt')
class DepthAssetTests(unittest.IsolatedAsyncioTestCase):
    """The opt-in 3D view: same-origin code always, pinned models only after a verified fetch."""
    ORIGIN = 'http://127.0.0.1:9555'

    async def asyncSetUp(self):
        import tempfile
        from pathlib import Path
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.files = {'model.onnx': ('https://pinned.example/model.onnx', hashlib.sha256(b'weights').hexdigest(),
                                     'application/octet-stream'),
                      'runtime.wasm': ('https://pinned.example/runtime.wasm', hashlib.sha256(b'\0asm').hexdigest(),
                                       'application/wasm')}
        self.headers = {'Host': '127.0.0.1:9555'}

    async def client(self):
        from aiohttp.test_utils import TestClient, TestServer
        from . import depth_assets
        with patch.object(depth_assets, 'FILES', self.files), patch.object(depth_assets, 'VENDOR', self.dir):
            client = TestClient(TestServer(create_app(state=STATE, keys=KEYS, origin=self.ORIGIN, loopback=True)))
        await client.start_server()
        self.addAsyncCleanup(client.close)
        return client

    async def test_csp_allows_only_same_origin_wasm_and_workers_and_isolates_the_page(self):
        response = await (await self.client()).get('/', headers=self.headers)
        csp = response.headers['Content-Security-Policy']
        self.assertIn("script-src 'self' 'wasm-unsafe-eval';", csp)
        self.assertIn("worker-src 'self' blob:;", csp)
        self.assertNotIn('unsafe-inline', csp)
        self.assertNotIn("'unsafe-eval'", csp.replace("'wasm-unsafe-eval'", ''))
        self.assertEqual(response.headers['Cross-Origin-Opener-Policy'], 'same-origin')
        self.assertEqual(response.headers['Cross-Origin-Embedder-Policy'], 'require-corp')

    async def test_depth_code_is_served_but_no_models_or_manifest_until_fetched(self):
        client = await self.client()
        for name in ('depth.mjs', 'rgbd.mjs', 'view-math.mjs', 'sender.mjs', 'viewer.mjs', 'depth-worker.mjs'):
            response = await client.get('/depth/' + name, headers=self.headers)
            self.assertEqual((name, response.status, response.content_type), (name, 200, 'text/javascript'))
        self.assertEqual((await client.get('/depth/manifest.json', headers=self.headers)).status, 404)
        from . import depth_assets
        self.assertEqual((await client.get(f'/depth/vendor/{depth_assets.VERSION}/model.onnx', headers=self.headers)).status, 404)

    async def test_verified_models_are_served_immutable_at_their_pin_version_only(self):
        from . import depth_assets
        payload = {'https://pinned.example/model.onnx': b'weights', 'https://pinned.example/runtime.wasm': b'\0asm'}
        opener = lambda url, timeout: __import__('io').BytesIO(payload[url])
        self.assertEqual(set(depth_assets.fetch(self.dir, self.files, opener=opener)), set(self.files))
        client = await self.client()
        manifest = await (await client.get('/depth/manifest.json', headers=self.headers)).json()
        self.assertEqual(manifest, {'base': f'/depth/vendor/{depth_assets.VERSION}/'})
        response = await client.get(manifest['base'] + 'runtime.wasm', headers=self.headers)
        self.assertEqual((response.status, response.content_type, await response.read()), (200, 'application/wasm', b'\0asm'))
        self.assertEqual(response.headers['Cache-Control'], 'public, max-age=31536000, immutable')
        for path in ('/depth/vendor/000000000000/runtime.wasm', manifest['base'] + 'other.wasm',
                     manifest['base'] + '..%2Fdepth.mjs'):
            response = await client.get(path, headers=self.headers)
            self.assertEqual(response.status, 404, path)
            self.assertEqual(response.headers['Cache-Control'], 'no-store')
        (self.dir / 'model.onnx').write_bytes(b'tampered')
        client = await self.client()
        self.assertEqual((await client.get('/depth/manifest.json', headers=self.headers)).status, 404)

    async def test_fetch_keeps_nothing_that_does_not_match_its_pin(self):
        from . import depth_assets
        opener = lambda url, timeout: __import__('io').BytesIO(b'not the pinned bytes')
        with self.assertRaisesRegex(ValueError, 'pinned SHA-256'):
            depth_assets.fetch(self.dir, self.files, opener=opener)
        self.assertEqual(list(self.dir.iterdir()), [])


class OwnerEntryTests(unittest.TestCase):
    """The private owner entry is typed into a fresh browser, never delivered as a link."""
    LOOPBACK = {**STATE, 'mode': 'loopback', 'ip': '127.0.0.1', 'url': 'ws://127.0.0.1:7880', 'server_pid': 1}

    def owner_cli(self, state, *argv):
        from contextlib import redirect_stderr, redirect_stdout
        from io import StringIO
        from . import web as web_module
        meeting = SimpleNamespace(state=lambda: state, keys=lambda: KEYS)
        out, err = StringIO(), StringIO()
        with patch(__package__ + '.web.Meetings', return_value=meeting), redirect_stdout(out), redirect_stderr(err):
            web_module.main(['--state-dir', 'unused', *argv])
        return out.getvalue(), err.getvalue()

    def test_loopback_owner_entry_prints_origin_and_a_separate_owner_token_not_a_link(self):
        out, err = self.owner_cli(self.LOOPBACK, '--loopback', '--port', '9555', '--owner-token')
        origin, bearer = out.splitlines()
        self.assertEqual(origin, 'http://127.0.0.1:9555/')
        self.assertNotIn('#', out)
        self.assertNotIn('token=', out)
        claims = verify_token(bearer, KEYS, self.LOOPBACK)
        self.assertEqual(claims['attributes']['hermes.role'], 'owner')
        self.assertLessEqual(claims['exp'] - __import__('time').time(), 600)  # short-lived
        self.assertIn('paste', err.lower())

    def test_documented_owner_link_flag_is_the_same_private_entry(self):
        out, _ = self.owner_cli(self.LOOPBACK, '--loopback', '--port', '9555', '--owner-link')
        self.assertEqual(out.splitlines()[0], 'http://127.0.0.1:9555/')
        self.assertNotIn('#', out)

    def test_tailnet_owner_entry_uses_the_https_origin(self):
        with patch(__package__ + '.web.tailnet_ip', return_value=STATE['ip']):
            out, _ = self.owner_cli({**STATE, 'server_pid': 1}, '--hostname', 'fixture.example.ts.net', '--owner-token')
        self.assertEqual(out.splitlines()[0], 'https://fixture.example.ts.net:9443/')
        self.assertNotIn('#', out)


class CloudSecretTests(unittest.TestCase):
    def test_cloud_keys_only_from_adapter(self):
        from .web import _cloud_keys
        with patch.dict('os.environ', {'LIVEKIT_API_KEY': 'env-key', 'LIVEKIT_API_SECRET': 'env-secret'}):
            with self.assertRaisesRegex(ValueError, 'disabled'):
                _cloud_keys(None)
            self.assertEqual(_cloud_keys({'LIVEKIT_API_KEY': 'k', 'LIVEKIT_API_SECRET': 's'}.get),
                             {'key': 'k', 'secret': 's'})
            with self.assertRaises(ValueError):
                _cloud_keys({'LIVEKIT_API_KEY': 'k'}.get)

    def test_standalone_cli_never_issues_cloud_links_and_has_no_follow_up_command_flags(self):
        import json
        import tempfile
        from . import web as web_module
        from contextlib import redirect_stderr
        from io import StringIO
        with tempfile.TemporaryDirectory() as tmp:
            room = f'{tmp}/room.json'
            __import__('pathlib').Path(room).write_text(json.dumps({'mode': 'cloud', 'url': 'wss://x-project.livekit.cloud',
                                              'room': 'r', 'owner': 'o'}))
            base = ['--state-dir', tmp, '--cloud-room', room, '--hostname', 'guests.example.com',
                    '--issue-guest', 'view']
            with patch.dict('os.environ', {'LIVEKIT_API_KEY': 'k', 'LIVEKIT_API_SECRET': 's'}), \
                    redirect_stderr(StringIO()) as err, self.assertRaises(SystemExit):
                web_module.main(base)
            self.assertIn('LiveKit Cloud is disabled', err.getvalue())
            with redirect_stderr(StringIO()), self.assertRaises(SystemExit):
                web_module.main(['--state-dir', tmp, '--hostname', 'fixture.example.ts.net', '--kanban-board', 'x'])
            from contextlib import redirect_stdout
            out = StringIO()
            with redirect_stdout(out):
                web_module.main(base, cloud_secrets={'LIVEKIT_API_KEY': 'k', 'LIVEKIT_API_SECRET': 's'}.get)
            self.assertTrue(out.getvalue().startswith('https://guests.example.com/#token='))

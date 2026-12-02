"""Private owner gateway and separate public guest entrypoint for LiveKit Cloud."""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import re
import secrets
import signal
import ssl
import sys
import time
from collections.abc import AsyncIterator
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlencode, urlsplit

from . import depth_assets
from .server import Meetings, TAILNET, mint, tailnet_ip

ASSETS = Path(__file__).with_name('web_assets')
SDK = 'livekit-client-2.18.5.umd.js'
SDK_SHA256 = '4d3190de3ff59244a0aa11a8389f576bc49ab3908c81047ebd9113ce89fd20f2'
ROLES = ('owner', 'full', 'view', 'capture')


def _loopback_origin(value):
    """Plain-HTTP origin on this machine only (a browser secure context); never a network name."""
    parsed = urlsplit(value)
    try:
        port = parsed.port
    except ValueError:
        port = None
    if (parsed.scheme != 'http' or parsed.hostname not in ('127.0.0.1', 'localhost') or not port
            or parsed.netloc != f'{parsed.hostname}:{port}' or parsed.path not in ('', '/')
            or '?' in value or '#' in value):
        raise ValueError('expected http://127.0.0.1:PORT or http://localhost:PORT')
    return f'http://{parsed.netloc}'


def _origin(value):
    parsed = urlsplit(value)
    if (parsed.scheme != 'https' or not re.fullmatch(r'(?:[a-z0-9-]+\.){2,}ts\.net', parsed.hostname or '')
            or parsed.netloc != parsed.hostname + (f':{parsed.port}' if parsed.port is not None else '')
            or parsed.port == 0 or parsed.path not in ('', '/') or '?' in value or '#' in value):
        raise ValueError('expected HTTPS origin at a Tailscale DNS name')
    return 'https://' + parsed.netloc


def _upstream(state):
    ip = ipaddress.ip_address(state.get('ip', ''))
    port = state.get('port')
    mode = state.get('mode')
    good_bind = (mode == 'tailnet' and ip in TAILNET) or (mode == 'loopback' and str(ip) == '127.0.0.1')
    if (not good_bind or type(port) is not int
            or not 1 <= port <= 65535 or state.get('url') != f'ws://{ip}:{port}'
            or not state.get('room') or not state.get('owner')):
        raise ValueError('expected local LiveKit meeting state')
    return f'http://{ip}:{port}'


def _cloud_url(state):
    url = state.get('url', '')
    if (state.get('mode') != 'cloud' or not isinstance(url, str)
            or not re.fullmatch(r'wss://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.livekit\.cloud', url)
            or not all(isinstance(state.get(k), str) and state[k].strip() for k in ('room', 'owner'))):
        raise ValueError('expected a LiveKit Cloud project URL, room and owner identity')
    return url


def _guest_origin(value):
    label = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
    m = re.fullmatch(rf'https://((?:{label}\.)+[a-z]{{2,63}})/?', value)
    if not m or m[1].endswith(('.ts.net', '.local', '.localhost', '.internal')):
        raise ValueError('expected a public HTTPS guest origin on port 443')
    return f'https://{m[1]}'


def _decode(segment):
    if not re.fullmatch(r'[A-Za-z0-9_-]+', segment):
        raise ValueError('invalid JWT encoding')
    raw = base64.urlsafe_b64decode(segment + '=' * (-len(segment) % 4))
    if base64.urlsafe_b64encode(raw).rstrip(b'=').decode() != segment:
        raise ValueError('noncanonical JWT encoding')
    return raw


def verify_token(token, keys, state, *, now=None):
    """Return verified LiveKit claims for this room, or raise ValueError."""
    try:
        if not token or len(token) > 8192:
            raise ValueError
        header, payload, signature = token.split('.')
        expected = hmac.digest(keys['secret'].encode(), f'{header}.{payload}'.encode(), 'sha256')
        if not hmac.compare_digest(expected, _decode(signature)):
            raise ValueError
        if json.loads(_decode(header))['alg'] != 'HS256':
            raise ValueError
        claims = json.loads(_decode(payload))
        video = claims['video']
        role = claims['attributes']['hermes.role']
        identity = claims['sub']
        at = time.time() if now is None else now
        if (claims['iss'] != keys['key'] or not isinstance(identity, str) or not identity
                or type(claims['nbf']) is not int or type(claims['exp']) is not int
                or not claims['nbf'] <= at < claims['exp']
                or video['room'] != state['room'] or video['roomJoin'] is not True
                or role not in ROLES or (role == 'owner') != (identity == state['owner'])):
            raise ValueError
    except (KeyError, TypeError, ValueError, AttributeError, RecursionError) as exc:
        raise ValueError('invalid or expired meeting token') from exc
    return claims


def issue_invite(meeting, origin, name='', role='view', ttl_minutes=120, capture_of=''):
    """Trusted local controller only. Issue a distinct guest identity; never mint an owner link."""
    state = meeting.state()
    origin = _loopback_origin(origin) if state.get("mode") == "loopback" else _origin(origin)
    if not state or not meeting.owns(state, 'server_pid'):
        raise ValueError('no meeting owned by this controller')
    _upstream(state)
    return _invite(state, meeting.keys(), origin, name, role, ttl_minutes, capture_of)


def issue_cloud_invite(state, keys, origin, name='', role='full', ttl_minutes=30):
    _cloud_url(state)
    return _invite(state, keys, _guest_origin(origin), name, role, ttl_minutes)


def _invite(state, keys, origin, name, role, ttl_minutes, capture_of=''):
    if role not in ('view', 'full', 'capture'):
        raise ValueError('only view/full/capture guest links can be issued')
    if role == 'capture':  # an extra camera for one person, by default the owner's own phone
        capture_of = capture_of or state['owner']
        if not re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', capture_of):
            raise ValueError('capture_of must be a participant identity')
    if type(ttl_minutes) is not int or not 1 <= ttl_minutes <= 360:
        raise ValueError('ttl_minutes must be an integer from 1 to 360')
    if not isinstance(name, str) or len(name) > 80 or any(ord(char) < 32 for char in name):
        raise ValueError('invalid guest name')
    identity = f'{capture_of}#cam-{secrets.token_hex(4)}' if role == 'capture' else 'guest-' + secrets.token_hex(12)
    if identity == state['owner']:
        raise ValueError('reserved owner identity')
    token = mint(keys['key'], keys['secret'], identity, state['room'], role,
                 name=name.strip() or {'view': 'Viewer', 'capture': 'Camera'}.get(role, 'Guest'), ttl_s=ttl_minutes * 60,
                 capture_of=capture_of if role == 'capture' else '')
    return {'ok': True, 'identity': identity, 'role': role, 'room': state['room'],
            'link': origin + '/#' + urlencode({'token': token}), 'expires_minutes': ttl_minutes}


def _loopback_request(request):
    if request.secure or not request.remote:
        return False
    try:
        return ipaddress.ip_address(request.remote).is_loopback
    except ValueError:
        return False


def _tailnet_request(request):
    if not request.secure or not request.remote:
        return False
    try:
        return ipaddress.ip_address(request.remote) in TAILNET
    except ValueError:
        return False


@lru_cache(maxsize=1)
def _bind_key():
    from aiohttp import web

    return web.AppKey('meetings.web.bind', tuple)


@lru_cache(maxsize=1)
def _loopback_key():
    from aiohttp import web

    return web.AppKey('meetings.web.loopback', bool)


def create_app(*, state, keys, origin, notes: Callable[[dict], Any] | None = None, notes_store=None,
               current_meeting=None, destinations=None, public_guest=False, loopback=False):
    """Build one dedicated aiohttp app. Optional notes(claims) returns owner-only JSON."""
    import aiohttp
    from aiohttp import web
    from yarl import URL

    from .notes.approvals import ApprovalConflict, Journal

    state, keys = dict(state), dict(keys)
    if public_guest and any(x is not None for x in (notes, notes_store, current_meeting, destinations)):
        raise ValueError('owner resources cannot be configured on the guest service')
    journal = Journal(notes_store) if notes_store and current_meeting and destinations else None
    if loopback and public_guest:
        raise ValueError('loopback HTTP is owner-only; it cannot serve the public guest origin')
    origin = (_guest_origin(origin) if public_guest else
              _loopback_origin(origin) if loopback else _origin(origin))
    host = urlsplit(origin).netloc
    cloud = _cloud_url(state) if public_guest or state.get('mode') == 'cloud' else None
    upstream = None if cloud else _upstream(state)
    # Cloud SDK discovery/failover can use regional endpoints under the Cloud domain.
    connect = ('https://*.livekit.cloud wss://*.livekit.cloud' if cloud
               else origin.replace('https:', 'wss:', 1).replace('http:', 'ws:', 1))
    sdk = (ASSETS / SDK).read_bytes()
    if hashlib.sha256(sdk).hexdigest() != SDK_SHA256:
        raise ValueError('LiveKit SDK integrity mismatch')
    index = (ASSETS / 'index.html').read_bytes()
    if public_guest:
        index = index.replace(b'TAILNET ONLY', b'GUEST INVITE', 1)
    elif loopback:
        index = index.replace(b'TAILNET ONLY', b'LOOPBACK ONLY', 1)
    static = {
        '/': ('text/html', index),
        '/meeting.mjs': ('text/javascript', (ASSETS / 'meeting.mjs').read_bytes()),
        '/meeting.css': ('text/css', (ASSETS / 'meeting.css').read_bytes()),
        '/' + SDK: ('text/javascript', sdk),
        **depth_assets.code(),
    }
    # The opt-in 3D view needs its pinned models; without a verified fetch the page never offers it.
    vendor = depth_assets.verified()
    if vendor:
        static['/depth/manifest.json'] = ('application/json', json.dumps(
            {'base': f'/depth/vendor/{depth_assets.VERSION}/'}).encode())
    headers = {
        # wasm-unsafe-eval and workers run the vendored same-origin depth/face models; no remote script runs.
        'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; "
        f"connect-src 'self' {connect}; media-src 'self' blob:; worker-src 'self' blob:; "
        "base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        # Cross-origin isolation enables multi-threaded WASM inference when WebGPU is unavailable.
        'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store', 'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self)',
    }

    @web.middleware
    async def boundary(request, handler):
        local = _loopback_request(request) if loopback else _tailnet_request(request)
        if ((not public_guest and not local) or request.headers.get('Host') != host
                or request.headers.get('Origin', origin) != origin):
            raise web.HTTPForbidden()
        return await handler(request)

    app = web.Application(middlewares=[boundary], client_max_size=4096)

    async def response_headers(request, response):
        response.headers.update(headers)
        if request.path.startswith('/depth/vendor/') and response.status == 200:
            response.headers['Cache-Control'] = 'public, max-age=31536000, immutable'  # URL carries the pin version

    app.on_response_prepare.append(response_headers)

    client = web.AppKey('client', aiohttp.ClientSession)
    trace = aiohttp.TraceConfig()

    async def no_redirect(_session, _context, _params):
        # The LiveKit websocket handshake must never follow an upstream redirect.
        raise aiohttp.ClientConnectionError('unexpected upstream redirect')

    trace.on_request_redirect.append(no_redirect)

    async def resources_context(app: web.Application) -> AsyncIterator[None]:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8),
                                         cookie_jar=aiohttp.DummyCookieJar(), trace_configs=[trace]) as session:
            app[client] = session
            yield

    if upstream is not None:
        app.cleanup_ctx.append(resources_context)

    async def approval_worker(_app):
        assert journal is not None and current_meeting is not None
        stop = asyncio.Event()

        async def run():
            while not stop.is_set():
                try:
                    mid = await asyncio.to_thread(current_meeting)
                    if mid:
                        await asyncio.to_thread(journal.execute, mid, destinations)
                except (OSError, ValueError, KeyError):
                    pass
                try:
                    await asyncio.wait_for(stop.wait(), timeout=0.5)
                except asyncio.TimeoutError:
                    pass

        task = asyncio.create_task(run())
        try:
            yield
        finally:
            stop.set()
            await task

    if journal is not None:
        app.cleanup_ctx.append(approval_worker)

    async def asset(request):
        content_type, body = static[request.path]
        return web.Response(body=body, content_type=content_type)

    async def vendor_file(request):
        if not vendor or request.match_info['version'] != depth_assets.VERSION or request.match_info['name'] not in vendor:
            raise web.HTTPNotFound()
        path, content_type = vendor[request.match_info['name']]
        return web.FileResponse(path, headers={'Content-Type': content_type})

    def authorize(request, *, signal_token=False):
        auth = request.headers.get('Authorization', '')
        token = auth[7:] if auth.startswith('Bearer ') else ''
        if signal_token:
            params = request.query.getall('access_token', [])
            if params:
                if token or len(params) != 1:
                    raise web.HTTPUnauthorized()
                token = params[0]
        try:
            return verify_token(token, keys, state), token
        except ValueError:
            raise web.HTTPUnauthorized() from None

    async def session_info(request):
        claims, _ = authorize(request)
        role = claims['attributes']['hermes.role']
        if public_guest and role == 'owner':
            raise web.HTTPForbidden()
        result = {'room': state['room'], 'identity': claims['sub'], 'role': role,
                                  'canPublish': role != 'view' and claims['video'].get('canPublish') is True,
                                  'notes': notes is not None and role == 'owner'}
        if journal is not None and role == 'owner':
            result['approvals'] = True
        if cloud:
            result['livekitUrl'] = cloud
        return web.json_response(result)

    async def approvals(request):
        assert journal is not None and current_meeting is not None
        claims, _ = authorize(request)
        if claims['attributes']['hermes.role'] != 'owner':
            raise web.HTTPForbidden()
        mid = await asyncio.to_thread(current_meeting)
        if not mid:
            if request.method == 'GET':
                return web.json_response({'request': None})
            raise web.HTTPConflict()
        try:
            if request.method == 'GET':
                result = await asyncio.to_thread(journal.latest, mid)
            else:
                if request.content_type != 'application/json':
                    raise web.HTTPUnsupportedMediaType()
                data = await request.json()
                if request.path.endswith('/approve'):
                    if (not isinstance(data, dict) or set(data) != {'id', 'hash'}
                            or not all(isinstance(value, str) for value in data.values())):
                        raise ValueError('Invalid approval.')
                    result = await asyncio.to_thread(journal.approve, mid, data['id'], data['hash'], via='tap')
                    result['status'] = 'processing'
                else:
                    result = await asyncio.to_thread(journal.propose, mid, claims['sub'], data, destinations)
        except (ApprovalConflict, KeyError):
            raise web.HTTPConflict() from None
        except (ValueError, RecursionError):
            raise web.HTTPBadRequest() from None
        return web.json_response({'request': result})

    async def get_notes(request):
        if notes is None:
            raise web.HTTPNotFound()
        claims, _ = authorize(request)
        if claims['attributes']['hermes.role'] != 'owner':
            raise web.HTTPForbidden()
        return web.json_response(await asyncio.to_thread(notes, claims))

    async def archive(request):
        from .notes.web import meeting_response
        claims, _ = authorize(request)
        if claims['attributes']['hermes.role'] != 'owner':
            raise web.HTTPForbidden()
        status, headers, body = await asyncio.to_thread(
            meeting_response, notes_store, request.match_info['meeting_id'], authorize=lambda: True,
            format='json' if request.path.endswith('/record.json') else 'html')
        return web.Response(status=status, headers=dict(headers), body=body)

    async def pipe(source, target):
        async for message in source:
            if message.type == aiohttp.WSMsgType.BINARY:
                await target.send_bytes(message.data)
            elif message.type == aiohttp.WSMsgType.TEXT:
                await target.send_str(message.data)
            else:
                break

    async def signal_route(request):
        assert upstream is not None
        _, token = authorize(request, signal_token=True)
        query = [(key, val) for key, val in request.query.items() if key != 'access_token']
        url = URL(upstream + request.path).with_query(query)
        auth = {'Authorization': 'Bearer ' + token}
        session = request.app[client]
        if request.path.endswith('/validate'):
            try:
                async with session.get(url, headers=auth, allow_redirects=False) as result:
                    return web.Response(status=result.status if 400 <= result.status < 500 else
                                        (200 if result.status == 200 else 502))
            except (aiohttp.ClientError, asyncio.TimeoutError):
                raise web.HTTPBadGateway() from None
        browser = web.WebSocketResponse(autoclose=True, heartbeat=30, max_msg_size=2 * 1024 * 1024)
        if not browser.can_prepare(request).ok:
            raise web.HTTPBadRequest()
        try:
            sfu = await session.ws_connect(url, headers=auth, heartbeat=30, max_msg_size=2 * 1024 * 1024)
        except aiohttp.WSServerHandshakeError as exc:
            if exc.status in (400, 401, 403, 404, 429):
                return web.Response(status=exc.status)
            raise web.HTTPBadGateway() from None
        except (aiohttp.ClientError, asyncio.TimeoutError):
            raise web.HTTPBadGateway() from None
        try:
            await browser.prepare(request)
            tasks = [asyncio.create_task(pipe(browser, sfu)), asyncio.create_task(pipe(sfu, browser))]
            try:
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            await asyncio.gather(sfu.close(), browser.close(), return_exceptions=True)
        return browser

    for path in static:
        app.router.add_get(path, asset)
    app.router.add_get('/depth/vendor/{version}/{name}', vendor_file)
    app.router.add_get('/api/session', session_info, allow_head=False)
    if journal is not None:
        app.router.add_get('/api/approvals', approvals, allow_head=False)
        app.router.add_post('/api/approvals', approvals)
        app.router.add_post('/api/approvals/approve', approvals)
    if notes is not None:
        app.router.add_get('/api/notes', get_notes, allow_head=False)
    if notes_store is not None:
        from .notes.web import OWNER_ROUTE
        app.router.add_get(OWNER_ROUTE + '{meeting_id}', archive, allow_head=False)
        app.router.add_get(OWNER_ROUTE + '{meeting_id}/record.json', archive, allow_head=False)
    if upstream is not None:
        for path in ('/rtc', '/rtc/validate', '/rtc/v1', '/rtc/v1/validate'):
            app.router.add_get(path, signal_route, allow_head=False)
    if not public_guest:
        # Loopback binds 127.0.0.1 over plain HTTP; the tailnet path keeps its IP and TLS checks.
        app[_bind_key()] = ('127.0.0.1' if loopback else state['ip'], urlsplit(origin).port or 443)
        app[_loopback_key()] = loopback
    return app


async def start_web(app, *, cert_file, key_file):
    """Start only on this host's Tailscale IPv4; return an AppRunner for cleanup()."""
    from aiohttp import web

    ip, port = app[_bind_key()]
    if app[_loopback_key()]:
        raise ValueError('loopback apps start with start_loopback')
    if ip != tailnet_ip():
        raise ValueError('meeting state does not match this host’s Tailscale address')
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(cert_file, key_file)

    runner = web.AppRunner(app, access_log=None, shutdown_timeout=5)
    try:
        await runner.setup()
        await web.TCPSite(runner, ip, port, ssl_context=tls).start()
    except BaseException:
        await runner.cleanup()
        raise
    return runner


async def start_loopback(app):
    """Serve an owner app over plain HTTP on 127.0.0.1 only. Tokens are still required."""
    from aiohttp import web

    ip, port = app[_bind_key()]
    if ip != '127.0.0.1' or not app[_loopback_key()]:
        raise ValueError('app was not created in loopback mode')
    runner = web.AppRunner(app, access_log=None, shutdown_timeout=5)
    try:
        await runner.setup()
        await web.TCPSite(runner, ip, port).start()
    except BaseException:
        await runner.cleanup()
        raise
    return runner


def hermes_cloud_secrets():
    """Cloud secret adapter for use only inside Hermes (agent.secret_scope.get_secret).

    Returns None when Hermes is not importable, which disables Cloud in a standalone run."""
    try:
        from agent.secret_scope import get_secret
    except ImportError:
        return None
    return get_secret


def _cloud_keys(cloud_secrets):
    """LiveKit Cloud service credentials come only from an explicit in-memory adapter,
    never from files or the bare process environment."""
    if cloud_secrets is None:
        raise ValueError('LiveKit Cloud is disabled: no in-memory secret adapter was provided '
                         '(standalone runs support local tailnet/loopback rooms only)')
    key, secret = cloud_secrets('LIVEKIT_API_KEY'), cloud_secrets('LIVEKIT_API_SECRET')
    if not all(isinstance(x, str) and x for x in (key, secret)):
        raise ValueError('LiveKit Cloud API key and secret are not available from the adapter')
    return {'key': key, 'secret': secret}


async def _run(args, cloud_secrets=None):
    meeting = Meetings(args.state_dir)
    if args.cloud_room:
        state = json.loads(Path(args.cloud_room).read_text())
        _cloud_url(state)
    else:
        state = meeting.state()
        _upstream(state)
    if args.public_guest and (not args.cloud_room or args.notes_dir or args.cert_file or args.key_file
                              or args.export_dir or args.loopback):
        raise ValueError('public guest service requires Cloud and cannot configure owner resources')
    # Local room keys are this machine's own (never generated here); Cloud keys are adapter-only.
    if not args.cloud_room and (state['mode'] == 'loopback') != args.loopback:
        raise ValueError('Browser origin must match the room mode.')
    keys = _cloud_keys(cloud_secrets) if args.cloud_room else meeting.keys()
    origin = f'http://127.0.0.1:{args.port}' if args.loopback else f'https://{args.hostname}'
    if args.public_guest:
        from aiohttp import web
        app = create_app(state=state, keys=keys, origin=origin, public_guest=True)
        runner = web.AppRunner(app, access_log=None, shutdown_timeout=5)
    else:
        if args.loopback:
            if args.cert_file or args.key_file or args.hostname:
                raise ValueError('loopback HTTP takes no hostname or TLS certificate')
            if args.cloud_room:
                state = {**state, 'ip': '127.0.0.1', 'started': time.time()}
        else:
            ip = tailnet_ip()
            if args.cloud_room:
                state = {**state, 'ip': ip, 'started': time.time()}
            if state['ip'] != ip or not args.cert_file or not args.key_file or not args.hostname:
                raise ValueError('owner gateway requires this machine’s tailnet and TLS certificate')
            if args.port != 443:
                origin += f':{args.port}'
        runner = None
    from .notes.store import NotesStore
    store = NotesStore(args.notes_dir) if args.notes_dir else None
    destinations = None
    if args.export_dir:
        if not store:
            raise ValueError('--export-dir requires --notes-dir')
        from .notes.destinations import Destinations
        destinations = Destinations(export_dir=Path(args.export_dir).absolute())

    def current_meeting():
        try:
            status_file = meeting.dir / 'bot-status.json'
            stamp = status_file.stat().st_mtime
            status = json.loads(status_file.read_text())
            if args.cloud_room and (status.get('room') != state['room'] or status['t'] - status['uptime_s'] < state['started'] - 1):
                return None
            if stamp >= state['started'] and 0 <= time.time() - status['t'] <= 5 and status['owner'] == state['owner']:
                return status['meeting_id']
        except (OSError, ValueError, KeyError, TypeError):
            pass
        return None

    def current_notes(_claims):
        assert store is not None
        try:
            if args.cloud_room:
                mid = current_meeting()
                return store.record(mid) if mid else {'transcript': [], 'notes': [], 'action_items': []}
            status = json.loads((meeting.dir / 'bot-status.json').read_text())
            return store.record(status['meeting_id'])
        except (OSError, ValueError, KeyError):
            return {'transcript': [], 'notes': [], 'action_items': []}

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    if runner is None:
        app = create_app(state=state, keys=keys, origin=origin, notes=current_notes if store else None,
                         notes_store=store, current_meeting=current_meeting, destinations=destinations,
                         loopback=args.loopback)
        runner = (await start_loopback(app) if args.loopback
                  else await start_web(app, cert_file=args.cert_file, key_file=args.key_file))
    try:
        if args.public_guest:
            from aiohttp import web
            await runner.setup()
            await web.TCPSite(runner, '127.0.0.1', args.port).start()
        print(f'Meeting browser listening at {origin}', flush=True)
        await stop.wait()
    finally:
        await runner.cleanup()


def main(argv=None, *, cloud_secrets=None):
    """Standalone entry. ``cloud_secrets(name)`` is an in-memory adapter; without one, Cloud is off."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--state-dir', required=True)
    parser.add_argument('--hostname', help='Tailscale DNS name (omit with --loopback)')
    parser.add_argument('--loopback', action='store_true',
                        help='Owner gateway over plain HTTP on 127.0.0.1:PORT; tokens still required')
    parser.add_argument('--port', type=int, default=9443)
    parser.add_argument('--cert-file')
    parser.add_argument('--key-file')
    parser.add_argument('--cloud-room', help='Trusted JSON with mode=cloud, url, room and owner')
    parser.add_argument('--public-guest', action='store_true', help='Serve guests on loopback behind an HTTPS proxy')
    parser.add_argument('--owner-token', '--owner-link', dest='owner_token', action='store_true',
                        help='Print a local room’s browser address and a short-lived owner token to paste there')
    parser.add_argument('--issue-guest', choices=('full', 'view'), help='Print a private Cloud invite; do not start a server')
    parser.add_argument('--guest-name', default='')
    parser.add_argument('--ttl-minutes', type=int, default=30)
    parser.add_argument('--notes-dir')
    parser.add_argument('--export-dir', help='Absolute directory for approved local exports (.json cards, .ics event)')
    args = parser.parse_args(argv)
    if not args.loopback and not args.hostname:
        parser.error('--hostname is required unless --loopback')
    if args.owner_token:
        if args.cloud_room or args.public_guest or args.issue_guest:
            parser.error('--owner-token is only for local rooms')
        meeting = Meetings(args.state_dir)
        state = meeting.state()
        try:
            _upstream(state)
            if not state.get('server_pid') or (state['mode'] == 'loopback') != args.loopback:
                raise ValueError('Room is not running in the requested mode.')
            origin = (_loopback_origin(f'http://127.0.0.1:{args.port}') if args.loopback
                      else _origin(f'https://{args.hostname}:{args.port}'))
            keys = meeting.keys()
            token = mint(keys['key'], keys['secret'], state['owner'], state['room'], 'owner', ttl_s=600)
        except (OSError, ValueError) as exc:
            parser.error(str(exc))
        # Owner credentials never travel in a link: the page only accepts them typed into the token field.
        print('Open the address in a fresh browser window and paste the owner token (expires in 10 minutes). '
              'Do not share either line.', file=sys.stderr)
        print(origin + '/')
        print(token)
    elif args.issue_guest:
        if not args.cloud_room or args.public_guest:
            parser.error('--issue-guest requires --cloud-room and no server mode')
        state = json.loads(Path(args.cloud_room).read_text())
        try:
            keys = _cloud_keys(cloud_secrets)
        except ValueError as exc:
            parser.error(str(exc))
        print(issue_cloud_invite(state, keys, f'https://{args.hostname}', args.guest_name,
                                 args.issue_guest, args.ttl_minutes)['link'])
    else:
        asyncio.run(_run(args, cloud_secrets))


if __name__ == '__main__':
    main()

"""Browser qualification of one installed Hermes Meetings revision (same checks for old pin and candidate).

Usage: see README. Run only in a disposable, credential-free Hermes profile.
Adapted from the original browser qualification by Matt (Hermes Agent).
Exit 0 = every check passed, 2 = qualification failed (with the failing checks listed).
"""
import base64
from contextlib import ExitStack
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen

from websockets.sync.client import connect

home = Path(os.environ['HERMES_HOME']).resolve()
rev, out_dir = sys.argv[1], Path(sys.argv[2]).resolve()
assert (home / '.meetings-browser-qa').is_file(), 'use a marked disposable profile'
assert not (home / 'auth.json').exists() and not (home / '.env').exists()
out_dir.mkdir(parents=True, exist_ok=True)
installed = home / 'plugins/hermes-meetings'
head = subprocess.check_output(['git', '-C', installed, 'rev-parse', 'HEAD'], text=True).strip()
assert head == rev, 'installed HEAD does not match the requested revision'
assert not subprocess.check_output(['git', '-C', installed, 'status', '--porcelain'], text=True).strip()
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(os.environ['HERMES_QA_SOURCE']).resolve()))
from hermes_cli import plugins  # noqa: E402
from hermes_yaml import safe_dump, safe_load  # noqa: E402
from model_tools import handle_function_call  # noqa: E402
from plugins.plugin_storage import plugin_data_dir  # noqa: E402
from tools.registry import registry  # noqa: E402

CHROME = str(Path(os.environ['MEETINGS_QA_CHROME']).resolve(strict=True))
MEDIA_PYTHON = os.environ['MEETINGS_QA_MEDIA_PYTHON']
checks = {}


def out(message):
    print(message, flush=True)


def check(name, ok, detail=''):
    checks[name] = bool(ok)
    out(f"[{'PASS' if ok else 'FAIL'}] {name}{': ' + detail if detail else ''}")
    return bool(ok)


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def http(url, bearer=None):
    request = Request(url, headers={'Authorization': 'Bearer ' + bearer} if bearer else {})
    try:
        with urlopen(request, timeout=3) as response:
            return response.status, response.read()
    except HTTPError as exc:
        return exc.code, exc.read()


def wait_for(get, tries=150, step=.1):
    for _ in range(tries):
        try:
            value = get()
            if value:
                return value
        except OSError:
            pass
        time.sleep(step)
    return None


def stop(child):
    if getattr(child, 'reported', False):
        return
    child.reported = True
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=5)
    out(f'process {child.args[0].rsplit("/", 1)[-1]} pid {child.pid} exited {child.returncode}')


def no_holders(*specs):
    result = subprocess.run(['lsof', '-nP', *specs], capture_output=True, text=True, timeout=10)
    return result.returncode == 1 and not result.stdout and not result.stderr


def tool(name, args):
    result = json.loads(handle_function_call('meetings_' + name, args))
    assert result.get('ok'), f'{name} did not succeed'
    return result


def roles():
    return sorted(p['role'] for p in tool('status', {}).get('participants', []))


class Browser:
    """One fresh Chromium process with its own empty profile = one fresh browser session."""

    def __init__(self, stack, label):
        self.profile = Path(tempfile.mkdtemp(prefix=f'chrome-{label}-', dir=home))
        log = stack.enter_context((out_dir / f'chrome-{label}.log').open('wb'))
        self.proc = subprocess.Popen([CHROME, '--headless', '--disable-gpu', '--disable-background-networking',
                                      '--no-first-run', '--no-proxy-server', '--disable-component-update',
                                      '--disable-breakpad', '--no-default-browser-check', '--remote-debugging-port=0',
                                      f'--user-data-dir={self.profile}', 'about:blank'],
                                     stdout=subprocess.DEVNULL, stderr=log)
        stack.callback(stop, self.proc)
        self.debug = wait_for(lambda: (self.profile / 'DevToolsActivePort').read_text().splitlines()[0])
        targets = json.loads(http(f'http://127.0.0.1:{self.debug}/json/list')[1])
        self.ws = stack.enter_context(connect(next(t['webSocketDebuggerUrl'] for t in targets if t['type'] == 'page'),
                                              max_size=32_000_000))
        self.seq = 0
        self.cdp('Page.enable')
        self.cdp('Runtime.enable')

    def cdp(self, method, **params):
        self.seq += 1
        self.ws.send(json.dumps(dict(id=self.seq, method=method, params=params)))
        while True:
            res = json.loads(self.ws.recv(timeout=30))
            if res.get('id') == self.seq:
                assert 'error' not in res, f'{method} failed'
                return res['result']

    def js(self, expression):
        response = self.cdp('Runtime.evaluate', expression=expression, returnByValue=True, awaitPromise=True)
        assert 'exceptionDetails' not in response, expression[:80]
        return response['result'].get('value')

    def open(self, url, width, height):
        self.cdp('Emulation.setDeviceMetricsOverride', width=width, height=height, deviceScaleFactor=1, mobile=width < 500)
        self.cdp('Page.navigate', url='about:blank')
        assert wait_for(lambda: self.js("location.href === 'about:blank'"))
        assert not self.cdp('Page.navigate', url=url).get('errorText')
        return wait_for(lambda: self.js("""document.readyState === 'complete' && !location.hash
            && document.querySelector('#status') && (document.querySelector('#join').disabled === false
               || document.querySelector('#status').textContent.includes('HTTPS'))"""))

    def view(self):
        return self.js("""(() => ({status: document.querySelector('#status').textContent,
            joinDisabled: document.querySelector('#join').disabled, scheme: location.protocol,
            secureContext: isSecureContext, joined: document.querySelector('#entry').hidden,
            notesButton: !document.querySelector('#notes').hidden,
            notesPanel: !document.querySelector('#notes-panel').hidden,
            tokenField: !document.querySelector('#token-label').hidden,
            eyebrow: document.querySelector('.eyebrow').textContent,
            width: innerWidth, scrollWidth: document.documentElement.scrollWidth}))()""")

    def join(self, typed_token=None):
        """Join if the page allows it; returns the final view after joining or failing."""
        if self.view()['joinDisabled']:
            return self.view()
        if typed_token:
            self.click('#token')
            self.cdp('Input.insertText', text=typed_token)
        self.click('#join')
        wait_for(lambda: self.js("""document.querySelector('#entry').hidden ||
            (!document.querySelector('#join').disabled && document.querySelector('#status').textContent !== 'Joining…')"""),
                 tries=200)
        return self.view()

    def click(self, selector):
        x, y = self.js(f"""(() => {{
            const el = document.querySelector({json.dumps(selector)});
            el.scrollIntoView({{block: 'nearest'}});
            const {{x, y, width, height}} = el.getBoundingClientRect();
            const cx = x + width/2, cy = y + height/2;
            if (!el.contains(document.elementFromPoint(cx, cy))) throw Error('control not hit-testable');
            return [cx, cy];
        }})()""")
        self.cdp('Input.dispatchMouseEvent', type='mousePressed', x=x, y=y, button='left', clickCount=1)
        self.cdp('Input.dispatchMouseEvent', type='mouseReleased', x=x, y=y, button='left', clickCount=1)

    def close(self):
        """Graceful browser exit (pagehide leaves the room), then confirm the process ended."""
        if self.proc.poll() is None:
            try:
                if self.js("!document.querySelector('#controls').hidden"):
                    self.click('#leave')
                    wait_for(lambda: self.js("!document.querySelector('#entry').hidden"))
            except Exception:
                pass
            try:
                self.seq += 1
                self.ws.send(json.dumps(dict(id=self.seq, method='Browser.close', params={})))
                self.proc.wait(timeout=10)
            except Exception:
                pass
        stop(self.proc)

    def clean(self):
        return not self.js("Boolean(document.querySelector('#token').value || location.hash || location.search)")

    def shot(self, name):
        assert self.clean(), 'refusing to capture a browser with a credential still in its URL or field'
        data = self.cdp('Page.captureScreenshot', format='png', captureBeyondViewport=False)['data']
        (out_dir / name).write_bytes(base64.b64decode(data))
        out(f'screenshot {name}')


assert shutil.which('livekit-server'), 'livekit-server must be on PATH'
assert no_holders('-iTCP:7880', '-iTCP:7882', '-iUDP:7882'), 'fixed LiveKit ports already held on this box'
port = free_port()
origin = f'http://127.0.0.1:{port}'
config_path = home / 'config.yaml'
config = safe_load(config_path.read_bytes())
entry = config.setdefault('plugins', {}).setdefault('entries', {}).setdefault('hermes-meetings', {})
entry['settings'] = {'owner_only': True, 'meetings_web_origin': origin}
config_path.write_text(safe_dump(config, sort_keys=False))
config_before = config_path.read_bytes()

plugins.get_plugin_manager().discover_and_load()
names = ['start', 'invite', 'status', 'leave', 'notes', 'recall']
check('six tools registered', all(registry.get_entry('meetings_' + name) for name in names))
out('registered tools: ' + ', '.join('meetings_' + name for name in names))
state = plugin_data_dir('hermes-meetings')
store_cls = next(m.NotesStore for n, m in tuple(sys.modules.items())
                 if n.startswith('hermes_plugins.') and n.endswith('.notes.store'))
store = store_cls(state / 'notes')
mid = store.create()
note = 'Decision: synthetic notes access fixture.'
store.append(mid, speaker='synthetic', text=note, start_ms=0, end_ms=500)
pkg = home / 'media-path'
pkg.mkdir(exist_ok=True)
(pkg / 'hermes_meetings').symlink_to(installed, target_is_directory=True)
media_env = dict(os.environ, PYTHONPATH=str(pkg), PYTHONDONTWRITEBYTECODE='1')
web = [MEDIA_PYTHON, '-B', '-m', 'hermes_meetings.web', '--loopback', '--port', str(port),
       '--state-dir', str(state), '--notes-dir', str(state / 'notes')]
started = tool('start', {'mode': 'loopback', 'bot': False, 'room': 'Browser QA'})
try:
    meeting = tool('notes', {'meeting_id': mid})['meeting']
    matches = tool('recall', {'query': 'synthetic notes access fixture'})['meetings']
    check('notes and recall return matching metadata only', matches == [meeting]
          and meeting['id'] == mid and note not in json.dumps([meeting, matches]))
    status = tool('status', {})
    check('livekit loopback listeners', sorted(status['listeners']) == ['TCP 127.0.0.1:7880 (LISTEN)', 'UDP 127.0.0.1:7882']
          and started['bot_pid'] is None, str(sorted(status['listeners'])))
    (state / 'bot-status.json').write_text(json.dumps({'meeting_id': mid}))
    guest_link = tool('invite', {'role': 'view', 'ttl_minutes': 5, 'name': 'Synthetic guest'})['link']
    guest = parse_qs(urlsplit(guest_link).fragment)['token'][0]
    # Documented private owner entry, exactly as the README of this revision describes it.
    owner_out = subprocess.run([*web, '--owner-link'], env=media_env, text=True, capture_output=True, check=True,
                               timeout=15)
    lines = owner_out.stdout.strip().splitlines()
    if len(lines) == 1 and '#token=' in lines[0]:
        owner_entry, owner = lines[0], parse_qs(urlsplit(lines[0]).fragment)['token'][0]
        owner_typed = None  # this revision documents opening the link itself
        out('owner entry: CLI printed a fragment link (documented: open the link)')
    else:
        owner_entry, owner = lines[0], lines[1]
        owner_typed = owner
        out('owner entry: CLI printed a browser address and a separate token')
    check('owner CLI uses separate entry with no owner link',
          bool(owner_typed) and len(lines) == 2 and owner_entry in (origin, origin + '/'))
    assert owner != guest and guest_link.startswith(origin + '/#token=')
    with ExitStack() as stack:
        server = subprocess.Popen(web, env=media_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        stack.callback(stop, server)
        assert wait_for(lambda: server.poll() is None and http(origin + '/')[0] == 200), 'browser service did not start'
        check('browser CLI serves installed bytes', http(origin + '/meeting.mjs')[1] == (installed / 'web_assets/meeting.mjs').read_bytes())
        for who, bearer, want in [('anonymous', None, 401), ('guest', guest, 403), ('owner', owner, 200)]:
            session_code, session_body = http(origin + '/api/session', bearer)
            codes = [http(origin + p, bearer)[0] for p in ('/api/notes', f'/owner/meetings/{mid}', f'/owner/meetings/{mid}/record.json')]
            notes_body = http(origin + '/api/notes', bearer)[1]
            role = json.loads(session_body).get('role') if session_code == 200 else None
            check(f'api {who}: notes+archive {want}', codes == [want] * 3 and (note.encode() in notes_body) == (who == 'owner'),
                  f'session {session_code} role {role}; notes/archive/record {codes}')
        # 1. Guest: fresh browser session, open the invite link, join, LiveKit must see a view participant.
        g = Browser(stack, 'guest')
        g.open(guest_link, 1200, 760)
        gv = g.join()
        out(f'guest view: {json.dumps(gv, sort_keys=True)}')
        check('loopback eyebrow', gv['eyebrow'] == 'LOOPBACK ONLY', gv['eyebrow'])
        check('guest joined in browser', gv['joined'] and 'View only' in gv['status'], gv['status'])
        seen = wait_for(lambda: 'view' in roles(), tries=50, step=.2)
        check('LiveKit lists the guest participant', seen, str(roles()))
        check('guest has no notes UI', not gv['notesButton'] and not gv['notesPanel'])
        check('guest page holds no credential', g.clean())
        check('guest desktop no overflow', gv['scrollWidth'] == gv['width'] == 1200)
        g.shot('guest-joined-desktop.png')
        g.cdp('Emulation.setDeviceMetricsOverride', width=390, height=844, deviceScaleFactor=1, mobile=True)
        time.sleep(.5)
        pv = g.view()
        check('guest phone width no overflow', pv['scrollWidth'] == pv['width'] == 390, f"{pv['width']}/{pv['scrollWidth']}")
        g.shot('guest-joined-phone.png')
        # 2. Owner-from-link boundary: an owner credential in a link must never yield owner access.
        b = Browser(stack, 'owner-link')
        b.open(origin + '/#token=' + owner, 1100, 760)
        bv = b.join()
        out(f'owner-as-link view: {json.dumps(bv, sort_keys=True)}')
        check('owner credential in a link is refused', not bv['joined'] and not bv['notesButton'], bv['status'])
        check('LiveKit has no owner after the link attempt', 'owner' not in roles(), str(roles()))
        b.close()
        # 3. Owner: separate fresh browser session via the documented private owner entry.
        o = Browser(stack, 'owner')
        o.open(owner_entry, 1100, 1040)
        ov = o.join(owner_typed)
        out(f'owner view: {json.dumps(ov, sort_keys=True)}')
        check('owner joined in browser', ov['joined'] and ov['status'].endswith('owner'), ov['status'])
        both = wait_for(lambda: roles() == ['owner', 'view'], tries=50, step=.2)
        check('LiveKit lists owner and guest', both, str(roles()))
        notes_text = ''
        if ov['notesButton']:
            o.click('#notes')
            notes_text = wait_for(lambda: o.js("""!document.querySelector('#notes-panel').hidden
                && document.querySelector('#notes-text').textContent""")) or ''
        check('owner browser shows the notes', note in notes_text, f'{len(notes_text)} chars')
        check('owner page holds no credential in URL or field', o.clean())
        o.shot('owner-notes-desktop.png')
        status = tool('status', {})
        out(f"status participants (roles/tracks): {json.dumps(status.get('participants'))}")
        o.close()
        g.close()
        debug_ports = [g.debug, b.debug, o.debug]
        exits = [x.proc.returncode for x in (g, b, o)]
        check('browsers exited cleanly (exit 0)', exits == [0, 0, 0], str(exits))
        left = wait_for(lambda: roles() == [] or None, tries=50, step=.2)
        check('LiveKit empty after both browsers left', left is not None or roles() == [], str(roles()))
    check('owned browsers and browser server exited, listeners closed',
          no_holders(f'-iTCP:{port}', *[f'-iTCP:{p}' for p in debug_ports]) and server.returncode == 0,
          f'browser server exit {server.returncode}')
finally:
    stopped = tool('leave', {})['stopped']
    gone = not tool('status', {})['running'] and no_holders('-iTCP:7880', '-iTCP:7882', '-iUDP:7882') and \
        subprocess.run(['ps', '-p', str(started['server_pid'])], capture_output=True).returncode == 1
    check('meetings_leave stopped owned LiveKit and freed 7880/7882', 'server' in stopped and gone)

check('disposable config unchanged', config_path.read_bytes() == config_before)
failed = [name for name, ok in checks.items() if not ok]
(out_dir / 'checks.json').write_text(json.dumps({'revision': rev, 'checks': checks}, indent=1))
out(f'RESULT {rev[:12]}: {len(checks) - len(failed)}/{len(checks)} passed' + (f'; failed: {failed}' if failed else ''))
raise SystemExit(2 if failed else 0)

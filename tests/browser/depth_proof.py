"""Two-browser loopback proof of the opt-in 3D view (depth presence), with numbers.

    python tests/browser/depth_proof.py OUT_DIR SENDER_CLIP.y4m VIEWER_CLIP.y4m
    DEPTH_PROOF_SOURCE=phone python tests/browser/depth_proof.py ...   # T2: phone + depth bot instead
    DEPTH_PROOF_SOURCE=phone DEPTH_PROOF_SIDE=side.y4m DEPTH_PROOF_TRUTH=truth.json python ...  # two phones, fused

With DEPTH_PROOF_SIDE a second capture-only phone films the same person from another angle (SENDER_CLIP is the
first phone's view) and the bot fuses the two (--baseline-cm/--hfov from DEPTH_PROOF_TRUTH, which also holds the
true face distance the bot's measurement is checked against).

Needs livekit-server, Google Chrome (MEETINGS_QA_CHROME), ffmpeg, the repo requirements plus `websockets`, and the
fetched depth assets. It creates no credentials of its own beyond the throwaway loopback room it starts and stops.

1. Builds two fake cameras from the clips: the sender (a talking head with a frame-number barcode burned into its
   top-left corner) and the viewer (a face that sways side to side, with rests, on an 18 s loop).
2. Starts a loopback room and the browser gateway, and joins one fresh Chrome per participant, each fed its fake
   camera. The sender turns on its camera and "Send 3D". The viewer never publishes.
3. Phase "plain": the viewer watches the sender's normal camera tile. Phase "3d": the viewer turns on 3D for that
   tile. In both phases the barcode is read on every frame at both ends (sender's own preview, viewer's received
   video), so glass-to-glass delay is measured per frame on one clock, not estimated.
4. Records the viewer's 3D tile with its own (fixture) webcam inset, and the tracked eye trace, for the clip.
Writes OUT_DIR/results.json, OUT_DIR/depth-proof.mp4 and screenshots. Exit 0 = every check passed.
"""
import base64
import json
import os
from pathlib import Path
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen

import numpy as np
from websockets.sync.client import connect

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1]).resolve()
SENDER_CLIP, VIEWER_CLIP = Path(sys.argv[2]).resolve(), Path(sys.argv[3]).resolve()
CHROME = os.environ.get('MEETINGS_QA_CHROME') or shutil.which('google-chrome')
W, H, FPS = 640, 480, 30
BITS, BLOCK = 10, 16  # frame number, LSB first, as 16 px black/white blocks along the top-left edge, + parity
checks = {}
PHONE = os.environ.get('DEPTH_PROOF_SOURCE') == 'phone'  # T2: a capture-only phone + the depth bot make the depth
SIDE = os.environ.get('DEPTH_PROOF_SIDE')  # T2 fusion: a second phone's camera, same person, another angle
TRUTH = json.loads(Path(os.environ['DEPTH_PROOF_TRUTH']).read_text()) if SIDE else None
CLIP_SECONDS = 40

RECORD = """(() => {
  const gl = document.querySelector('.depth-stage canvas'), cam = hermesDepth.headVideo();
  const out = Object.assign(document.createElement('canvas'), { width: gl.width, height: gl.height });
  const ctx = out.getContext('2d');
  const rec = new MediaRecorder(out.captureStream(30), { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 4e6 });
  const state = window.__clip = { rec, chunks: [], eyes: [], frames: 0, t0: performance.now(), last: -1 };
  rec.ondataavailable = (e) => state.chunks.push(e.data);
  const tick = () => {
    if (window.__clip !== state) return;
    ctx.drawImage(gl, 0, 0, out.width, out.height);
    const w = out.width * 0.24, h = (w * cam.videoHeight) / cam.videoWidth, x = out.width - 16 - w;
    ctx.save(); ctx.translate(out.width - 16, 16); ctx.scale(-1, 1); ctx.drawImage(cam, 0, 0, w, h); ctx.restore();
    ctx.strokeStyle = '#ade6bf'; ctx.lineWidth = 3; ctx.strokeRect(x, 16, w, h);
    ctx.fillStyle = '#ade6bf'; ctx.font = '15px sans-serif'; ctx.fillText('viewer webcam (test clip)', x, 36 + h);
    const e = hermesDepth.stats.eye, d = hermesDepth.stats.head?.detections;
    if (e && d !== state.last) { state.last = d; state.eyes.push([performance.now() - state.t0, e.x, e.y, e.z]); }
    state.frames++;
    requestAnimationFrame(tick);
  };
  rec.start(1000);
  tick();
  return true;
})()"""

STOP = """new Promise((resolve) => {
  const state = window.__clip; window.__clip = null;
  state.rec.onstop = () => {
    const reader = new FileReader();
    reader.onload = () => resolve({ video: reader.result, eyes: state.eyes, frames: state.frames });
    reader.readAsDataURL(new Blob(state.chunks, { type: 'video/webm' }));
  };
  state.rec.stop();
})"""


def check(name, ok, detail=''):
    checks[name] = bool(ok)
    print(f"[{'PASS' if ok else 'FAIL'}] {name}{': ' + str(detail) if detail else ''}", flush=True)


def frames_of(clip, scale):
    raw = subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', str(clip), '-vf', f'scale={scale}',
                          '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], capture_output=True, check=True).stdout
    w, h = map(int, scale.split(':'))
    size = w * h * 3 // 2
    return [np.frombuffer(raw[i:i + size], np.uint8) for i in range(0, len(raw) - size + 1, size)], w, h


def write_y4m(path, frames):
    with path.open('wb') as f:
        f.write(f'YUV4MPEG2 W{W} H{H} F{FPS}:1 Ip A1:1 C420jpeg\n'.encode())
        for y, u, v in frames:
            f.write(b'FRAME\n' + y.tobytes() + u.tobytes() + v.tobytes())


def planes(frame, w, h):
    y = frame[:w * h].reshape(h, w)
    u = frame[w * h:w * h * 5 // 4].reshape(h // 2, w // 2)
    v = frame[w * h * 5 // 4:].reshape(h // 2, w // 2)
    return y, u, v


def fixtures(out):
    sender, viewer = out / 'sender-camera.y4m', out / 'viewer-camera.y4m'
    src, w, h = frames_of(SENDER_CLIP, f'{W}:{H}')
    frames = []
    for n, frame in enumerate(src):
        y, u, v = (p.copy() for p in planes(frame, w, h))
        bits = [(n >> k) & 1 for k in range(BITS)]
        for k, bit in enumerate(bits + [sum(bits) & 1]):
            y[:BLOCK, k * BLOCK:(k + 1) * BLOCK] = 235 if bit else 16
            u[:BLOCK // 2, k * BLOCK // 2:(k + 1) * BLOCK // 2] = 128
            v[:BLOCK // 2, k * BLOCK // 2:(k + 1) * BLOCK // 2] = 128
        frames.append((y, u, v))
    write_y4m(sender, frames)
    loop = len(frames)
    # Viewer: crop a 640×480 window out of one still frame and slide it, so the face sways in the image and is
    # truly still during the rests (the drift and jitter checks need that).
    src, w, h = frames_of(VIEWER_CLIP, '880:720')
    src = src[:1]
    frames = []
    for k in range(18 * FPS):
        t = k / FPS
        sway = np.sin((t - 2) * 2 * np.pi / 4) if 2 <= t < 14 else 0.0
        x0 = int(round(93 + 90 * sway)) & ~1
        y, u, v = planes(src[k % len(src)], w, h)
        frames.append((y[:H, x0:x0 + W].copy(), u[:H // 2, x0 // 2:x0 // 2 + W // 2].copy(),
                       v[:H // 2, x0 // 2:x0 // 2 + W // 2].copy()))
    write_y4m(viewer, frames)
    return sender, viewer, loop


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def wait_for(get, tries=300, step=.1):
    for _ in range(tries):
        try:
            value = get()
            if value:
                return value
        except (OSError, AssertionError):
            pass
        time.sleep(step)
    return None


class Browser:
    """One fresh Chrome with its own profile and its own fake camera clip."""

    def __init__(self, label, camera, width, height):
        self.label = label
        self.profile = Path(tempfile.mkdtemp(prefix=f'chrome-{label}-'))
        self.log = (OUT / f'chrome-{label}.log').open('wb')
        self.proc = subprocess.Popen([
            CHROME, '--headless=new', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
            '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
            f'--use-file-for-fake-video-capture={camera}', '--autoplay-policy=no-user-gesture-required',
            '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
            '--disable-component-update', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows', f'--window-size={width},{height}',
            '--remote-debugging-port=0', f'--user-data-dir={self.profile}', 'about:blank'],
            stdout=subprocess.DEVNULL, stderr=self.log)
        port = wait_for(lambda: ((self.profile / 'DevToolsActivePort').read_text().splitlines() or [None])[0])
        targets = json.loads(urlopen(f'http://127.0.0.1:{port}/json/list', timeout=3).read())
        self.ws = connect(next(t['webSocketDebuggerUrl'] for t in targets if t['type'] == 'page'), max_size=64_000_000,
                          open_timeout=10)
        self.seq = 0
        self.console = []
        self.cdp('Runtime.enable')
        self.cdp('Page.enable')
        self.cdp('Emulation.setDeviceMetricsOverride', width=width, height=height, deviceScaleFactor=1, mobile=False)

    def cdp(self, method, **params):
        self.seq += 1
        self.ws.send(json.dumps(dict(id=self.seq, method=method, params=params)))
        while True:
            msg = json.loads(self.ws.recv(timeout=60))
            if msg.get('method') == 'Runtime.exceptionThrown' or (
                    msg.get('method') == 'Runtime.consoleAPICalled' and msg['params']['type'] in ('warning', 'error')):
                args = msg['params'].get('args') or [msg['params'].get('exceptionDetails', {})]
                self.console.append(' '.join(str(a.get('value', a.get('description', a.get('text', '')))) for a in args)[:400])
            if msg.get('id') == self.seq:
                assert 'error' not in msg, f"{method}: {msg['error']}"
                return msg['result']

    def js(self, expression):
        r = self.cdp('Runtime.evaluate', expression=expression, returnByValue=True, awaitPromise=True)
        assert 'exceptionDetails' not in r, (expression[:120], r['exceptionDetails'].get('exception', {}).get('description'))
        return r['result'].get('value')

    def click(self, selector):
        x, y = self.js(f"""(() => {{ const el = document.querySelector({json.dumps(selector)});
            el.scrollIntoView({{block: 'nearest'}}); const r = el.getBoundingClientRect();
            return [r.x + r.width / 2, r.y + r.height / 2]; }})()""")
        for kind in ('mousePressed', 'mouseReleased'):
            self.cdp('Input.dispatchMouseEvent', type=kind, x=x, y=y, button='left', clickCount=1)

    def clean(self):
        return not self.js("Boolean(document.querySelector('#token').value || location.hash || location.search)")

    def shot(self, name, selector=None):
        assert self.clean(), 'refusing to capture a page with a credential in its URL or token field'
        clip = None
        if selector:
            r = self.js(f"(() => {{ const r = document.querySelector({json.dumps(selector)}).getBoundingClientRect();"
                        " return {x: r.x, y: r.y + scrollY, width: r.width, height: r.height}; })()")
            clip = {**r, 'scale': 1}
        data = self.cdp('Page.captureScreenshot', format='jpeg' if name.endswith('.jpg') else 'png', quality=85,
                        **({'clip': clip} if clip else {}))['data']
        (OUT / name).write_bytes(base64.b64decode(data))
        return OUT / name

    def close(self):
        try:
            self.ws.send(json.dumps(dict(id=self.seq + 1, method='Browser.close', params={})))
            self.proc.wait(timeout=10)
        except Exception:
            self.proc.kill()
        shutil.rmtree(self.profile, ignore_errors=True)


# Runs in both pages: read the barcode of every frame a <video> presents; remember when each number first showed.
PROBE = """(() => {
  if (window.__probe) return true;
  const c = document.createElement('canvas'); c.width = 176; c.height = 16;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const decode = (video, colorFraction) => {
    const sx = video.videoWidth * colorFraction / 640, sy = video.videoHeight / 480;
    ctx.drawImage(video, 0, 0, 176 * sx, 16 * sy, 0, 0, 176, 16);
    const px = ctx.getImageData(0, 0, 176, 16).data;
    let n = 0, parity = 0;
    for (let k = 0; k <= 10; k++) {
      const i = (8 * 176 + k * 16 + 8) * 4, bit = px[i + 1] > 128 ? 1 : 0;
      if (k < 10) { n |= bit << k; parity ^= bit; } else if (bit !== parity) return null;
    }
    return n;
  };
  const watches = {};
  window.__probe = {
    watch(name, video, colorFraction) {
      const w = watches[name] = { first: {}, frames: 0, bad: 0, start: performance.now(), on: true };
      const tick = (now) => {
        if (!w.on) return;
        const n = decode(video, colorFraction);
        w.frames++;
        if (n === null) w.bad++; else if (!(n in w.first)) w.first[n] = performance.timeOrigin + now;
        video.requestVideoFrameCallback(tick);
      };
      video.requestVideoFrameCallback(tick);
    },
    stop(name) { const w = watches[name]; w.on = false; w.seconds = (performance.now() - w.start) / 1000; return w; },
    reset(name) { delete watches[name]; },
  };
  return true;
})()"""


def latency(sent, seen, loop):
    """Per-frame delay from the sender's own preview to the viewer's screen, on one clock.

    The fake camera plays frame n at offset + n/FPS (mod the loop). The offset is fitted from every frame the
    sender's preview showed, so a received frame needs no exact match at the sender (its preview drops frames
    under load); the sender-side display delay is in both paths alike and cancels in the difference."""
    period, step = loop * 1000 / FPS, 1000 / FPS
    raw = [(t - n * step) % period for n, t in sent.items()]
    wrap = lambda d: (d + period / 2) % period - period / 2
    offset = raw[0] + statistics.median(wrap(o - raw[0]) for o in raw)
    out = [(t - offset - n * step) % period for n, t in seen.items()]
    fit = sorted(abs(wrap(o - offset)) for o in raw)  # how well the sender's own frames follow the camera clock
    return [d for d in out if d < period / 2], round(fit[int(len(fit) * .9)], 1)


def rendered_parallax(clip, ts, xs):
    """Measured from pixels: where the remote person is drawn in each recorded frame against the tracked eye x.
    The point tracked is the red-lip centroid when the clip has red lips (akiyo), else the centroid of the drawn
    person (the masked background renders black)."""
    w, h = map(int, subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height',
                                    '-of', 'csv=p=0', str(clip)], capture_output=True, text=True, check=True).stdout.split(','))
    raw = subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', str(clip), '-vf', 'fps=10', '-f', 'rawvideo',
                          '-pix_fmt', 'rgb24', '-'], capture_output=True, check=True).stdout
    frames = np.frombuffer(raw, np.uint8).reshape(-1, h, w, 3).astype(int)
    found = {'lips': [], 'person': []}
    for i, f in enumerate(frames):
        eye = float(np.interp(i / 10, ts, xs))
        lips = (f[..., 0] > 150) & (f[..., 1] < 80) & (f[..., 2] < 90)
        person = f.max(axis=2) > 24
        person[int(h * 0.35):] = False  # the head: a calibration board may come and go at chest height
        for m in (lips, person):
            m[:, int(w * 0.7):] = False  # not the webcam inset
        if lips.sum() >= 30:
            found['lips'].append((eye, float(np.nonzero(lips)[1].mean())))
        if person.sum() >= 500:
            found['person'].append((eye, float(np.nonzero(person)[1].mean())))
    tracker = 'lips' if len(found['lips']) >= len(frames) / 2 else 'person'
    pairs = np.array(found[tracker])
    if len(pairs) < 10:
        return {'frames': len(pairs), 'tracker': tracker, 'px_per_cm': None, 'residual_px': None, 'canvas_px': [w, h]}
    slope, intercept = np.polyfit(pairs[:, 0], pairs[:, 1], 1)
    resid = pairs[:, 1] - (intercept + slope * pairs[:, 0])
    return {'frames': len(pairs), 'tracker': tracker, 'px_per_cm': round(float(slope), 2),
            'residual_px': round(float(resid.std()), 1),
            'x_range_px': [round(float(pairs[:, 1].min())), round(float(pairs[:, 1].max()))], 'canvas_px': [w, h]}


def summary(xs):
    xs = sorted(xs)
    return {'n': len(xs), 'p50': round(statistics.median(xs), 1), 'p90': round(xs[int(len(xs) * .9)], 1)} if xs else {'n': 0}


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    sender_cam, viewer_cam, loop = fixtures(OUT)
    sys.path.insert(0, str(OUT / 'pkg'))
    (OUT / 'pkg').mkdir(exist_ok=True)
    link = OUT / 'pkg' / 'hermes_meetings'
    if not link.exists():
        link.symlink_to(ROOT, target_is_directory=True)
    from hermes_meetings import depth_assets
    from hermes_meetings.server import Meetings
    check('depth assets fetched and verified', depth_assets.verified() is not None, depth_assets.VERSION)
    state = Path(tempfile.mkdtemp(prefix='depth-proof-room-'))
    meeting = Meetings(state)
    started = meeting.start(mode='loopback', bot=False, room='Depth proof')
    assert started.get('ok'), started
    port = free_port()
    origin = f'http://127.0.0.1:{port}'
    env = dict(os.environ, PYTHONPATH=str(OUT / 'pkg'), PYTHONDONTWRITEBYTECODE='1')
    server = subprocess.Popen([sys.executable, '-B', '-m', 'hermes_meetings.web', '--loopback', '--port', str(port),
                               '--state-dir', str(state)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    browsers, children = [], []
    results = {'source': 'phone + depth bot' if PHONE else 'browser sender',
               'machine': {'cpu': os.cpu_count(), 'gpu': 'none (SwiftShader WebGL, WASM/CPU inference)'}}
    try:
        assert wait_for(lambda: urlopen(origin + '/', timeout=2).status == 200), 'gateway did not start'
        sender_invite = meeting.invite('remote-sender', 'full', 30)
        sender_link = origin + '/#token=' + sender_invite['token']
        viewer_link = origin + '/#token=' + meeting.invite('viewer', 'full', 30)['token']
        s = Browser('sender', sender_cam, 1100, 800)
        v = Browser('viewer', viewer_cam, 1280, 900)
        browsers += [s, v]
        for b, url in ((s, sender_link), (v, viewer_link)):
            b.cdp('Page.navigate', url=url)
            assert wait_for(lambda: b.js("document.readyState === 'complete' && !document.querySelector('#join').disabled"))
            b.click('#join')
            assert wait_for(lambda: b.js("document.querySelector('#entry').hidden")), 'join failed'
        check('pages hold no credential after joining', s.clean() and v.clean())
        s.click('#camera')
        assert wait_for(lambda: s.js("!!document.querySelector('#tracks figure video')"))
        assert wait_for(lambda: s.js("!document.querySelector('#depth').hidden")), 'Send 3D not offered'
        if PHONE:
            # T2: a capture-only "phone" films the sender; the depth bot turns it into the sender's rgbd track.
            capture = meeting.invite('', 'capture', 30, capture_of=sender_invite['identity'])
            c = Browser('phone', sender_cam, 800, 600)
            browsers.append(c)
            c.cdp('Page.navigate', url=origin + '/#token=' + capture['token'])
            assert wait_for(lambda: c.js("document.readyState === 'complete' && !document.querySelector('#join').disabled"))
            c.click('#join')
            assert wait_for(lambda: c.js("!!document.querySelector('#tracks figure video')"), tries=300), 'phone camera off'
            check('capture-only device: camera on, no mic/share/3D controls, subscribes to nothing',
                  c.js("['#mic', '#share', '#depth'].every((id) => document.querySelector(id).hidden)"
                       " && document.querySelectorAll('#tracks figure').length === 1"), capture['identity'])
            fusion = []
            if SIDE:
                side = meeting.invite('', 'capture', 30, capture_of=sender_invite['identity'])
                c2 = Browser('phone-2', Path(SIDE).resolve(), 800, 600)
                browsers.append(c2)
                c2.cdp('Page.navigate', url=origin + '/#token=' + side['token'])
                assert wait_for(lambda: c2.js("document.readyState === 'complete' && !document.querySelector('#join').disabled"))
                c2.click('#join')
                assert wait_for(lambda: c2.js("!!document.querySelector('#tracks figure video')"), tries=300), 'phone 2 off'
                fusion = ['--baseline-cm', str(TRUTH['baseline_cm']), '--hfov', str(TRUTH['hfov_deg']), '--fuse-every', '3']
            bot = subprocess.Popen([sys.executable, '-B', '-m', 'hermes_meetings.depth_bot', '--state-dir', str(state),
                                    *fusion], env=env, stdout=(OUT / 'depth-bot.log').open('wb'), stderr=subprocess.STDOUT)
            children.append(bot)
            sent = wait_for(lambda: b'rgbd.published' in (OUT / 'depth-bot.log').read_bytes(), tries=1200)
            check('depth bot publishes rgbd for the sender from the phone view', sent,
                  (OUT / 'depth-bot.log').read_text()[-300:])
            if SIDE:  # the fixture loops drift into a moment where both phones see the board (at most ~2 min)
                posed = wait_for(lambda: b'capture.pose' in (OUT / 'depth-bot.log').read_bytes(), tries=2000)
                check('depth bot locates the second phone from the board', posed,
                      next((x for x in (OUT / 'depth-bot.log').read_text().splitlines() if 'capture.pose' in x), ''))
            ref3d = c
        else:
            s.click('#depth')
            sent = wait_for(lambda: s.js("hermesDepth.stats.sender && hermesDepth.stats.sender.frames > 5"), tries=1200)
            check('sender publishes rgbd frames', sent, s.js("JSON.stringify(hermesDepth.stats.sender)"))
            results['sender'] = s.js("hermesDepth.stats.sender")
            ref3d = s
        assert wait_for(lambda: v.js("!!document.querySelector('#tracks figure video') && !!document.querySelector('.depth-toggle')"),
                        tries=300), 'viewer has no 3D toggle on the remote tile'
        check('3D is off by default on the viewer', not v.js("!!document.querySelector('.depth-stage')"))
        for b in browsers:
            b.js(PROBE)
        for ref in {s, ref3d}:
            ref.js("__probe.watch('sent', document.querySelector('#tracks figure video'), 1)")
        time.sleep(3)

        def measure(phase, expr, fraction, ref, seconds=15):
            v.js(f"__probe.watch('{phase}', {expr}, {fraction})")
            t0 = v.js("performance.now()")
            draws0 = v.js("Object.values(hermesDepth.stats.views)[0]?.frames || 0")
            time.sleep(seconds)
            seen = v.js(f"__probe.stop('{phase}')")
            draws = v.js("Object.values(hermesDepth.stats.views)[0]?.frames || 0") - draws0
            elapsed = (v.js("performance.now()") - t0) / 1000
            sent_now = ref.js("__probe.stop('sent')")
            ref.js("__probe.watch('sent', document.querySelector('#tracks figure video'), 1)")
            lat, fit = latency({int(k): t for k, t in sent_now['first'].items()}, {int(k): t for k, t in seen['first'].items()}, loop)
            out = {'glass_to_glass_ms': summary(lat), 'sender_clock_fit_p90_ms': fit,
                   'received_fps': round(len(seen['first']) / seen['seconds'], 1),
                   'barcode_frames': seen['frames'], 'barcode_unreadable': seen['bad'],
                   'render_fps': round(draws / elapsed, 1), 'bitrate_kbps': v.js("hermesDepth.bitrates()")}
            print(phase, json.dumps(out), flush=True)
            return out

        results['plain'] = measure('plain', "document.querySelector('#tracks figure video')", 1, s)
        v.shot('viewer-plain.png', '#tracks figure')
        v.click('.depth-toggle')
        on = wait_for(lambda: v.js("(() => { const x = Object.values(hermesDepth.stats.views)[0]; return !!x && x.frames > 30 && !!hermesDepth.stats.eye; })()"),
                      tries=1200)
        check('viewer renders the 3D surface with head tracking', on, v.js("JSON.stringify(hermesDepth.stats.head)"))
        results['3d'] = measure('3d', "document.querySelector('.depth-stage video')", 0.5, ref3d)
        if PHONE:
            lines = (OUT / 'depth-bot.log').read_text().splitlines()
            results['sender'] = next((json.loads(x) for x in reversed(lines) if '"rgbd.stats"' in x), None)
        # What travels on the wire: one received rgbd frame, color | depth.
        rgbd = v.js("""(() => { const video = document.querySelector('.depth-stage video');
            const c = Object.assign(document.createElement('canvas'), { width: video.videoWidth, height: video.videoHeight });
            c.getContext('2d').drawImage(video, 0, 0); return c.toDataURL('image/png'); })()""")
        (OUT / 'rgbd-frame.png').write_bytes(base64.b64decode(rgbd.split(',', 1)[1]))
        results['3d']['head'] = v.js("hermesDepth.stats.head")
        if not PHONE:
            results['sender'] = s.js("hermesDepth.stats.sender")
        # Clip: the 3D canvas composited with the viewer's own fixture webcam (mirrored, top right), recorded in the
        # page at display rate, and the tracked eye at every new head detection on the same clock.
        v.js(RECORD)
        time.sleep(CLIP_SECONDS)
        clip = v.js(STOP)
        webm = OUT / 'depth-proof.webm'
        webm.write_bytes(base64.b64decode(clip['video'].split(',', 1)[1]))
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', str(webm), '-vf',
                        'format=yuv420p,scale=trunc(iw/2)*2:trunc(ih/2)*2', '-r', '30', '-c:v', 'libx264', '-crf', '20',
                        '-movflags', '+faststart', str(OUT / 'depth-proof.mp4')], check=True)
        webm.unlink()
        eyes = clip['eyes']
        (OUT / 'eye-trace.json').write_text(json.dumps({'columns': ['ms', 'x_cm', 'y_cm', 'z_cm'], 'rows': eyes}))
        results['clip'] = {'seconds': CLIP_SECONDS, 'composited_frames': clip['frames'],
                           'fps': round(clip['frames'] / CLIP_SECONDS, 1)}
        ts = np.array([e[0] for e in eyes]) / 1000
        xs, zs = np.array([e[1] for e in eyes]), np.array([e[3] for e in eyes])
        speed = np.abs(np.gradient(xs, ts))
        still = speed < 1.5  # cm/s
        results['eye'] = {'samples': len(eyes), 'rate_hz': round(len(eyes) / CLIP_SECONDS, 1),
                          'x_range_cm': [round(float(xs.min()), 1), round(float(xs.max()), 1)],
                          'z_range_cm': [round(float(zs.min()), 1), round(float(zs.max()), 1)]}
        # Rest spans of at least 1 s (the fixture rests 6 s per 18 s loop): their mean x must agree (no drift) and
        # their spread must be small (no jitter).
        spans, start = [], None
        for i, ok in enumerate(list(still) + [False]):
            if ok and start is None:
                start = i
            elif not ok and start is not None:
                if ts[i - 1] - ts[start] >= 1.0:
                    spans.append(xs[start:i])
                start = None
        results['eye']['rest_means_cm'] = [round(float(x.mean()), 2) for x in spans]
        results['eye']['rest_jitter_cm'] = [round(float(x.std()), 3) for x in spans]
        check('head sway seen: tracked eye moves over 10 cm side to side', xs.max() - xs.min() > 10, results['eye']['x_range_cm'])
        check('no drift: rests agree within 1 cm', len(spans) >= 2 and np.ptp([x.mean() for x in spans]) < 1.0,
              results['eye']['rest_means_cm'])
        check('no jitter at rest: under 0.3 cm std', spans and max(x.std() for x in spans) < 0.3, results['eye']['rest_jitter_cm'])
        results['parallax'] = rendered_parallax(OUT / 'depth-proof.mp4', ts, xs)
        results['screen'] = v.js("({ width: screen.width, dpr: devicePixelRatio, screenCm: 34 })")
        par = results['parallax']
        # Smoothness relative to how far the tracked point moves: a pixel threshold would depend on canvas size.
        check('rendered parallax follows the head: the person moves over 3 px per cm, fit residual under 10% of '
              'the motion', par['px_per_cm'] is not None and par['px_per_cm'] > 3
              and par['residual_px'] < 0.1 * (par['x_range_px'][1] - par['x_range_px'][0]), par)
        for name, i in (('viewer-3d-left.jpg', int(np.argmin(xs))), ('viewer-3d-right.jpg', int(np.argmax(xs))),
                        ('viewer-3d-rest.jpg', int(np.argmin(np.abs(xs - np.median(xs)) + speed)))):
            subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-ss', f'{ts[i]:.2f}', '-i', str(OUT / 'depth-proof.mp4'),
                            '-frames:v', '1', '-q:v', '3', str(OUT / name)], check=True)
        s.shot('sender-sending.png')
        v.shot('viewer-page.png')
        check('screenshots taken with no credential in URL or token field', s.clean() and v.clean())
        p, d = results['plain']['glass_to_glass_ms'], results['3d']['glass_to_glass_ms']
        if p.get('n') and d.get('n'):
            results['added_latency_ms_p50'] = round(d['p50'] - p['p50'], 1)
        check('latency measured on both paths', p.get('n', 0) > 50 and d.get('n', 0) > 20, f"plain {p} 3d {d}")
        if SIDE:  # every fusion measurement the bot made over the run
            relief = [json.loads(x) for x in (OUT / 'depth-bot.log').read_text().splitlines() if '"rgbd.relief"' in x]
            got = [r for r in relief if r['distance_cm']]
            true = TRUTH['main']['face_distance_cm']
            why = {w: sum(r.get('why') == w for r in relief) for w in {r.get('why') for r in relief}}
            results['fusion'] = {'truth': TRUTH, 'measurements': len(relief), 'fused': len(got), 'why': why,
                                 'distance_cm': [r['distance_cm'] for r in got], 'k': [r['k'] for r in got],
                                 'ms': [r['ms'] for r in got]}
            check('depth bot fuses the second phone into the person\'s depth: at least 3 measurements', len(got) >= 3,
                  f'{len(got)}/{len(relief)} measurements fused: {why}')
            if got:
                err = abs(statistics.median(results['fusion']['distance_cm']) - true) / true
                results['fusion']['distance_err'] = round(err, 4)
                check('fused distance matches the true face distance: median within 10%', err < 0.10 and len(got) >= 3,
                      f"{results['fusion']['distance_cm']} cm vs {true} cm")
    finally:
        for b in browsers:
            (OUT / f'console-{b.label}.log').write_text('\n'.join(b.console))
            b.close()
        for child in [*children, server]:
            child.terminate()
            child.wait(timeout=10)
        meeting.leave()
    results['checks'] = checks
    (OUT / 'results.json').write_text(json.dumps(results, indent=1))
    failed = [k for k, ok in checks.items() if not ok]
    print(f"RESULT {len(checks) - len(failed)}/{len(checks)} passed" + (f"; failed: {failed}" if failed else ''))
    raise SystemExit(2 if failed else 0)


if __name__ == '__main__':
    main()

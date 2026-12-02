"""T2 depth producer: capture-only cameras in, one rgbd track per person out.

A phone (or any second camera) joins with a signed capture invite that names whose camera it is: the token's
hermes.capture_of attribute (server.mint). This bot subscribes to those cameras, runs Depth Anything V2 Small with
ONNX Runtime on this machine, masks the person, packs color|depth exactly like web_assets/depth/rgbd.mjs and
publishes it as RGBD_TRACK@<person>. Viewers draw it on that person's tile with the same renderer as depth made in
a browser, so a phone that cannot run the model still gives 3D.

The first device to join for a person is the main view. With --baseline-cm, every further device for that person
is fused in (depth_fusion): once the main and the extra camera both see the calibration board
(`python -m hermes_meetings.depth_fusion board board.png`, shown on a screen or printed), the bot knows where that
camera is; from then on it measures the person's distance and real amount of relief from the views together every
few seconds, and encodes every frame's depth with that measured relief instead of the single-view guess. A camera
that stops agreeing (it moved) needs the board again. Without --baseline-cm, extra devices are ignored.

    pip install onnxruntime opencv-python-headless   # OpenCV only for fusion
    python -m hermes_meetings.depth_bot --state-dir DIR [--baseline-cm 40 --hfov 68]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import signal
import time

import numpy as np

RGBD_TRACK = 'rgbd:sbs-rgb-y8:v1'  # the shape in web_assets/depth/rgbd.mjs
SURFACE_MIN = 24
IDENTITY = 'hermes-depth'
HALF_HEIGHT = 360
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)


def log(event, **kw):
    print(json.dumps({'t': round(time.time(), 3), 'event': event, **kw}), flush=True)


def resize(image, width, height):
    """Nearest-neighbour resize; enough for model input and for the depth half."""
    ys = ((np.arange(height) + 0.5) * image.shape[0] / height).astype(int)
    xs = ((np.arange(width) + 0.5) * image.shape[1] / width).astype(int)
    return image[ys][:, xs]


def model_size(width, height):
    return 266, max(14, round(266 * height / width / 14) * 14)


def person_mask(depth):
    """Otsu split of relative inverse depth: the near mode is the person. Phones carry no segmenter."""
    hist, edges = np.histogram(depth, bins=64)
    centres = (edges[:-1] + edges[1:]) / 2
    weight = np.cumsum(hist)
    mean = np.cumsum(hist * centres)
    total, total_mean = weight[-1], mean[-1]
    with np.errstate(divide='ignore', invalid='ignore'):
        between = (total_mean * weight - mean * total) ** 2 / (weight * (total - weight))
    return depth >= edges[int(np.nanargmax(between)) + 1]  # everything above the split bin


class DepthEncoder:
    """Python twin of DepthEncoder in rgbd.mjs: masked p2/p98 bounds smoothed over time, per-pixel EMA.

    relief = (distance, k) from fusion replaces the single-view guess (the person's p2..p98 stretched over the
    viewer's whole DEPTH_RANGE) with the measured relief: k = 1 is the guess, k = 0.5 half as deep."""

    def __init__(self, grow=0.5, shrink=0.05, pixel=0.5):
        self.grow, self.shrink, self.pixel = grow, shrink, pixel
        self.lo = self.hi = None
        self.prev = None
        self.relief = None

    def encode(self, depth, mask):
        if mask.sum() < 2 or depth[mask].max() <= depth[mask].min():
            self.prev = None
            return np.zeros(depth.shape, np.uint8)
        lo, hi = np.percentile(depth[mask], [2, 98])
        follow = lambda old, v, widening: v if old is None else old + (v - old) * (self.grow if widening else self.shrink)
        self.lo = follow(self.lo, lo, self.lo is not None and lo < self.lo)
        self.hi = follow(self.hi, hi, self.hi is not None and hi > self.hi)
        s = np.clip((depth - self.lo) / max(1e-6, self.hi - self.lo), 0, 1)
        if self.relief is not None:
            from .depth_fusion import DEPTH_RANGE, depth_from
            z = depth_from(s - 0.5, *self.relief)
            s = np.clip(1 - (z - depth_from(0.5, *self.relief)) / DEPTH_RANGE, 0, 1)
        code = SURFACE_MIN + s * (255 - SURFACE_MIN)
        if self.prev is not None and self.prev.shape == code.shape:
            code = np.where(self.prev > 0, self.prev + (code - self.prev) * self.pixel, code)
        out = np.where(mask, np.round(code), 0).astype(np.uint8)
        self.prev = out.astype(np.float32)
        return out


def pack(color, codes):
    """sbs-rgb-y8: color half | depth half (gray, white = near, 0 = no surface), RGBA."""
    h, w, _ = color.shape
    out = np.empty((h, 2 * w, 4), np.uint8)
    out[:, :w, :3] = color
    out[:, w:, :3] = resize(codes, w, h)[..., None]
    out[..., 3] = 255
    return out


class DepthModel:
    def __init__(self, path):
        import onnxruntime as ort  # optional dependency, only for this bot
        options = ort.SessionOptions()
        options.intra_op_num_threads = 4  # shares the machine with the media path; more threads barely help here
        self.session = ort.InferenceSession(str(path), options, providers=ort.get_available_providers())

    def __call__(self, rgb):
        x = ((rgb.astype(np.float32) / 255 - MEAN) / STD).transpose(2, 0, 1)[None]
        return self.session.run(None, {'pixel_values': np.ascontiguousarray(x)})[0][0]


def frame_to_rgbd(rgb, model, encoder):
    scale = min(1.0, HALF_HEIGHT / rgb.shape[0])
    half_w, half_h = (max(2, round(n * scale / 2) * 2) for n in (rgb.shape[1], rgb.shape[0]))
    color = resize(rgb, half_w, half_h)
    depth = model(resize(color, *model_size(half_w, half_h)))
    return pack(color, encoder.encode(depth, person_mask(depth)))


def intrinsics(width, height, hfov_deg):
    """Pinhole K for a camera whose horizontal field of view is known (phones: about 65-70 degrees)."""
    f = width / 2 / np.tan(np.radians(hfov_deg) / 2)
    return np.array([[f, 0, width / 2], [0, f, height / 2], [0, 0, 1]])


class Relief:
    """One person's extra views: their poses relative to the main view (from the calibration board, once; metric
    via the measured baseline) and the relief measured from all views, smoothed over the last measurements."""

    def __init__(self, baseline_cm, hfov_deg, keep=9):
        from .depth_calib import IntrinsicsCalibration, RigCalibration
        self.baseline, self.hfov, self.keep = baseline_cm, hfov_deg, keep
        self.poses, self.misses, self.history, self.near = {}, {}, [], None
        self.rig = RigCalibration(baseline_cm)  # every board look is averaged, not just the last
        self.intrinsics = {}                    # camera -> IntrinsicsCalibration (its own focal length)
        self.hfov_of = {}                       # camera -> calibrated field of view, else --hfov
        self._new_intrinsics = IntrinsicsCalibration

    def measure(self, main_rgb, others, model):
        """main_rgb: newest main frame; others: {device: newest rgb}. Returns ((distance, k) or None, why)."""
        from .depth_fusion import Camera, board_pose, fuse
        cams = {'main': main_rgb, **others}
        K_of = {c: intrinsics(rgb.shape[1], rgb.shape[0], self.hfov_of.get(c, self.hfov)) for c, rgb in cams.items()}
        K_main = K_of['main']
        if any(board_pose(rgb, K_of[c]) is not None for c, rgb in cams.items()):
            # The board is up somewhere: calibrate the cameras that see it with the main one; don't measure it.
            moved = False
            for c, rgb in cams.items():  # each camera's own focal length, once it has seen the board tilted enough
                cal = self.intrinsics.setdefault(c, self._new_intrinsics())
                if cal.add(rgb, self.hfov_of.get(c, self.hfov)):
                    got = cal.solve(self.hfov_of.get(c, self.hfov))
                    if got and abs(got[0] - self.hfov_of.get(c, self.hfov)) > 0.5:
                        self.hfov_of[c] = got[0]
                        moved = True
                        log('capture.hfov', camera=c, hfov_deg=round(got[0], 1), rms_px=round(got[1], 2),
                            views=len(cal.views))
            if moved:  # earlier looks were posed with another focal length
                for device in others:
                    self.rig.forget(device)
                K_of = {c: intrinsics(rgb.shape[1], rgb.shape[0], self.hfov_of.get(c, self.hfov))
                        for c, rgb in cams.items()}
                K_main = K_of['main']
            for device, rgb in others.items():
                if self.rig.add(device, main_rgb, K_main, rgb, K_of[device]):
                    cam, self.near, info = self.rig.camera(device, K_of[device])
                    self.poses[device] = cam
                    log('capture.pose', device=device, baseline_cm=round(float(np.linalg.norm(cam.t)), 1),
                        angle_deg=round(float(np.degrees(np.arccos(np.clip((np.trace(cam.R) - 1) / 2, -1, 1)))), 2),
                        board_cm=round(self.near, 1), **info)
            return None, 'board in view'
        views = [(device, rgb, self.poses[device]) for device, rgb in others.items() if device in self.poses]
        if not views:
            return None, 'not calibrated: show the board to the phones'
        w, h = model_size(main_rgb.shape[1], main_rgb.shape[0])
        small = resize(main_rgb, w, h)
        depth = model(small)
        main_cam = Camera(K_main, np.eye(3), np.zeros(3)).resized(w / main_rgb.shape[1], h / main_rgb.shape[0])
        # The person sits about where the board was held: search 0.75x..1.5x that distance.
        fused = fuse(small, main_cam, depth, person_mask(depth), [(rgb, cam) for _, rgb, cam in views],
                     0.75 * self.near, 1.5 * self.near)
        for device, _, _ in views:  # a phone that moved stops agreeing: after 3 misses, wait for the board again
            self.misses[device] = 0 if fused else self.misses.get(device, 0) + 1
            if self.misses[device] >= 3:
                self.poses.pop(device, None)
                self.rig.forget(device)  # its old looks describe where the phone used to be
                self.misses[device] = 0
        if fused is None:
            return None, 'views disagree'
        self.history = (self.history + [fused.k])[-self.keep:]
        return (fused.z_mid, float(np.median(self.history))), 'fused'


async def run(url, token, model, stop, relief_args=None, fuse_every=5.0):
    from livekit import rtc

    room = rtc.Room()
    pumps = {}  # person identity -> task
    extra = {}  # person identity -> {device identity: (newest frame, received at)}, devices after the first

    async def newest(track, store, key, fresh=None):  # keep only the newest frame: depth is slower than cameras
        stream = rtc.VideoStream(track)
        try:
            async for event in stream:
                store[key] = event.frame, time.monotonic()
                if fresh is not None:
                    fresh.set()
        finally:
            await stream.aclose()

    def rgb_of(frame):
        rgba = frame.convert(rtc.VideoBufferType.RGBA)
        return np.frombuffer(rgba.data, np.uint8).reshape(rgba.height, rgba.width, 4)[..., :3]

    async def fusing(person, latest, encoder):
        relief = Relief(**relief_args)
        while True:
            await asyncio.sleep(fuse_every)
            started = time.monotonic()
            views = extra.get(person, {})
            others = {d: rgb_of(f) for d, (f, at) in views.items() if started - at < 1.0}  # stalled is not "now"
            if latest.get('main') is None or not views:
                continue
            if others:
                got, why = await asyncio.to_thread(relief.measure, rgb_of(latest['main'][0]), others, model)
            else:
                got, why = None, 'extra cameras stalled'
            if got is not None:
                encoder.relief = got
            log('rgbd.relief', person=person, views=1 + len(others), distance_cm=got and round(got[0], 1),
                k=got and round(got[1], 3), why=why, ms=round((time.monotonic() - started) * 1000))

    async def pump(track, person):
        latest, fresh = {}, asyncio.Event()
        encoder, source, published, frames, t0 = DepthEncoder(), None, None, 0, time.monotonic()
        tasks = [asyncio.create_task(newest(track, latest, 'main', fresh))]
        if relief_args:
            tasks.append(asyncio.create_task(fusing(person, latest, encoder)))
        try:
            while True:
                await fresh.wait()
                fresh.clear()
                rgb = rgb_of(latest['main'][0])
                started = time.monotonic()
                packed = await asyncio.to_thread(frame_to_rgbd, rgb, model, encoder)
                if source is None:
                    source = rtc.VideoSource(packed.shape[1], packed.shape[0])
                    out = rtc.LocalVideoTrack.create_video_track(f'{RGBD_TRACK}@{person}', source)
                    published = await room.local_participant.publish_track(out, rtc.TrackPublishOptions(
                        source=rtc.TrackSource.SOURCE_UNKNOWN, video_codec=rtc.VideoCodec.VP8, simulcast=False))
                    log('rgbd.published', person=person, size=[packed.shape[1], packed.shape[0]])
                source.capture_frame(rtc.VideoFrame(packed.shape[1], packed.shape[0], rtc.VideoBufferType.RGBA,
                                                    packed.tobytes()))
                frames += 1
                if frames % 20 == 0:
                    log('rgbd.stats', person=person, fps=round(frames / (time.monotonic() - t0), 1),
                        frame_ms=round((time.monotonic() - started) * 1000))
        finally:
            for task in tasks:
                task.cancel()
            if published is not None and room.isconnected():
                try:
                    await room.local_participant.unpublish_track(published.sid)
                except Exception:  # the room may already have dropped it
                    pass

    def capture_of(participant):
        attrs = participant.attributes or {}
        return attrs.get('hermes.capture_of') if attrs.get('hermes.role') == 'capture' else None

    def want(publication, participant):
        if capture_of(participant) and publication.kind == rtc.TrackKind.KIND_VIDEO:
            publication.set_subscribed(True)

    @room.on('track_published')
    def _published(publication, participant):
        want(publication, participant)

    cameras = {}  # device identity -> (person, track, joined at, s): every subscribed capture camera
    readers, mains = {}, {}  # extra device identity -> task; person -> main device identity

    def arrange(person):
        """The person's earliest-joined camera is the main view (subscription order is arbitrary); the rest, if
        fusing, are extra views. Idempotent: reconciles the running tasks with that."""
        devices = sorted((joined, d) for d, (p, _, joined) in cameras.items() if p == person)
        main = devices[0][1] if devices else None
        if mains.get(person) != main:
            if person in pumps:
                pumps.pop(person).cancel()
            mains.pop(person, None)
            if main:
                if main in readers:
                    readers.pop(main).cancel()
                    extra.get(person, {}).pop(main, None)
                pumps[person], mains[person] = asyncio.create_task(pump(cameras[main][1], person)), main
                log('capture.view', person=person, device=main, main=True)
        for _, device in devices[1:]:
            if relief_args and device not in readers:
                readers[device] = asyncio.create_task(newest(cameras[device][1], extra.setdefault(person, {}), device))
                log('capture.view', person=person, device=device, main=False)

    @room.on('track_subscribed')
    def _subscribed(track, _publication, participant):
        person = capture_of(participant)
        if person:
            joined = participant.joined_at
            cameras[participant.identity] = (person, track, joined.timestamp() if joined else float('inf'))
            arrange(person)

    @room.on('participant_disconnected')
    def _left(participant):
        person, device = capture_of(participant), participant.identity
        if cameras.pop(device, None) is None:
            return
        if device in readers:
            readers.pop(device).cancel()
            extra.get(person, {}).pop(device, None)
        arrange(person)

    await room.connect(url, token, rtc.RoomOptions(auto_subscribe=False))
    log('room.connected', identity=room.local_participant.identity)
    for participant in room.remote_participants.values():
        for publication in participant.track_publications.values():
            want(publication, participant)
    await stop.wait()
    for task in [*pumps.values(), *readers.values()]:
        task.cancel()
    await room.disconnect()


def main(argv=None):
    from . import depth_assets
    from .server import Meetings, mint

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--state-dir', required=True)
    parser.add_argument('--baseline-cm', type=float, help='distance between the main and each extra camera; '
                        'turns on multi-view fusion')
    parser.add_argument('--hfov', type=float, default=68.0, help='cameras\' horizontal field of view, degrees')
    parser.add_argument('--fuse-every', type=float, default=5.0, help='seconds between relief measurements')
    a = parser.parse_args(argv)
    meeting = Meetings(a.state_dir)
    state, vendor = meeting.state(), depth_assets.verified()
    if not state.get('server_pid'):
        parser.error('no running local room in --state-dir')
    if not vendor:
        parser.error('fetch the depth model first: python -m hermes_meetings.depth_assets fetch')
    keys = meeting.keys()
    token = mint(keys['key'], keys['secret'], IDENTITY, state['room'], 'bot', name='Depth')
    model = DepthModel(vendor['depth_anything_v2_small_uint8.onnx'][0])

    async def go():
        stop = asyncio.Event()
        for sig in (signal.SIGTERM, signal.SIGINT):
            asyncio.get_running_loop().add_signal_handler(sig, stop.set)
        relief = {'baseline_cm': a.baseline_cm, 'hfov_deg': a.hfov} if a.baseline_cm else None
        await run(state['url'], token, model, stop, relief, a.fuse_every)

    asyncio.run(go())


if __name__ == '__main__':
    main()

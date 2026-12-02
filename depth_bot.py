"""T2 depth producer: capture-only cameras in, one rgbd track per person out.

A phone (or any second camera) joins with a signed capture invite that names whose camera it is: the token's
hermes.capture_of attribute (server.mint). This bot subscribes to those cameras, runs Depth Anything V2 Small with
ONNX Runtime on this machine, masks the person, packs color|depth exactly like web_assets/depth/rgbd.mjs and
publishes it as RGBD_TRACK@<person>. Viewers draw it on that person's tile with the same renderer as depth made in
a browser, so a phone that cannot run the model still gives 3D.

This first step uses one capture view per person, the first to join. Fusing several views (calibrate the phones
once, align their depth scales, fill what the main view cannot see) is the next step.

    pip install onnxruntime
    python -m hermes_meetings.depth_bot --state-dir DIR    # DIR of a running local room (meetings_start)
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
    """Python twin of DepthEncoder in rgbd.mjs: masked p2/p98 bounds smoothed over time, per-pixel EMA."""

    def __init__(self, grow=0.5, shrink=0.05, pixel=0.5):
        self.grow, self.shrink, self.pixel = grow, shrink, pixel
        self.lo = self.hi = None
        self.prev = None

    def encode(self, depth, mask):
        if mask.sum() < 2 or depth[mask].max() <= depth[mask].min():
            self.prev = None
            return np.zeros(depth.shape, np.uint8)
        lo, hi = np.percentile(depth[mask], [2, 98])
        follow = lambda old, v, widening: v if old is None else old + (v - old) * (self.grow if widening else self.shrink)
        self.lo = follow(self.lo, lo, self.lo is not None and lo < self.lo)
        self.hi = follow(self.hi, hi, self.hi is not None and hi > self.hi)
        s = np.clip((depth - self.lo) / max(1e-6, self.hi - self.lo), 0, 1)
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
        self.session = ort.InferenceSession(str(path), providers=ort.get_available_providers())

    def __call__(self, rgb):
        x = ((rgb.astype(np.float32) / 255 - MEAN) / STD).transpose(2, 0, 1)[None]
        return self.session.run(None, {'pixel_values': np.ascontiguousarray(x)})[0][0]


def frame_to_rgbd(rgb, model, encoder):
    scale = min(1.0, HALF_HEIGHT / rgb.shape[0])
    half_w, half_h = (max(2, round(n * scale / 2) * 2) for n in (rgb.shape[1], rgb.shape[0]))
    color = resize(rgb, half_w, half_h)
    depth = model(resize(color, *model_size(half_w, half_h)))
    return pack(color, encoder.encode(depth, person_mask(depth)))


async def run(url, token, model, stop):
    from livekit import rtc

    room = rtc.Room()
    pumps = {}  # person identity -> task

    async def pump(track, person):
        stream = rtc.VideoStream(track)
        latest, fresh = [None], asyncio.Event()

        async def read():  # keep only the newest frame: depth is slower than the camera
            async for event in stream:
                latest[0] = event.frame
                fresh.set()

        reader = asyncio.create_task(read())
        encoder, source, published, frames, t0 = DepthEncoder(), None, None, 0, time.monotonic()
        try:
            while True:
                await fresh.wait()
                fresh.clear()
                rgba = latest[0].convert(rtc.VideoBufferType.RGBA)
                rgb = np.frombuffer(rgba.data, np.uint8).reshape(rgba.height, rgba.width, 4)[..., :3]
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
            reader.cancel()
            await stream.aclose()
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

    @room.on('track_subscribed')
    def _subscribed(track, _publication, participant):
        person = capture_of(participant)
        if person and person not in pumps:
            pumps[person] = asyncio.create_task(pump(track, person))
            log('capture.view', person=person, device=participant.identity)

    @room.on('participant_disconnected')
    def _left(participant):
        person = capture_of(participant)
        if person in pumps:
            pumps.pop(person).cancel()

    await room.connect(url, token, rtc.RoomOptions(auto_subscribe=False))
    log('room.connected', identity=room.local_participant.identity)
    for participant in room.remote_participants.values():
        for publication in participant.track_publications.values():
            want(publication, participant)
    await stop.wait()
    for task in pumps.values():
        task.cancel()
    await room.disconnect()


def main(argv=None):
    from . import depth_assets
    from .server import Meetings, mint

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--state-dir', required=True)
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
        await run(state['url'], token, model, stop)

    asyncio.run(go())


if __name__ == '__main__':
    main()

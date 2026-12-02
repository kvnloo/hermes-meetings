import json
import unittest
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import numpy as np

from .depth_bot import RGBD_TRACK, SURFACE_MIN, DepthEncoder, frame_to_rgbd, pack, person_mask
from .server import mint
from .web import issue_invite, verify_token

KEYS = {'key': 'test', 'secret': '***'}
STATE = {'owner': 'meeting-owner', 'room': 'test-room', 'mode': 'loopback', 'ip': '127.0.0.1',
         'url': 'ws://127.0.0.1:7880', 'port': 7880}


def scene(h=196, w=266):
    """A near blob (the person) in front of a far wall."""
    yy, xx = np.mgrid[:h, :w]
    r = np.hypot((xx - w / 2) / (w / 3), (yy - h / 2) / (h / 2.5))
    return np.where(r < 1, 10 + 5 * (1 - r * r), 2 + 0.1 * np.sin(xx / 7)).astype(np.float32), r < 1


class PackTests(unittest.TestCase):
    def test_same_wire_shape_as_the_browser_sender(self):
        self.assertEqual(RGBD_TRACK, 'rgbd:sbs-rgb-y8:v1')  # web_assets/depth/rgbd.mjs
        color = np.full((360, 480, 3), (200, 10, 30), np.uint8)
        codes = np.zeros((196, 266), np.uint8)
        codes[50:150, 80:180] = 240
        out = pack(color, codes)
        self.assertEqual(out.shape, (360, 960, 4))
        self.assertTrue((out[:, :480, :3] == (200, 10, 30)).all())
        right = out[:, 480:, :3]
        self.assertTrue((right[..., 0] == right[..., 1]).all() and (right[..., 1] == right[..., 2]).all())
        self.assertEqual(int(right[180, 240, 0]), 240)
        self.assertEqual(int(right[5, 5, 0]), 0)
        self.assertTrue((out[..., 3] == 255).all())

    def test_person_mask_takes_the_near_mode(self):
        depth, truth = scene()
        self.assertGreater((person_mask(depth) == truth).mean(), 0.98)

    def test_encoder_masks_background_and_is_stable(self):
        depth, mask = scene()
        enc = DepthEncoder()
        a = enc.encode(depth, mask)
        self.assertTrue((a[~mask] == 0).all())
        self.assertGreaterEqual(int(a[mask].min()), SURFACE_MIN)
        self.assertGreater(int(a[98, 133]), 240)
        np.testing.assert_array_equal(enc.encode(depth, mask), a)

    def test_camera_frame_becomes_one_packed_frame_from_that_same_frame(self):
        frame = np.random.default_rng(1).integers(0, 255, (480, 640, 3), np.uint8)
        seen = []

        def model(small):
            seen.append(small.shape)
            return scene(*small.shape[:2])[0]

        out = frame_to_rgbd(frame, model, DepthEncoder())
        self.assertEqual(out.shape, (360, 960, 4))
        self.assertEqual(seen, [(196, 266, 3)])
        self.assertEqual(int(out[180, 720, 0]) > 200, True)  # person centre is near
        self.assertEqual(int(out[5, 485, 0]), 0)  # wall is masked


class CaptureRoleTests(unittest.TestCase):
    """A phone joins as an extra camera for one person: camera only, sees nothing, can't be repointed."""

    def claims(self, token):
        return verify_token(token, KEYS, STATE)

    def test_capture_token_grants_camera_only_and_names_its_person(self):
        claims = self.claims(mint(KEYS['key'], KEYS['secret'], 'meeting-owner#cam-1', STATE['room'], 'capture',
                                  capture_of='meeting-owner'))
        self.assertEqual(claims['attributes'], {'hermes.role': 'capture', 'hermes.capture_of': 'meeting-owner'})
        self.assertEqual(claims['video']['canPublishSources'], ['camera'])
        self.assertFalse(claims['video']['canSubscribe'])
        self.assertFalse(claims['video']['canPublishData'])
        self.assertFalse(claims['video']['canUpdateOwnMetadata'])
        for role, of in (('capture', ''), ('full', 'meeting-owner')):
            with self.subTest(role=role), self.assertRaises(ValueError):
                mint(KEYS['key'], KEYS['secret'], 'x', STATE['room'], role, capture_of=of)

    def test_capture_invite_defaults_to_the_owner_and_gets_its_own_identity(self):
        meeting = SimpleNamespace(state=lambda: STATE, owns=lambda *_: True, keys=lambda: KEYS)
        result = issue_invite(meeting, 'http://127.0.0.1:9555', 'Kitchen phone', 'capture')
        claims = self.claims(parse_qs(urlsplit(result['link']).fragment)['token'][0])
        self.assertRegex(claims['sub'], r'^meeting-owner#cam-[0-9a-f]{8}$')
        self.assertEqual(claims['attributes']['hermes.capture_of'], 'meeting-owner')
        other = issue_invite(meeting, 'http://127.0.0.1:9555', '', 'capture', capture_of='guest-abc')
        self.assertEqual(self.claims(parse_qs(urlsplit(other['link']).fragment)['token'][0])['attributes']
                         ['hermes.capture_of'], 'guest-abc')
        with self.assertRaises(ValueError):
            issue_invite(meeting, 'http://127.0.0.1:9555', '', 'capture', capture_of='"><script>')

    def test_full_guests_may_publish_the_rgbd_track_and_the_bot_may_publish_for_others(self):
        def body(token):
            part = token.split('.')[1]
            return json.loads(__import__('base64').urlsafe_b64decode(part + '=' * (-len(part) % 4)))
        full, bot = body(mint('k', 's', 'guest-a', 'r', 'full')), body(mint('k', 's', 'hermes-depth', 'r', 'bot'))
        self.assertIn('unknown', full['video']['canPublishSources'])
        self.assertIn('unknown', bot['video']['canPublishSources'])

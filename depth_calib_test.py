import unittest

import numpy as np

from .depth_calib import IntrinsicsCalibration, RigCalibration, angle_between
from .depth_fusion import Camera, board

W, H = 640, 480
ART = (700, 560)  # exactly the 5x4 squares, drawn with no margin: 30 x 24 cm below


def K_for(hfov):
    f = W / 2 / np.tan(np.radians(hfov) / 2)
    return np.array([[f, 0, W / 2], [0, f, H / 2], [0, 0, 1]])


def board_corners(tilt_deg, yaw_deg, dist, shift=(0.0, 0.0)):
    """The 30 x 24 cm board's four corners in the main camera's frame, tilted about x then yaw about y."""
    a, b = np.radians(tilt_deg), np.radians(yaw_deg)
    Rx = np.array([[1, 0, 0], [0, np.cos(a), -np.sin(a)], [0, np.sin(a), np.cos(a)]])
    Ry = np.array([[np.cos(b), 0, np.sin(b)], [0, 1, 0], [-np.sin(b), 0, np.cos(b)]])
    local = np.array([[-15, -12, 0], [15, -12, 0], [15, 12, 0], [-15, 12, 0]], float)
    return local @ (Ry @ Rx).T + [shift[0], shift[1], dist]


def look(cam, corners, rng, noise):
    """What `cam` sees of the board: warped art, blurred, with sensor noise."""
    import cv2
    uv, _ = cam.project(corners)
    h = cv2.getPerspectiveTransform(np.float32([[0, 0], [ART[0], 0], [ART[0], ART[1]], [0, ART[1]]]),
                                    uv.astype(np.float32))
    art = board().generateImage(ART, marginSize=0)
    img = cv2.warpPerspective(art, h, (W, H), flags=cv2.INTER_AREA, borderValue=128).astype(np.float32)
    img = cv2.GaussianBlur(img, (0, 0), 0.8) + rng.normal(0, noise, img.shape)
    return np.repeat(np.clip(img, 0, 255).astype(np.uint8)[..., None], 3, 2)


def side(K, baseline=40.0, z_look=90.0):
    angle = np.arctan2(baseline, z_look)
    c, s = np.cos(angle), np.sin(angle)
    R = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
    return Camera(K, R, -R @ np.array([baseline, 0, 0]))


class RigAveragingTests(unittest.TestCase):
    def test_averaging_board_looks_beats_the_pose_from_one_look(self):
        K = K_for(68.0)
        main, other = Camera(K, np.eye(3), np.zeros(3)), side(K)
        rng = np.random.default_rng(5)
        placements = [(-8, -10, 90), (6, 12, 95), (-12, 4, 85), (10, -6, 92), (0, 14, 88), (-5, -14, 96),
                      (8, 8, 90), (-10, 10, 94)]
        single, rig = [], RigCalibration(baseline=40.0)
        for tilt, yaw, dist in placements:
            c = board_corners(tilt, yaw, dist)
            m, o = look(main, c, rng, 6.0), look(other, c, rng, 6.0)
            one = RigCalibration(baseline=40.0)
            if one.add('p', m, K, o, K) and rig.add('p', m, K, o, K):
                single.append(angle_between(one.camera('p', K)[0].R, other.R))
        self.assertGreaterEqual(len(single), 6)
        got, near, info = rig.camera('p', K)
        avg = angle_between(got.R, other.R)
        self.assertLess(avg, np.mean(single))
        self.assertLess(avg, 1.0)
        self.assertAlmostEqual(float(np.linalg.norm(got.t)), 40.0, places=3)  # metric from the baseline
        self.assertEqual(info['of'], len(single))

    def test_a_wild_look_does_not_move_the_pose(self):
        K = K_for(68.0)
        main, other = Camera(K, np.eye(3), np.zeros(3)), side(K)
        rng = np.random.default_rng(2)
        rig = RigCalibration(baseline=40.0)
        for tilt, yaw in [(-8, -10), (6, 12), (-12, 4), (10, -6), (0, 14)]:
            c = board_corners(tilt, yaw, 90)
            rig.add('p', look(main, c, rng, 4.0), K, look(other, c, rng, 4.0), K)
        good = rig.camera('p', K)[0]
        # the phone was bumped for one look: its look is 20 degrees off
        bumped = Camera(K, np.array([[np.cos(.35), 0, np.sin(.35)], [0, 1, 0], [-np.sin(.35), 0, np.cos(.35)]]) @ other.R,
                        other.t)
        c = board_corners(3, 3, 90)
        rig.add('p', look(main, c, rng, 4.0), K, look(bumped, c, rng, 4.0), K)
        after = rig.camera('p', K)
        self.assertLess(angle_between(after[0].R, good.R), 0.5)
        self.assertEqual(after[2]['looks'], 5)  # the bumped look was dropped
        rig.forget('p')
        self.assertIsNone(rig.camera('p', K))


class IntrinsicsTests(unittest.TestCase):
    def views(self, hfov, n, rng):
        K = K_for(hfov)
        cam = Camera(K, np.eye(3), np.zeros(3))
        for tilt, yaw, dist in [(-20, -15, 60), (15, 20, 75), (-5, 25, 50), (25, -10, 65), (0, -25, 70), (10, 5, 55)][:n]:
            yield look(cam, board_corners(tilt, yaw, dist), rng, 3.0)

    def test_field_of_view_is_recovered_from_tilted_board_views(self):
        cal, rng = IntrinsicsCalibration(), np.random.default_rng(1)
        for img in self.views(68.0, 6, rng):
            cal.add(img, hfov_guess=80.0)  # the flag is 12 degrees off
        got = cal.solve(80.0)
        self.assertIsNotNone(got)
        self.assertAlmostEqual(got[0], 68.0, delta=2.0)
        self.assertLess(got[1], 1.0)

    def test_one_board_pose_cannot_pin_the_focal_length(self):
        cal, rng = IntrinsicsCalibration(), np.random.default_rng(1)
        K = K_for(68.0)
        img = look(Camera(K, np.eye(3), np.zeros(3)), board_corners(10, 10, 60), rng, 3.0)
        kept = [cal.add(img, 80.0) for _ in range(8)]  # the same still board, seen again and again
        self.assertEqual(sum(kept), 1)
        self.assertIsNone(cal.solve(80.0))


class BotWiringTests(unittest.TestCase):
    def test_bot_averages_every_board_look_and_keeps_the_baseline(self):
        from .depth_bot import Relief
        K = K_for(68.0)
        main, other = Camera(K, np.eye(3), np.zeros(3)), side(K)
        rng = np.random.default_rng(4)
        relief = Relief(baseline_cm=40.0, hfov_deg=68.0)
        for tilt, yaw in [(-8, -10), (6, 12), (-12, 4)]:
            c = board_corners(tilt, yaw, 90)
            got, why = relief.measure(look(main, c, rng, 4.0), {'phone': look(other, c, rng, 4.0)}, model=None)
            self.assertEqual((got, why), (None, 'board in view'))
        self.assertEqual(relief.rig.count('phone'), 3)
        self.assertAlmostEqual(float(np.linalg.norm(relief.poses['phone'].t)), 40.0, places=3)
        self.assertLess(angle_between(relief.poses['phone'].R, other.R), 1.5)
        self.assertAlmostEqual(relief.near, 90.0, delta=9.0)


if __name__ == '__main__':
    unittest.main()

import unittest

import numpy as np

from .depth_bot import DepthEncoder, SURFACE_MIN
from .depth_fusion import DEPTH_RANGE, Camera, board, encode_relief, fuse, relief_scale, rig_pose

W, H, F = 266, 196, 260.0
K = np.array([[F, 0, W / 2], [0, F, H / 2], [0, 0, 1]])


def scene(z_person=60.0, bump=8.0, seed=3):
    """A textured head-sized bump (the person) in front of a textured wall, as the main camera sees it."""
    import cv2
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:H, 0:W].astype(float)
    r = np.hypot((xx - W / 2) / 70, (yy - H / 2) / 85)
    mask = r < 1
    z = np.where(mask, z_person + bump * (r ** 2), 110.0)
    texture = cv2.GaussianBlur(rng.uniform(0, 255, (H, W)).astype(np.float32), (0, 0), 1.2)
    return z, mask, np.repeat(texture[..., None], 3, 2)


def render(z, texture, cam, up=3):
    """Forward-splat the main view's textured surface into another camera (z-buffered, supersampled)."""
    import cv2
    zs = cv2.resize(z, (W * up, H * up), interpolation=cv2.INTER_LINEAR)
    ts = cv2.resize(texture[..., 0], (W * up, H * up), interpolation=cv2.INTER_LINEAR)
    yy, xx = np.mgrid[0:H * up, 0:W * up].astype(float)
    rays = np.stack([(xx + 0.5) / up - 0.5, (yy + 0.5) / up - 0.5, np.ones_like(xx)], -1) @ np.linalg.inv(K).T
    p = (rays * zs[..., None]).reshape(-1, 3) @ cam.R.T + cam.t
    uv = p @ cam.K.T
    px = np.round(uv[:, :2] / uv[:, 2:3]).astype(int)
    ok = (px[:, 0] >= 0) & (px[:, 1] >= 0) & (px[:, 0] < W) & (px[:, 1] < H)
    order = np.argsort(-p[ok, 2])  # far first, near overwrites
    out = np.zeros((H, W), np.float32)
    out[px[ok][order, 1], px[ok][order, 0]] = ts.ravel()[ok][order]
    return np.repeat(out[..., None], 3, 2)


def side_camera(baseline=20.0, z_look=60.0):
    """A camera `baseline` cm to the right, turned to look at the person."""
    angle = np.arctan2(baseline, z_look)
    c, s = np.cos(angle), np.sin(angle)
    R = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
    return Camera(K, R, -R @ np.array([baseline, 0, 0]))


class FusionTests(unittest.TestCase):
    """A second view measures what one view can only guess: the person's distance and real amount of relief."""

    def check(self, bump):
        z, mask, texture = scene(bump=bump)
        other = side_camera()
        monocular = 3.0 / z + 0.02  # relative inverse depth, unknown scale and shift, like Depth Anything
        fused = fuse(texture, Camera(K, np.eye(3), np.zeros(3)), monocular, mask, [(render(z, texture, other), other)],
                     30.0, 300.0)
        self.assertIsNotNone(fused)
        self.assertAlmostEqual(fused.z_mid, float(np.median(z[mask])), delta=0.02 * np.median(z[mask]))
        true = np.percentile(z[mask], 98) - np.percentile(z[mask], 2)
        got = np.nanpercentile(fused.depth[mask], 98) - np.nanpercentile(fused.depth[mask], 2)
        self.assertAlmostEqual(got, true, delta=0.25 * true)
        self.assertGreater(fused.score, fused.flat_score)
        return fused

    def test_second_view_measures_shallow_and_deep_relief(self):
        shallow, deep = self.check(bump=5.0), self.check(bump=12.0)
        self.assertGreater(deep.k, 1.8 * shallow.k)  # one view would draw both over the same DEPTH_RANGE

    def test_views_that_do_not_see_the_same_surface_give_no_answer(self):
        z, mask, texture = scene()
        _, _, unrelated = scene(seed=9)
        self.assertIsNone(fuse(texture, Camera(K, np.eye(3), np.zeros(3)), 3.0 / z, mask,
                               [(unrelated, side_camera())], 30.0, 300.0))

    def test_board_seen_by_both_cameras_gives_the_second_cameras_pose(self):
        import cv2
        art = board().generateImage((700, 560), marginSize=0)  # exactly the 5x4 squares: 35 x 28 cm below
        cams = Camera(K * [[2.4], [2.4], [1]], np.eye(3), np.zeros(3)), side_camera(baseline=25.0, z_look=70.0)
        cams = cams[0], Camera(cams[0].K, cams[1].R, cams[1].t)
        # The board 70 cm away, 35 cm wide, facing between the two cameras.
        tilt = np.arctan2(12.5, 70.0)
        Rb = np.array([[np.cos(tilt), 0, -np.sin(tilt)], [0, 1, 0], [np.sin(tilt), 0, np.cos(tilt)]])
        corners = np.array([[-17.5, -14, 0], [17.5, -14, 0], [17.5, 14, 0], [-17.5, 14, 0]]) @ Rb.T + [0, 0, 70]
        views = []
        for cam in cams:
            uv, _ = cam.project(corners)
            H_ = cv2.getPerspectiveTransform(np.float32([[0, 0], [700, 0], [700, 560], [0, 560]]), uv.astype(np.float32))
            views.append(cv2.warpPerspective(art, H_, (2 * W, 2 * H), borderValue=128))
        got, near = rig_pose(views[0], cams[0].K, views[1], cams[1].K, baseline=25.0)
        # Where the person sits, roughly: only bounds fusion's search (0.75x..1.5x), so 10% is plenty.
        self.assertAlmostEqual(near, float(np.linalg.norm(corners.mean(0))), delta=7.0)
        # One look at a 12-corner board pins the pose to about 2 degrees (measured: 1.3 here, 2.2 on Panoptic).
        self.assertLess(np.degrees(np.arccos(np.clip((np.trace(got.R @ cams[1].R.T) - 1) / 2, -1, 1))), 2.0)
        np.testing.assert_allclose(got.t, cams[1].t, atol=1.5)  # cm
        self.assertIsNone(rig_pose(views[0], cams[0].K, np.full_like(views[1], 128), cams[1].K))


class ReliefEncodingTests(unittest.TestCase):
    def test_measured_relief_sets_how_deep_the_viewer_draws_the_person(self):
        z, mask, _ = scene(bump=8.0)
        monocular = 3.0 / z

        def spread(relief):
            enc = DepthEncoder()
            enc.relief = relief
            codes = enc.encode(monocular, mask).astype(float)
            return np.percentile(codes[mask], 98) - np.percentile(codes[mask], 2)

        guess, half = spread(None), spread((60.0, 0.5))
        self.assertAlmostEqual(spread((60.0, 1.0)), guess, delta=0.1 * guess)  # k = 1 is the single-view guess
        self.assertAlmostEqual(half, guess / 2, delta=0.1 * guess)

    def test_metric_depth_encodes_on_the_viewer_scale(self):
        z = np.array([[55.0, 75.0, 90.0] + [50.0] * 60])  # nearest = p2 of the person, robust to stray pixels
        mask = np.ones(z.shape, bool)
        mask[0, 2] = False
        codes = encode_relief(z, mask)
        per_cm = (255 - SURFACE_MIN) / DEPTH_RANGE
        self.assertEqual(int(codes[0, 3]), 255)
        self.assertAlmostEqual(int(codes[0, 0]), 255 - 5 * per_cm, delta=1)
        self.assertEqual(int(codes[0, 1]), SURFACE_MIN)
        self.assertEqual(int(codes[0, 2]), 0)
        self.assertAlmostEqual(float(relief_scale(np.arange(101.0), np.ones(101, bool))[50]), 0.0)

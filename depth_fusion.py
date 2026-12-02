"""T2: fuse several camera views of one person into better depth for the main view.

Monocular depth (Depth Anything V2) gives good shape, but its distance and amount of relief are unknown (an affine
function of inverse depth); the single-view encoding guesses the relief by stretching the person over DEPTH_RANGE.
Extra cameras at other angles measure both:

1. calibrate once: hold up a ChArUco board where you sit, so every camera sees it (rig_pose;
   `python -m hermes_meetings.depth_fusion board OUT.png` draws it, to show on a screen or print). That gives each
   extra camera's pose relative to the main one, and roughly where the person is, which rules out false matches
   at other distances; the measured distance between the cameras sets metric scale. Poses from the scene alone are
   not reliable here: a person in front of a flat wall is a degenerate scene for the essential matrix (31 degrees
   wrong on test footage).
2. per frame, fuse searches the two unknowns (distance, relief) for the candidate depth map under which the other
   views, warped into the main one, agree best (local NCC pooled over every textured person pixel). Per-pixel
   stereo is too weak here: across 25 degrees, skin and fabric match at NCC ~0.15 at the true depth.
3. encode_relief writes the metric relief on the scale the viewer already draws.

The output is still one depth map for the main view: the rgbd shape stays 2.5D, so surfaces only the extra views
see are not added. Needs numpy; OpenCV for warping and calibration. Units are the cameras' (cm in the tests).
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

SURFACE_MIN = 24  # web_assets/depth/rgbd.mjs
DEPTH_RANGE = 25.0  # cm; web_assets/depth/view-math.mjs DEPTH_RANGE_CM


@dataclass(frozen=True)
class Camera:
    """Pinhole camera: x_cam = R @ x_world + t; pixel = K @ x_cam."""
    K: np.ndarray
    R: np.ndarray
    t: np.ndarray

    @property
    def center(self):
        return -self.R.T @ self.t

    def project(self, X):
        Xc = X @ self.R.T + self.t
        uv = Xc @ self.K.T
        return uv[:, :2] / uv[:, 2:3], Xc[:, 2]

    def resized(self, sx, sy, dx=0.0, dy=0.0):
        """The same camera seen through a crop at (dx, dy) followed by a resize by (sx, sy)."""
        K = self.K.copy()
        K[0, 2] -= dx
        K[1, 2] -= dy
        return Camera(np.diag([sx, sy, 1.0]) @ K, self.R, self.t)


BOARD = {'squares': (5, 4), 'square': 4.0, 'marker': 3.0}  # few, big squares: readable from across a room


def board():
    import cv2
    aruco = cv2.aruco
    return aruco.CharucoBoard(BOARD['squares'], BOARD['square'], BOARD['marker'],
                              aruco.getPredefinedDictionary(aruco.DICT_4X4_50))


def board_pose(rgb, K, min_corners=8):
    """(R, t, corners) of the calibration board in this camera (x_cam = R x_board + t), or None if not seen."""
    import cv2
    b = board()
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY) if rgb.ndim == 3 else rgb
    corners, ids, _, _ = cv2.aruco.CharucoDetector(b).detectBoard(gray)
    if ids is None or len(ids) < min_corners:
        return None
    obj, img = b.matchImagePoints(corners, ids)
    ok, rvec, tvec = cv2.solvePnP(obj, img, K, None)
    return (cv2.Rodrigues(rvec)[0], tvec.ravel(), len(ids)) if ok else None


def rig_pose(main_rgb, K_main, other_rgb, K_other, baseline=None):
    """(camera, board distance): the other camera in the main camera's frame, and how far the board was from the
    main camera, from one moment where both see the board. With baseline (the measured distance between the
    cameras) both are metric; otherwise in board units. None if either camera misses the board."""
    a, b = board_pose(main_rgb, K_main), board_pose(other_rgb, K_other)
    if a is None or b is None:
        return None
    R = b[0] @ a[0].T
    t = b[1] - R @ a[1]
    scale = baseline / np.linalg.norm(t) if baseline else 1.0
    centre = a[0] @ (np.array([*BOARD['squares'], 0.0]) * BOARD['square'] / 2) + a[1]
    return Camera(K_other, R, t * scale), float(np.linalg.norm(centre) * scale)


def relative(cam_a, cam_b):
    """(R, t) taking main-camera coordinates to camera b's."""
    R = cam_b.R @ cam_a.R.T
    return R, cam_b.t - R @ cam_a.t


def sample(image, uv):
    """Bilinear sample of a 2-D map at pixel coordinates (x, y); NaN outside."""
    h, w = image.shape
    x, y = uv[:, 0], uv[:, 1]
    ok = (x >= 0) & (y >= 0) & (x <= w - 1) & (y <= h - 1)
    x0 = np.clip(np.floor(x).astype(int), 0, w - 2)
    y0 = np.clip(np.floor(y).astype(int), 0, h - 2)
    fx, fy = np.clip(x - x0, 0, 1), np.clip(y - y0, 0, 1)
    v = (image[y0, x0] * (1 - fx) * (1 - fy) + image[y0, x0 + 1] * fx * (1 - fy)
         + image[y0 + 1, x0] * (1 - fx) * fy + image[y0 + 1, x0 + 1] * fx * fy)
    return np.where(ok, v, np.nan)


def _gray(img):
    return img.astype(np.float32).mean(axis=2) if img.ndim == 3 else img.astype(np.float32)


def _ncc(a, b, valid, win=7):
    """Local normalized cross-correlation of two images; -1 where the window is not fully valid."""
    import cv2
    box = lambda x: cv2.blur(x, (win, win))
    ma, mb = box(a), box(b)
    va, vb = box(a * a) - ma * ma, box(b * b) - mb * mb
    ncc = (box(a * b) - ma * mb) / np.sqrt(np.maximum(va * vb, 1e-6))
    return np.where(box(valid) > 0.99, ncc, -1.0), va


def relief_scale(depth, mask):
    """The monocular map normalized over the person: 0 at the median, +-0.5 at p98/p2 (bigger = nearer)."""
    lo, mid, hi = np.percentile(depth[mask], [2, 50, 98])
    return (depth - mid) / max(hi - lo, 1e-9)


def depth_from(dn, z_mid, k, range_=DEPTH_RANGE):
    """Metric depth: median at z_mid, the person's p2..p98 spread over k * range_ cm (k = 1 is the single-view
    encoding's guess), affine in inverse depth like the model's output."""
    a = k * (1 / (z_mid - range_ / 2) - 1 / (z_mid + range_ / 2))
    return 1 / np.maximum(1 / z_mid + a * dn, 1e-6)


class _Photo:
    """Photometric agreement of the main view with every other view for a candidate depth map."""

    def __init__(self, main_img, main_cam, mask, others, min_texture=25.0):
        self.a = _gray(main_img)
        h, w = self.a.shape
        ys, xs = np.mgrid[0:h, 0:w].astype(np.float64)
        self.rays = np.stack([xs, ys, np.ones_like(xs)], -1) @ np.linalg.inv(main_cam.K).T
        self.views = [(_gray(img), relative(main_cam, cam), cam.K) for img, cam in others]
        _, texture = _ncc(self.a, self.a, np.ones_like(self.a))
        self.use = mask & (texture > min_texture)

    def __call__(self, z):
        import cv2
        cv2.setNumThreads(2)  # runs beside live video: never take every core
        scores = []
        X, Y, Z = (self.rays[..., i] * z for i in range(3))
        for b, (R, t), K_b in self.views:
            # Elementwise 3x3 transforms (a BLAS matmul here would fan out over every core).
            P = [R[i, 0] * X + R[i, 1] * Y + R[i, 2] * Z + t[i] for i in range(3)]
            u = [K_b[i, 0] * P[0] + K_b[i, 1] * P[1] + K_b[i, 2] * P[2] for i in range(3)]
            w = np.maximum(u[2], 1e-6)
            wb = cv2.remap(b, (u[0] / w).astype(np.float32), (u[1] / w).astype(np.float32), cv2.INTER_LINEAR,
                           borderMode=cv2.BORDER_CONSTANT, borderValue=-1)
            ncc, _ = _ncc(self.a, wb, (wb >= 0).astype(np.float32))
            seen = self.use & (ncc > -1)
            scores.append(float(ncc[seen].mean()) if seen.sum() > 100 else -1.0)
        return float(np.mean(scores))


@dataclass
class Fused:
    depth: np.ndarray   # metric depth of the main view, NaN off the person
    z_mid: float        # the person's median distance
    k: float            # relief relative to the single-view guess (1 = DEPTH_RANGE over the person's p2..p98)
    score: float        # mean local NCC with the other views at the chosen depth (1 = perfect agreement)
    flat_score: float   # the same with relief k = 0: how much the relief itself explains


def fuse(main_img, main_cam, depth, mask, others, z_lo, z_hi, *, min_contrast=0.08, step=0.01):
    """Metric depth for the main view: the monocular map's shape, with its distance and amount of relief chosen so
    the other views agree photometrically (two unknowns, pooled over every textured person pixel). Coarse to fine:
    distance in steps of `step` (relative), then distance x relief. Returns Fused, or None when no distance stands
    out (peak NCC under min_contrast above the sweep's median: the views do not see the same surface)."""
    dn = relief_scale(depth, mask)
    photo = _Photo(main_img, main_cam, mask, others)
    if photo.use.sum() < 500:
        return None
    sweep = [(photo(depth_from(dn, z, 1.0)), z) for z in np.geomspace(z_lo, z_hi, int(np.log(z_hi / z_lo) / step) + 1)]
    best = max(sweep)
    if best[0] - np.median([s for s, _ in sweep]) < min_contrast:
        return None
    z_mid, k = best[1], 1.0
    for z_span, ks in ((0.08, np.geomspace(0.1, 6, 25)), (0.02, None)):
        zs = z_mid * (1 + np.linspace(-z_span, z_span, 17))
        ks = ks if ks is not None else k * np.geomspace(0.8, 1.25, 9)
        score, z_mid, k = max((photo(depth_from(dn, z, kk)), z, kk) for z in zs for kk in ks)
    return Fused(np.where(mask, depth_from(dn, z_mid, k), np.nan), float(z_mid), float(k), score,
                 photo(depth_from(dn, z_mid, 0.0)))


def encode_relief(z, mask, range_=DEPTH_RANGE):
    """Metric depth -> rgbd depth codes on the viewer's scale: nearest surface 255, range_ behind it SURFACE_MIN."""
    valid = mask & np.isfinite(z)
    if not valid.any():
        return np.zeros(z.shape, np.uint8)
    near = np.percentile(z[valid], 2)
    s = np.clip(1 - (z - near) / range_, 0, 1)
    return np.where(valid, np.round(SURFACE_MIN + s * (255 - SURFACE_MIN)), 0).astype(np.uint8)


if __name__ == '__main__':
    import sys
    if sys.argv[1:2] != ['board'] or len(sys.argv) != 3:
        sys.exit('python -m hermes_meetings.depth_fusion board OUT.png   # the calibration board, to show or print')
    import cv2
    cv2.imwrite(sys.argv[2], board().generateImage((1400, 1000), marginSize=40))
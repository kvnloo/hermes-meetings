"""T2 calibration that gets better the longer the board is seen.

depth_fusion.rig_pose reads the board once: about 2 degrees of pose error and ~8% distance bias on real footage.
Two things here fix that, both on the same data shape (nothing on the wire changes):

- RigCalibration keeps every moment where the main camera and an extra camera both saw the board and averages
  them: rotation by the chordal mean (SVD), direction of the baseline by the mean unit vector, board distance by
  the median. Outliers (a blurred frame, a half-seen board) are dropped against the median first. Moving the
  board between looks is fine and helps: the pose between the two cameras does not depend on where the board is.
- IntrinsicsCalibration estimates a phone's focal length from its own board views, instead of trusting --hfov.
  A flat board seen from ONE pose cannot pin the focal length, so it only answers once it holds views at
  different tilts and distances (and the reprojection error is small); until then the caller keeps its flag value.

Needs numpy and OpenCV (aruco).
"""
from __future__ import annotations

import numpy as np

from .depth_fusion import BOARD, Camera, board, board_pose


def angle_between(Ra, Rb):
    """Degrees of rotation taking Ra to Rb."""
    return float(np.degrees(np.arccos(np.clip((np.trace(Ra @ Rb.T) - 1) / 2, -1, 1))))


def _rot_mean(Rs, w):
    """Chordal L2 mean of rotation matrices: the rotation closest to their weighted sum."""
    M = sum(wi * R for R, wi in zip(Rs, w))
    U, _, Vt = np.linalg.svd(M)
    return U @ np.diag([1, 1, np.sign(np.linalg.det(U @ Vt))]) @ Vt


class RigCalibration:
    """Pose of each extra camera relative to the main one, averaged over every board look, metric via the baseline."""

    def __init__(self, baseline, keep=24, outlier_deg=3.0):
        self.baseline, self.keep, self.outlier_deg = baseline, keep, outlier_deg
        self.looks = {}  # device -> [(R, unit direction of t, board distance / |t|, corners seen)]

    def add(self, device, main_rgb, K_main, other_rgb, K_other, min_corners=8):
        """Record one look. False if either camera did not see the board."""
        a, b = board_pose(main_rgb, K_main, min_corners), board_pose(other_rgb, K_other, min_corners)
        if a is None or b is None:
            return False
        R = b[0] @ a[0].T
        t = b[1] - R @ a[1]
        norm = float(np.linalg.norm(t))
        if norm < 1e-9:
            return False
        centre = a[0] @ (np.array([*BOARD['squares'], 0.0]) * BOARD['square'] / 2) + a[1]
        looks = self.looks.setdefault(device, [])
        looks.append((R, t / norm, float(np.linalg.norm(centre)) / norm, min(a[2], b[2])))
        del looks[:-self.keep]
        return True

    def count(self, device):
        return len(self.looks.get(device, []))

    def forget(self, device):
        self.looks.pop(device, None)

    def camera(self, device, K_other):
        """(Camera, board distance, info) from every look so far, or None. info: looks used, rotation spread (deg)."""
        looks = self.looks.get(device)
        if not looks:
            return None
        w = np.array([min(l[3], 20) for l in looks], float)  # more corners seen = more trusted
        Rs = [l[0] for l in looks]
        keep = np.ones(len(looks), bool)
        for _ in range(2):
            R0 = _rot_mean([r for r, k in zip(Rs, keep) if k], w[keep])
            dev = np.array([angle_between(r, R0) for r in Rs])
            limit = max(self.outlier_deg, 3 * float(np.median(dev[keep])))
            keep = dev <= limit
            if keep.sum() < max(1, len(looks) // 2):
                keep = dev <= np.sort(dev)[max(0, len(looks) // 2)]
        R = _rot_mean([r for r, k in zip(Rs, keep) if k], w[keep])
        u = sum(wi * l[1] for l, wi, k in zip(looks, w, keep) if k)
        u /= np.linalg.norm(u)
        near = float(np.median([l[2] for l, k in zip(looks, keep) if k])) * self.baseline
        spread = float(np.sqrt(np.mean(dev[keep] ** 2)))
        return Camera(K_other, R, u * self.baseline), near, {'looks': int(keep.sum()), 'of': len(looks),
                                                              'spread_deg': round(spread, 2)}


class IntrinsicsCalibration:
    """One phone's focal length from its own board views."""

    def __init__(self, min_views=5, max_rms=1.0, keep=30):
        self.min_views, self.max_rms, self.keep = min_views, max_rms, keep
        self.views = []   # (object points, image points, board rotation vector, board distance)
        self.size = None

    def add(self, rgb, hfov_guess, min_corners=10):
        """Record a board view if it is not a repeat of one already held. Returns True when kept."""
        import cv2
        h, w = rgb.shape[:2]
        self.size = (w, h)
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY) if rgb.ndim == 3 else rgb
        b = board()
        corners, ids, _, _ = cv2.aruco.CharucoDetector(b).detectBoard(gray)
        if ids is None or len(ids) < min_corners:
            return False
        obj, img = b.matchImagePoints(corners, ids)
        f = w / 2 / np.tan(np.radians(hfov_guess) / 2)
        K = np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]])
        ok, rvec, tvec = cv2.solvePnP(obj, img, K, None)
        if not ok:
            return False
        R = cv2.Rodrigues(rvec)[0]
        dist = float(np.linalg.norm(tvec))
        for _, _, R2, d2 in self.views:  # a board held still adds nothing: need tilt or distance changes
            if angle_between(R, R2) < 4.0 and abs(dist / d2 - 1) < 0.04:
                return False
        self.views.append((obj, img, R, dist))
        del self.views[:-self.keep]
        return True

    def solve(self, hfov_guess):
        """(hfov degrees, rms px) or None until the views are diverse enough and fit well."""
        import cv2
        if len(self.views) < self.min_views or self.size is None:
            return None
        tilts = [angle_between(v[2], np.eye(3)) for v in self.views]
        if max(tilts) - min(tilts) < 10.0:  # all looks from the same direction: focal length is unobservable
            return None
        w, h = self.size
        f0 = w / 2 / np.tan(np.radians(hfov_guess) / 2)
        K0 = np.array([[f0, 0, w / 2], [0, f0, h / 2], [0, 0, 1]])
        flags = (cv2.CALIB_USE_INTRINSIC_GUESS | cv2.CALIB_FIX_PRINCIPAL_POINT | cv2.CALIB_FIX_ASPECT_RATIO
                 | cv2.CALIB_ZERO_TANGENT_DIST | cv2.CALIB_FIX_K1 | cv2.CALIB_FIX_K2 | cv2.CALIB_FIX_K3)
        try:
            rms, K, *_ = cv2.calibrateCamera([v[0] for v in self.views], [v[1] for v in self.views], (w, h),
                                             K0.copy(), np.zeros(5), flags=flags)
        except cv2.error:
            return None
        hfov = float(np.degrees(2 * np.arctan(w / 2 / K[0, 0])))
        if rms > self.max_rms or not 40.0 <= hfov <= 110.0:
            return None
        return hfov, float(rms)


if __name__ == '__main__':
    import sys

    import cv2
    if len(sys.argv) < 7 or sys.argv[1] != 'fov':
        sys.exit('python -m hermes_meetings.depth_calib fov HFOV_GUESS IMG IMG IMG IMG IMG ...   '
                 '# 5+ photos of the board from one phone, tilted and at different distances: prints its field of view')
    cal = IntrinsicsCalibration()
    guess = float(sys.argv[2])
    for path in sys.argv[3:]:
        img = cv2.imread(path)
        print(path, 'kept' if img is not None and cal.add(cv2.cvtColor(img, cv2.COLOR_BGR2RGB), guess) else 'skipped')
    got = cal.solve(guess)
    print(f'hfov {got[0]:.1f} deg, reprojection {got[1]:.2f} px' if got else
          'not enough different views (need 5+, tilted 10+ degrees apart) or a poor fit')

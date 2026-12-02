"""Measures what averaging board looks and calibrating the focal length buy, on rendered boards with sensor noise.

    python -B -m hermes_meetings.depth_calib_eval   (REPORT.md 10.2)

Rendered, not real phones: truth is exact, the noise is Gaussian pixel noise + blur. Real phones are the open item.
"""
import json
import sys

import numpy as np

from .depth_calib import IntrinsicsCalibration, RigCalibration, angle_between
from .depth_calib_test import K_for, board_corners, look, side
from .depth_fusion import Camera

PLACEMENTS = [(-8, -10, 90), (6, 12, 95), (-12, 4, 85), (10, -6, 92), (0, 14, 88), (-5, -14, 96), (8, 8, 90),
              (-10, 10, 94), (4, -12, 91), (-6, 6, 87), (12, 10, 93), (-3, -8, 89)]


def rig(noise, seeds=range(8)):
    K = K_for(68.0)
    main, other = Camera(K, np.eye(3), np.zeros(3)), side(K)
    rows = {1: [], 3: [], 6: [], 12: []}
    base, bias = [], []
    for seed in seeds:
        rng = np.random.default_rng(seed)
        looks = []
        for tilt, yaw, dist in PLACEMENTS:
            c = board_corners(tilt, yaw, dist)
            looks.append((look(main, c, rng, noise), look(other, c, rng, noise)))
        for n in rows:
            r = RigCalibration(40.0)
            for m, o in looks[:n]:
                r.add('p', m, K, o, K)
            got = r.camera('p', K)
            if got:
                rows[n].append((angle_between(got[0].R, other.R), 0.0))
                true_d = float(np.linalg.norm(board_corners(0, 0, 90).mean(0)))
                bias.append((n, got[1] / true_d - 1))
    out = {}
    for n, v in rows.items():
        errs = np.array([e for e, _ in v])
        b = np.array([x for k, x in bias if k == n])
        out[n] = {'pose_err_deg_median': round(float(np.median(errs)), 2), 'p90': round(float(np.percentile(errs, 90)), 2),
                  'board_distance_bias_pct_median_abs': round(float(np.median(np.abs(b))) * 100, 1), 'runs': len(errs)}
    return out


def fov(guess, truth=68.0, seeds=range(8), noise=3.0):
    errs, rms = [], []
    K = K_for(truth)
    cam = Camera(K, np.eye(3), np.zeros(3))
    for seed in seeds:
        rng = np.random.default_rng(seed)
        cal = IntrinsicsCalibration()
        for tilt, yaw, dist in [(-20, -15, 60), (15, 20, 75), (-5, 25, 50), (25, -10, 65), (0, -25, 70), (10, 5, 55)]:
            cal.add(look(cam, board_corners(tilt, yaw, dist), rng, noise), guess)
        got = cal.solve(guess)
        if got:
            errs.append(abs(got[0] - truth))
            rms.append(got[1])
    return {'guess_deg': guess, 'true_deg': truth, 'solved': f'{len(errs)}/{len(list(seeds))}',
            'abs_err_deg_median': round(float(np.median(errs)), 2) if errs else None,
            'rms_px_median': round(float(np.median(rms)), 2) if rms else None}


if __name__ == '__main__':
    print(json.dumps({'rig_noise6': rig(6.0), 'rig_noise12': rig(12.0),
                      'fov': [fov(g) for g in (58.0, 68.0, 80.0)]}, indent=1))
    sys.stdout.flush()

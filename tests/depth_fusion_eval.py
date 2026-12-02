"""Does a second camera at another angle give the main camera better depth? Measured on real synchronized footage.

    PYTHONPATH=<dir containing hermes_meetings> python tests/depth_fusion_eval.py SEQ_DIR OUT.json \
        [--main 00] [--others 21,29] [--z 100,600]

SEQ_DIR is a CMU Panoptic Studio sequence (http://domedb.perception.cs.cmu.edu, e.g. 171204_pose1) with
calibration.json, hdFace3d/faceRecon3D_hd<idx>.json and full-resolution frames hd/<cam>_<idx>.png. Fetch (~200 MB):

    B=http://domedb.perception.cs.cmu.edu/webdata/dataset/171204_pose1
    curl -o calibration.json $B/calibration_171204_pose1.json && curl $B/hdFace3d.tar | tar x
    for i in 25078 25198 25318 25438 25558 25678 25798 25918 26038 26158 26278 26578 26698 26818 26938 27058 \
             27238 27358 27478 27538; do for c in 00 21 29; do        # the 20 frames measured
      ffmpeg -ss $(python3 -c "print($i*1001/30000)") -i $B/videos/hd_shared_crf20/hd_00_$c.mp4 -frames:v 1 hd/${c}_$i.png
    done; done

Needs opencv-python-headless, onnxruntime and the fetched depth model.

Ground truth: the dataset's 70 3D face landmarks per frame, reconstructed from the dome's ~500 cameras (none of
our inputs), projected into the main view's head-and-shoulders crop. Per frame, on those landmarks:
- relief_err_cm: mean |predicted - true| depth relative to the face's median depth, in cm, on the scale the viewer
  draws (what makes parallax right). "single" is today's encoding (DepthEncoder: the person's p2..p98 stretched
  over DEPTH_RANGE cm); fused methods are metric depth encoded on the same scale.
- relief_gain: slope of predicted vs true relative depth (1 = right amount of relief, <1 flattened, >1 stretched).
- metric_absrel: |z - z_true| / z_true (fused only: single view has no metric scale).
Fusion runs with the dataset's calibration ("calibrated"; a rig calibrated once) and with poses estimated from the
first frame's full images, taking only the baseline lengths from the dataset ("selfcal").
"""
import json
import sys
from pathlib import Path

import numpy as np

from hermes_meetings import depth_assets
from hermes_meetings.depth_bot import DepthEncoder, DepthModel, person_mask
from hermes_meetings.depth_fusion import (DEPTH_RANGE, SURFACE_MIN, Camera, depth_from, encode_relief, fuse,
                                          relief_scale, sample)

LONG_SIDE = 364  # model input, multiple of 14


def match_features(img_a, img_b, ratio=0.75):
    """SIFT matches between two RGB images."""
    import cv2
    sift = cv2.SIFT_create(nfeatures=8000)
    ka, da = sift.detectAndCompute(cv2.cvtColor(img_a, cv2.COLOR_RGB2GRAY), None)
    kb, db = sift.detectAndCompute(cv2.cvtColor(img_b, cv2.COLOR_RGB2GRAY), None)
    if da is None or db is None or len(ka) < 8 or len(kb) < 8:
        return np.zeros((0, 2)), np.zeros((0, 2))
    pairs = cv2.BFMatcher().knnMatch(da, db, k=2)
    good = [m for m, n in (p for p in pairs if len(p) == 2) if m.distance < ratio * n.distance]
    return (np.array([ka[m.queryIdx].pt for m in good]).reshape(-1, 2),
            np.array([kb[m.trainIdx].pt for m in good]).reshape(-1, 2))


def relative_pose(uv_a, uv_b, K_a, K_b):
    """Pose of view b relative to view a from matches (x_b = R x_a + t, |t| = 1), or None. Kept here, not in the
    product: on a person before a flat wall it is unreliable (see the selfcal rows)."""
    import cv2
    if len(uv_a) < 12:
        return None
    na = cv2.undistortPoints(uv_a.reshape(-1, 1, 2).astype(np.float64), K_a, None).reshape(-1, 2)
    nb = cv2.undistortPoints(uv_b.reshape(-1, 1, 2).astype(np.float64), K_b, None).reshape(-1, 2)
    try:
        E, inliers = cv2.findEssentialMat(na, nb, np.eye(3), method=cv2.RANSAC, prob=0.999, threshold=1.0 / K_a[0, 0])
        if E is None:
            return None
        _, R, t, inliers = cv2.recoverPose(E[:3], na, nb, np.eye(3), mask=inliers)
    except cv2.error:
        return None
    return R, t.ravel(), inliers.ravel() > 0


def camera(calib, cam_id):
    c = next(c for c in calib['cameras'] if c['name'] == f'00_{cam_id}')
    return Camera(np.array(c['K'], float), np.array(c['R'], float), np.array(c['t'], float).ravel()), np.array(c['distCoef'])


def face_points(seq, idx):
    people = json.loads((seq / 'hdFace3d' / f'faceRecon3D_hd{idx:08d}.json').read_text()).get('people', [])
    return np.array(people[0]['face70']['landmarks'], float).reshape(-1, 3) if people else None


def frame(seq, cam_id, idx, calib):
    import cv2
    cam, dist = camera(calib, cam_id)
    img = cv2.cvtColor(cv2.imread(str(seq / 'hd' / f'{cam_id}_{idx}.png')), cv2.COLOR_BGR2RGB)
    return cv2.undistort(img, cam.K, dist), cam


def crop(img, cam, face):
    """Head-and-shoulders crop around the projected face (what a meeting camera frames), model-sized."""
    import cv2
    uv, _ = cam.project(face)
    (fx0, fy0), (fx1, fy1) = uv.min(0), uv.max(0)
    size = max(fx1 - fx0, fy1 - fy0) * 3.2
    cx, top = (fx0 + fx1) / 2, fy0 - 0.25 * size
    x0, y0 = int(max(0, cx - size / 2)), int(max(0, top))
    x1, y1 = int(min(img.shape[1], cx + size / 2)), int(min(img.shape[0], top + size * 0.8))
    s = LONG_SIDE / max(x1 - x0, y1 - y0)
    w, h = round((x1 - x0) * s / 14) * 14, round((y1 - y0) * s / 14) * 14
    return cv2.resize(img[y0:y1, x0:x1], (w, h), interpolation=cv2.INTER_AREA), cam.resized(w / (x1 - x0), h / (y1 - y0), x0, y0)


def code_relief(codes, uv):
    """What the viewer draws for a code (view-math.mjs surfacePoint): (1 - s) * DEPTH_RANGE cm behind the glass."""
    s = np.clip((sample(codes.astype(float), uv) - SURFACE_MIN) / (255 - SURFACE_MIN), 0, 1)
    return (1 - s) * DEPTH_RANGE


def relief_metrics(pred, z):
    ok = np.isfinite(pred) & np.isfinite(z)
    p, t = pred[ok] - np.median(pred[ok]), z[ok] - np.median(z[ok])
    return {'relief_err_cm': round(float(np.mean(np.abs(p - t))), 3), 'relief_gain': round(float(np.polyfit(t, p, 1)[0]), 3),
            'landmarks': int(ok.sum())}


def self_calibrate(seq, idx, calib, main_id, other_ids):
    """Poses of the other cameras from full-frame matches (scene + person), as a phone rig would calibrate itself
    once. Only baseline lengths come from the dataset. Returns {id: Camera in the main camera's frame} and errors."""
    img_a, cam_a = frame(seq, main_id, idx, calib)
    out, info = {main_id: Camera(cam_a.K, np.eye(3), np.zeros(3))}, {}
    for o in other_ids:
        img_b, cam_b = frame(seq, o, idx, calib)
        ua, ub = match_features(img_a, img_b)
        pose = relative_pose(ua, ub, cam_a.K, cam_b.K)
        if pose is None:
            info[o] = {'matches': len(ua), 'pose': 'failed'}
            continue
        R, t, inl = pose
        R_gt = cam_b.R @ cam_a.R.T
        t_gt = cam_b.t - R_gt @ cam_a.t
        out[o] = Camera(cam_b.K, R, t * np.linalg.norm(t_gt))
        info[o] = {'matches': len(ua), 'inliers': int(inl.sum()),
                   'rotation_err_deg': round(float(np.degrees(np.arccos(np.clip((np.trace(R @ R_gt.T) - 1) / 2, -1, 1)))), 3),
                   'direction_err_deg': round(float(np.degrees(np.arccos(np.clip(t @ t_gt / np.linalg.norm(t_gt), -1, 1)))), 3)}
    return out, info


def main():
    seq, out = Path(sys.argv[1]), Path(sys.argv[2])
    args = dict(zip(sys.argv[3::2], sys.argv[4::2]))
    A, others = args.get('--main', '00'), args.get('--others', '21,29').split(',')
    z_lo, z_hi = (float(v) for v in args.get('--z', '100,600').split(','))
    calib = json.loads((seq / 'calibration.json').read_text())
    model = DepthModel(depth_assets.verified()['depth_anything_v2_small_uint8.onnx'][0])
    indices = sorted({int(p.stem.split('_')[1]) for p in (seq / 'hd').glob(f'{A}_*.png')})
    selfcal, selfcal_info = self_calibrate(seq, indices[0], calib, A, others)
    print('selfcal', json.dumps(selfcal_info), flush=True)
    methods = {'fused_1view': others[:1], 'fused_2views': others}
    rows, k_history = [], {}
    for idx in indices:
        face = face_points(seq, idx)
        if face is None:
            continue
        img_a, cam_a = frame(seq, A, idx, calib)
        crop_a, ccam_a = crop(img_a, cam_a, face)
        depth = model(crop_a)
        mask = person_mask(depth)
        uv, z = ccam_a.project(face)
        row = {'idx': idx, 'true_relief_cm': round(float(np.ptp(z)), 1), 'face_on_mask': int((sample(mask.astype(float), uv) > 0.5).sum())}
        row['single'] = relief_metrics(code_relief(DepthEncoder().encode(depth, mask), uv), z)
        views = {o: frame(seq, o, idx, calib) for o in others}
        for name, ids in methods.items():
            for cal in ('calibrated', 'selfcal'):
                if cal == 'calibrated':
                    main_cam, cams = ccam_a, {o: views[o][1] for o in ids}
                else:
                    if not all(o in selfcal for o in ids):
                        continue
                    main_cam, cams = Camera(ccam_a.K, np.eye(3), np.zeros(3)), {o: selfcal[o] for o in ids}
                f = fuse(crop_a, main_cam, depth, mask, [(views[o][0], cams[o]) for o in ids], z_lo, z_hi)
                key = f'{name}_{cal}'
                if f is None:
                    row[key] = {'fused': False}
                    continue
                row[key] = {**relief_metrics(code_relief(encode_relief(f.depth, mask), uv), z),
                            'metric_absrel': round(float(np.nanmean(np.abs(sample(f.depth, uv) - z) / z)), 4),
                            'z_mid': round(f.z_mid, 1), 'k': round(f.k, 3), 'score': round(f.score, 3),
                            'flat_score': round(f.flat_score, 3)}
                # What the bot sends: a person's relief does not change, so k is a causal running median.
                k_history.setdefault(key, []).append(f.k)
                k_s = float(np.median(k_history[key]))
                z_s = np.where(mask, depth_from(relief_scale(depth, mask), f.z_mid, k_s), np.nan)
                row[key + '_smoothed'] = {**relief_metrics(code_relief(encode_relief(z_s, mask), uv), z), 'k': round(k_s, 3)}
        rows.append(row)
        print(json.dumps(row), flush=True)
    keys = ['single'] + [f'{n}_{c}{s}' for n in methods for c in ('calibrated', 'selfcal') for s in ('', '_smoothed')]
    summary = {}
    for k in keys:
        got = [r[k] for r in rows if 'relief_err_cm' in r.get(k, {})]
        if got:
            summary[k] = {'frames': len(got), 'failed': len(rows) - len(got),
                          **{m: round(float(np.median([g[m] for g in got])), 3) for m in ('relief_err_cm', 'relief_gain')},
                          'relief_err_cm_range': [round(min(g['relief_err_cm'] for g in got), 2), round(max(g['relief_err_cm'] for g in got), 2)]}
            if 'metric_absrel' in got[0]:
                summary[k]['metric_absrel'] = round(float(np.median([g['metric_absrel'] for g in got])), 4)
    report = {'sequence': seq.name, 'main': A, 'others': others, 'frames': len(rows), 'selfcal': selfcal_info,
              'true_relief_cm_median': float(np.median([r['true_relief_cm'] for r in rows])) if rows else None,
              'median': summary, 'rows': rows}
    out.write_text(json.dumps(report, indent=1))
    print('MEDIAN', json.dumps(summary))


if __name__ == '__main__':
    main()

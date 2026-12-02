"""Two "phone" cameras for the fusion proof, from one synchronized CMU Panoptic Studio frame.

    PYTHONPATH=<dir containing hermes_meetings> python tests/browser/phone_fixtures.py SEQ_DIR FRAME MAIN SIDE OUT [HFOV]
    e.g. ... ~/panoptic/171204_pose1 25558 00 21 ~/phones2 44

SEQ_DIR as in tests/depth_fusion_eval.py (calibration.json, hdFace3d/, hd/<cam>_<frame>.png). Each view is undistorted
and cropped symmetrically around its principal point to HFOV degrees, 640x480, so the depth bot's --hfov intrinsics
are exact. A calibration board (depth_fusion.board, 60 x 48 cm) is held 25 cm in front of the chest for the first
4 s of each loop, drawn into both views with the dataset's true camera geometry (the dataset has no board). Writes
OUT/{main,side}.y4m and OUT/truth.json: the bot's --baseline-cm/--hfov and the true face distance and relief.
"""
import json
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np

from hermes_meetings.depth_fusion import board

seq, idx, main, other, out = Path(sys.argv[1]), int(sys.argv[2]), sys.argv[3], sys.argv[4], Path(sys.argv[5])
HFOV = float(sys.argv[6]) if len(sys.argv) > 6 else 44.0
DROP, FRONT = 40.0, 25.0  # board centre from the face, cm: chest height, held in front
BW, BH = 60.0, 48.0
out.mkdir(parents=True, exist_ok=True)
calib = json.loads((seq / 'calibration.json').read_text())
face = np.array(json.loads((seq / 'hdFace3d' / f'faceRecon3D_hd{idx:08d}.json').read_text())
                ['people'][0]['face70']['landmarks']).reshape(-1, 3)
cams = {}
for cam_id in (main, other):
    c = next(c for c in calib['cameras'] if c['name'] == f'00_{cam_id}')
    cams[cam_id] = tuple(np.array(c[k], float) for k in ('K', 'R', 't', 'distCoef'))
centers = {k: -R.T @ t.ravel() for k, (_, R, t, _) in cams.items()}
# Board facing the midpoint of the two cameras. World y points down.
F = face.mean(0)
n = (centers[main] + centers[other]) / 2 - F
n /= np.linalg.norm(n)
e1 = np.cross([0, -1, 0], n)
e1 /= np.linalg.norm(e1)
e2 = np.cross(n, e1)
P = F + DROP * np.array([0, 1, 0]) + FRONT * n
# Board image right/down must be image right/down in the main view, or the board is mirrored (unreadable).
Km, Rm, tm, _ = cams[main]
px = lambda X: (lambda p: p[:2] / p[2])(Km @ (Rm @ X + tm.ravel()))
e1 = e1 if px(P + e1)[0] > px(P)[0] else -e1
e2 = e2 if px(P + e2)[1] > px(P)[1] else -e2
art = board().generateImage((1000, 800), marginSize=0)
corners3d = np.array([P + sx * BW / 2 * e1 + sy * BH / 2 * e2 for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1))])
truth = {}
for name, cam_id in (('main', main), ('side', other)):
    K, R, t, dist = cams[cam_id]
    t = t.ravel()
    img = cv2.undistort(cv2.imread(str(seq / 'hd' / f'{cam_id}_{idx}.png')), K, dist)
    cw = 2 * K[0, 0] * np.tan(np.radians(HFOV) / 2)
    ch = cw * 3 / 4
    x0, y0 = K[0, 2] - cw / 2, K[1, 2] - ch / 2
    assert x0 >= 0 and y0 >= 0 and x0 + cw <= img.shape[1] and y0 + ch <= img.shape[0], 'crop leaves the frame'
    s = 640 / cw
    still = cv2.warpAffine(img, np.array([[s, 0, -x0 * s], [0, s, -y0 * s]]), (640, 480), flags=cv2.INTER_AREA)
    Kc = np.array([[K[0, 0] * s, 0, 320], [0, K[1, 1] * s, 240], [0, 0, 1]])
    proj = lambda X: (lambda p: p[:, :2] / p[:, 2:3])((X @ R.T + t) @ Kc.T)
    uv = proj(corners3d).astype(np.float32)
    assert ((uv >= 0) & (uv < [640, 480])).all(), (name, 'board outside the view', uv.round())
    H = cv2.getPerspectiveTransform(np.float32([[0, 0], [1000, 0], [1000, 800], [0, 800]]), uv)
    warped = cv2.warpPerspective(cv2.cvtColor(art, cv2.COLOR_GRAY2BGR), H, (640, 480), flags=cv2.INTER_AREA)
    cover = cv2.warpPerspective(np.full((800, 1000), 255, np.uint8), H, (640, 480)) > 127
    png = out / f'{name}.png'
    cv2.imwrite(str(png), still)
    with_board = still.copy()
    with_board[cover] = (warped[cover] * 0.85 + 20).astype(np.uint8)  # printed board under room light
    cv2.imwrite(str(out / f'{name}-board.png'), with_board)
    # Chrome loops each fake camera from when that phone joined. Loops of 12 s and 13 s drift 1 s per loop against
    # each other, so over a run there are moments when both show the board (calibrate) and when neither does.
    plain = '8' if name == 'main' else '9'
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-loop', '1', '-t', '4', '-r', '30', '-i', str(out / f'{name}-board.png'),
                    '-loop', '1', '-t', plain, '-r', '30', '-i', str(png), '-filter_complex', '[0][1]concat=n=2:v=1[v]',
                    '-map', '[v]', '-r', '30', '-pix_fmt', 'yuv420p', str(out / f'{name}.y4m')], check=True)
    Xc = face @ R.T + t
    truth[name] = {'camera': cam_id, 'face_box_px': [round(float(v)) for v in (*proj(face).min(0), *proj(face).max(0))],
                   'board_box_px': [round(float(v)) for v in (*uv.min(0), *uv.max(0))],
                   'face_distance_cm': round(float(np.median(Xc[:, 2])), 1),
                   'face_relief_cm': round(float(np.ptp(Xc[:, 2])), 1)}
R_rel = cams[other][1] @ cams[main][1].T
t_rel = cams[other][2].ravel() - R_rel @ cams[main][2].ravel()
truth['baseline_cm'] = round(float(np.linalg.norm(t_rel)), 1)
truth['angle_deg'] = round(float(np.degrees(np.arccos(np.clip((np.trace(R_rel) - 1) / 2, -1, 1)))), 2)
truth['hfov_deg'] = HFOV
truth['frame'] = idx
truth['board'] = ('composited: 60 x 48 cm held 25 cm in front of the chest for the first 4 s of each loop '
                  '(main 12 s, side 13 s), drawn with the true camera geometry')
(out / 'truth.json').write_text(json.dumps(truth, indent=1))
print(json.dumps(truth))

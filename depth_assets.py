"""Pinned third-party files for the opt-in 3D view (depth presence). Fetched once, verified on every start.

The page's CSP only runs same-origin code, so the browser models cannot come from a CDN at run time. They are
not committed either (about 125 MB). Run once per install:

    python -m hermes_meetings.depth_assets fetch

Each file downloads from its pinned URL and is kept only if its SHA-256 matches. web.py serves the 3D view only
when every file verifies; otherwise the page never offers it.
"""
from __future__ import annotations

import hashlib
import sys
import urllib.request
from pathlib import Path

CODE = Path(__file__).with_name('web_assets') / 'depth'
VENDOR = CODE / 'vendor'
_MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/'
_MODELS = 'https://storage.googleapis.com/mediapipe-models/'
_ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/'
_DA = ('https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/'
       '4472b7362082ad9968fee890ca0f1e5aca36b93d/onnx/')
JS, WASM, BIN = 'text/javascript', 'application/wasm', 'application/octet-stream'

# Served name -> (pinned URL, SHA-256, content type). Names are what the MediaPipe and ONNX Runtime loaders ask for.
FILES = {
    'vision_bundle.mjs': (_MP + 'vision_bundle.mjs',
                          'fb0c02c296f44ce0cc324ba16bd646d8773eb4a7847db4019cc4d0430db7a9b5', JS),
    'vision_wasm_internal.js': (_MP + 'wasm/vision_wasm_internal.js',
                                '2aa5fd3fdd3d8208cd7587df0bb19fb6925c4ea16a76dd025aedc1f64d6a6309', JS),
    'vision_wasm_internal.wasm': (_MP + 'wasm/vision_wasm_internal.wasm',
                                  '225bc06c0f51a9cf31fea0e9e0b0243e9e01fb5ef332cc1a7fa6656dbdfdaabf', WASM),
    'face_landmarker.task': (_MODELS + 'face_landmarker/face_landmarker/float16/1/face_landmarker.task',
                             '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff', BIN),
    'selfie_segmenter.tflite': (_MODELS + 'image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite',
                                '191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b', BIN),
    'ort.webgpu.bundle.min.mjs': (_ORT + 'ort.webgpu.bundle.min.mjs',
                                  'c90275ffcd0e74e8929f527840ce9339399bfd45f11a74887e4b81a893907b70', JS),
    'ort-wasm-simd-threaded.asyncify.mjs': (_ORT + 'ort-wasm-simd-threaded.asyncify.mjs',
                                            '59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302', JS),
    'ort-wasm-simd-threaded.asyncify.wasm': (_ORT + 'ort-wasm-simd-threaded.asyncify.wasm',
                                             'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec', WASM),
    'depth_anything_v2_small_fp16.onnx': (_DA + 'model_fp16.onnx',
                                          '2df6223f206b5164e21f664ace61dabeb9bb6a49b8b5a3e00510b4807d0f5b04', BIN),
    'depth_anything_v2_small_uint8.onnx': (_DA + 'model_quantized.onnx',
                                           'fcf51f1b230362b28690bb9d1809bf0431f29cad20534e3f589bd7285547f20d', BIN),
}
# Changes whenever any pin changes, so vendored URLs can be cached as immutable.
VERSION = hashlib.sha256(''.join(sorted(sha for _, sha, _ in FILES.values())).encode()).hexdigest()[:12]


def _sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def verified(directory=None, files=None):
    """{name: (path, content type)} when every pinned file is present and matches, else None."""
    directory, files = Path(directory or VENDOR), FILES if files is None else files
    out = {}
    for name, (_, sha, content_type) in files.items():
        path = directory / name
        if not path.is_file() or _sha256(path) != sha:
            return None
        out[name] = (path, content_type)
    return out


def fetch(directory=None, files=None, *, opener=urllib.request.urlopen):
    """Download each missing or mismatched file from its pinned URL; keep it only if its hash matches."""
    directory, files = Path(directory or VENDOR), FILES if files is None else files
    directory.mkdir(parents=True, exist_ok=True)
    for name, (url, sha, _) in files.items():
        path = directory / name
        if path.is_file() and _sha256(path) == sha:
            continue
        part = path.with_name(name + '.part')
        with opener(url, timeout=60) as response, part.open('wb') as out:
            for block in iter(lambda: response.read(1 << 20), b''):
                out.write(block)
        if _sha256(part) != sha:
            part.unlink()
            raise ValueError(f'{name}: downloaded bytes do not match the pinned SHA-256')
        part.replace(path)
        print(f'fetched {name}', file=sys.stderr)
    return verified(directory, files)


def code():
    """The depth client's own modules (committed, small), served from memory like meeting.mjs."""
    return {f'/depth/{p.name}': ('text/javascript', p.read_bytes())
            for p in sorted(CODE.glob('*.mjs'))}


if __name__ == '__main__':
    if sys.argv[1:] == ['fetch']:
        fetch()
        print('depth assets verified', VERSION)
    elif sys.argv[1:] == ['check']:
        sys.exit(0 if verified() else 1)
    else:
        sys.exit('usage: python -m hermes_meetings.depth_assets fetch|check')

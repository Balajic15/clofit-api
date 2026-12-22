"""Real 3D with TRELLIS v1 (microsoft/TRELLIS, MIT; weights JeffreyXiang/TRELLIS-image-large, MIT;
image encoder DINOv2, Apache-2.0). Nothing here is gated. Only the mesh is decoded: it carries colours
per vertex, so the Gaussian and radiance-field decoders, nvdiffrast and diff-gaussian-rasterization
(both non-commercial) are never used.

On the Space, preload() runs at start-up so the weights load outside GPU time; only _generate holds a
GPU, which keeps the free daily allowance for the model itself. Fitting a garment to a body is still the
stand-in (pipelines.stub.fit) until the fit step is built."""
import io
import json
import os
import time

import numpy as np
from PIL import Image

from pipelines import JobContext, Result, stub
from pipelines.meshout import coloured_glbs

GLB = "model/gltf-binary"
MODEL = "JeffreyXiang/TRELLIS-image-large"
VIEWS = ["front", "back", "left", "right"]
Z_UP_TO_Y_UP = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], dtype=np.float32)  # as TRELLIS's own to_glb

_pipe = None

try:
    import spaces

    gpu = spaces.GPU(duration=int(os.environ.get("GPU_JOB_SECONDS", "90")))
except ImportError:  # laptop and tests
    def gpu(fn):
        return fn


def preload():
    global _pipe
    if _pipe is None:
        os.environ.setdefault("SPCONV_ALGO", "native")
        os.environ.setdefault("ATTN_BACKEND", "xformers")
        from trellis.pipelines import TrellisImageTo3DPipeline

        _pipe = TrellisImageTo3DPipeline.from_pretrained(MODEL)
        _pipe.cuda()
    return _pipe


def warm_up() -> None:
    """Space start-up: load the weights and the background remover so the first job doesn't wait."""
    preload()
    try:
        _cutout(Image.new("RGB", (512, 512), (255, 255, 255)))
    except Exception:  # a blank picture has no subject to crop; the remover is loaded by now anyway
        pass


def _cutout(img: Image.Image) -> Image.Image:
    """Removes the background and centres the subject (CPU: rembg with u2net, both open licences)."""
    return preload().preprocess_image(img)


@gpu
def _generate(images: list, seed: int):
    pipe = preload()
    steps = {"sparse_structure_sampler_params": {"steps": 12, "cfg_strength": 7.5}, "slat_sampler_params": {"steps": 12, "cfg_strength": 3}}
    if len(images) == 1:
        out = pipe.run(images[0], seed=seed, formats=["mesh"], preprocess_image=False, **steps)
    else:
        out = pipe.run_multi_image(images, seed=seed, formats=["mesh"], preprocess_image=False, **steps)
    mesh = out["mesh"][0]
    return mesh.vertices.cpu().numpy(), mesh.faces.cpu().numpy(), mesh.vertex_attrs[:, :3].cpu().numpy()


def _build(ctx: JobContext, photos: list[bytes], height_m: float | None):
    ctx.stage("Reading your photo", 10)
    images = [_cutout(Image.open(io.BytesIO(p)).convert("RGB")) for p in photos]
    ctx.stage("Building the 3D shape", 30)
    started = time.monotonic()
    v, f, c = _generate(images, int(ctx.params.get("seed") or 1))
    ctx.timings["gpu_s"] = round(time.monotonic() - started, 1)
    ctx.stage("Adding detail", 80)
    v = np.asarray(v, dtype=np.float32) @ Z_UP_TO_Y_UP
    v -= [(v[:, 0].min() + v[:, 0].max()) / 2, v[:, 1].min(), (v[:, 2].min() + v[:, 2].max()) / 2]  # feet/hem at 0
    if height_m:
        v *= height_m / max(float(np.ptp(v[:, 1])), 1e-6)
    full, low = coloured_glbs(v, f, c)
    ctx.stage("Finishing", 95)
    return full, low


def garment3d(ctx: JobContext) -> Result:
    views = [k for k in VIEWS if ctx.inputs.get(k)]
    if not views:
        raise ValueError("a garment needs at least a front photo")
    full, low = _build(ctx, [ctx.inputs[k] for k in views], None)
    return [("low", GLB, low), ("full", GLB, full)], {"model": "trellis1", "views": views, **ctx.timings}


def avatar(ctx: JobContext) -> Result:
    if not ctx.inputs.get("photo"):
        raise ValueError("an avatar needs a photo")
    height_cm = int(ctx.params.get("heightCm") or 170)
    full, low = _build(ctx, [ctx.inputs["photo"]], height_cm / 100)
    body = json.dumps({"heightCm": height_cm, "model": "trellis1"}).encode()
    return [("low", GLB, low), ("full", GLB, full), ("body", "application/json", body)], {"heightCm": height_cm, "model": "trellis1", **ctx.timings}


fit = stub.fit

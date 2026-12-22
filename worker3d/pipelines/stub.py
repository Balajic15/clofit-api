"""CPU stand-in for the GPU pipelines: same inputs, same outputs, simple shapes. It lets the whole
flow (queue, dispatcher, callbacks, viewer) run and be tested on a laptop without a GPU."""
import io
import json
import os
import time

import numpy as np
import trimesh
from PIL import Image

from pipelines import JobContext, Result

GLB = "model/gltf-binary"
STAGES = [("Reading your photo", 10), ("Building your shape", 40), ("Adding detail", 75), ("Finishing", 95)]


def _pause() -> None:
    time.sleep(float(os.environ.get("STUB_DELAY_S", "1")))


def _mean_colour(photo: bytes | None) -> list[int]:
    if not photo:
        return [150, 150, 150, 255]
    img = Image.open(io.BytesIO(photo)).convert("RGB").resize((16, 16))
    r, g, b = np.asarray(img).reshape(-1, 3).mean(axis=0)
    return [int(r), int(g), int(b), 255]


def _glb(mesh: trimesh.Trimesh, colour: list[int]) -> bytes:
    mesh.visual.vertex_colors = np.tile(colour, (len(mesh.vertices), 1))
    return mesh.export(file_type="glb")


def _person(height_m: float, sections: int) -> trimesh.Trimesh:
    radius = 0.17 * height_m / 1.7
    m = trimesh.creation.capsule(height=height_m - 2 * radius, radius=radius, count=[sections, sections])
    m.apply_translation([0, 0, height_m / 2])
    return m


def avatar(ctx: JobContext) -> Result:
    height_cm = int(ctx.params.get("heightCm") or 170)
    colour = _mean_colour(ctx.inputs.get("photo"))
    files = []
    for (words, pct), make in zip(STAGES, [None, "low", "full", None]):
        ctx.stage(words, pct)
        _pause()
        if make == "low":
            files.append(("low", GLB, _glb(_person(height_cm / 100, 24), colour)))
        if make == "full":
            files.append(("full", GLB, _glb(_person(height_cm / 100, 100), colour)))
    files.append(("body", "application/json", json.dumps({"heightCm": height_cm, "stub": True}).encode()))
    return files, {"heightCm": height_cm, "stub": True}


def garment3d(ctx: JobContext) -> Result:
    colour = _mean_colour(ctx.inputs.get("front"))
    files = []
    for (words, pct), make in zip(STAGES, [None, "low", "full", None]):
        ctx.stage(words, pct)
        _pause()
        if make:
            box = trimesh.creation.box(extents=[0.5, 0.2, 0.7])
            if make == "full":
                box = box.subdivide().subdivide()
            files.append((make, GLB, _glb(box, colour)))
    return files, {"stub": True, "views": sorted(k for k in ctx.inputs)}


def fit(ctx: JobContext) -> Result:
    ctx.stage("Fitting it to you", 40)
    _pause()
    garment = trimesh.load(io.BytesIO(ctx.inputs["garment.full"]), file_type="glb", force="mesh")
    garment.apply_scale(1.05)
    ctx.stage("Finishing", 95)
    return [("fit", GLB, garment.export(file_type="glb"))], {"stub": True, "size": ctx.params.get("size")}

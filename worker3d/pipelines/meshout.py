"""Turns a coloured triangle mesh into the two GLB files the viewer loads: "full" for desktop and a
lighter "low" for phones. Colours are per vertex (TRELLIS meshes carry them), so no texture bake and
no nvdiffrast (evaluation-only licence) is needed."""
import fast_simplification
import numpy as np
import trimesh
from scipy.spatial import cKDTree


def _reduce(vertices: np.ndarray, faces: np.ndarray, colours: np.ndarray, target: int):
    if len(faces) <= target:
        return vertices, faces, colours
    v, f = fast_simplification.simplify(vertices, faces, target_reduction=1 - target / len(faces))
    _, nearest = cKDTree(vertices).query(v)  # each kept vertex takes the colour of the closest original
    return v, f, colours[nearest]


def _glb(vertices: np.ndarray, faces: np.ndarray, colours: np.ndarray) -> bytes:
    rgba = np.concatenate([np.clip(colours, 0, 1) * 255, np.full((len(colours), 1), 255)], axis=1).astype(np.uint8)
    mesh = trimesh.Trimesh(vertices=vertices, faces=faces, vertex_colors=rgba, process=False)
    return mesh.export(file_type="glb")


def coloured_glbs(vertices, faces, colours, full_faces: int = 200_000, low_faces: int = 40_000) -> tuple[bytes, bytes]:
    """vertices (N,3), faces (M,3), colours (N,3) in 0..1 -> (full GLB, low GLB)."""
    v = np.asarray(vertices, dtype=np.float32)
    f = np.asarray(faces, dtype=np.int64)
    c = np.asarray(colours, dtype=np.float32)
    full = _reduce(v, f, c, full_faces)
    low = _reduce(*full, low_faces)
    return _glb(*full), _glb(*low)

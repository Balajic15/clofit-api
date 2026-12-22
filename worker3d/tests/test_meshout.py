import io

import numpy as np
import pytest
import trimesh

from pipelines.meshout import coloured_glbs


def _red_top_blue_bottom_sphere():
    s = trimesh.creation.icosphere(subdivisions=5)  # ~20k faces, like a small TRELLIS mesh
    colours = np.where(s.vertices[:, 2:3] > 0, [[1.0, 0.0, 0.0]], [[0.0, 0.0, 1.0]])
    return s.vertices.astype(np.float32), s.faces.astype(np.int64), colours.astype(np.float32)


def _load(data: bytes) -> trimesh.Trimesh:
    return trimesh.load(io.BytesIO(data), file_type="glb", force="mesh")


def test_makes_a_full_and_a_light_glb_that_keep_the_colours():
    v, f, c = _red_top_blue_bottom_sphere()
    full, low = coloured_glbs(v, f, c, full_faces=8000, low_faces=2000)
    for data, limit in [(full, 8000), (low, 2000)]:
        assert data[:4] == b"glTF"
        m = _load(data)
        assert len(m.faces) <= limit * 1.05
        rgb = np.asarray(m.visual.vertex_colors)[:, :3].astype(float)
        assert rgb[m.vertices[:, 2] > 0.3][:, 0].mean() > 200  # the red half stays red
        assert rgb[m.vertices[:, 2] < -0.3][:, 2].mean() > 200  # the blue half stays blue


def test_small_meshes_are_not_decimated_further():
    v, f, c = _red_top_blue_bottom_sphere()
    full, _ = coloured_glbs(v, f, c, full_faces=10**6, low_faces=10**6)
    assert len(_load(full).faces) == len(f)


def test_trellis1_pipeline_is_chosen_without_loading_the_gpu_stack(monkeypatch):
    import sys

    import pipelines

    monkeypatch.setenv("PIPELINE", "trellis1")
    chosen = pipelines._load()
    assert set(chosen) == {"avatar", "garment3d", "fit"}
    assert chosen["garment3d"].__module__ == "pipelines.trellis1"
    assert "trellis" not in sys.modules  # the model code loads only when a job runs


def test_an_unknown_pipeline_name_is_refused(monkeypatch):
    import pipelines

    monkeypatch.setenv("PIPELINE", "real")
    with pytest.raises(RuntimeError, match="unknown PIPELINE"):
        pipelines._load()

import io

import numpy as np
import pytest
import trimesh
from PIL import Image

from pipelines import JobContext


def _png() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), (200, 30, 30)).save(buf, format="PNG")
    return buf.getvalue()


def _tall_box_z_up():
    """What TRELLIS returns: a Z-up mesh inside the unit cube, with colours per vertex."""
    m = trimesh.creation.box(extents=[0.3, 0.2, 1.0]).subdivide().subdivide()
    return m.vertices.astype(np.float32), m.faces.astype(np.int64), np.tile([[0.8, 0.1, 0.1]], (len(m.vertices), 1)).astype(np.float32)


@pytest.fixture
def t1(monkeypatch):
    from pipelines import trellis1

    calls = {}

    def fake_generate(images, seed):
        calls["views"] = len(images)
        return _tall_box_z_up()

    monkeypatch.setattr(trellis1, "_cutout", lambda img: img)
    monkeypatch.setattr(trellis1, "_generate", fake_generate)
    trellis1.calls = calls
    return trellis1


def _ctx(kind, inputs, params=None, seen=None):
    seen = [] if seen is None else seen
    return JobContext(job_id="0" * 24, kind=kind, params=params or {}, inputs=inputs, report=lambda s, p: seen.append((s, p)) or True)


def _load(data):
    return trimesh.load(io.BytesIO(data), file_type="glb", force="mesh")


def test_garment_makes_full_and_low_glbs_standing_upright(t1):
    seen = []
    files, meta = t1.garment3d(_ctx("garment3d", {"front": _png()}, seen=seen))
    names = [n for n, _, _ in files]
    assert names == ["low", "full"]
    full = _load(files[1][2])
    ext = full.bounding_box.extents
    assert ext[1] == pytest.approx(1.0, abs=0.02)  # glTF is Y-up: the tall side now points up
    assert meta["model"] == "trellis1" and meta["views"] == ["front"]
    assert [p for _, p in seen] == sorted(p for _, p in seen) and seen
    assert t1.calls["views"] == 1


def test_garment_uses_every_view_it_was_given(t1):
    t1.garment3d(_ctx("garment3d", {"front": _png(), "back": _png()}))
    assert t1.calls["views"] == 2


def test_avatar_is_scaled_to_the_shoppers_height(t1):
    files, meta = t1.avatar(_ctx("avatar", {"photo": _png()}, {"heightCm": 180}))
    assert [n for n, _, _ in files] == ["low", "full", "body"]
    full = _load(dict((n, d) for n, _, d in files)["full"])
    assert full.bounding_box.extents[1] == pytest.approx(1.80, abs=0.02)
    assert meta["heightCm"] == 180


def test_a_missing_photo_is_a_clear_error(t1):
    with pytest.raises(ValueError, match="photo"):
        t1.avatar(_ctx("avatar", {}))

import io
import json

import pytest
import trimesh
from PIL import Image

from pipelines import PIPELINES, JobContext, JobGone


def png(rgb=(120, 90, 70)):
    buf = io.BytesIO()
    Image.new("RGB", (60, 120), rgb).save(buf, format="PNG")
    return buf.getvalue()


def ctx(kind, inputs, params=None, report=None):
    seen = []

    def default_report(stage, pct):
        seen.append((stage, pct))
        return True

    return JobContext(job_id="a" * 24, kind=kind, params=params or {}, inputs=inputs, report=report or default_report), seen


@pytest.fixture(autouse=True)
def fast(monkeypatch):
    monkeypatch.setenv("STUB_DELAY_S", "0")


def test_avatar_makes_two_glbs_and_body_measurements():
    c, seen = ctx("avatar", {"photo": png()}, {"heightCm": 182})
    files, meta = PIPELINES["avatar"](c)
    by_name = {n: (mime, data) for n, mime, data in files}
    assert set(by_name) == {"low", "full", "body"}
    assert by_name["low"][1][:4] == b"glTF" and by_name["full"][1][:4] == b"glTF"
    assert by_name["low"][0] == "model/gltf-binary"
    assert json.loads(by_name["body"][1]) == {"heightCm": 182, "stub": True}
    low = trimesh.load(io.BytesIO(by_name["low"][1]), file_type="glb", force="mesh")
    full = trimesh.load(io.BytesIO(by_name["full"][1]), file_type="glb", force="mesh")
    assert len(low.faces) < len(full.faces)
    assert 1.6 < full.extents.max() < 2.0  # metres, about the shopper's height
    assert [p for _, p in seen] == [10, 40, 75, 95]
    assert meta["stub"] is True


def test_stops_as_soon_as_the_job_is_gone():
    calls = []

    def gone(stage, pct):
        calls.append(pct)
        return pct < 40

    c, _ = ctx("avatar", {"photo": png()}, report=gone)
    with pytest.raises(JobGone):
        PIPELINES["avatar"](c)
    assert calls == [10, 40]


def test_garment_and_fit():
    g, _ = ctx("garment3d", {"front": png((200, 0, 0))}, {"spec": {"shape": "kurta"}})
    gfiles, _ = PIPELINES["garment3d"](g)
    full = next(d for n, _, d in gfiles if n == "full")
    f, _ = ctx("fit", {"garment.full": full, "avatar.full": full}, {"size": "M"})
    ffiles, fmeta = PIPELINES["fit"](f)
    assert [n for n, _, _ in ffiles] == ["fit"]
    assert ffiles[0][2][:4] == b"glTF"
    assert fmeta["size"] == "M"

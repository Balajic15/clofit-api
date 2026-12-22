import pytest

import runner
from pipelines import JobGone


class FakeApi:
    def __init__(self, kind="avatar"):
        self.kind = kind
        self.results = []
        self.fails = []

    def job(self, job_id):
        return {"kind": self.kind, "params": {}, "inputs": [{"name": "photo", "mime": "image/png"}]}

    def input(self, job_id, name):
        return b"photo-bytes"

    def progress(self, job_id, stage, pct, timings=None):
        return True

    def result(self, job_id, files, meta, gpu_seconds):
        self.results.append((files, meta, gpu_seconds))
        return "ok"

    def fail(self, job_id, code, message, gpu_seconds):
        self.fails.append((code, message))


def test_posts_the_result(monkeypatch):
    monkeypatch.setitem(runner.PIPELINES, "avatar", lambda ctx: ([("full", "model/gltf-binary", b"glTF..")], {"ok": 1}))
    api = FakeApi()
    runner.run_job(api, "a" * 24, "avatar")
    assert len(api.results) == 1
    files, meta, secs = api.results[0]
    assert files == [("full", "model/gltf-binary", b"glTF..")] and meta == {"ok": 1} and secs >= 0
    assert api.fails == []


def test_reports_a_crash_without_details(monkeypatch):
    def boom(ctx):
        raise RuntimeError("CUDA out of memory at /secret/path")

    monkeypatch.setitem(runner.PIPELINES, "avatar", boom)
    api = FakeApi()
    runner.run_job(api, "a" * 24, "avatar")
    assert api.fails == [("pipeline_error", "3D generation failed.")]


def test_stays_quiet_when_the_job_is_gone(monkeypatch):
    def gone(ctx):
        raise JobGone()

    monkeypatch.setitem(runner.PIPELINES, "avatar", gone)
    api = FakeApi()
    runner.run_job(api, "a" * 24, "avatar")
    assert api.results == [] and api.fails == []


def test_refuses_a_kind_mismatch(monkeypatch):
    api = FakeApi(kind="fit")
    runner.run_job(api, "a" * 24, "avatar")
    assert api.fails == [("pipeline_error", "3D generation failed.")]

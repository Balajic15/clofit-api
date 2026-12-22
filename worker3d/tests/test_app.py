import json

from fastapi.testclient import TestClient

import app as worker_app
from sign import sign_request

TOKEN = "w" * 32
JOB = "a" * 24


def client(monkeypatch):
    monkeypatch.setenv("WORKER_TOKEN", TOKEN)
    calls = []
    worker_app.set_runner(lambda job_id, kind: calls.append((job_id, kind)))
    return TestClient(worker_app.app), calls


def test_run_needs_a_signature(monkeypatch):
    c, calls = client(monkeypatch)
    body = json.dumps({"jobId": JOB, "kind": "avatar"}).encode()
    assert c.post("/run", content=body).status_code == 401
    assert c.post("/run", content=body, headers={"Authorization": sign_request("x" * 32, "POST", "/run", body)}).status_code == 401
    assert calls == []


def test_signed_run_is_accepted_and_started_once(monkeypatch):
    c, calls = client(monkeypatch)
    body = json.dumps({"jobId": JOB, "kind": "avatar"}).encode()
    res = c.post("/run", content=body, headers={"Authorization": sign_request(TOKEN, "POST", "/run", body)})
    assert res.status_code == 202
    assert res.json() == {"accepted": True}
    assert calls == [(JOB, "avatar")]


def test_unknown_kind_or_bad_id_is_refused(monkeypatch):
    c, calls = client(monkeypatch)
    for payload in ({"jobId": JOB, "kind": "teleport"}, {"jobId": "../../etc", "kind": "avatar"}):
        body = json.dumps(payload).encode()
        assert c.post("/run", content=body, headers={"Authorization": sign_request(TOKEN, "POST", "/run", body)}).status_code == 400
    assert calls == []


def test_health_and_warm(monkeypatch):
    c, _ = client(monkeypatch)
    assert c.get("/healthz").json() == {"ok": True, "pipeline": "stub"}
    body = b"{}"
    assert c.post("/warm", content=body, headers={"Authorization": sign_request(TOKEN, "POST", "/warm", body)}).status_code == 204

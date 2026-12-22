"""The worker's only way out: signed calls to the CloFit API's /v1/worker routes.

The API address comes from CLOFIT_API_URL and nowhere else; a job never tells the worker where to call.
"""
import base64
import json
import os
from urllib.parse import urlparse

import httpx

from sign import sign_request


class Api:
    def __init__(self, base_url: str, token: str, timeout: float = 60.0):
        self.base = base_url.rstrip("/")
        self.prefix = urlparse(self.base).path.rstrip("/")
        self.token = token
        self.http = httpx.Client(base_url=self.base, timeout=timeout)

    @classmethod
    def from_env(cls) -> "Api":
        return cls(os.environ["CLOFIT_API_URL"], os.environ["WORKER_TOKEN"])

    def _call(self, method: str, route: str, payload: dict | None = None) -> httpx.Response:
        body = b"" if payload is None else json.dumps(payload, separators=(",", ":")).encode()
        headers = {"Authorization": sign_request(self.token, method, self.prefix + route, body)}
        if payload is not None:
            headers["Content-Type"] = "application/json"
        return self.http.request(method, route, content=body if payload is not None else None, headers=headers)

    def job(self, job_id: str) -> dict:
        res = self._call("GET", f"/v1/worker/jobs/{job_id}")
        res.raise_for_status()
        return res.json()

    def input(self, job_id: str, name: str) -> bytes:
        res = self._call("GET", f"/v1/worker/jobs/{job_id}/inputs/{name}")
        res.raise_for_status()
        return res.content

    def progress(self, job_id: str, stage: str, pct: int, timings: dict | None = None) -> bool:
        """False once the job is gone (the shopper removed it): stop working on it."""
        payload = {"stage": stage, "progress": pct, **({"timings": timings} if timings else {})}
        res = self._call("POST", f"/v1/worker/jobs/{job_id}/progress", payload)
        if res.status_code == 410:
            return False
        res.raise_for_status()
        return True

    def result(self, job_id: str, files: list[tuple[str, str, bytes]], meta: dict, gpu_seconds: float) -> str:
        payload = {
            "meta": meta,
            "gpuSeconds": round(gpu_seconds, 3),
            "files": [{"name": n, "mime": m, "b64": base64.b64encode(d).decode()} for n, m, d in files],
        }
        res = self._call("POST", f"/v1/worker/jobs/{job_id}/result", payload)
        if res.status_code == 410:
            return "gone"
        res.raise_for_status()
        return res.json()["result"]

    def fail(self, job_id: str, code: str, message: str, gpu_seconds: float) -> None:
        res = self._call("POST", f"/v1/worker/jobs/{job_id}/fail", {"code": code, "message": message, "gpuSeconds": round(gpu_seconds, 3)})
        if res.status_code not in (200, 410):
            res.raise_for_status()

"""The GPU worker's HTTP face. The API's dispatcher POSTs /run with a signed {jobId, kind}; the worker
answers 202 at once and runs the job in the background, reporting back to the API.

    POST /run      signed {jobId, kind} -> 202 {"accepted": true}
    POST /warm     signed -> 204 (starting this container was the point)
    GET  /healthz  -> {"ok": true, "pipeline": "stub" | "real"}

Run locally:  uvicorn app:app --port 8800   (with CLOFIT_API_URL and WORKER_TOKEN set)
"""
import json
import logging
import os
import re
import threading
from typing import Callable

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse

from pipelines import PIPELINES
from sign import verify_request

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
app = FastAPI(title="CloFit 3D worker", docs_url=None, redoc_url=None, openapi_url=None)
_JOB_ID = re.compile(r"^[0-9a-f]{24}$")


def _thread_runner(job_id: str, kind: str) -> None:
    from api import Api
    from runner import run_job

    threading.Thread(target=run_job, args=(Api.from_env(), job_id, kind), daemon=True).start()


_runner: Callable[[str, str], None] = _thread_runner


def set_runner(fn: Callable[[str, str], None]) -> None:
    """Lets a host run jobs its own way instead of in a thread (tests use it)."""
    global _runner
    _runner = fn


async def _signed(request: Request) -> bytes | None:
    body = await request.body()
    path = request.url.path + (f"?{request.url.query}" if request.url.query else "")
    ok = verify_request(os.environ.get("WORKER_TOKEN", ""), request.method, path, body, request.headers.get("authorization"))
    return body if ok and len(os.environ.get("WORKER_TOKEN", "")) >= 32 else None


@app.post("/run")
async def run(request: Request):
    body = await _signed(request)
    if body is None:
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    try:
        payload = json.loads(body)
        job_id, kind = str(payload["jobId"]), str(payload["kind"])
    except (ValueError, KeyError, TypeError):
        return JSONResponse({"error": "bad_request"}, status_code=400)
    if not _JOB_ID.match(job_id) or kind not in PIPELINES:
        return JSONResponse({"error": "bad_request"}, status_code=400)
    _runner(job_id, kind)
    return JSONResponse({"accepted": True}, status_code=202)


@app.post("/warm")
async def warm(request: Request):
    if await _signed(request) is None:
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    return Response(status_code=204)


@app.get("/healthz")
async def healthz():
    return {"ok": True, "pipeline": os.environ.get("PIPELINE", "stub")}

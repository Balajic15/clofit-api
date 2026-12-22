"""Runs one job: read it and its inputs from the API, run the pipeline, post the result or the failure."""
import logging
import time

from api import Api
from pipelines import PIPELINES, JobContext, JobGone

log = logging.getLogger("worker3d")


def run_job(api: Api, job_id: str, kind: str) -> None:
    started = time.monotonic()
    try:
        job = api.job(job_id)
        if job["kind"] != kind or kind not in PIPELINES:
            raise ValueError(f"job {job_id} is a {job['kind']}, asked to run it as {kind}")
        inputs = {i["name"]: api.input(job_id, i["name"]) for i in job["inputs"]}
        ctx = JobContext(job_id=job_id, kind=kind, params=job.get("params") or {}, inputs=inputs, report=lambda s, p: api.progress(job_id, s, p))
        files, meta = PIPELINES[kind](ctx)
        api.result(job_id, files, meta, time.monotonic() - started)
        log.info("job %s (%s) done in %.1f s", job_id, kind, time.monotonic() - started)
    except JobGone:
        log.info("job %s was cancelled; stopped", job_id)
    except Exception:
        # The details stay in this log; the shopper gets plain words.
        log.exception("job %s (%s) failed", job_id, kind)
        try:
            api.fail(job_id, "pipeline_error", "3D generation failed.", time.monotonic() - started)
        except Exception:
            log.exception("could not report the failure of job %s", job_id)

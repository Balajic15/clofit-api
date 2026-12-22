"""The Hugging Face Space's entry point, kept free of Gradio so it can be tested anywhere.

The API's dispatcher calls the Space's Gradio API ("run") with two strings: the job as JSON and a
CloFit-HMAC signature of it as POST /run. The call may wait in the Space's queue before it starts,
so the signature may be up to 30 minutes old here (5 minutes elsewhere). A replayed call can only
re-run a job that is still live: the API refuses results for jobs that have ended.
"""
import json
import re
from typing import Callable

from pipelines import PIPELINES
from sign import verify_request

SPACE_WINDOW_S = 30 * 60
_JOB_ID = re.compile(r"^[0-9a-f]{24}$")


class CallRefused(Exception):
    """Not a job from CloFit, or not a job this worker runs."""


def handle_call(payload: str, signature: str, token: str, run: Callable[[str, str], None]) -> str:
    if len(token) < 32 or not verify_request(token, "POST", "/run", payload.encode(), signature, window_s=SPACE_WINDOW_S):
        raise CallRefused("not signed by CloFit")
    try:
        job = json.loads(payload)
        job_id, kind = str(job["jobId"]), str(job["kind"])
    except (ValueError, KeyError, TypeError) as e:
        raise CallRefused("bad job") from e
    if not _JOB_ID.match(job_id) or kind not in PIPELINES:
        raise CallRefused("bad job")
    run(job_id, kind)
    return "done"

"""Runs the 3D worker on Modal: a small CPU web container answers /run, /warm and /healthz, and each job
runs in a GPU container that Modal starts on demand and stops when idle (billed per second).

    modal deploy modal_app.py      (once the Modal account and the "clofit-worker3d" secret exist)

The secret "clofit-worker3d" (made by the account owner in Modal's dashboard) holds CLOFIT_API_URL,
WORKER_TOKEN, PIPELINE and, for the real models, HF_TOKEN. The web endpoint's URL becomes the API's
WORKER_URL. CLOFIT_GPU picks the card (default L4, 24 GB).
"""
import os
from pathlib import Path

import modal

HERE = Path(__file__).parent
app = modal.App("clofit-worker3d")
image = modal.Image.from_dockerfile(HERE / "Dockerfile", context_dir=HERE)
secrets = [modal.Secret.from_name("clofit-worker3d")]


@app.function(image=image, gpu=os.environ.get("CLOFIT_GPU", "L4"), secrets=secrets, timeout=900, scaledown_window=120, max_containers=4)
def process(job_id: str, kind: str) -> None:
    from api import Api
    from runner import run_job

    run_job(Api.from_env(), job_id, kind)


def spawn_job(job_id: str, kind: str) -> None:
    """/run on Modal: start the GPU function and return at once."""
    process.spawn(job_id, kind)


@app.function(image=image, secrets=secrets, min_containers=0, scaledown_window=300)
@modal.asgi_app()
def web():
    import app as worker_app

    worker_app.set_runner(spawn_job)
    return worker_app.app


# Importing this module (locally or in the web container) routes /run to the GPU function.
import app as _worker_app  # noqa: E402

_worker_app.set_runner(spawn_job)

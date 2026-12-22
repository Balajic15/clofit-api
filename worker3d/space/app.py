"""CloFit's 3D worker as a Hugging Face ZeroGPU Space (free GPU, daily allowance).

The CloFit API's dispatcher calls the "run" API with a signed job; this app checks the signature
(space_entry.handle_call), then runs the job like the HTTP worker does (runner.run_job): it fetches the
inputs from the API, runs the pipeline and posts progress and the result back. Only GPU stages are
wrapped in @spaces.GPU, so waiting on the network never uses the daily allowance.

Space secrets (set in the Space's settings): WORKER_TOKEN, CLOFIT_API_URL. Variable PIPELINE: "stub"
(simple shapes) or "trellis1" (TRELLIS v1, whose weights are loaded here at start-up, outside GPU time).
"""
import logging
import os

import gradio as gr
import spaces

from api import Api
from runner import run_job
from space_entry import CallRefused, handle_call

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

if os.environ.get("PIPELINE") == "trellis1":
    from pipelines import trellis1

    trellis1.warm_up()


@spaces.GPU(duration=10)
def gpu_ready() -> bool:
    """ZeroGPU needs at least one GPU function; the real pipelines add their own."""
    import torch

    return torch.cuda.is_available()


def run(payload: str, signature: str) -> str:
    try:
        return handle_call(payload, signature, os.environ.get("WORKER_TOKEN", ""), lambda job_id, kind: run_job(Api.from_env(), job_id, kind))
    except CallRefused as e:
        raise gr.Error(str(e)) from None


with gr.Blocks(title="CloFit 3D worker") as demo:
    gr.Markdown("CloFit's 3D worker. It only runs jobs sent by the CloFit API; there is nothing to use here.")
    payload, signature, result = gr.Textbox(visible=False), gr.Textbox(visible=False), gr.Textbox(visible=False)
    gr.Button(visible=False).click(run, [payload, signature], result, api_name="run")

demo.queue(default_concurrency_limit=1).launch()

# CloFit 3D worker

Builds 3D avatars, garment models and fits for the CloFit API. The API's dispatcher (`clofit-dispatch`)
POSTs each job here; this worker reads the job's inputs from the API, runs the pipeline and posts the
result back. Every request both ways is signed with `WORKER_TOKEN` (see `sign.py`); the worker never
touches the database and only ever calls `CLOFIT_API_URL`.

| Setting | What |
|---|---|
| `CLOFIT_API_URL` | The API, e.g. `http://localhost:3000` or `https://clofit.duckdns.org` |
| `WORKER_TOKEN` | Same value as the API's `WORKER_TOKEN` (at least 32 characters) |
| `PIPELINE` | `stub` (default: CPU stand-in with simple shapes) or `real` (GPU, later step) |
| `STUB_DELAY_S` | Seconds between stub stages (default 1) |

## Run locally (CPU stand-in)

```bash
python -m venv .venv && .venv/Scripts/python -m pip install -r requirements.txt   # Windows path; bin/ on Linux
.venv/Scripts/python -m pytest -q
CLOFIT_API_URL=http://localhost:3000 WORKER_TOKEN=... .venv/Scripts/python -m uvicorn app:app --port 8800
```

Then set `WORKER_URL=http://localhost:8800` for the API and the dispatcher.

## On the free Hugging Face ZeroGPU Space (production)

`space/` holds the Space's app (`app.py`, Gradio): the API's dispatcher calls its `run` API with a signed
job (see `space_entry.py`), and the job then runs exactly as above. Only GPU stages use `@spaces.GPU`,
so the free daily allowance (about 5 GPU minutes) is spent on the GPU, not on network waits.

```bash
HF_WRITE_TOKEN=... python space/publish.py <owner>/clofit-worker3d   # uploads app + shared modules
```

The Space's secrets (Space settings): `WORKER_TOKEN`, `CLOFIT_API_URL`, `HF_TOKEN`, `PIPELINE`.
Then set the API's `WORKER_URL=https://<owner>-clofit-worker3d.hf.space` and `HF_TOKEN`.

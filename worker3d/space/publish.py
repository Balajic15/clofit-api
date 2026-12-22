"""Uploads the worker to the Hugging Face Space (needs HF_WRITE_TOKEN; secrets are set separately).

    python space/publish.py <owner>/<space-name>

The Space gets: space/app.py, space/README.md, space/requirements.txt, the worker's shared modules and
a pinned, patched copy of Microsoft's TRELLIS v1 code (space/vendor.py).
"""
import os
import shutil
import sys
import tempfile
from pathlib import Path

from huggingface_hub import HfApi

from vendor import vendor_trellis

HERE = Path(__file__).parent
WORKER = HERE.parent
SHARED = ["api.py", "runner.py", "sign.py", "space_entry.py", "pipelines"]


def main(repo_id: str) -> None:
    api = HfApi(token=os.environ["HF_WRITE_TOKEN"])
    # Free accounts may host Gradio Spaces only on ZeroGPU (free CPU Spaces need PRO).
    api.create_repo(repo_id, repo_type="space", space_sdk="gradio", space_hardware="zero-a10g", exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "space"
        out.mkdir()
        vendor_trellis(out, Path(tmp) / "work")
        for name in ["app.py", "README.md", "requirements.txt"]:
            shutil.copy(HERE / name, out / name)
        for name in SHARED:
            src = WORKER / name
            (shutil.copytree(src, out / name, ignore=shutil.ignore_patterns("__pycache__")) if src.is_dir() else shutil.copy(src, out / name))
        api.upload_folder(repo_id=repo_id, repo_type="space", folder_path=str(out), commit_message="CloFit worker update")
    print(f"uploaded to https://huggingface.co/spaces/{repo_id}")


if __name__ == "__main__":
    main(sys.argv[1])

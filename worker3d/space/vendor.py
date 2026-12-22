"""Copies Microsoft's TRELLIS v1 code (MIT) and its modified FlexiCubes (Apache-2.0) into the Space,
pinned to fixed commits, with two small patches so nothing non-commercial or heavy is needed:

- trellis/pipelines/__init__.py: the text-to-3D pipeline is not imported (it needs open3d).
- flexicubes.py: kaolin's check_tensor (a debug shape check) is replaced by a local one, so kaolin is
  not installed.

Only the parts used for image-to-3D are copied (not datasets/ or trainers/).
"""
import shutil
import subprocess
from pathlib import Path

TRELLIS = ("https://github.com/microsoft/TRELLIS.git", "193e0502b5cb3eb5997ec457d5340e95d09b158e")
FLEXICUBES = ("https://github.com/MaxtirError/FlexiCubes.git", "815e075a2a400d06c48d94c347674344ed6ae5c5")
PARTS = ["__init__.py", "models", "modules", "pipelines", "renderers", "representations", "utils"]

TEXT_TO_3D = "from .trellis_text_to_3d import TrellisTextTo3DPipeline\n"
KAOLIN = "from kaolin.utils.testing import check_tensor\n"
LOCAL_CHECK = (
    "def check_tensor(*args, **kwargs):  # replaces kaolin.utils.testing.check_tensor (debug-only shape check)\n"
    "    return True\n"
)


def _replace(text: str, old: str, new: str) -> str:
    if old not in text:
        raise ValueError(f"upstream changed: {old.strip()!r} not found")
    return text.replace(old, new)


def patch_pipelines_init(text: str) -> str:
    return _replace(text, TEXT_TO_3D, "")


def patch_flexicubes(text: str) -> str:
    return _replace(text, KAOLIN, LOCAL_CHECK)


def _fetch(url: str, commit: str, dest: Path) -> None:
    dest.mkdir(parents=True)
    git = lambda *a: subprocess.run(["git", *a], cwd=dest, check=True, capture_output=True)  # noqa: E731
    git("init", "-q")
    git("fetch", "-q", "--depth", "1", url, commit)
    git("checkout", "-q", "FETCH_HEAD")


def vendor_trellis(out: Path, work: Path) -> None:
    """Writes out/trellis/ (patched) using work/ as a scratch folder."""
    _fetch(*TRELLIS, work / "TRELLIS")
    _fetch(*FLEXICUBES, work / "FlexiCubes")
    src, dst = work / "TRELLIS" / "trellis", out / "trellis"
    dst.mkdir()
    for part in PARTS:
        s = src / part
        (shutil.copytree(s, dst / part, ignore=shutil.ignore_patterns("__pycache__")) if s.is_dir() else shutil.copy(s, dst / part))
    shutil.copy(work / "TRELLIS" / "LICENSE", dst / "LICENSE")
    init = dst / "pipelines" / "__init__.py"
    init.write_text(patch_pipelines_init(init.read_text(encoding="utf-8")), encoding="utf-8")
    flex = dst / "representations" / "mesh" / "flexicubes"
    shutil.rmtree(flex, ignore_errors=True)
    flex.mkdir()
    for name in ["flexicubes.py", "tables.py", "LICENSE.txt"]:
        shutil.copy(work / "FlexiCubes" / name, flex / name)
    (flex / "flexicubes.py").write_text(patch_flexicubes((flex / "flexicubes.py").read_text(encoding="utf-8")), encoding="utf-8")
    (flex / "NOTICE").write_text(
        f"FlexiCubes, modified by MaxtirError ({FLEXICUBES[0]} @ {FLEXICUBES[1]}), Apache-2.0 (LICENSE.txt).\n"
        "Changed for CloFit: kaolin's check_tensor replaced by a local no-op.\n",
        encoding="utf-8",
    )

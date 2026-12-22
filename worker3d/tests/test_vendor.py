import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent / "space"))
from vendor import patch_flexicubes, patch_pipelines_init  # noqa: E402

PIPELINES_INIT = """from . import samplers
from .trellis_image_to_3d import TrellisImageTo3DPipeline
from .trellis_text_to_3d import TrellisTextTo3DPipeline


def from_pretrained(path: str):
"""

FLEXICUBES = """import torch
from .tables import *
from kaolin.utils.testing import check_tensor

class FlexiCubes:
    def f(self, x):
        check_tensor(x, (None, 3), throw=True)
"""


def test_text_to_3d_is_dropped_so_open3d_is_never_needed():
    out = patch_pipelines_init(PIPELINES_INIT)
    assert "trellis_text_to_3d" not in out
    assert "from .trellis_image_to_3d import TrellisImageTo3DPipeline" in out


def test_kaolin_is_replaced_by_a_local_check_tensor_that_accepts_anything():
    out = patch_flexicubes(FLEXICUBES)
    assert "from kaolin" not in out and "import kaolin" not in out
    ns = {}
    exec(out[out.index("def check_tensor"):out.index("class FlexiCubes")], ns)
    assert ns["check_tensor"](object(), (None, 3), throw=True) is True


@pytest.mark.parametrize("patch", [patch_pipelines_init, patch_flexicubes])
def test_a_patch_refuses_text_it_does_not_recognise(patch):
    with pytest.raises(ValueError, match="upstream changed"):
        patch("import torch\n")

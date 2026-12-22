"""The 3D pipelines, one per job kind. PIPELINE=stub (default) runs the CPU stand-in; PIPELINE=trellis1
runs TRELLIS v1 on a GPU (no gated models)."""
import os
from dataclasses import dataclass, field
from typing import Callable

Files = list[tuple[str, str, bytes]]  # (name, mime, bytes)
Result = tuple[Files, dict]


class JobGone(Exception):
    """The job was cancelled or has ended on the API side: stop and post nothing."""


@dataclass
class JobContext:
    job_id: str
    kind: str
    params: dict
    inputs: dict[str, bytes]
    report: Callable[[str, int], bool]
    timings: dict[str, float] = field(default_factory=dict)

    def stage(self, words: str, pct: int) -> None:
        if not self.report(words, pct):
            raise JobGone()


def _load() -> dict[str, Callable[[JobContext], Result]]:
    name = os.environ.get("PIPELINE", "stub")
    if name == "stub":
        from pipelines import stub as p
    elif name == "trellis1":
        from pipelines import trellis1 as p
    else:
        raise RuntimeError(f"unknown PIPELINE={name!r} (use stub or trellis1)")
    return {"avatar": p.avatar, "garment3d": p.garment3d, "fit": p.fit}


PIPELINES = _load()

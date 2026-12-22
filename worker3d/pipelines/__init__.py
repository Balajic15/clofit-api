"""The 3D pipelines, one per job kind. PIPELINE=stub (default) runs the CPU stand-in; the real GPU
pipelines are added in later steps and chosen with PIPELINE=real."""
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
    if os.environ.get("PIPELINE", "stub") == "stub":
        from pipelines import stub

        return {"avatar": stub.avatar, "garment3d": stub.garment3d, "fit": stub.fit}
    raise RuntimeError("PIPELINE=real is not available yet")


PIPELINES = _load()

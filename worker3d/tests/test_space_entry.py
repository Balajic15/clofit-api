import json

import pytest

from sign import sign_request
from space_entry import CallRefused, handle_call

TOKEN = "k" * 32
JOB = "0123456789abcdef01234567"


def signed(payload: dict, token: str = TOKEN):
    body = json.dumps(payload)
    return body, sign_request(token, "POST", "/run", body.encode())


def test_runs_a_signed_job():
    runs = []
    body, sig = signed({"jobId": JOB, "kind": "garment3d"})
    assert handle_call(body, sig, TOKEN, lambda j, k: runs.append((j, k))) == "done"
    assert runs == [(JOB, "garment3d")]


@pytest.mark.parametrize(
    "payload,token",
    [
        ({"jobId": JOB, "kind": "garment3d"}, "x" * 32),  # wrong token: not from CloFit
        ({"jobId": "../etc", "kind": "garment3d"}, TOKEN),  # id goes into URL paths
        ({"jobId": JOB, "kind": "mine"}, TOKEN),  # unknown kind
    ],
)
def test_refuses_anything_else(payload, token):
    body, sig = signed(payload, token)
    with pytest.raises(CallRefused):
        handle_call(body, sig, TOKEN, lambda j, k: None)


def test_accepts_a_call_that_waited_in_the_space_queue_up_to_30_minutes():
    import time

    body = json.dumps({"jobId": JOB, "kind": "avatar"})
    old = sign_request(TOKEN, "POST", "/run", body.encode(), ts=int(time.time()) - 20 * 60)
    assert handle_call(body, old, TOKEN, lambda j, k: None) == "done"
    too_old = sign_request(TOKEN, "POST", "/run", body.encode(), ts=int(time.time()) - 40 * 60)
    with pytest.raises(CallRefused):
        handle_call(body, too_old, TOKEN, lambda j, k: None)

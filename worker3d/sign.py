"""Signs requests between the API and this worker, both ways, with the shared WORKER_TOKEN.

Same scheme as the API's src/three/sign.ts (a shared test vector keeps them equal):
    Authorization: CloFit-HMAC ts=<unix seconds>,sig=<hex>
    sig = HMAC-SHA256(token, "<METHOD>\\n<path with query>\\n<ts>\\n<sha256 hex of the body>")
"""
import hashlib
import hmac
import re
import time

WINDOW_S = 300
_HEADER = re.compile(r"^CloFit-HMAC ts=(\d{1,12}),sig=([0-9a-f]{64})$")


def _signature(token: str, method: str, path: str, body: bytes, ts: int) -> str:
    message = f"{method.upper()}\n{path}\n{ts}\n{hashlib.sha256(body).hexdigest()}"
    return hmac.new(token.encode(), message.encode(), hashlib.sha256).hexdigest()


def sign_request(token: str, method: str, path: str, body: bytes, ts: int | None = None) -> str:
    ts = int(time.time()) if ts is None else ts
    return f"CloFit-HMAC ts={ts},sig={_signature(token, method, path, body, ts)}"


def verify_request(token: str, method: str, path: str, body: bytes, header: str | None, now: float | None = None, window_s: int = WINDOW_S) -> bool:
    m = _HEADER.match(header or "")
    if not m:
        return False
    ts = int(m.group(1))
    if abs((time.time() if now is None else now) - ts) > window_s:
        return False
    return hmac.compare_digest(_signature(token, method, path, body, ts), m.group(2))

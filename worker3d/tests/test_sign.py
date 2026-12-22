from sign import sign_request, verify_request

TOKEN = "k" * 32
BODY = b'{"a":1}'
TS = 1_700_000_000

# The same string the API's test pins (test/three-sign.test.ts): both sides must sign identically.
SHARED_VECTOR = "CloFit-HMAC ts=1700000000,sig=0cca856f1166f20ee169d84dcb077ef19cd86fa0ff5ba5f623e123bf8b8af57b"


def test_matches_the_api_vector():
    assert sign_request(TOKEN, "POST", "/run", BODY, TS) == SHARED_VECTOR


def test_round_trip():
    h = sign_request(TOKEN, "POST", "/run", BODY, TS)
    assert verify_request(TOKEN, "POST", "/run", BODY, h, now=TS)
    assert not verify_request(TOKEN, "POST", "/run", b'{"a":2}', h, now=TS)
    assert not verify_request("j" * 32, "POST", "/run", BODY, h, now=TS)


def test_refuses_stale_or_garbled():
    h = sign_request(TOKEN, "POST", "/run", BODY, TS)
    assert verify_request(TOKEN, "POST", "/run", BODY, h, now=TS + 300)
    assert not verify_request(TOKEN, "POST", "/run", BODY, h, now=TS + 301)
    for bad in (None, "", "Bearer x", "CloFit-HMAC ts=1,sig=zz"):
        assert not verify_request(TOKEN, "POST", "/run", BODY, bad, now=TS)

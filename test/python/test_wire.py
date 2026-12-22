"""Wire-shape tests: the official `anthropic` Python SDK against the replay server (real HTTP)."""
import json
import os
import socket
import subprocess
import time
import urllib.request
from pathlib import Path

import anthropic
import pytest

ROOT = Path(__file__).resolve().parents[2]
SSF = "server-side-fallback-2026-07-01"
MSGS = [{"role": "user", "content": "How do I prevent buffer overflows in C?"}]
PARTIAL = "Start with bounds checks on every copy into a buffer. Then look at how the"


@pytest.fixture(scope="module")
def base_url():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    proc = subprocess.Popen(["node", "src/node.ts"], cwd=ROOT, env={**os.environ, "PORT": str(port)},
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    url = f"http://127.0.0.1:{port}"
    for _ in range(100):
        try:
            urllib.request.urlopen(url + "/health", timeout=1)
            break
        except OSError:
            time.sleep(0.1)
    else:
        proc.kill()
        raise RuntimeError("replay server did not start")
    yield url
    proc.terminate()
    proc.wait(5)


def client(base_url, scenario=None):
    headers = {"x-replay-scenario": scenario} if scenario else {}
    return anthropic.Anthropic(api_key="replay", base_url=base_url, max_retries=0, default_headers=headers)


def naive_text(m):
    return "".join(b.text for b in m.content if b.type == "text")


def checked_text(m):
    return None if m.stop_reason == "refusal" else naive_text(m)


def test_pre_output_refusal(base_url):
    m = client(base_url, "refuse;at=pre").messages.create(model="claude-opus-5-6", max_tokens=256, messages=MSGS)
    assert m.stop_reason == "refusal"
    assert m.content == []
    assert m.stop_details.category == "cyber"
    with pytest.raises(IndexError):
        m.content[0].text  # the crash pattern


def test_mid_refusal_naive_reader_gets_cut_text(base_url):
    m = client(base_url, "refuse;at=mid").messages.create(model="claude-sonnet-5-6", max_tokens=256, messages=MSGS)
    assert naive_text(m) == PARTIAL
    assert checked_text(m) is None


def test_unknown_category_parses(base_url):
    # Docs: more values can be added. The SDK must not reject one it has never seen.
    m = client(base_url, "refuse;category=future_area").messages.create(model="claude-opus-5-6", max_tokens=64, messages=MSGS)
    assert m.stop_reason == "refusal"
    assert m.stop_details.category == "future_area"


def test_stream_mid_refusal(base_url):
    shown = ""
    with client(base_url, "refuse;at=mid").messages.stream(model="claude-opus-5-6", max_tokens=256, messages=MSGS) as s:
        for t in s.text_stream:
            shown += t
        final = s.get_final_message()
    assert shown == PARTIAL
    assert final.stop_reason == "refusal"
    assert final.stop_details.category == "cyber"


def test_server_side_default_fallback(base_url):
    m = client(base_url, "refuse;category=cryptanalysis").beta.messages.create(
        model="claude-opus-5-6", max_tokens=256, messages=MSGS, betas=[SSF], fallbacks="default")
    assert m.model == "claude-opus-5-5"
    assert m.content[0].type == "fallback"
    assert m.content[0].from_.model == "claude-opus-5-6"
    assert [i.type for i in m.usage.iterations] == ["message", "fallback_message"]


def test_stream_mid_fallback(base_url):
    with client(base_url, "refuse;at=mid").beta.messages.stream(
            model="claude-opus-5-6", max_tokens=256, messages=MSGS, betas=[SSF],
            fallbacks=[{"model": "claude-opus-5-5"}]) as s:
        final = s.get_final_message()
    assert final.stop_reason == "end_turn"
    assert [b.type for b in final.content] == ["text", "fallback", "text"]
    assert final.content[1].to.model == "claude-opus-5-5"


def test_recommended_model_when_fallback_overloaded(base_url):
    m = client(base_url, "refuse;then=overloaded").beta.messages.create(
        model="claude-opus-5-6", max_tokens=64, messages=MSGS, betas=[SSF], fallbacks=[{"model": "claude-opus-5-5"}])
    assert m.stop_reason == "refusal"
    assert m.stop_details.recommended_model == "claude-opus-5-5"


def test_default_with_old_beta_is_400(base_url):
    with pytest.raises(anthropic.BadRequestError):
        client(base_url, "refuse").beta.messages.create(
            model="claude-opus-5-6", max_tokens=64, messages=MSGS, betas=["server-side-fallback-2026-06-01"], fallbacks="default")


def test_raw_stream_tail(base_url):
    req = urllib.request.Request(base_url + "/v1/messages", method="POST",
                                 data=json.dumps({"model": "claude-opus-5-6", "max_tokens": 64, "messages": MSGS, "stream": True}).encode(),
                                 headers={"content-type": "application/json", "x-replay-scenario": "refuse;at=mid"})
    body = urllib.request.urlopen(req).read().decode()
    events = [l[7:] for l in body.splitlines() if l.startswith("event: ")]
    assert events[-3:] == ["content_block_stop", "message_delta", "message_stop"]
    delta = json.loads([l for l in body.splitlines() if '"message_delta"' in l][0][6:])
    assert delta["delta"]["stop_reason"] == "refusal"

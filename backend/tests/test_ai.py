"""AI layer: grounding validator, providers (fake transports only: no network, no API charges), fallbacks, secrecy."""
import json
import logging
from types import SimpleNamespace

import anthropic
import httpx
import pytest
from pydantic import ValidationError

from app.ai import grounding
from app.ai.models import AIAnalysis, AnalysisInput, FindingNote
from app.ai.providers import (
    AnthropicProvider,
    OfflineProvider,
    OllamaProvider,
    ProviderError,
    parse_json_object,
)
from app.ai.service import AIService
from app.core.config import Settings
from app.core.errors import LimitExceeded
from app.diagnostics.models import Evidence, Finding

KEY = "sk-ant-TESTSECRET-do-not-leak-123"


def inp():
    f = Finding(id="HIGH_EXTERNAL_FRAGMENTATION", severity="warning", title="t", explanation="e", recommendation="Free neighbouring blocks.",
                evidence=[Evidence(metric="external_fragmentation", value=0.6667, unit="ratio"), Evidence(metric="free_bytes", value=2992, unit="bytes"),
                          Evidence(metric="largest_free_block", value=1000, unit="bytes")])
    return AnalysisInput(kind="simulation", facts={"capacity_bytes": 8192, "free_block_count": 25, "alloc_failures": 1}, findings=[f])


def A(summary="ok", notes=(), sugg=(), lim=""):
    return AIAnalysis(summary=summary, finding_notes=list(notes), suggestions=list(sugg), limitations=lim)


# ------------------------------------------------------------------ grounding
@pytest.mark.parametrize("text", [
    "External fragmentation is 66.7%.", "External fragmentation is 66.67%.", "There are 25 free blocks.", "Free memory is 2,992 bytes.",
    "Free memory is 2992 bytes.", "The heap is 8192 bytes (8 KiB).", "A search is O(n) in the free list.", "Allocation uses 16-byte alignment.",
    "Largest hole 1000 B of 2992 B.", "Metric p95 and C17 are fine.",
])
def test_grounded_text_is_accepted(text):
    assert grounding.check(A(text), inp()) == []


@pytest.mark.parametrize("text,needle", [
    ("37 allocations failed.", "number"), ("Fragmentation is 12.5%.", "number"), ("It failed 2 times.", "number"), ("About 3000 bytes free.", "number"),
    ("Block at 0x7ffd1234.", "address"), ("```c\nfree(p);\n```", "code"), ("Run `sudo reboot`.", "code"), ("$ rm -rf /tmp", "code"),
    ("Use os.system to fix.", "code"), ("See https://x.test", "URL"), ("Visit www.x.test", "URL"),
    ("Best Fit is the best strategy overall.", "winner"), ("First Fit always the best.", "winner"), ("Worst Fit is the winner.", "winner"),
])
def test_ungrounded_or_unsafe_text_is_rejected(text, needle):
    problems = grounding.check(A(text), inp())
    assert problems and any(needle in p for p in problems), problems


def test_problem_messages_never_quote_the_rejected_text():
    a = A("98765 failed at 0xdeadbeef via https://evil.test", notes=[FindingNote(finding_id="SECRET_ID_X", explanation="ok")])
    joined = " ".join(grounding.check(a, inp()))
    for leaked in ("98765", "deadbeef", "evil.test", "SECRET_ID_X"):
        assert leaked not in joined


def test_unknown_finding_id_rejected_and_known_accepted():
    assert grounding.check(A(notes=[FindingNote(finding_id="HIGH_EXTERNAL_FRAGMENTATION", explanation="ok")]), inp()) == []
    assert any("finding id" in p for p in grounding.check(A(notes=[FindingNote(finding_id="LEAK", explanation="ok")]), inp()))


def test_numbers_checked_in_every_text_field():
    for a in (A(sugg=["Allocate 41 blocks"]), A(lim="Only 77 samples"), A(notes=[FindingNote(finding_id="HIGH_EXTERNAL_FRAGMENTATION", explanation="9999 bytes")])):
        assert grounding.check(a, inp())


def test_only_ratios_may_appear_as_percentages():
    assert grounding.check(A("Free blocks: 2500%"), inp())   # 25 is an integer count, not a ratio


def test_offline_narrative_always_passes_grounding():
    i = inp()
    assert grounding.check(OfflineProvider().generate(i), i) == []


def test_schema_is_strict():
    with pytest.raises(ValidationError):
        AIAnalysis.model_validate({"summary": "x", "finding_notes": [], "suggestions": [], "extra": 1})
    with pytest.raises(ValidationError):
        AIAnalysis.model_validate({"summary": "", "finding_notes": [], "suggestions": []})
    with pytest.raises(ValidationError):
        AIAnalysis.model_validate({"summary": "x" * 1300, "finding_notes": [], "suggestions": []})


def test_parse_json_object_handles_fences_and_garbage():
    assert parse_json_object('{"a": 1}') == {"a": 1}
    assert parse_json_object('```json\n{"a": 1}\n```') == {"a": 1}
    for bad in ("nope", "[1,2]", ""):
        with pytest.raises(ProviderError):
            parse_json_object(bad)


# ------------------------------------------------------------------ providers with fakes
GOOD = json.dumps({"summary": "External fragmentation is 66.7% with 25 free blocks.", "finding_notes": [
    {"finding_id": "HIGH_EXTERNAL_FRAGMENTATION", "explanation": "Largest hole is 1000 B of 2992 B free."}], "suggestions": ["Free neighbouring blocks."], "limitations": "One heap state."})


class FakeAnthropic:
    def __init__(self, text=None, exc=None):
        self.calls, self._text, self._exc = [], text, exc
        self.messages = SimpleNamespace(create=self._create)

    def _create(self, **kw):
        self.calls.append(kw)
        if self._exc:
            raise self._exc
        return SimpleNamespace(content=[SimpleNamespace(type="text", text=self._text)])


def settings(**kw):
    return Settings(_env_file=None, ai_provider="anthropic", anthropic_api_key=KEY, **kw)


def svc_with(provider, **kw):
    return AIService(Settings(_env_file=None, **kw), provider=provider)


def test_anthropic_success_is_validated_and_labelled():
    fake = FakeAnthropic(GOOD)
    n = svc_with(AnthropicProvider(KEY, "claude-sonnet-5-5", 5, 512, client=fake)).analyze(inp())
    assert n.status == "ok" and n.provider_used == "anthropic" and n.grounding_checked and "Claude" in n.label
    call = fake.calls[0]
    assert call["model"] == "claude-sonnet-5-5" and call["max_tokens"] == 512 and "Never invent numbers" in call["system"]
    sent = json.loads(call["messages"][0]["content"])            # the model only ever sees measured data + findings
    assert set(sent) == {"kind", "facts", "findings"} and sent["facts"]["capacity_bytes"] == 8192
    assert KEY not in json.dumps(call)


def test_anthropic_fenced_json_is_accepted():
    n = svc_with(AnthropicProvider(KEY, "m", 5, 512, client=FakeAnthropic("```json\n" + GOOD + "\n```"))).analyze(inp())
    assert n.provider_used == "anthropic"


REQ = httpx.Request("POST", "https://api.anthropic.test/v1/messages")


@pytest.mark.parametrize("exc,needle", [
    (anthropic.APITimeoutError(request=REQ), "timed out"),
    (anthropic.APIConnectionError(request=REQ), "could not reach"),
    (anthropic.RateLimitError("limit", response=httpx.Response(429, request=REQ), body=None), "rate limit"),
    (anthropic.AuthenticationError(f"bad key {KEY}", response=httpx.Response(401, request=REQ), body=None), "rejected the API key"),
])
def test_anthropic_errors_fall_back_offline_without_leaking_details(exc, needle):
    n = svc_with(AnthropicProvider(KEY, "m", 5, 512, client=FakeAnthropic(exc=exc))).analyze(inp())
    assert n.status == "fallback" and n.provider_used == "offline" and needle in n.fallback_reason
    assert KEY not in n.model_dump_json()


@pytest.mark.parametrize("text,needle", [
    ("not json at all", "valid JSON"),
    (json.dumps({"summary": "x", "finding_notes": [], "suggestions": [], "oops": 1}), "required format"),
    (json.dumps({"summary": "37 allocations failed.", "finding_notes": [], "suggestions": []}), "not grounded"),
    (json.dumps({"summary": "Run `sudo rm -rf /`.", "finding_notes": [], "suggestions": []}), "not grounded"),
])
def test_bad_model_output_is_rejected_and_never_shown(text, needle):
    n = svc_with(AnthropicProvider(KEY, "m", 5, 512, client=FakeAnthropic(text))).analyze(inp())
    assert n.status == "fallback" and n.provider_used == "offline" and needle in n.fallback_reason and not n.grounding_checked
    assert "37 allocations" not in n.model_dump_json() and "rm -rf" not in n.model_dump_json()   # rejected text is never echoed


def test_anthropic_without_key_is_unavailable_and_falls_back():
    n = svc_with(AnthropicProvider(None, "m", 5, 512)).analyze(inp())
    assert n.status == "fallback" and "not available" in n.fallback_reason


def test_use_ai_false_and_offline_never_touch_the_provider():
    fake = FakeAnthropic(GOOD)
    s = svc_with(AnthropicProvider(KEY, "m", 5, 512, client=fake))
    assert s.analyze(inp(), use_ai=False).provider_used == "offline" and fake.calls == []
    assert AIService(Settings(_env_file=None)).analyze(inp()).status == "ok"


def test_rate_limit_blocks_runaway_calls():
    fake = FakeAnthropic(GOOD)
    s = svc_with(AnthropicProvider(KEY, "m", 5, 512, client=fake), ai_max_calls_per_minute=2)
    s.analyze(inp()); s.analyze(inp())  # noqa: E702
    with pytest.raises(LimitExceeded):
        s.analyze(inp())
    assert len(fake.calls) == 2


def ollama(handler):
    return OllamaProvider("http://ollama.test", "llama3.1", 5, transport=httpx.MockTransport(handler))


def test_ollama_success_and_request_shape():
    seen = {}

    def handler(req):
        if req.method == "GET":                      # availability probe: GET /api/tags
            return httpx.Response(200, json={"models": []})
        seen["body"] = json.loads(req.content)
        seen["path"] = req.url.path
        return httpx.Response(200, json={"message": {"content": GOOD}})
    n = svc_with(ollama(handler)).analyze(inp())
    assert n.provider_used == "ollama" and n.grounding_checked and seen["path"] == "/api/chat"
    assert seen["body"]["stream"] is False and seen["body"]["format"] == "json" and seen["body"]["model"] == "llama3.1"


@pytest.mark.parametrize("handler,needle", [
    (lambda r: httpx.Response(500), "HTTP 500"),
    (lambda r: httpx.Response(200, json={"nope": 1}), "unexpected response"),
    (lambda r: (_ for _ in ()).throw(httpx.ConnectError("refused")), "could not reach"),
    (lambda r: (_ for _ in ()).throw(httpx.ReadTimeout("slow")), "timed out"),
])
def test_ollama_failures_fall_back(handler, needle):
    p = ollama(handler)
    p.available = lambda: True  # type: ignore[method-assign]
    n = svc_with(p).analyze(inp())
    assert n.status == "fallback" and needle in n.fallback_reason


def test_ollama_unavailable_when_server_down():
    p = ollama(lambda r: (_ for _ in ()).throw(httpx.ConnectError("refused")))
    assert p.available() is False
    assert svc_with(p).analyze(inp()).status == "fallback"


# ------------------------------------------------------------------ secrecy / configuration
def test_default_provider_is_offline_and_key_is_masked():
    assert Settings(_env_file=None).ai_provider == "offline"
    s = settings()
    assert KEY not in repr(s) and KEY not in str(s.model_dump()) and KEY not in s.model_dump_json()


def test_key_read_from_either_env_name(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-from-plain-env")
    assert Settings(_env_file=None).anthropic_api_key.get_secret_value() == "sk-ant-from-plain-env"
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    monkeypatch.setenv("MEMORA_ANTHROPIC_API_KEY", "sk-ant-prefixed")
    assert Settings(_env_file=None).anthropic_api_key.get_secret_value() == "sk-ant-prefixed"


def test_status_never_contains_the_key():
    st = AIService(settings()).status()
    assert KEY not in json.dumps(st) and st["provider"] == "anthropic" and st["model"] == "claude-sonnet-5-5"


def test_logs_never_contain_the_key(caplog):
    caplog.set_level(logging.DEBUG)
    exc = anthropic.AuthenticationError(f"bad key {KEY}", response=httpx.Response(401, request=REQ), body=None)
    svc_with(AnthropicProvider(KEY, "m", 5, 512, client=FakeAnthropic(exc=exc))).analyze(inp())
    assert KEY not in caplog.text

"""AI providers behind one interface. Offline needs nothing; Anthropic and Ollama are optional.

Safety properties (tested with fake transports; no real API is ever called by the test-suite):
  * providers receive only AnalysisInput (measured numbers + our own finding text): no user-typed strings, so
    there is no prompt-injection surface from simulation names etc.;
  * the output must parse into the strict AIAnalysis schema and then pass the grounding check (service.py);
  * errors are converted to ProviderError with a message that never contains the API key or raw response bodies.
Nothing here executes model output."""
from __future__ import annotations

import json
import logging
import re
from abc import ABC, abstractmethod

import httpx

from app.ai.models import AIAnalysis, AnalysisInput, FindingNote
from app.diagnostics.models import Evidence

log = logging.getLogger("memora.ai")

SYSTEM_PROMPT = """You explain memory-allocator diagnostics to a computer-science student.
Rules you must follow:
- Use ONLY the facts and findings in the JSON the user provides. Never invent numbers, addresses, allocation ids or results.
- Any number you write must appear in the provided data. Do not compute new numbers.
- Never claim one allocation strategy is best overall; results apply to the given workload only.
- Do not include code, shell commands, links or instructions to run anything.
- Reply with ONE JSON object and nothing else, with exactly these keys:
  {"summary": str, "finding_notes": [{"finding_id": str, "explanation": str}], "suggestions": [str], "limitations": str}
- finding_id must be one of the provided finding ids. At most 6 suggestions. Keep it concise."""


class ProviderError(Exception):
    """Provider unavailable or failed. The message is safe to show to the user."""


class AIProvider(ABC):
    name: str
    label: str

    @abstractmethod
    def available(self) -> bool: ...

    @abstractmethod
    def generate(self, inp: AnalysisInput) -> AIAnalysis: ...


# --------------------------------------------------------------------------- offline
def _fmt(e: Evidence) -> str:
    v = e.value
    if isinstance(v, str):
        return v
    if e.unit == "ratio":
        return f"{v * 100:.1f}%"
    if e.unit == "bytes":
        return f"{int(v):,} B"
    if isinstance(v, float):
        return f"{v:.2f}"
    return f"{v:,}"


class OfflineProvider(AIProvider):
    """Deterministic narrative assembled from findings. Not AI: it restates what the rules found."""
    name, label = "offline", "Offline deterministic narrative (no AI model)"

    def available(self) -> bool:
        return True

    def generate(self, inp: AnalysisInput) -> AIAnalysis:
        sev = {s: sum(1 for f in inp.findings if f.severity == s) for s in ("critical", "warning", "info")}
        what = "heap" if inp.kind == "simulation" else "benchmark run"
        if sev["critical"] or sev["warning"]:
            summary = (f"The rules found {sev['critical']} critical and {sev['warning']} warning finding(s) for this {what}. "
                       "Each is listed with the measured values it is based on.")
        else:
            summary = f"The rules raised no warnings for this {what}; only informational notes follow."
        notes = [FindingNote(finding_id=f.id,
                             explanation=f"{f.explanation} Measured: " + "; ".join(f"{e.metric} = {_fmt(e)}" for e in f.evidence[:4]) + ".")
                 for f in inp.findings[:20]]
        suggestions = []
        for f in inp.findings:
            if f.severity != "info" and f.recommendation not in suggestions:
                suggestions.append(f.recommendation)
        return AIAnalysis(summary=summary, finding_notes=notes, suggestions=suggestions[:6],
                          limitations="Findings are threshold heuristics over one heap state or one workload and seed; they are not proof of a defect.")


# --------------------------------------------------------------------------- JSON extraction shared by LLM providers
def parse_json_object(text: str) -> dict:
    """Accept a bare JSON object, optionally wrapped in a ```json fence (a very common model habit)."""
    t = text.strip()
    m = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", t, re.S)
    if m:
        t = m.group(1)
    try:
        obj = json.loads(t)
    except json.JSONDecodeError as exc:
        raise ProviderError("the model did not return valid JSON") from exc
    if not isinstance(obj, dict):
        raise ProviderError("the model returned JSON that is not an object")
    return obj


def user_payload(inp: AnalysisInput) -> str:
    return json.dumps({"kind": inp.kind, "facts": inp.facts, "findings": [f.model_dump(mode="json") for f in inp.findings]}, separators=(",", ":"))


# --------------------------------------------------------------------------- Anthropic
class AnthropicProvider(AIProvider):
    name = "anthropic"

    def __init__(self, api_key: str | None, model: str, timeout_s: float, max_tokens: int, client=None):
        self._key, self._model, self._timeout, self._max_tokens = api_key, model, timeout_s, max_tokens
        self._client = client
        self.label = f"AI-generated by Claude ({model}), checked against the measured data"

    def available(self) -> bool:
        return bool(self._key) or self._client is not None

    def _get_client(self):
        if self._client is None:
            import anthropic  # imported lazily so the offline path never needs the SDK
            self._client = anthropic.Anthropic(api_key=self._key, timeout=self._timeout, max_retries=1)
        return self._client

    def generate(self, inp: AnalysisInput) -> AIAnalysis:
        if not self.available():
            raise ProviderError("Anthropic is not configured (no API key in the backend environment)")
        import anthropic
        try:
            msg = self._get_client().messages.create(
                model=self._model, max_tokens=self._max_tokens, system=SYSTEM_PROMPT,
                messages=[{"role": "user", "content": user_payload(inp)}])
        except anthropic.AuthenticationError as exc:
            raise ProviderError("Anthropic rejected the API key") from exc
        except anthropic.RateLimitError as exc:
            raise ProviderError("Anthropic rate limit reached") from exc
        except anthropic.APITimeoutError as exc:
            raise ProviderError("Anthropic request timed out") from exc
        except anthropic.APIConnectionError as exc:
            raise ProviderError("could not reach Anthropic") from exc
        except anthropic.APIError as exc:
            raise ProviderError(f"Anthropic API error ({type(exc).__name__})") from exc
        text = "".join(getattr(b, "text", "") for b in msg.content if getattr(b, "type", "") == "text")
        return AIAnalysis.model_validate(parse_json_object(text))


# --------------------------------------------------------------------------- Ollama (local)
class OllamaProvider(AIProvider):
    name = "ollama"

    def __init__(self, base_url: str, model: str, timeout_s: float, transport: httpx.BaseTransport | None = None):
        self._url, self._model, self._timeout, self._transport = base_url.rstrip("/"), model, timeout_s, transport
        self.label = f"AI-generated by local model {model} via Ollama, checked against the measured data"

    def available(self) -> bool:
        try:
            with httpx.Client(timeout=2.0, transport=self._transport) as c:
                return c.get(f"{self._url}/api/tags").status_code == 200
        except httpx.HTTPError:
            return False

    def generate(self, inp: AnalysisInput) -> AIAnalysis:
        body = {"model": self._model, "stream": False, "format": "json",
                "messages": [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": user_payload(inp)}]}
        try:
            with httpx.Client(timeout=self._timeout, transport=self._transport) as c:
                r = c.post(f"{self._url}/api/chat", json=body)
        except httpx.TimeoutException as exc:
            raise ProviderError("Ollama request timed out") from exc
        except httpx.HTTPError as exc:
            raise ProviderError("could not reach Ollama (is it running?)") from exc
        if r.status_code != 200:
            raise ProviderError(f"Ollama returned HTTP {r.status_code}")
        try:
            content = r.json()["message"]["content"]
        except (ValueError, KeyError, TypeError) as exc:
            raise ProviderError("unexpected response shape from Ollama") from exc
        return AIAnalysis.model_validate(parse_json_object(content))



"""Chooses a provider, enforces the contract, and always returns something useful.

Flow for a non-offline provider:  rate-limit → generate → strict schema → grounding check.
Any failure (not configured, timeout, bad JSON, schema mismatch, ungrounded text) falls back to the offline
narrative and says why. The rejected model text is never shown to the user."""
from __future__ import annotations

import logging
import threading
import time
from collections import deque

from pydantic import ValidationError

from app.ai import grounding
from app.ai.models import AnalysisInput, Narrative
from app.ai.providers import (
    AIProvider,
    AnthropicProvider,
    OfflineProvider,
    OllamaProvider,
    ProviderError,
)
from app.core.config import Settings
from app.core.errors import LimitExceeded

log = logging.getLogger("memora.ai")


class AIService:
    def __init__(self, settings: Settings, provider: AIProvider | None = None):
        self._s = settings
        self._offline = OfflineProvider()
        self._provider = provider or self._build(settings)
        self._calls: deque[float] = deque()
        self._lock = threading.Lock()

    @staticmethod
    def _build(s: Settings) -> AIProvider:
        if s.ai_provider == "anthropic":
            key = s.anthropic_api_key.get_secret_value() if s.anthropic_api_key else None
            return AnthropicProvider(key, s.anthropic_model, s.ai_timeout_s, s.ai_max_output_tokens)
        if s.ai_provider == "ollama":
            return OllamaProvider(s.ollama_base_url, s.ollama_model, s.ai_timeout_s)
        return OfflineProvider()

    @property
    def provider_name(self) -> str:
        return self._provider.name

    def status(self) -> dict:
        """Safe to expose: booleans and model names only, never a key."""
        configured = self._provider.available() if self._provider.name != "offline" else True
        return {"provider": self._provider.name, "available": configured, "offline_always_available": True,
                "model": (self._s.anthropic_model if self._provider.name == "anthropic"
                          else self._s.ollama_model if self._provider.name == "ollama" else None),
                "label": self._provider.label}

    def _rate_limit(self) -> None:
        with self._lock:
            now = time.monotonic()
            while self._calls and now - self._calls[0] > 60:
                self._calls.popleft()
            if len(self._calls) >= self._s.ai_max_calls_per_minute:
                raise LimitExceeded(f"AI calls are limited to {self._s.ai_max_calls_per_minute} per minute to avoid accidental spend")
            self._calls.append(now)

    def _offline_narrative(self, inp: AnalysisInput, requested: str, reason: str | None) -> Narrative:
        return Narrative(provider_requested=requested, provider_used="offline", label=self._offline.label,  # type: ignore[arg-type]
                         status="ok" if reason is None else "fallback", fallback_reason=reason, grounding_checked=False,
                         analysis=self._offline.generate(inp))

    def analyze(self, inp: AnalysisInput, use_ai: bool = True) -> Narrative:
        name = self._provider.name
        if name == "offline" or not use_ai:
            return self._offline_narrative(inp, name if use_ai else "offline", None)
        if not self._provider.available():
            return self._offline_narrative(inp, name, f"{name} is not available; showing the offline narrative instead")
        self._rate_limit()
        try:
            analysis = self._provider.generate(inp)
        except ProviderError as exc:
            log.warning("ai provider=%s failed: %s", name, exc)
            return self._offline_narrative(inp, name, f"{name} failed: {exc}; showing the offline narrative instead")
        except ValidationError:
            log.warning("ai provider=%s returned output that does not match the schema", name)
            return self._offline_narrative(inp, name, f"{name} returned output that does not match the required format; showing the offline narrative instead")
        problems = grounding.check(analysis, inp)
        if problems:
            log.warning("ai provider=%s output rejected: %d grounding problem(s)", name, len(problems))
            return self._offline_narrative(inp, name, f"{name} output was rejected because it was not grounded in the measured data ({'; '.join(problems[:3])}); showing the offline narrative instead")
        return Narrative(provider_requested=name, provider_used=name, label=self._provider.label, status="ok",  # type: ignore[arg-type]
                         fallback_reason=None, grounding_checked=True, analysis=analysis)

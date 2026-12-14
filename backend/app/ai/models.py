from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.diagnostics.models import Finding


class AnalysisInput(BaseModel):
    """Everything a provider may see: measured facts and findings computed by code. No names, no free text from users."""
    kind: Literal["simulation", "benchmark"]
    facts: dict[str, float | int | str]
    findings: list[Finding]


class FindingNote(BaseModel):
    model_config = ConfigDict(extra="forbid")
    finding_id: str = Field(max_length=64)
    explanation: str = Field(min_length=1, max_length=900)


class AIAnalysis(BaseModel):
    """Strict output schema (also used for the offline narrative). Unknown fields are rejected."""
    model_config = ConfigDict(extra="forbid")
    summary: str = Field(min_length=1, max_length=1200)
    finding_notes: list[FindingNote] = Field(max_length=20)
    suggestions: list[str] = Field(max_length=6)
    limitations: str = Field(default="", max_length=600)


class Narrative(BaseModel):
    provider_requested: Literal["offline", "anthropic", "ollama"]
    provider_used: Literal["offline", "anthropic", "ollama"]
    label: str
    status: Literal["ok", "fallback"]
    fallback_reason: str | None
    grounding_checked: bool
    analysis: AIAnalysis

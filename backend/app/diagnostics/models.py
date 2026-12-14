"""Diagnostic findings. Every finding carries the exact measured values it was derived from, so a reader
(or the AI grounding check) can trace any claim back to engine output."""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

Severity = Literal["info", "warning", "critical"]
SEVERITY_ORDER = {"critical": 0, "warning": 1, "info": 2}


class Evidence(BaseModel):
    metric: str = Field(description="Metric name as produced by the engine (or '<strategy>.<metric>' for benchmarks)")
    value: float | int | str
    unit: Literal["bytes", "ratio", "count", "ns", "per_second", "text"] = "count"


class Finding(BaseModel):
    id: str = Field(description="Stable rule identifier, e.g. HIGH_EXTERNAL_FRAGMENTATION")
    severity: Severity
    title: str
    explanation: str
    recommendation: str
    evidence: list[Evidence]


class HoleBucket(BaseModel):
    label: str
    min_bytes: int
    max_bytes: int | None
    count: int
    total_bytes: int


class Diagnostics(BaseModel):
    findings: list[Finding]
    hole_histogram: list[HoleBucket] = []
    rules_version: str = "1"
    note: str = "Computed by deterministic rules from measured engine data; no AI involved."

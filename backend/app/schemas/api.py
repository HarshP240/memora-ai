"""Pydantic request/response models: the validated boundary of the API."""
from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, create_model, field_validator

from app.workers.engine_ctypes import (  # field lists mirror the C struct (single source of truth)
    _STATS_F64,
    _STATS_U64,
)


class Strategy(StrEnum):
    first_fit = "first_fit"
    best_fit = "best_fit"
    worst_fit = "worst_fit"
    next_fit = "next_fit"


def _check_capacity(v: int) -> int:
    if v % 16 != 0:
        raise ValueError("capacity_bytes must be a multiple of 16 (the allocation alignment)")
    return v


# Typed statistics model generated from the same field list as the ctypes struct, so the OpenAPI schema
# (and the generated TypeScript types) always carry every named metric. Formulas: docs/metrics.md.
HeapStats = create_model(
    "HeapStats",
    **{n: (int, ...) for n in _STATS_U64},
    **{n: (float, ...) for n in _STATS_F64},
)
LatencyStats = create_model(
    "LatencyStats",
    **{n: (int, ...) for n in ("count", "samples", "sampled", "min_ns", "max_ns", "total_ns")},
    **{n: (float, ...) for n in ("mean_ns", "median_ns", "p95_ns", "p99_ns")},
)


class LatencyOut(BaseModel):
    alloc: LatencyStats  # type: ignore[valid-type]
    free: LatencyStats  # type: ignore[valid-type]
    realloc: LatencyStats  # type: ignore[valid-type]


class ValidateOut(BaseModel):
    valid: bool
    message: str


class SimulationCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    capacity_bytes: int = Field(ge=64, description="Arena size in bytes (multiple of 16)")
    strategy: Strategy = Strategy.first_fit
    _cap = field_validator("capacity_bytes")(_check_capacity)


class SimulationUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    strategy: Strategy | None = None


class InitializeIn(BaseModel):
    capacity_bytes: int = Field(ge=64)
    strategy: Strategy = Strategy.first_fit
    _cap = field_validator("capacity_bytes")(_check_capacity)


class AllocateIn(BaseModel):
    size: int = Field(ge=1, le=2**62, description="Bytes requested")
    zero_fill: bool = Field(default=False, description="Use calloc semantics")
    repeat: int = Field(default=1, ge=1, description="Allocate this many blocks of `size` (bounded by server limit)")


class FreeIn(BaseModel):
    allocation_id: int = Field(ge=0, le=2**62)


class ReallocateIn(BaseModel):
    allocation_id: int = Field(ge=0, le=2**62)
    new_size: int = Field(ge=1, le=2**62)


class SimulationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    name: str
    capacity_bytes: int
    strategy: str
    op_count: int
    created_at: datetime
    updated_at: datetime


class OperationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    seq: int
    kind: str
    size: int | None = None
    count: int | None = None
    strategy: str | None = None
    target_id: int | None = None
    result_status: str
    result_id: int | None = None
    engine_op: int | None = None
    call_ns: int | None = Field(default=None, description="Worker-side time around the ctypes call (includes call overhead); NOT API/DB time")
    created_at: datetime


class OperationResult(BaseModel):
    """Outcome of one simulated operation. ok=false is a *valid simulation outcome* (e.g. an OOM or a
    double free the user deliberately triggered), so the HTTP status is still 200."""
    seq: int
    kind: str
    ok: bool
    status: str
    message: str
    allocation_id: int | None
    engine_op: int | None
    call_ns: int | None
    stats: HeapStats  # type: ignore[valid-type]


class AllocateOut(BaseModel):
    results: list[OperationResult]


class OperationList(BaseModel):
    total: int
    items: list[OperationOut]


class BlockOut(BaseModel):
    header_offset: int
    payload_offset: int
    payload_capacity: int
    requested: int
    alloc_id: int
    created_op: int
    internal_fragmentation: int
    status: str


class SnapshotOut(BaseModel):
    capacity_bytes: int
    header_bytes_per_block: int
    blocks: list[BlockOut]
    stats: HeapStats  # type: ignore[valid-type]


class HealthOut(BaseModel):
    status: str
    engine_version: str
    database: str
    active_workers: int


# ---------------------------------------------------------------- diagnostics / AI (models live in app.diagnostics / app.ai)
class AnalysisRequest(BaseModel):
    use_ai: bool = Field(default=True, description="Ask the configured AI provider for a narrative (falls back to offline if unavailable)")


class AIStatus(BaseModel):
    provider: str
    available: bool
    offline_always_available: bool
    model: str | None
    label: str


class ReplayOut(BaseModel):
    upto: int
    total: int
    operation: OperationOut
    snapshot: SnapshotOut


class LearnExampleOut(BaseModel):
    id: str
    title: str
    concept: str
    summary: str
    capacity_bytes: int
    default_strategy: str
    steps: int
    compare_strategies: bool


class LearnStepOut(BaseModel):
    index: int
    label: str
    explanation: str
    op: str
    ok: bool
    status: str
    message: str
    alloc_id: int | None = None
    snapshot: SnapshotOut


class LearnRunOut(BaseModel):
    example_id: str
    strategy: str
    capacity_bytes: int
    steps: list[LearnStepOut]


class PreviewOp(BaseModel):
    kind: Literal["alloc", "free", "realloc"]
    slot: int
    size: int


class WorkloadPreview(BaseModel):
    key: str
    seed: int
    capacity_bytes: int
    max_size: int
    total_ops: int
    returned_ops: int
    sequence_hash: str
    ops: list[PreviewOp]


class SettingsOut(BaseModel):
    """Read-only server limits. Contains no secrets and no filesystem paths."""
    engine_version: str
    api_version: str
    database: str
    limits: dict[str, int | float]
    ai_provider: str

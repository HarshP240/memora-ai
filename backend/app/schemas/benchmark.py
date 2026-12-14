"""Benchmark API models."""
from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, create_model, field_validator

from app.benchmarks.runner import DETERMINISTIC_FIELDS, FLOAT_DETERMINISTIC
from app.benchmarks.workloads import WORKLOADS
from app.schemas.api import Strategy

MAX_SEED = 2**53 - 1  # JSON numbers are doubles in JavaScript; larger seeds would silently change in the browser

BenchmarkMetrics = create_model(
    "BenchmarkMetrics",
    **{n: (int, ...) for n in DETERMINISTIC_FIELDS},
    **{n: (float, ...) for n in FLOAT_DETERMINISTIC},
)


class WorkloadOut(BaseModel):
    key: str
    name: str
    description: str
    mode: str
    size_dist: str
    free_policy: str
    capacity: int
    num_ops: int
    min_size: int
    max_size: int
    p_alloc: float
    p_free: float
    p_realloc: float
    target_fill: float
    long_fraction: float


class BenchmarkCreate(BaseModel):
    workload: str
    seed: int = Field(default=1, ge=0, le=MAX_SEED)
    repetitions: int = Field(default=5, ge=1, le=100, description="Timed runs per strategy (server limit applies)")
    warmups: int = Field(default=1, ge=0, le=5)
    strategies: list[Strategy] = Field(default_factory=lambda: list(Strategy), min_length=1)
    # Overrides of the workload defaults; null/omitted keeps the default.
    capacity: int | None = Field(default=None, ge=4096)
    num_ops: int | None = Field(default=None, ge=100)
    min_size: int | None = Field(default=None, ge=1)
    max_size: int | None = Field(default=None, ge=1)
    p_alloc: float | None = Field(default=None, ge=0, le=1000)
    p_free: float | None = Field(default=None, ge=0, le=1000)
    p_realloc: float | None = Field(default=None, ge=0, le=1000)

    @field_validator("workload")
    @classmethod
    def _known(cls, v: str) -> str:
        if v not in WORKLOADS:
            raise ValueError(f"unknown workload; choose one of {sorted(WORKLOADS)}")
        return v

    @field_validator("strategies")
    @classmethod
    def _unique(cls, v: list[Strategy]) -> list[Strategy]:
        if len(set(v)) != len(v):
            raise ValueError("strategies must be unique")
        return v


class Agg(BaseModel):
    median: float
    min: float
    max: float


class LatencyAgg(BaseModel):
    count: int
    min_ns: float
    median_ns: float
    p95_ns: float
    p99_ns: float
    max_ns: float
    mean_ns: float


class TimingOut(BaseModel):
    ops_per_second: Agg
    ops_per_second_reps: list[float]
    alloc: LatencyAgg | None
    free: LatencyAgg | None
    realloc: LatencyAgg | None


class TrendPoint(BaseModel):
    op: int
    external_fragmentation: float
    memory_utilization: float
    free_block_count: int
    alloc_failures: int


class BenchmarkResultOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    strategy: str
    skipped: int
    heap_valid: bool
    deterministic_consistent: bool
    metrics: BenchmarkMetrics  # type: ignore[valid-type]
    timing: TimingOut
    trend: list[TrendPoint]


class Observation(BaseModel):
    metric: str
    label: str
    better: Literal["lower", "higher"]
    values: dict[str, float]
    leaders: list[str]
    significance: Literal["clear", "tie", "within_noise", "noisy"]
    max_spread: float | None


class SummaryOut(BaseModel):
    observations: list[Observation]
    notes: list[str]
    caveats: list[str]
    comparable: bool


class OpCountsOut(BaseModel):
    alloc: int
    free: int
    realloc: int
    total: int
    peak_logical_live_bytes: int


class EffectiveConfig(BaseModel):
    capacity: int
    num_ops: int
    min_size: int
    max_size: int
    p_alloc: float
    p_free: float
    p_realloc: float


class BenchmarkRunSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    workload: str
    status: Literal["queued", "running", "completed", "failed"]
    error: str | None
    seed: int
    repetitions: int
    warmups: int
    strategies: list[str]
    config: EffectiveConfig
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None


class BenchmarkRunOut(BenchmarkRunSummary):
    sequence_hash: str | None
    op_counts: OpCountsOut | None
    engine_version: str | None
    timer_overhead_ns: float | None
    results: list[BenchmarkResultOut]
    summary: SummaryOut | None


class BenchmarkList(BaseModel):
    total: int
    items: list[BenchmarkRunSummary]



"""Benchmark persistence. Raw measured data only; the human-readable summary is computed at read time
from these rows, so it can never drift from (or contradict) the numbers."""
from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database.session import Base
from app.models.simulation import _now


class BenchmarkRun(Base):
    __tablename__ = "benchmark_runs"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=lambda: uuid.uuid4().hex)
    workload: Mapped[str] = mapped_column(String(40), nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="queued")  # queued|running|completed|failed
    error: Mapped[str | None] = mapped_column(Text)
    seed: Mapped[int] = mapped_column(BigInteger, nullable=False)
    repetitions: Mapped[int] = mapped_column(Integer, nullable=False)
    warmups: Mapped[int] = mapped_column(Integer, nullable=False)
    strategies: Mapped[list] = mapped_column(JSON, nullable=False)
    config: Mapped[dict] = mapped_column(JSON, nullable=False)              # effective parameters actually used
    sequence_hash: Mapped[str | None] = mapped_column(String(64))
    op_counts: Mapped[dict | None] = mapped_column(JSON)
    engine_version: Mapped[str | None] = mapped_column(String(32))
    timer_overhead_ns: Mapped[float | None] = mapped_column(Float)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    results: Mapped[list[BenchmarkResult]] = relationship(
        back_populates="run", cascade="all, delete-orphan", passive_deletes=True, order_by="BenchmarkResult.id")


class BenchmarkResult(Base):
    __tablename__ = "benchmark_results"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("benchmark_runs.id", ondelete="CASCADE"), nullable=False, index=True)
    strategy: Mapped[str] = mapped_column(String(16), nullable=False)
    skipped: Mapped[int] = mapped_column(Integer, nullable=False)
    heap_valid: Mapped[bool] = mapped_column(Boolean, nullable=False)
    deterministic_consistent: Mapped[bool] = mapped_column(Boolean, nullable=False)
    metrics: Mapped[dict] = mapped_column(JSON, nullable=False)     # deterministic: identical on every repetition
    timing: Mapped[dict] = mapped_column(JSON, nullable=False)      # machine-dependent: spread over repetitions
    trend: Mapped[list] = mapped_column(JSON, nullable=False)

    run: Mapped[BenchmarkRun] = relationship(back_populates="results")

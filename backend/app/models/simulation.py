"""Persistence model. The `operations` table is an append-only log: replaying it through the
deterministic engine reproduces the heap exactly (and verifies determinism, see the service)."""
from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy import (
    BigInteger,
    DateTime,
    ForeignKey,
    Integer,
    String,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database.session import Base


def _now() -> datetime:
    return datetime.now(UTC)


class Simulation(Base):
    __tablename__ = "simulations"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=lambda: uuid.uuid4().hex)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    capacity_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    strategy: Mapped[str] = mapped_column(String(16), nullable=False)
    op_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now, nullable=False)

    operations: Mapped[list[Operation]] = relationship(
        back_populates="simulation", cascade="all, delete-orphan", passive_deletes=True, order_by="Operation.seq"
    )


class Operation(Base):
    __tablename__ = "operations"
    # The unique constraint also serves as the (simulation_id, seq) lookup index.
    __table_args__ = (UniqueConstraint("simulation_id", "seq", name="uq_operation_sim_seq"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    simulation_id: Mapped[str] = mapped_column(ForeignKey("simulations.id", ondelete="CASCADE"), nullable=False)
    seq: Mapped[int] = mapped_column(Integer, nullable=False)           # 1-based position in the log
    kind: Mapped[str] = mapped_column(String(16), nullable=False)       # init|malloc|calloc|realloc|free|reset|set_strategy
    size: Mapped[int | None] = mapped_column(BigInteger)                # malloc/calloc/realloc size, init capacity
    count: Mapped[int | None] = mapped_column(BigInteger)               # calloc count
    strategy: Mapped[str | None] = mapped_column(String(16))            # init / set_strategy
    target_id: Mapped[int | None] = mapped_column(BigInteger)           # free/realloc allocation id
    result_status: Mapped[str] = mapped_column(String(24), nullable=False)
    result_id: Mapped[int | None] = mapped_column(BigInteger)           # allocation id produced by malloc/calloc
    engine_op: Mapped[int | None] = mapped_column(BigInteger)           # engine op number (== created_op of the block)
    call_ns: Mapped[int | None] = mapped_column(BigInteger)             # worker-side call time incl. ctypes overhead
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)

    simulation: Mapped[Simulation] = relationship(back_populates="operations")

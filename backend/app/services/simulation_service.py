"""Simulation business logic: ties together the DB log, worker processes and engine.

Key ideas (interview talking points):
  * The operation log is the source of truth. The engine is deterministic, so
    replaying the log into a fresh worker rebuilds the exact same heap.
  * Replay *verifies* determinism: every replayed op must reproduce the logged status,
    allocation id and engine op number; otherwise ReplayDivergence is raised.
  * One lock per simulation serialises "run op in worker + append to log", so two
    concurrent requests can never interleave and corrupt sequence numbers.
  * Workers are cached with LRU eviction (bounded process count); evicted or crashed
    workers are transparently rebuilt from the log.
  * A worker crash/timeout mid-operation is safe: the op had not been logged yet, so the
    rebuilt state is exactly the pre-operation state and the operation is retried once.
"""
from __future__ import annotations

import logging
import threading
import time
from collections import OrderedDict
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import (
    AppError,
    InvalidRequest,
    LimitExceeded,
    NotFound,
    ReplayDivergence,
    WorkerUnavailable,
)
from app.core.logging import log_event
from app.models.simulation import Operation, Simulation
from app.workers.sim_worker import (
    WorkerCrashed,
    WorkerError,
    WorkerHandle,
    WorkerTimeout,
)

log = logging.getLogger("memora.service")

MESSAGES = {
    "ok": "Operation succeeded.",
    "zero_size": "Zero-size requests are rejected by design.",
    "overflow": "The requested size overflows 64-bit arithmetic after alignment.",
    "oom_capacity": "Out of memory: the request is larger than the total free memory.",
    "oom_fragmented": "Out of memory: enough total free memory exists, but no single free block is large enough (external fragmentation).",
    "invalid_id": "No allocation with this id was ever issued by this simulation.",
    "double_free": "Double free: this allocation was already freed.",
    "use_after_free": "Use after free: this allocation was already freed.",
}


class SimulationService:
    def __init__(self, session_factory, settings: Settings):
        self._sf = session_factory
        self._s = settings
        self._workers: OrderedDict[str, WorkerHandle] = OrderedDict()
        self._locks: dict[str, threading.Lock] = {}
        self._global = threading.Lock()
        self._replays = threading.Semaphore(2)  # bound concurrent throw-away replay workers

    # ------------------------------------------------------------------ infra
    def _lock_for(self, sim_id: str) -> threading.Lock:
        with self._global:
            return self._locks.setdefault(sim_id, threading.Lock())

    def active_workers(self) -> int:
        with self._global:
            return sum(1 for w in self._workers.values() if w.alive())

    def _spawn(self) -> WorkerHandle:
        s = self._s
        return WorkerHandle(s.engine_lib, s.worker_memory_mb, s.worker_cpu_s, s.worker_timeout_s, s.enable_test_hooks)

    def _drop_worker(self, sim_id: str) -> None:
        with self._global:
            w = self._workers.pop(sim_id, None)
        if w:
            w.close()

    def _evict_if_needed(self) -> None:
        """Keep at most max_active_workers processes; evict least-recently-used idle ones."""
        with self._global:
            victims = []
            for sid in list(self._workers):  # LRU first
                if len(self._workers) - len(victims) < self._s.max_active_workers:
                    break
                lk = self._locks.setdefault(sid, threading.Lock())
                if lk.acquire(blocking=False):  # only idle simulations can be evicted
                    victims.append((sid, lk))
            for sid, _ in victims:
                w = self._workers.pop(sid)
                w.close()
                log_event(log, "worker_evicted", sim=sid)
            for _, lk in victims:
                lk.release()

    def _replay_into(self, handle: WorkerHandle, db: Session, sim_id: str, upto: int | None = None) -> int:
        n = 0
        stmt = select(Operation).where(Operation.simulation_id == sim_id).order_by(Operation.seq).execution_options(yield_per=500)
        if upto is not None:
            stmt = stmt.where(Operation.seq <= upto)
        for op in db.scalars(stmt):
            n += 1
            if op.kind == "init":
                handle.request(cmd="init", capacity=op.size, strategy=op.strategy)
                continue
            reply = handle.request(cmd="op", **self._op_request(op))
            # Determinism check: the engine must reproduce what was logged.
            mismatch = reply["status"] != op.result_status
            if op.kind in ("malloc", "calloc"):
                mismatch |= reply["alloc_id"] != (op.result_id or 0)
            if op.engine_op is not None:
                mismatch |= reply["engine_op"] != op.engine_op
            if mismatch:
                raise ReplayDivergence(
                    f"Replay of operation #{op.seq} ({op.kind}) diverged from the log: logged "
                    f"status={op.result_status} id={op.result_id} engine_op={op.engine_op}, replayed "
                    f"status={reply['status']} id={reply['alloc_id']} engine_op={reply['engine_op']}")
        return n

    @staticmethod
    def _op_request(op: Operation) -> dict[str, Any]:
        req: dict[str, Any] = {"kind": op.kind}
        if op.kind == "malloc":
            req["size"] = op.size
        elif op.kind == "calloc":
            req.update(count=op.count, size=op.size)
        elif op.kind == "realloc":
            req.update(target_id=op.target_id, size=op.size)
        elif op.kind == "free":
            req["target_id"] = op.target_id
        elif op.kind == "set_strategy":
            req["strategy"] = op.strategy
        return req

    def _ensure_worker(self, db: Session, sim: Simulation) -> WorkerHandle:
        with self._global:
            w = self._workers.get(sim.id)
            if w and w.alive():
                self._workers.move_to_end(sim.id)
                return w
            self._workers.pop(sim.id, None)
        self._evict_if_needed()
        handle = self._spawn()
        try:
            t0 = time.perf_counter()
            n = self._replay_into(handle, db, sim.id)
            log_event(log, "worker_rebuilt", sim=sim.id, replayed_ops=n, seconds=round(time.perf_counter() - t0, 4))
        except (WorkerError, AppError):
            handle.close()
            raise
        with self._global:
            self._workers[sim.id] = handle
        return handle

    def _call(self, db: Session, sim: Simulation, retry: bool = True, **req: Any) -> dict:
        """Send a request to the simulation's worker; on crash/timeout rebuild from the log and retry once."""
        try:
            return self._ensure_worker(db, sim).request(**req)
        except (WorkerCrashed, WorkerTimeout) as exc:
            self._drop_worker(sim.id)
            log_event(log, "worker_failed", level=logging.WARNING, sim=sim.id, reason=str(exc), will_retry=retry)
            if not retry:
                raise WorkerUnavailable("The allocator worker failed repeatedly; try again.") from exc
            return self._call(db, sim, retry=False, **req)
        except WorkerError as exc:
            raise WorkerUnavailable(f"Allocator worker error: {exc}") from exc

    # ------------------------------------------------------------- simulations
    def _get(self, db: Session, sim_id: str) -> Simulation:
        sim = db.get(Simulation, sim_id)
        if not sim:
            raise NotFound(f"Simulation '{sim_id}' not found")
        return sim

    def get(self, db: Session, sim_id: str) -> Simulation:
        return self._get(db, sim_id)

    def list_simulations(self, db: Session, q: str | None = None, limit: int = 100, offset: int = 0) -> list[Simulation]:
        stmt = select(Simulation).order_by(Simulation.created_at.desc(), Simulation.id).limit(limit).offset(offset)
        if q:
            stmt = stmt.where(Simulation.name.ilike(f"%{q}%"))
        return list(db.scalars(stmt))

    def _check_capacity(self, capacity: int) -> None:
        if capacity > self._s.max_heap_bytes:
            raise LimitExceeded(f"capacity_bytes {capacity} exceeds the server limit of {self._s.max_heap_bytes}")

    def _append(self, db: Session, sim: Simulation, kind: str, reply: dict | None, **fields: Any) -> Operation:
        """Append one row to the log and bump the counter. Caller holds the simulation lock."""
        seq = sim.op_count + 1
        op = Operation(
            simulation_id=sim.id, seq=seq, kind=kind,
            result_status=(reply or {}).get("status", "ok"),
            result_id=(reply or {}).get("alloc_id") if kind in ("malloc", "calloc") else None,
            engine_op=(reply or {}).get("engine_op"), call_ns=(reply or {}).get("call_ns"), **fields,
        )
        db.add(op)
        sim.op_count = seq
        return op

    def create(self, db: Session, name: str, capacity: int, strategy: str) -> Simulation:
        self._check_capacity(capacity)
        sim = Simulation(name=name, capacity_bytes=capacity, strategy=strategy, op_count=0)
        db.add(sim)
        db.flush()
        with self._lock_for(sim.id):
            self._evict_if_needed()
            handle = self._spawn()
            try:
                handle.request(cmd="init", capacity=capacity, strategy=strategy)
                self._append(db, sim, "init", None, size=capacity, strategy=strategy)
                db.commit()
            except WorkerError as exc:
                handle.close()
                db.rollback()
                raise WorkerUnavailable(f"Could not start the allocator: {exc}") from exc
            except SQLAlchemyError:
                handle.close()
                db.rollback()
                raise
            with self._global:
                self._workers[sim.id] = handle
        return sim

    def update(self, db: Session, sim_id: str, name: str | None, strategy: str | None) -> Simulation:
        with self._lock_for(sim_id):
            sim = self._get(db, sim_id)
            if name:
                sim.name = name
            if strategy and strategy != sim.strategy:
                self._run_op(db, sim, "set_strategy", {"strategy": strategy}, strategy=strategy)
                sim.strategy = strategy
            self._commit_or_drop(db, sim)
            return sim

    def delete(self, db: Session, sim_id: str) -> None:
        with self._lock_for(sim_id):
            sim = self._get(db, sim_id)
            self._drop_worker(sim_id)
            db.delete(sim)
            db.commit()
        with self._global:
            self._locks.pop(sim_id, None)

    def initialize(self, db: Session, sim_id: str, capacity: int, strategy: str) -> Simulation:
        """(Re)initialise the heap. Logged as an `init` op, so history before it stays replayable."""
        self._check_capacity(capacity)
        with self._lock_for(sim_id):
            sim = self._get(db, sim_id)
            self._check_op_budget(sim, 1)
            self._call(db, sim, cmd="init", capacity=capacity, strategy=strategy)
            self._append(db, sim, "init", None, size=capacity, strategy=strategy)
            sim.capacity_bytes, sim.strategy = capacity, strategy
            self._commit_or_drop(db, sim)
            return sim

    # -------------------------------------------------------------- operations
    def _check_op_budget(self, sim: Simulation, extra: int) -> None:
        if sim.op_count + extra > self._s.max_ops_per_simulation:
            raise LimitExceeded(f"Simulation would exceed the limit of {self._s.max_ops_per_simulation} logged operations")

    def _commit_or_drop(self, db: Session, sim: Simulation) -> None:
        """If persisting fails, the worker is ahead of the log: discard it so it is rebuilt from the log."""
        try:
            db.commit()
        except SQLAlchemyError:
            db.rollback()
            self._drop_worker(sim.id)
            raise

    def _result(self, op: Operation, reply: dict, allocation_id: int | None) -> dict:
        return {
            "seq": op.seq, "kind": op.kind, "ok": reply["status"] == "ok", "status": reply["status"],
            "message": MESSAGES.get(reply["status"], reply["status"]), "allocation_id": allocation_id,
            "engine_op": reply["engine_op"], "call_ns": reply["call_ns"], "stats": reply["stats"],
        }

    def _run_op(self, db: Session, sim: Simulation, kind: str, params: dict, **log_fields: Any) -> dict:
        self._check_op_budget(sim, 1)
        reply = self._call(db, sim, cmd="op", kind=kind, **params)
        op = self._append(db, sim, kind, reply, **log_fields)
        alloc_id = reply["alloc_id"] if kind in ("malloc", "calloc") and reply["status"] == "ok" else params.get("target_id")
        return self._result(op, reply, alloc_id)

    def allocate(self, db: Session, sim_id: str, size: int, zero_fill: bool, repeat: int) -> list[dict]:
        if repeat > self._s.max_repeat:
            raise LimitExceeded(f"repeat must be <= {self._s.max_repeat}")
        with self._lock_for(sim_id):
            sim = self._get(db, sim_id)
            self._check_op_budget(sim, repeat)
            out = []
            for _ in range(repeat):
                if zero_fill:
                    out.append(self._run_op(db, sim, "calloc", {"count": 1, "size": size}, count=1, size=size))
                else:
                    out.append(self._run_op(db, sim, "malloc", {"size": size}, size=size))
            self._commit_or_drop(db, sim)
            return out

    def free(self, db: Session, sim_id: str, allocation_id: int) -> dict:
        with self._lock_for(sim_id):
            sim = self._get(db, sim_id)
            r = self._run_op(db, sim, "free", {"target_id": allocation_id}, target_id=allocation_id)
            self._commit_or_drop(db, sim)
            return r

    def reallocate(self, db: Session, sim_id: str, allocation_id: int, new_size: int) -> dict:
        with self._lock_for(sim_id):
            sim = self._get(db, sim_id)
            r = self._run_op(db, sim, "realloc", {"target_id": allocation_id, "size": new_size},
                             target_id=allocation_id, size=new_size)
            self._commit_or_drop(db, sim)
            return r

    def reset(self, db: Session, sim_id: str) -> dict:
        with self._lock_for(sim_id):
            sim = self._get(db, sim_id)
            r = self._run_op(db, sim, "reset", {})
            self._commit_or_drop(db, sim)
            return r

    # ------------------------------------------------------------------- reads
    def snapshot(self, db: Session, sim_id: str) -> dict:
        with self._lock_for(sim_id):
            sim = self._get(db, sim_id)
            reply = self._call(db, sim, cmd="snapshot")
            st = reply["stats"]
            return {"capacity_bytes": st["capacity_bytes"], "header_bytes_per_block": st["header_bytes_per_block"],
                    "blocks": reply["blocks"], "stats": st}

    def stats(self, db: Session, sim_id: str) -> dict:
        with self._lock_for(sim_id):
            return self._call(db, self._get(db, sim_id), cmd="stats")["stats"]

    def latency(self, db: Session, sim_id: str) -> dict:
        with self._lock_for(sim_id):
            return self._call(db, self._get(db, sim_id), cmd="latency")["latency"]

    def block(self, db: Session, sim_id: str, allocation_id: int) -> dict:
        with self._lock_for(sim_id):
            reply = self._call(db, self._get(db, sim_id), cmd="block", alloc_id=allocation_id)
            if reply["block"] is None:
                raise NotFound(MESSAGES.get(reply["status"], f"Allocation {allocation_id}: {reply['status']}"))
            return reply["block"]

    def validate(self, db: Session, sim_id: str) -> dict:
        with self._lock_for(sim_id):
            r = self._call(db, self._get(db, sim_id), cmd="validate")
            return {"valid": r["valid"], "message": r["message"]}

    def replay(self, db: Session, sim_id: str, upto: int) -> dict:
        """The heap exactly as it was after operation `upto`, rebuilt on a throw-away worker.

        Read-only: the live worker, the log and the simulation are untouched, so replaying never changes history.
        Cost is linear in `upto` (every logged operation is re-executed and verified against the log)."""
        sim = self._get(db, sim_id)
        total = sim.op_count
        if not 1 <= upto <= total:
            raise InvalidRequest(f"upto must be between 1 and {total} (operation 1 is the heap initialisation)")
        if not self._replays.acquire(timeout=5):
            raise LimitExceeded("Too many replays are running; try again in a moment.")
        handle = None
        try:
            handle = self._spawn()
            self._replay_into(handle, db, sim_id, upto)
            reply = handle.request(cmd="snapshot")
            op = db.scalar(select(Operation).where(Operation.simulation_id == sim_id, Operation.seq == upto))
        except WorkerError as exc:
            raise WorkerUnavailable(f"Replay failed: {exc}") from exc
        finally:
            if handle:
                handle.close()
            self._replays.release()
        st = reply["stats"]
        return {"upto": upto, "total": total, "operation": op,
                "snapshot": {"capacity_bytes": st["capacity_bytes"], "header_bytes_per_block": st["header_bytes_per_block"],
                             "blocks": reply["blocks"], "stats": st}}

    def operations(self, db: Session, sim_id: str, limit: int, offset: int, newest_first: bool = False) -> tuple[int, list[Operation]]:
        sim = self._get(db, sim_id)
        items = db.scalars(select(Operation).where(Operation.simulation_id == sim_id)
                           .order_by(Operation.seq.desc() if newest_first else Operation.seq).limit(limit).offset(offset))
        total = db.scalar(select(func.count()).select_from(Operation).where(Operation.simulation_id == sim.id)) or 0
        return total, list(items)

    def crash_worker_for_tests(self, sim_id: str) -> None:  # only reachable with enable_test_hooks
        with self._global:
            w = self._workers.get(sim_id)
        if w:
            try:
                w.request(cmd="crash")
            except WorkerError:
                pass

    def shutdown(self) -> None:
        with self._global:
            workers = list(self._workers.values())
            self._workers.clear()
        for w in workers:
            w.close()

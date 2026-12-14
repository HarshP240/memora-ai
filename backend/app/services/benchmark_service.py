"""Benchmark orchestration: validate -> persist (queued) -> run in an isolated process on a single
background thread -> persist results. One job at a time keeps timing measurements from competing
for CPU with each other (running two benchmarks concurrently would corrupt both)."""
from __future__ import annotations

import csv
import io
import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.benchmarks.isolated import BenchmarkFailed, run_isolated
from app.benchmarks.summary import summarize
from app.benchmarks.workloads import WORKLOADS, spec_to_dict
from app.core.config import Settings
from app.core.errors import Conflict, InvalidRequest, LimitExceeded, NotFound
from app.models.benchmark import BenchmarkResult, BenchmarkRun
from app.schemas.benchmark import BenchmarkCreate

log = logging.getLogger("memora.benchmark")
OVERRIDABLE = ("capacity", "num_ops", "min_size", "max_size", "p_alloc", "p_free", "p_realloc")
CSV_METRICS = ["alloc_attempts", "alloc_failures", "alloc_fail_capacity", "alloc_fail_fragmented", "realloc_failures",
               "external_fragmentation", "internal_fragmentation_ratio", "memory_utilization", "avg_blocks_searched",
               "blocks_searched_max", "splits", "coalesces", "peak_requested_bytes", "peak_allocated_capacity_bytes",
               "block_count", "free_block_count", "largest_free_block"]


def _lat(timing: dict, kind: str, field: str) -> Any:
    return timing[kind][field] if timing.get(kind) else ""


def _now() -> datetime:
    return datetime.now(UTC)


class BenchmarkService:
    def __init__(self, session_factory, settings: Settings):
        self._sf = session_factory
        self._s = settings
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="benchmark")

    # ------------------------------------------------------------ lifecycle
    def recover_interrupted(self) -> int:
        """A restart kills the background thread. Mark runs left queued/running as failed so the UI
        never polls forever."""
        with self._sf() as db:
            res = db.execute(update(BenchmarkRun).where(BenchmarkRun.status.in_(("queued", "running")))
                             .values(status="failed", finished_at=_now(),
                                     error="Interrupted: the server restarted before this run finished."))
            db.commit()
            return res.rowcount or 0

    def shutdown(self) -> None:
        self._pool.shutdown(wait=False, cancel_futures=True)

    # ------------------------------------------------------------ requests
    @staticmethod
    def workloads() -> list[dict]:
        return [spec_to_dict(w) for w in WORKLOADS.values()]

    def _effective(self, body: BenchmarkCreate) -> dict[str, Any]:
        s = self._s
        cfg = {k: getattr(WORKLOADS[body.workload], k) for k in OVERRIDABLE}
        cfg.update({k: getattr(body, k) for k in OVERRIDABLE if getattr(body, k) is not None})
        cfg["capacity"] = int(cfg["capacity"])
        if cfg["capacity"] % 16:
            raise InvalidRequest("capacity must be a multiple of 16 (the allocation alignment)")
        if cfg["capacity"] > s.max_heap_bytes:
            raise LimitExceeded(f"capacity exceeds the server limit of {s.max_heap_bytes} bytes")
        if cfg["num_ops"] > s.max_benchmark_ops:
            raise LimitExceeded(f"num_ops exceeds the server limit of {s.max_benchmark_ops}")
        if body.repetitions > s.max_benchmark_repetitions:
            raise LimitExceeded(f"repetitions exceeds the server limit of {s.max_benchmark_repetitions}")
        if cfg["min_size"] > cfg["max_size"]:
            raise InvalidRequest("min_size must be <= max_size")
        if cfg["max_size"] > cfg["capacity"]:
            raise InvalidRequest("max_size must be <= capacity")
        if cfg["p_alloc"] + cfg["p_free"] + cfg["p_realloc"] <= 0:
            raise InvalidRequest("at least one of p_alloc, p_free, p_realloc must be positive")
        if cfg["p_alloc"] <= 0:
            raise InvalidRequest("p_alloc must be positive, otherwise nothing is ever allocated")
        return cfg

    def create(self, db: Session, body: BenchmarkCreate) -> BenchmarkRun:
        cfg = self._effective(body)
        run = BenchmarkRun(workload=body.workload, seed=body.seed, repetitions=body.repetitions, warmups=body.warmups,
                           strategies=[st.value for st in body.strategies], config=cfg, status="queued")
        db.add(run)
        db.commit()
        self._pool.submit(self._job, run.id)
        return run

    def _job(self, run_id: str) -> None:
        with self._sf() as db:
            run = db.get(BenchmarkRun, run_id)
            if run is None:  # deleted while queued
                return
            run.status, run.started_at = "running", _now()
            db.commit()
            req = {"workload": run.workload, "seed": run.seed, "repetitions": run.repetitions,
                   "warmups": run.warmups, "strategies": run.strategies, **run.config}
            try:
                out = run_isolated(req, self._s.engine_lib, self._s.benchmark_memory_mb, int(self._s.benchmark_timeout_s) + 30,
                                   self._s.benchmark_timeout_s)
            except BenchmarkFailed as exc:
                log.warning("benchmark %s failed: %s", run_id, str(exc).splitlines()[0])
                db.refresh(run)
                run.status, run.error, run.finished_at = "failed", str(exc)[:2000], _now()
                db.commit()
                return
            except Exception as exc:  # noqa: BLE001  never leave a run stuck in "running"
                log.exception("benchmark %s crashed", run_id)
                db.refresh(run)
                run.status, run.error, run.finished_at = "failed", f"{type(exc).__name__}: {exc}", _now()
                db.commit()
                return
            db.refresh(run)  # may have been deleted meanwhile
            run.status, run.finished_at = "completed", _now()
            run.sequence_hash, run.op_counts = out["sequence_hash"], out["op_counts"]
            run.engine_version, run.timer_overhead_ns = out["engine_version"], out["timer_overhead_ns"]
            for r in out["results"]:
                db.add(BenchmarkResult(run_id=run.id, strategy=r["strategy"], skipped=r["skipped"],
                                       heap_valid=r["heap_valid"], deterministic_consistent=r["deterministic_consistent"],
                                       metrics=r["metrics"], timing=r["timing"], trend=r["trend"]))
            db.commit()

    # ------------------------------------------------------------ reads
    def _get(self, db: Session, run_id: str) -> BenchmarkRun:
        run = db.get(BenchmarkRun, run_id)
        if run is None:
            raise NotFound(f"Benchmark run {run_id} not found")
        return run

    def get(self, db: Session, run_id: str) -> dict[str, Any]:
        run = self._get(db, run_id)
        d = self._as_dict(run)
        d["summary"] = summarize(d) if run.status == "completed" and d["results"] else None
        return d

    @staticmethod
    def _as_dict(run: BenchmarkRun) -> dict[str, Any]:
        d = {c: getattr(run, c) for c in ("id", "workload", "status", "error", "seed", "repetitions", "warmups",
                                          "strategies", "config", "sequence_hash", "op_counts", "engine_version",
                                          "timer_overhead_ns", "created_at", "started_at", "finished_at")}
        d["results"] = [{"strategy": r.strategy, "skipped": r.skipped, "heap_valid": r.heap_valid,
                         "deterministic_consistent": r.deterministic_consistent, "metrics": r.metrics,
                         "timing": r.timing, "trend": r.trend} for r in run.results]
        return d

    def list(self, db: Session, limit: int, offset: int) -> tuple[int, list[BenchmarkRun]]:
        total = db.scalar(select(func.count()).select_from(BenchmarkRun)) or 0
        items = db.scalars(select(BenchmarkRun).order_by(BenchmarkRun.created_at.desc(), BenchmarkRun.id)
                           .limit(limit).offset(offset)).all()
        return total, list(items)

    def delete(self, db: Session, run_id: str) -> None:
        run = self._get(db, run_id)
        if run.status in ("queued", "running"):
            raise Conflict("This run is still in progress and cannot be deleted yet.")
        db.delete(run)
        db.commit()

    # ------------------------------------------------------------ export
    def export_csv(self, db: Session, run_id: str) -> str:
        d = self.get(db, run_id)
        if d["status"] != "completed":
            raise Conflict("Only completed runs can be exported.")
        cfg = d["config"]
        head = ["run_id", "workload", "seed", "capacity", "num_ops", "sequence_hash", "engine_version", "strategy",
                "skipped", *CSV_METRICS, "ops_per_second_median", "ops_per_second_min", "ops_per_second_max",
                "alloc_p50_ns", "alloc_p95_ns", "alloc_p99_ns", "free_p50_ns", "realloc_p50_ns", "repetitions"]
        buf = io.StringIO()
        w = csv.writer(buf, lineterminator="\n")
        w.writerow(head)
        for r in d["results"]:
            t = r["timing"]
            w.writerow([d["id"], d["workload"], d["seed"], cfg["capacity"], cfg["num_ops"], d["sequence_hash"],
                        d["engine_version"], r["strategy"], r["skipped"], *[r["metrics"][m] for m in CSV_METRICS],
                        t["ops_per_second"]["median"], t["ops_per_second"]["min"], t["ops_per_second"]["max"],
                        _lat(t, "alloc", "median_ns"), _lat(t, "alloc", "p95_ns"), _lat(t, "alloc", "p99_ns"),
                        _lat(t, "free", "median_ns"), _lat(t, "realloc", "median_ns"), d["repetitions"]])
        return buf.getvalue()

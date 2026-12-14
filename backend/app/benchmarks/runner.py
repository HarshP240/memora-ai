"""Replays one logical op sequence against every strategy, in an isolated process.

Per strategy:
  1. a *trace pass* (timing off) that samples fragmentation/utilisation for the charts and validates the heap;
  2. `warmups` discarded timed passes (page in the arena, warm caches/branch predictors);
  3. `repetitions` timed passes on fresh engine instances. Timing comes from the engine's own
     monotonic clock around each call, so Python/ctypes overhead is NOT in the numbers.

Deterministic metrics (failures, fragmentation, blocks searched, ...) must be identical across
repetitions; the runner checks that and reports `deterministic_consistent`. Timing metrics are
noisy: median/min/max over repetitions are reported, never a single sample.

Fairness rule: a failed allocation leaves its slot empty; later free/realloc on that slot is
skipped (counted in `skipped`). A failed realloc keeps the old block. All strategies see the same
requests, but one that fails more executes fewer follow-ups: reported, never hidden.
"""
from __future__ import annotations

import statistics
from typing import Any

from app.benchmarks.workloads import (
    ALLOC,
    FREE,
    WORKLOADS,
    count_ops,
    generate,
    sequence_hash,
)
from app.workers.engine_ctypes import STRATEGIES, Engine

TREND_POINTS = 100
DETERMINISTIC_FIELDS = (
    "alloc_attempts", "alloc_successes", "alloc_failures", "alloc_fail_capacity", "alloc_fail_fragmented",
    "free_successes", "free_errors", "realloc_attempts", "realloc_successes", "realloc_failures",
    "realloc_in_place", "realloc_moved", "splits", "coalesces", "blocks_searched_total", "blocks_searched_max",
    "peak_requested_bytes", "peak_allocated_capacity_bytes", "peak_active_allocations", "block_count",
    "free_block_count", "free_bytes", "largest_free_block", "requested_bytes", "allocated_capacity_bytes",
    "internal_fragmentation_bytes", "metadata_bytes",
)
FLOAT_DETERMINISTIC = ("external_fragmentation", "internal_fragmentation_ratio", "memory_utilization",
                       "avg_blocks_searched", "allocation_success_rate")


def replay(engine: Engine, ops: list, n_slots: int, trend_every: int = 0) -> tuple[int, list[dict]]:
    """Run `ops` on `engine`. Returns (skipped_count, trend_points)."""
    ids = [0] * n_slots
    skipped = 0
    trend: list[dict] = []
    malloc, free, realloc = engine.malloc, engine.free, engine.realloc
    for i, (kind, slot, size) in enumerate(ops, 1):
        if kind == ALLOC:
            _, ids[slot] = malloc(size)          # id stays 0 on failure
        elif ids[slot] == 0:
            skipped += 1
        elif kind == FREE:
            free(ids[slot])
            ids[slot] = 0
        else:
            realloc(ids[slot], size)             # failure keeps the old block
        if trend_every and i % trend_every == 0:
            s = engine.stats()
            trend.append({"op": i, "external_fragmentation": s["external_fragmentation"],
                          "memory_utilization": s["memory_utilization"], "free_block_count": s["free_block_count"],
                          "alloc_failures": s["alloc_failures"]})
    return skipped, trend


def _agg(values: list[float]) -> dict[str, float]:
    return {"median": statistics.median(values), "min": min(values), "max": max(values)}


def run_benchmark(cfg: dict[str, Any], lib_path: str | None = None) -> dict[str, Any]:
    """`cfg`: workload, seed, capacity, num_ops, min_size, max_size, p_alloc, p_free, p_realloc,
    repetitions, warmups, strategies. Pure function of cfg (plus the machine for timing)."""
    spec = WORKLOADS[cfg["workload"]]
    from dataclasses import replace
    spec = replace(spec, **{k: cfg[k] for k in ("capacity", "num_ops", "min_size", "max_size", "p_alloc",
                                                "p_free", "p_realloc") if k in cfg})
    ops = generate(spec, cfg["seed"])
    counts = count_ops(ops)
    n_slots = counts.slots
    trend_every = max(len(ops) // TREND_POINTS, 1)
    results = []
    version = ""
    timer_overhead_ns = None
    for strategy in cfg["strategies"]:
        assert strategy in STRATEGIES
        # 1. trace pass (also validates the final heap)
        e = Engine(spec.capacity, strategy, lib_path, timing=False)
        version = e.version()
        timer_overhead_ns = e.timer_overhead_ns()
        skipped, trend = replay(e, ops, n_slots, trend_every)
        valid, msg = e.validate()
        e.close()
        # 2/3. warm-ups and timed repetitions
        det_rows: list[tuple] = []
        reps: list[dict] = []
        for rep in range(cfg["warmups"] + cfg["repetitions"]):
            e = Engine(spec.capacity, strategy, lib_path, timing=True)
            skipped_rep, _ = replay(e, ops, n_slots)
            if rep >= cfg["warmups"]:
                st = e.stats()
                lat = {k: e.latency(k) for k in ("alloc", "free", "realloc")}
                det_rows.append(tuple(st[f] for f in DETERMINISTIC_FIELDS)
                                + tuple(round(st[f], 12) for f in FLOAT_DETERMINISTIC) + (skipped_rep,))
                reps.append({"stats": st, "lat": lat})
            e.close()
        consistent = len(set(det_rows)) == 1
        st = reps[-1]["stats"]
        timing: dict[str, Any] = {"ops_per_second": _agg([r["stats"]["ops_per_second"] for r in reps])}
        for kind in ("alloc", "free", "realloc"):
            rows = [r["lat"][kind] for r in reps if r["lat"][kind]["count"] > 0]
            timing[kind] = ({"count": rows[-1]["count"],
                             **{f: statistics.median(x[f] for x in rows)
                                for f in ("min_ns", "median_ns", "p95_ns", "p99_ns", "max_ns", "mean_ns")
                                if f in rows[0]}} if rows else None)
        timing["ops_per_second_reps"] = [r["stats"]["ops_per_second"] for r in reps]
        results.append({
            "strategy": strategy,
            "heap_valid": valid, "heap_message": msg,
            "deterministic_consistent": consistent,
            "skipped": skipped,
            "metrics": {**{f: st[f] for f in DETERMINISTIC_FIELDS}, **{f: st[f] for f in FLOAT_DETERMINISTIC}},
            "timing": timing,
            "trend": trend,
        })
    return {
        "engine_version": version,
        "sequence_hash": sequence_hash(ops),
        "op_counts": {"alloc": counts.alloc, "free": counts.free, "realloc": counts.realloc, "total": len(ops),
                      "peak_logical_live_bytes": counts.peak_logical_live_bytes},
        "effective_config": {"capacity": spec.capacity, "num_ops": spec.num_ops, "min_size": spec.min_size,
                             "max_size": spec.max_size, "p_alloc": spec.p_alloc, "p_free": spec.p_free,
                             "p_realloc": spec.p_realloc},
        "timer_overhead_ns": timer_overhead_ns,
        "results": results,
    }

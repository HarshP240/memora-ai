"""Honest, data-derived summary of a benchmark run.

Rules (tested): built only from measured numbers; never names an overall winner; says when strategies
are not comparable (different failure counts); says when a timing gap is within noise; always lists caveats."""
from __future__ import annotations

from typing import Any

NOISE_GAP = 0.05      # timing differences below 5% are treated as indistinguishable
NOISY_SPREAD = 0.20   # (max-min)/median above 20% across repetitions => flagged as noisy

# key, label, better, source ("metrics" or "timing"), accessor
METRICS: list[tuple[str, str, str, str]] = [
    ("alloc_failures", "Failed allocations", "lower", "metrics"),
    ("external_fragmentation", "External fragmentation (final)", "lower", "metrics"),
    ("avg_blocks_searched", "Avg blocks searched per search", "lower", "metrics"),
    ("memory_utilization", "Memory utilisation (final)", "higher", "metrics"),
    ("ops_per_second", "Throughput (engine-timed ops/s)", "higher", "timing"),
    ("alloc_p50_ns", "Allocation latency p50 (ns)", "lower", "timing"),
]


def _value(result: dict, key: str, source: str) -> tuple[float | None, float]:
    """(value, relative spread over repetitions; 0 for deterministic metrics)."""
    if source == "metrics":
        return result["metrics"].get(key), 0.0
    t = result["timing"]
    if key == "ops_per_second":
        a = t["ops_per_second"]
        return a["median"], (a["max"] - a["min"]) / a["median"] if a["median"] else 0.0
    if key == "alloc_p50_ns":
        a = t.get("alloc")
        return (a["median_ns"], 0.0) if a else (None, 0.0)
    return None, 0.0


def summarize(run: dict[str, Any]) -> dict[str, Any]:
    results = [r for r in run["results"]]
    notes: list[str] = []
    observations: list[dict] = []
    if len(results) < 2:
        return {"observations": [], "notes": ["Only one strategy was run, so there is nothing to compare."],
                "caveats": _caveats(run), "comparable": True}

    failures = {r["strategy"]: r["metrics"]["alloc_failures"] for r in results}
    comparable = len(set(failures.values())) == 1
    if not comparable:
        notes.append(
            "Strategies failed different numbers of allocations (" +
            ", ".join(f"{k}: {v}" for k, v in failures.items()) +
            "). A strategy that fails more also executes fewer follow-up operations, so latency, throughput and "
            "fragmentation are NOT measured over identical work. Compare them with that in mind.")
    if any(not r["heap_valid"] for r in results):
        notes.append("WARNING: at least one final heap failed validation; treat this run's results as invalid.")
    if any(not r["deterministic_consistent"] for r in results):
        notes.append("WARNING: deterministic metrics differed between repetitions of the same strategy, which "
                     "should be impossible; the results are unreliable.")

    leaders_seen: set[str] = set()
    for key, label, better, source in METRICS:
        vals: dict[str, float] = {}
        spreads: dict[str, float] = {}
        for r in results:
            v, sp = _value(r, key, source)
            if v is not None:
                vals[r["strategy"]] = v
                spreads[r["strategy"]] = sp
        if len(vals) < 2:
            continue
        best = (min if better == "lower" else max)(vals.values())
        leaders = [s for s, v in vals.items() if v == best]
        ordered = sorted(vals.values(), reverse=(better == "higher"))
        gap = abs(ordered[1] - ordered[0]) / abs(ordered[0]) if ordered[0] else (0.0 if ordered[1] == 0 else 1.0)
        if len(set(vals.values())) == 1:
            significance = "tie"
        elif source == "timing":
            noisy = any(spreads[s] > NOISY_SPREAD for s in vals)
            significance = "within_noise" if gap < NOISE_GAP else "noisy" if noisy else "clear"
        else:
            significance = "clear"
        if significance == "clear":
            leaders_seen.update(leaders)
        observations.append({"metric": key, "label": label, "better": better, "values": vals,
                             "leaders": leaders if significance in ("clear", "noisy") else [],
                             "significance": significance,
                             "max_spread": max(spreads.values()) if source == "timing" else None})

    clear = [o for o in observations if o["significance"] == "clear"]
    if len(leaders_seen) > 1:
        notes.append("No single strategy leads on every metric in this run: the leaders differ per metric.")
    elif not clear:
        notes.append("No metric shows a clear difference between the strategies on this workload and seed.")
    for o in observations:
        if o["significance"] == "within_noise":
            notes.append(f"{o['label']}: the gap between the two best strategies is under {NOISE_GAP:.0%}, "
                         "which is within run-to-run noise; no ranking is implied.")
        elif o["significance"] == "noisy":
            notes.append(f"{o['label']}: repetitions varied by more than {NOISY_SPREAD:.0%}; treat this ranking as unreliable.")
    return {"observations": observations, "notes": notes, "caveats": _caveats(run), "comparable": comparable}


def _caveats(run: dict[str, Any]) -> list[str]:
    cfg = run["config"]
    out = [
        f"Single workload ({run['workload']}) with a single seed ({run['seed']}); another workload or seed can rank "
        "the strategies differently. Run several seeds before drawing conclusions.",
        "Timing is from the engine's own monotonic clock around each call and includes its measured overhead"
        + (f" (about {run['timer_overhead_ns']:.0f} ns per timed call)" if run.get("timer_overhead_ns") else "")
        + "; it excludes API, database and Python time. Absolute numbers depend on this machine and build.",
        "Fragmentation, utilisation and counts are the heap's final state after the last operation.",
    ]
    if cfg.get("num_ops", 0) < 1000:
        out.append("Very few operations were run; results are dominated by start-up effects.")
    return out

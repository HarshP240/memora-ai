"""Rules over a completed benchmark run (comparison between strategies). Same principle as rules.py: every
finding carries the measured numbers it rests on, and none declares a universal winner."""
from __future__ import annotations

from typing import Any

from app.diagnostics.models import SEVERITY_ORDER, Diagnostics, Evidence, Finding

FRAG_SPREAD = 0.15        # absolute gap in final external fragmentation worth reporting
SEARCH_RATIO = 3.0        # max/min avg blocks searched worth reporting
NOISY_SPREAD = 0.20


def _per_strategy(results: list[dict], metric: str, unit: str) -> list[Evidence]:
    return [Evidence(metric=f"{r['strategy']}.{metric}", value=r["metrics"][metric], unit=unit) for r in results]  # type: ignore[arg-type]


def diagnose_benchmark(run: dict[str, Any]) -> Diagnostics:
    results = run["results"]
    F: list[Finding] = []
    if len(results) < 2:
        F.append(Finding(id="BENCH_SINGLE_STRATEGY", severity="info", title="Only one strategy was run",
                         explanation="There is nothing to compare.", recommendation="Run at least two strategies.", evidence=[]))
        return Diagnostics(findings=F)

    bad = [r["strategy"] for r in results if not r["heap_valid"] or not r["deterministic_consistent"]]
    if bad:
        F.append(Finding(id="BENCH_INVALID", severity="critical", title="Benchmark integrity check failed",
                         explanation="A final heap failed validation or deterministic metrics differed between repetitions, so this run is unreliable.",
                         recommendation="Discard this run and report it as a bug with the seed and configuration.",
                         evidence=[Evidence(metric="strategies_failing_checks", value=", ".join(bad), unit="text")]))

    fails = {r["strategy"]: r["metrics"]["alloc_failures"] for r in results}
    if len(set(fails.values())) > 1:
        F.append(Finding(
            id="BENCH_FAILURES_DIFFER", severity="warning", title="Strategies failed different numbers of allocations",
            explanation=("A strategy that fails more also executes fewer follow-up operations, so latency, throughput and fragmentation were not "
                         "measured over identical work."),
            recommendation="Compare failure counts first; treat timing differences as secondary for this run.",
            evidence=_per_strategy(results, "alloc_failures", "count")))
    elif max(fails.values()) > 0:
        F.append(Finding(
            id="BENCH_SAME_FAILURES", severity="info", title="Every strategy failed the same number of allocations",
            explanation="Identical failure counts are consistent with demand that exceeds what the heap can hold regardless of placement.",
            recommendation="Increase the heap capacity or reduce the demand to see placement differences.",
            evidence=_per_strategy(results, "alloc_failures", "count")))

    ext = [r["metrics"]["external_fragmentation"] for r in results]
    if max(ext) - min(ext) >= FRAG_SPREAD:
        F.append(Finding(
            id="BENCH_FRAGMENTATION_SPREAD", severity="info", title="Final external fragmentation differs between strategies",
            explanation="The same requests left holes of different shapes depending on the placement rule. This applies to this workload and seed only.",
            recommendation="Repeat with other seeds before generalising.",
            evidence=_per_strategy(results, "external_fragmentation", "ratio")))

    avg = [r["metrics"]["avg_blocks_searched"] for r in results]
    if min(avg) > 0 and max(avg) / min(avg) >= SEARCH_RATIO:
        F.append(Finding(
            id="BENCH_SEARCH_COST_SPREAD", severity="info", title="Search cost differs strongly between strategies",
            explanation="Average free blocks examined per search differs by a large factor. This count is deterministic and not affected by timer noise.",
            recommendation="Use this deterministic number when timing is noisy.",
            evidence=_per_strategy(results, "avg_blocks_searched", "count")))

    spreads = []
    for r in results:
        t = r["timing"]["ops_per_second"]
        spreads.append((t["max"] - t["min"]) / t["median"] if t["median"] else 0.0)
    if max(spreads) > NOISY_SPREAD:
        F.append(Finding(
            id="BENCH_TIMING_NOISY", severity="info", title="Timing varied a lot between repetitions",
            explanation="Throughput differed by more than 20% between repetitions of the same strategy, so timing rankings are unreliable.",
            recommendation="Increase repetitions or the operation count, and close other programs.",
            evidence=[Evidence(metric=f"{r['strategy']}.ops_per_second_spread", value=round(s, 4), unit="ratio") for r, s in zip(results, spreads, strict=True)]))

    if not any(f.severity in ("warning", "critical") for f in F):
        F.append(Finding(id="BENCH_NO_MAJOR_DIFFERENCE", severity="info", title="No major difference flagged by the rules",
                         explanation="No rule found a failure-count difference or integrity problem in this run.",
                         recommendation="Try other workloads or seeds.", evidence=_per_strategy(results, "alloc_failures", "count")))
    F.sort(key=lambda f: SEVERITY_ORDER[f.severity])
    return Diagnostics(findings=F)

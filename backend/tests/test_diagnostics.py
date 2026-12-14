"""Deterministic rule tests: hand-built stats at, just below and just above each threshold + real-engine checks."""
import copy

import pytest

from app.diagnostics import rules
from app.diagnostics.benchmark_rules import diagnose_benchmark
from app.diagnostics.rules import diagnose_heap, hole_histogram
from app.workers.engine_ctypes import Engine


def base(**over):
    s = dict(capacity_bytes=10_000, free_bytes=8000, largest_free_block=8000, free_block_count=1, block_count=3, metadata_bytes=144,
             allocated_capacity_bytes=1856, requested_bytes=1800, internal_fragmentation_bytes=56, internal_fragmentation_ratio=0.03,
             external_fragmentation=0.0, memory_utilization=0.18, active_allocations=2, alloc_attempts=2, alloc_failures=0,
             alloc_fail_capacity=0, alloc_fail_fragmented=0, free_errors=0, rejected_requests=0, realloc_attempts=0,
             realloc_successes=0, realloc_moved=0, realloc_in_place=0, search_events=2, avg_blocks_searched=1.0,
             blocks_searched_max=1, free_successes=0, header_bytes_per_block=48)
    s.update(over)
    return s


def ids(stats, blocks=(), valid=None):
    return {f.id for f in diagnose_heap(stats, list(blocks), valid).findings}


def holes(*sizes):
    return [{"status": "free", "payload_capacity": n} for n in sizes]


def test_baseline_is_healthy():
    assert ids(base()) == {"HEALTHY"}


def test_no_activity_short_circuits():
    assert ids(base(alloc_attempts=0)) == {"NO_ACTIVITY"}


@pytest.mark.parametrize("ext,fb,expect", [(0.49, 2, False), (0.50, 2, True), (0.80, 2, True), (0.90, 1, False)])
def test_external_fragmentation_threshold_and_needs_two_holes(ext, fb, expect):
    assert ("HIGH_EXTERNAL_FRAGMENTATION" in ids(base(external_fragmentation=ext, free_block_count=fb))) is expect


def test_external_fragmentation_severity_levels():
    sev = lambda e: next(f.severity for f in diagnose_heap(base(external_fragmentation=e, free_block_count=3), []).findings if f.id == "HIGH_EXTERNAL_FRAGMENTATION")  # noqa: E731
    assert sev(0.6) == "warning" and sev(0.75) == "critical"


@pytest.mark.parametrize("field,rule", [("alloc_fail_fragmented", "FRAGMENTATION_FAILURES"), ("alloc_fail_capacity", "CAPACITY_FAILURES"),
                                        ("free_errors", "INVALID_FREES"), ("rejected_requests", "REJECTED_REQUESTS")])
def test_counter_rules(field, rule):
    assert rule not in ids(base())
    assert rule in ids(base(**{field: 1}))


def test_internal_fragmentation_requires_live_allocations_and_threshold():
    assert "HIGH_INTERNAL_FRAGMENTATION" not in ids(base(internal_fragmentation_ratio=0.149))
    assert "HIGH_INTERNAL_FRAGMENTATION" in ids(base(internal_fragmentation_ratio=0.15))
    assert "HIGH_INTERNAL_FRAGMENTATION" not in ids(base(internal_fragmentation_ratio=0.9, active_allocations=0))


def test_metadata_and_utilization_thresholds():
    assert "HIGH_METADATA_OVERHEAD" not in ids(base(metadata_bytes=1499))
    assert "HIGH_METADATA_OVERHEAD" in ids(base(metadata_bytes=1500))
    assert "HIGH_UTILIZATION" not in ids(base(free_bytes=1001))
    assert "HIGH_UTILIZATION" in ids(base(free_bytes=1000))


def test_many_small_holes_needs_count_and_small_median():
    many_small = holes(*([100] * 8))
    assert "MANY_SMALL_HOLES" in ids(base(free_block_count=8), many_small)
    assert "MANY_SMALL_HOLES" not in ids(base(free_block_count=7), holes(*([100] * 7)))
    assert "MANY_SMALL_HOLES" not in ids(base(free_block_count=8), holes(*([1000] * 8)))


def test_search_cost_needs_enough_searches():
    assert "HIGH_SEARCH_COST" not in ids(base(avg_blocks_searched=50.0, search_events=19))
    assert "HIGH_SEARCH_COST" in ids(base(avg_blocks_searched=32.0, search_events=20))


def test_realloc_moves_rule():
    assert "REALLOC_MOVES" not in ids(base(realloc_successes=4, realloc_moved=4))
    assert "REALLOC_MOVES" in ids(base(realloc_successes=10, realloc_moved=5))
    assert "REALLOC_MOVES" not in ids(base(realloc_successes=10, realloc_moved=4))


def test_heap_invalid_is_critical_and_sorted_first():
    d = diagnose_heap(base(external_fragmentation=0.9, free_block_count=3), [], heap_valid=False)
    assert d.findings[0].id == "HEAP_INVALID" and d.findings[0].severity == "critical"


def test_every_finding_has_evidence_taken_from_the_input():
    stats = base(external_fragmentation=0.9, free_block_count=9, alloc_fail_fragmented=3, free_errors=2, metadata_bytes=4000)
    for f in diagnose_heap(stats, holes(*([50] * 9))).findings:
        assert f.evidence, f.id
        for e in f.evidence:
            if e.metric in stats:
                assert e.value == stats[e.metric], (f.id, e.metric)


def test_rules_do_not_mutate_input_and_are_deterministic():
    stats, blocks = base(external_fragmentation=0.9, free_block_count=9), holes(*([50] * 9))
    before = copy.deepcopy((stats, blocks))
    a, b = diagnose_heap(stats, blocks), diagnose_heap(stats, blocks)
    assert (stats, blocks) == before and a == b


def test_hole_histogram_buckets_cover_every_hole():
    h = hole_histogram(holes(10, 64, 65, 256, 257, 1024, 1025, 4096, 4097, 99999))
    assert [b.count for b in h] == [2, 2, 2, 2, 2] and sum(b.total_bytes for b in h) == 10 + 64 + 65 + 256 + 257 + 1024 + 1025 + 4096 + 4097 + 99999
    assert hole_histogram([{"status": "allocated", "payload_capacity": 5}])[0].count == 0
    assert rules.HOLE_BUCKETS[-1][2] is None


def test_real_engine_checkerboard_triggers_expected_rules():
    e = Engine(8192, "first_fit", timing=False)
    try:
        got = [e.malloc(100)[1] for _ in range(50)]
        for i in got[1::2]:
            e.free(i)
        assert e.malloc(500)[0] != 0
        d = diagnose_heap(e.stats(), e.snapshot(), e.validate()[0])
    finally:
        e.close()
    found = {f.id for f in d.findings}
    assert {"HIGH_EXTERNAL_FRAGMENTATION", "FRAGMENTATION_FAILURES"} <= found and "CAPACITY_FAILURES" not in found
    # 25 freed blocks, but the last one (index 50) coalesces with the free tail: 24 isolated holes + 1 merged tail = 25
    assert sum(b.count for b in d.hole_histogram) == 25


# ------------------------------------------------------------------ benchmark rules
def res(name, fails=0, ext=0.2, avg=5.0, ops=1e6, spread=0.02, valid=True, ok=True):
    return {"strategy": name, "heap_valid": valid, "deterministic_consistent": ok,
            "metrics": {"alloc_failures": fails, "external_fragmentation": ext, "avg_blocks_searched": avg},
            "timing": {"ops_per_second": {"median": ops, "min": ops * (1 - spread / 2), "max": ops * (1 + spread / 2)}}}


def bids(*results):
    return {f.id for f in diagnose_benchmark({"results": list(results)}).findings}


def test_benchmark_rules():
    assert bids(res("a")) == {"BENCH_SINGLE_STRATEGY"}
    assert bids(res("a"), res("b")) == {"BENCH_NO_MAJOR_DIFFERENCE"}
    assert "BENCH_FAILURES_DIFFER" in bids(res("a", fails=1), res("b", fails=5))
    assert "BENCH_SAME_FAILURES" in bids(res("a", fails=3), res("b", fails=3))
    assert "BENCH_FRAGMENTATION_SPREAD" in bids(res("a", ext=0.1), res("b", ext=0.3))
    assert "BENCH_FRAGMENTATION_SPREAD" not in bids(res("a", ext=0.1), res("b", ext=0.2))
    assert "BENCH_SEARCH_COST_SPREAD" in bids(res("a", avg=2), res("b", avg=7))
    assert "BENCH_TIMING_NOISY" in bids(res("a", spread=0.5), res("b"))
    assert "BENCH_INVALID" in bids(res("a", valid=False), res("b"))
    assert "BENCH_INVALID" in bids(res("a", ok=False), res("b"))


def test_benchmark_findings_never_name_a_universal_winner():
    from app.ai.grounding import _WINNER
    d = diagnose_benchmark({"results": [res("a", fails=1, ext=0.1, avg=2), res("b", fails=5, ext=0.5, avg=9, spread=0.6)]})
    for f in d.findings:
        assert not _WINNER.search(f.explanation + f.recommendation + f.title)

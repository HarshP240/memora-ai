"""Rule set for a single heap. Thresholds are named constants so they are reviewable and testable; they are
engineering heuristics, not laws: a finding says "this measurement crosses the threshold", never "this is wrong".

Rules never look at anything but the stats dict and the snapshot blocks (both produced by the C engine)."""
from __future__ import annotations

import statistics
from typing import Any

from app.diagnostics.models import (
    SEVERITY_ORDER,
    Diagnostics,
    Evidence,
    Finding,
    HoleBucket,
)

EXT_FRAG_WARN, EXT_FRAG_CRIT = 0.50, 0.75
INT_FRAG_WARN = 0.15            # share of allocated capacity that is slack
METADATA_WARN = 0.15            # headers as a share of the arena
UTILIZATION_WARN = 0.90         # share of the arena that is not free payload
SMALL_HOLE_BYTES = 256
MANY_HOLES = 8
SEARCH_COST_WARN = 32.0
MIN_SEARCHES_FOR_COST = 20
REALLOC_MOVE_SHARE = 0.5
MIN_REALLOCS = 5

HOLE_BUCKETS = [("≤ 64 B", 0, 64), ("65–256 B", 65, 256), ("257 B–1 KiB", 257, 1024),
                ("1–4 KiB", 1025, 4096), ("> 4 KiB", 4097, None)]


def hole_histogram(blocks: list[dict]) -> list[HoleBucket]:
    out = []
    holes = [b["payload_capacity"] for b in blocks if b["status"] == "free"]
    for label, lo, hi in HOLE_BUCKETS:
        sel = [h for h in holes if h >= lo and (hi is None or h <= hi)]
        out.append(HoleBucket(label=label, min_bytes=lo, max_bytes=hi, count=len(sel), total_bytes=sum(sel)))
    return out


def _ev(stats: dict, *names: str, units: dict[str, str] | None = None) -> list[Evidence]:
    units = units or {}
    out = []
    for n in names:
        unit = units.get(n) or ("bytes" if n.endswith("bytes") or n in ("largest_free_block", "smallest_free_block")
                                else "ratio" if n in ("external_fragmentation", "internal_fragmentation_ratio", "memory_utilization", "allocation_success_rate")
                                else "count")
        out.append(Evidence(metric=n, value=stats[n], unit=unit))
    return out


def diagnose_heap(stats: dict[str, Any], blocks: list[dict], heap_valid: bool | None = None) -> Diagnostics:
    F: list[Finding] = []
    hist = hole_histogram(blocks)
    cap = stats["capacity_bytes"]

    if heap_valid is False:
        F.append(Finding(id="HEAP_INVALID", severity="critical", title="Heap validator reported corruption",
                         explanation="The engine's invariant checker failed, so every other number may be unreliable.",
                         recommendation="Stop using this heap and reproduce the operation sequence on a fresh simulation.",
                         evidence=[Evidence(metric="heap_valid", value="false", unit="text")]))

    if stats["alloc_attempts"] == 0 and stats["realloc_attempts"] == 0 and stats["rejected_requests"] == 0:
        F.append(Finding(id="NO_ACTIVITY", severity="info", title="No allocation activity yet",
                         explanation="No allocation has been attempted on this heap, so there is nothing to diagnose.",
                         recommendation="Allocate and free some blocks, or run a benchmark workload.",
                         evidence=_ev(stats, "alloc_attempts")))
        return Diagnostics(findings=F, hole_histogram=hist)

    ext, free_blocks = stats["external_fragmentation"], stats["free_block_count"]
    if free_blocks >= 2 and ext >= EXT_FRAG_WARN:
        F.append(Finding(
            id="HIGH_EXTERNAL_FRAGMENTATION", severity="critical" if ext >= EXT_FRAG_CRIT else "warning",
            title="Free memory is split into many pieces",
            explanation=("External fragmentation is 1 − largest free block ÷ total free memory. A high value means most free bytes are "
                         "not in the largest hole, so a large request can fail even though enough bytes are free in total."),
            recommendation=("Free adjacent blocks so they coalesce, allocate similar-sized blocks together, or replay this workload "
                            "against every strategy in the Benchmark Lab to see whether placement changes the result."),
            evidence=_ev(stats, "external_fragmentation", "free_bytes", "largest_free_block", "free_block_count")))

    if stats["alloc_fail_fragmented"] > 0:
        F.append(Finding(
            id="FRAGMENTATION_FAILURES", severity="critical", title="Allocations failed because of fragmentation",
            explanation=("These requests were smaller than the total free memory at the time, yet no single free block was large enough "
                         "(classified OOM_FRAGMENTED by the engine)."),
            recommendation="Reduce fragmentation (see the hole histogram), or allocate large blocks before small ones.",
            evidence=_ev(stats, "alloc_fail_fragmented", "alloc_failures", "free_bytes", "largest_free_block")))

    if stats["alloc_fail_capacity"] > 0:
        F.append(Finding(
            id="CAPACITY_FAILURES", severity="warning", title="Allocations failed because the heap was too small",
            explanation="These requests were larger than the total free memory at the time (classified OOM_CAPACITY): not a fragmentation problem.",
            recommendation="Use a larger heap, free unused blocks sooner, or request less memory.",
            evidence=_ev(stats, "alloc_fail_capacity", "alloc_failures", "free_bytes", "capacity_bytes")))

    if stats["active_allocations"] > 0 and stats["internal_fragmentation_ratio"] >= INT_FRAG_WARN:
        F.append(Finding(
            id="HIGH_INTERNAL_FRAGMENTATION", severity="warning", title="Much allocated capacity is unused slack",
            explanation=("Requests are rounded up to the 16-byte alignment (and to the minimum block size), so a block can hold more bytes than "
                         "were requested. Internal fragmentation is that slack divided by allocated capacity."),
            recommendation="Prefer request sizes that are multiples of 16 bytes, or batch tiny requests into larger blocks.",
            evidence=_ev(stats, "internal_fragmentation_ratio", "internal_fragmentation_bytes", "allocated_capacity_bytes", "requested_bytes")))

    if cap and stats["metadata_bytes"] / cap >= METADATA_WARN:
        F.append(Finding(
            id="HIGH_METADATA_OVERHEAD", severity="warning", title="Block headers take a large share of the heap",
            explanation=("Each block carries a fixed-size header inside the arena, so many small blocks spend a large fraction of the heap on "
                         "metadata instead of data."),
            recommendation="Allocate fewer, larger blocks, or pool small objects.",
            evidence=_ev(stats, "metadata_bytes", "capacity_bytes", "block_count", "header_bytes_per_block")))

    if free_blocks >= MANY_HOLES:
        holes = [b["payload_capacity"] for b in blocks if b["status"] == "free"]
        med = int(statistics.median(holes))
        if med <= SMALL_HOLE_BYTES:
            F.append(Finding(
                id="MANY_SMALL_HOLES", severity="warning", title="Many small free holes",
                explanation="The free list is long and its typical hole is small, so searches walk many blocks and only small requests can be placed.",
                recommendation="Free neighbouring blocks to merge holes, or avoid interleaving short-lived and long-lived small blocks.",
                evidence=[*_ev(stats, "free_block_count"), Evidence(metric="median_hole_bytes", value=med, unit="bytes"),
                          *_ev(stats, "largest_free_block")]))

    # capacity = metadata + allocated + free (docs/metrics.md), so "used" = everything that is not free payload.
    if cap and 1 - stats["free_bytes"] / cap >= UTILIZATION_WARN:
        F.append(Finding(
            id="HIGH_UTILIZATION", severity="warning", title="The heap is nearly full",
            explanation="Almost no free payload is left (headers and allocated blocks use the rest), so further requests are likely to fail.",
            recommendation="Free unused blocks or increase the heap capacity.",
            evidence=_ev(stats, "free_bytes", "capacity_bytes", "allocated_capacity_bytes", "metadata_bytes")))

    if stats["search_events"] >= MIN_SEARCHES_FOR_COST and stats["avg_blocks_searched"] >= SEARCH_COST_WARN:
        F.append(Finding(
            id="HIGH_SEARCH_COST", severity="info", title="Allocation searches examine many free blocks",
            explanation=("The free list is walked linearly, so cost grows with the number of free blocks (and failed searches walk all of them). "
                         "Strategies trade search cost against fragmentation differently."),
            recommendation="Reduce the number of holes, or compare strategies on this workload in the Benchmark Lab.",
            evidence=_ev(stats, "avg_blocks_searched", "blocks_searched_max", "search_events", "free_block_count")))

    if stats["realloc_successes"] >= MIN_REALLOCS and stats["realloc_moved"] / stats["realloc_successes"] >= REALLOC_MOVE_SHARE:
        F.append(Finding(
            id="REALLOC_MOVES", severity="info", title="Most reallocations had to move the block",
            explanation="A realloc that cannot grow in place allocates a new block, copies the data and frees the old one, which costs more than resizing in place.",
            recommendation="Over-allocate buffers that are expected to grow, or grow them in larger steps.",
            evidence=_ev(stats, "realloc_moved", "realloc_in_place", "realloc_successes")))

    if stats["free_errors"] > 0:
        F.append(Finding(
            id="INVALID_FREES", severity="warning", title="Invalid free operations were detected",
            explanation="Frees of unknown allocation ids, double frees or use-after-free were rejected by the engine (the heap was not changed).",
            recommendation="Track ownership: free each allocation exactly once and never reuse an id after freeing it.",
            evidence=_ev(stats, "free_errors", "free_successes")))

    if stats["rejected_requests"] > 0:
        F.append(Finding(
            id="REJECTED_REQUESTS", severity="info", title="Some requests were rejected before reaching the allocator",
            explanation="Zero-size requests and sizes that overflow 64-bit arithmetic after alignment are rejected by design.",
            recommendation="Validate request sizes before calling the allocator.",
            evidence=_ev(stats, "rejected_requests")))

    if not any(f.severity in ("warning", "critical") for f in F):
        F.append(Finding(id="HEALTHY", severity="info", title="No problems found by the rules",
                         explanation="None of the fragmentation, failure, overhead or utilisation rules fired for this heap state. This says nothing about other workloads.",
                         recommendation="Keep an eye on the trend charts as the workload changes.",
                         evidence=_ev(stats, "external_fragmentation", "internal_fragmentation_ratio", "memory_utilization")))
    F.sort(key=lambda f: SEVERITY_ORDER[f.severity])
    return Diagnostics(findings=F, hole_histogram=hist)

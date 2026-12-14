# Metric definitions

Every metric shown anywhere in Memora AI is computed from allocator state (C engine) or by arithmetic on that state. This is the single source of truth for formulas. Symbols: `H` = header size (48 B), `cap` = payload capacity of a block.

| Metric | Formula | Edge case |
|---|---|---|
| `capacity_bytes` | arena size passed to `memora_init` | — |
| `metadata_bytes` | `block_count × H` | — |
| `allocated_capacity_bytes` | Σ `cap` of allocated blocks | — |
| `requested_bytes` | Σ bytes the caller asked for, live allocations only | — |
| `free_bytes` | Σ `cap` of free blocks (payload only; free-block headers count as metadata) | — |
| **Identity** | `capacity = metadata + allocated_capacity + free_bytes` | enforced by `memora_validate_heap` |
| `internal_fragmentation_bytes` | `allocated_capacity_bytes − requested_bytes` (slack from 16-byte rounding, minimum payload, and un-splittable remainders) | 0 if nothing allocated |
| `internal_fragmentation_ratio` | `internal_fragmentation_bytes / allocated_capacity_bytes` | **0.0** when no allocations |
| `external_fragmentation` | `1 − largest_free_block / free_bytes` | **0.0** when `free_bytes == 0` (no free memory ⇒ nothing to be fragmented; failures are then *capacity* failures) |
| `memory_utilization` | `requested_bytes / capacity_bytes` (useful bytes ÷ arena) | — |
| `allocation_success_rate` | `alloc_successes / alloc_attempts` for malloc+calloc that reached the search (zero-size and overflow rejections are counted separately in `rejected_requests`) | **1.0** when no attempts — consumers must check `alloc_attempts` before presenting it |
| `avg_allocation_size` | `total_requested_ever / alloc_successes` | 0 if none |
| `avg_live_allocation_size` | `requested_bytes / active_allocations` | 0 if none |
| `avg_blocks_searched` | `blocks_searched_total / search_events` (malloc, calloc and *moving* realloc each count as one search) | 0 if none |
| `peak_*` | running maxima after each successful operation | — |
| `largest_free_block` / `smallest_free_block` | max / min `cap` over free blocks | 0 if no free blocks |
| `ops_per_second` | `timed_calls / total_time_ns × 1e9`, **time spent inside engine calls only** | 0 if timing disabled |

## Failure classification
When an allocation (or a moving realloc) fails, let `need` = request rounded up to 16 (min 16):
- `OOM_CAPACITY`  — `free_bytes < need`: even perfect compaction could not satisfy it.
- `OOM_FRAGMENTED` — `free_bytes ≥ need` but `largest_free_block < need`: enough memory exists, in pieces.
(Caveat: free-block headers are not counted in `free_bytes`, so coalescing could in rare cases make slightly more room than `free_bytes` suggests; the classification is a conservative statement about *payload* bytes.)

## Latency
- Clock: `clock_gettime(CLOCK_MONOTONIC)` — monotonic, unaffected by wall-clock changes. Each timed call costs ~20–30 ns of clock overhead which is **included** in the numbers (`memora_timer_overhead_ns()` measures it). Values near that floor are dominated by timer cost.
- Allocation latency covers `malloc`/`calloc` calls that reached the search, including failed searches. Free latency covers successful frees. Realloc is tracked separately.
- Percentiles use nearest-rank on retained samples. Up to `max_latency_samples` (default 65,536) samples are kept; beyond that, deterministic reservoir sampling (Algorithm R) keeps a uniform sample and `sampled = 1` is reported. `count`, `mean`, `min`, `max`, `total` are always exact.

## What is *not* measured here
API, database and rendering time are measured in other layers and reported separately (Phase 2+). Engine numbers never include them.

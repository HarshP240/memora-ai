# Benchmark Lab

Goal: compare First/Best/Worst/Next Fit **fairly and reproducibly**, and never claim more than the data supports.

## 1. Pipeline
```
POST /benchmarks → validate + persist (queued) → single background thread
   → spawn'ed child process (RLIMIT_AS/CPU + hard timeout)
        generate(seed) → one logical op list → per strategy:
           trace pass (timing off; samples ~100 trend points; validates final heap)
           N warm-up passes (discarded)  →  R timed repetitions on fresh engine instances
   → persist benchmark_results → UI polls GET /benchmarks/{id}
```
One job runs at a time on purpose: two concurrent benchmarks would compete for CPU and corrupt each other's timings.
A restart marks any queued/running run as `failed` (never a run stuck "running").

## 2. Reproducibility
* **PRNG**: SplitMix64, implemented in `app/benchmarks/prng.py` (own code, not `random`), unit-tested against the published reference vectors for seed 0.
* **Logical operations** are `(kind, slot, size)`; a slot is one allocation. Liveness and live bytes are tracked by the *generator*, independent of any allocator, so every strategy receives the identical request sequence. A `sha256` of the packed sequence (`sequence_hash`) is stored and exported: equal hashes ⇒ identical requests.
* The generator keeps logical demand near `target_fill × capacity` so workloads stay meaningful instead of failing from the first request.
* Seeds are limited to 0 … 2^53−1 because JSON numbers are doubles in the browser.

## 3. Fairness rule (important, and visible in the UI)
A failed allocation leaves its slot empty; later `free`/`realloc` of that slot are **skipped and counted** (`skipped`). A failed realloc keeps the old block. Therefore a strategy that fails more also executes fewer follow-up operations. This is reported, and when failure counts differ the summary says latency/throughput/fragmentation are *not measured over identical work*.

## 4. Deterministic vs timing metrics
| Kind | Examples | Behaviour |
|---|---|---|
| Deterministic | failures (capacity/fragmented), fragmentation, utilisation, blocks searched, splits, coalesces | identical on every repetition; the runner **checks** this and reports `deterministic_consistent` |
| Timing | ops/s, alloc/free/realloc latency percentiles | machine-dependent; median/min/max over repetitions |

Timing comes from the engine's own `CLOCK_MONOTONIC` reads around each call (Python/ctypes/HTTP/DB time excluded). The measured timer overhead (≈20–30 ns here) is **included** in every sample and is reported with the run. The engine exposes percentiles (p50/p95/p99, min, max), not a histogram, so the latency chart shows percentiles.

## 5. The 10 workloads
`small_frequent`, `large_allocations`, `random_alloc_free`, `fragmentation_stress` (fill → free every other block → mixed-size requests → drain), `long_lived` (80% of allocations are never freed by the mix), `short_lived` (LIFO), `mixed_application` (skewed sizes, reallocs, some long-lived), `sequential` (fill, drain FIFO, repeat), `realloc_heavy`, `limited_memory` (demand ≈ capacity; failures expected). Defaults: `GET /api/v1/benchmarks/workloads`. All of capacity, operations, min/max size and alloc/free/realloc weights are overridable within server limits.

Limits (settings): ≤ 200 000 ops, ≤ 10 repetitions, capacity ≤ `max_heap_bytes`, 120 s run timeout, 1 GiB address space for the child.

## 6. Summary generator (`app/benchmarks/summary.py`)
Computed **at read time** from stored measurements (never stored, never AI). Rules, all unit-tested:
* names a leader per metric only on a *clear* difference; ties and gaps under 5% for timing show **no leader** ("within noise");
* repetitions with spread > 20% are flagged "noisy";
* if leaders differ: "No single strategy leads on every metric";
* it never declares an overall winner and always lists caveats (single workload + seed, timer overhead, final-state metrics).

Observed while building this: re-running the *same* configuration changed the throughput verdict from "within noise" to "clear difference" — timing really is that noisy, which is why the rule exists. Run several seeds/repetitions before concluding anything.

## 7. Export
`GET /benchmarks/{id}/export?format=csv|json`. CSV: one row per strategy with config, `sequence_hash`, deterministic metrics and timing (median/min/max ops/s, p50/p95/p99). JSON: the full run including trend series and the generated summary.

## 8. Known limitations
No cancel button for a running benchmark (it ends at completion or the timeout). Only fixed-seed single-run comparisons; no multi-seed aggregation yet. Latency is percentile-only. Trend charts sample ~100 points, so churny workloads look jagged. AI interpretation of results arrives in Phase 5.

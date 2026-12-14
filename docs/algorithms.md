# Allocator design and algorithms

## Layout
One bounded arena per instance, tiled completely by blocks (`48-byte header + payload`). Payloads are multiples of 16 and 16-byte aligned; minimum payload 16 (it must hold the free-list links). A header stores payload capacity, offset of the previous physical block (*boundary tag*), allocation id, requested size, creation op number and a magic tripwire.

```
| H | payload | H | payload (free: [next][prev] links ...) | H | payload |
```

## Free list
Doubly linked, **sorted by address**, links stored *inside* free payloads (zero extra memory). Sorted order makes First Fit "lowest address" and results deterministic. Cost: insertion on `free` is O(F).

## Strategies
| Strategy | Rule | Search cost | Typical trade-off |
|---|---|---|---|
| First Fit | first block (by address) that fits | O(F) worst, often short | cheap; tends to fragment the low end of the heap |
| Best Fit | smallest block that fits (lowest address on ties; stops early on an exact fit) | O(F) always unless exact fit | leaves small slivers; slower search |
| Worst Fit | largest block (lowest address on ties) | O(F) always | keeps remainders large, but destroys big blocks → large requests fail |
| Next Fit | First Fit that resumes where the previous search ended (the "rover") | O(F) worst, short amortised | fast; spreads allocations over the whole heap |

The Next Fit rover always points at a free-list node (or none). It follows the remainder after a split and advances to the successor when its block is removed/merged — checked by the validator.

No strategy is universally best; see `docs/benchmarking.md` (Phase 4) for workload-dependent measurements.

## Operations and complexity
N = physical blocks, F = free blocks.
| Operation | Time | Notes |
|---|---|---|
| `malloc` / `calloc` | O(F) search + O(1) split (+ O(size) zeroing for calloc) | calloc checks `count×size` overflow |
| `free` | O(1) coalescing + O(F) sorted insert | coalesces with both neighbours via boundary tags |
| `realloc` shrink | O(F) | tail returned to the free list |
| `realloc` grow | O(1) in place if the next block is free and big enough; else O(F + size) (search, copy, free) | id is preserved; failure leaves the original untouched |
| id lookup | O(1) | id → offset table |
| `get_stats` | O(F) | counters are maintained incrementally |
| `get_snapshot` | O(N) | |
| `validate_heap` | O(N + ids issued) | testing/diagnostics |
Space: 48 B per block + 16 B per allocation ever issued (id table) + latency samples.

## Splitting and coalescing
- **Split** only if the remainder can stand alone: `remainder ≥ 48 + 16`. Otherwise the whole block is handed out and the slack becomes *internal fragmentation*.
- **Coalesce** on every free/shrink: merge with the next block if free, then with the previous if free. The invariant "no two adjacent free blocks" always holds.

## Safety properties
Overflow-checked size arithmetic, bounds-checked reads/writes (against the *requested* size), double-free / invalid-id / use-after-free distinguished by never reusing ids, header magic tripwire, `memora_validate_heap` verifying invariants I1–I7 (see `engine/src/memora.c`).

## Deliberate limitations
- Not thread-safe per instance (the backend serialises access).
- Zero-size requests are rejected rather than returning a unique pointer.
- A moving `realloc` searches while the old block is still allocated (as real allocators do), so it can fail where free-then-malloc would succeed.
- No size-segregated bins: search is linear in F by design (the point is to teach/measure the classic algorithms).
- The id table grows 16 B per allocation ever issued (very long simulations use more host memory; the backend caps operations per simulation).

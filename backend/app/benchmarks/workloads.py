"""Workload definitions and the logical-operation generator.

A *logical* operation refers to a slot (one slot per allocation), never to an allocation id, because
ids and placement differ between strategies. The generator tracks liveness and live bytes itself,
independent of any allocator, so every strategy is handed exactly the same sequence (see the sha256
`sequence_hash`). What a strategy does with it (success, failure, placement) is what is being measured.
"""
from __future__ import annotations

import hashlib
import struct
from dataclasses import asdict, dataclass, field

from app.benchmarks.prng import SplitMix64

ALLOC, FREE, REALLOC = 0, 1, 2
KIND_NAMES = {ALLOC: "alloc", FREE: "free", REALLOC: "realloc"}
Op = tuple[int, int, int]  # (kind, slot, size)


@dataclass(frozen=True)
class WorkloadSpec:
    key: str
    name: str
    description: str
    mode: str                    # mix | sequential | fragmentation
    size_dist: str               # uniform | small_skew | bimodal
    free_policy: str             # random | lifo | fifo | long_short
    capacity: int
    num_ops: int
    min_size: int
    max_size: int
    p_alloc: float
    p_free: float
    p_realloc: float
    target_fill: float           # logical live bytes the generator aims for (fraction of capacity)
    long_fraction: float = 0.0   # long_short policy: share of allocations that are never freed by the mix


KiB = 1024
WORKLOADS: dict[str, WorkloadSpec] = {w.key: w for w in [
    WorkloadSpec("small_frequent", "Small frequent allocations",
                 "Many tiny requests (16-128 B), like a parser or a linked structure.",
                 "mix", "uniform", "random", 1024 * KiB, 50_000, 16, 128, 55, 45, 0, 0.5),
    WorkloadSpec("large_allocations", "Large allocations",
                 "Few big requests (8-64 KiB) that stress contiguous space.",
                 "mix", "uniform", "random", 4096 * KiB, 10_000, 8 * KiB, 64 * KiB, 50, 50, 0, 0.6),
    WorkloadSpec("random_alloc_free", "Random alloc/free",
                 "Uniformly random sizes and lifetimes: a neutral baseline.",
                 "mix", "uniform", "random", 1024 * KiB, 50_000, 16, 4 * KiB, 50, 50, 0, 0.6),
    WorkloadSpec("fragmentation_stress", "Fragmentation stress",
                 "Fill with small blocks, free every other one, then request mixed sizes up to 3x larger: holes fit some, not others.",
                 "fragmentation", "uniform", "random", 1024 * KiB, 50_000, 64, 2048, 50, 50, 0, 0.6),
    WorkloadSpec("long_lived", "Long-lived allocations",
                 "Most allocations are never freed; a minority churn around them.",
                 "mix", "small_skew", "long_short", 1024 * KiB, 50_000, 16, 2 * KiB, 55, 45, 0, 0.7, 0.8),
    WorkloadSpec("short_lived", "Short-lived allocations",
                 "Allocate then free almost immediately (LIFO), like stack-like temporaries.",
                 "mix", "small_skew", "lifo", 1024 * KiB, 50_000, 16, 2 * KiB, 50, 50, 0, 0.3),
    WorkloadSpec("mixed_application", "Mixed application",
                 "Skewed sizes (mostly small, a few large), some reallocs, some long-lived data.",
                 "mix", "small_skew", "long_short", 1024 * KiB, 50_000, 16, 8 * KiB, 50, 40, 10, 0.6, 0.2),
    WorkloadSpec("sequential", "Sequential fill and drain",
                 "Allocate until the heap is about full, free everything in allocation order, repeat.",
                 "sequential", "uniform", "fifo", 1024 * KiB, 50_000, 16, 1 * KiB, 50, 50, 0, 0.9),
    WorkloadSpec("realloc_heavy", "Realloc-heavy",
                 "Buffers that keep growing and shrinking, forcing moves and splits.",
                 "mix", "uniform", "random", 1024 * KiB, 50_000, 16, 4 * KiB, 25, 25, 50, 0.6),
    WorkloadSpec("limited_memory", "Limited memory",
                 "Demand near capacity: failures are expected and the classification matters.",
                 "mix", "bimodal", "random", 256 * KiB, 50_000, 16, 16 * KiB, 55, 45, 0, 1.0),
]}


def spec_to_dict(s: WorkloadSpec) -> dict:
    return asdict(s)


class _Live:
    """Live-slot bookkeeping with O(1) pick/remove for each free policy."""

    def __init__(self, policy: str):
        self.policy = policy
        self.items: list[int] = []
        self.head = 0                       # fifo: index of the oldest live entry
        self.long: list[int] = []           # long_short: allocations the mix never frees
        self.size_of: dict[int, int] = {}
        self.bytes = 0

    def __len__(self) -> int:
        return len(self.items) - self.head + len(self.long)

    def add(self, slot: int, size: int, is_long: bool = False) -> None:
        (self.long if is_long else self.items).append(slot)
        self.size_of[slot] = size
        self.bytes += size

    def resize(self, slot: int, size: int) -> None:
        self.bytes += size - self.size_of[slot]
        self.size_of[slot] = size

    def _swap_pop(self, lst: list[int], rng: SplitMix64) -> int:
        i = rng.below(len(lst))
        lst[i], lst[-1] = lst[-1], lst[i]
        return lst.pop()

    def pick_free(self, rng: SplitMix64) -> int:
        if self.policy == "lifo" and len(self.items) > self.head:
            slot = self.items.pop()
        elif self.policy == "fifo" and len(self.items) > self.head:
            slot = self.items[self.head]
            self.head += 1
            if self.head > 4096 and self.head * 2 > len(self.items):  # compact occasionally
                self.items = self.items[self.head:]
                self.head = 0
        elif self.policy in ("random", "long_short") and self.items:
            slot = self._swap_pop(self.items, rng)
        else:                                  # only long-lived entries remain
            slot = self._swap_pop(self.long, rng)
        self.bytes -= self.size_of.pop(slot)
        return slot

    def pick_any(self, rng: SplitMix64) -> int:
        n_items = len(self.items) - self.head
        i = rng.below(n_items + len(self.long))
        return self.items[self.head + i] if i < n_items else self.long[i - n_items]


def _draw_size(rng: SplitMix64, dist: str, lo: int, hi: int) -> int:
    span = hi - lo
    r = rng.below(100)
    if dist == "uniform" or span < 16:
        return lo + rng.below(span + 1)
    if dist == "small_skew":      # 80% in the smallest 1/16 of the range, 17% mid, 3% large
        if r < 80:
            return lo + rng.below(max(span // 16, 1) + 1)
        if r < 97:
            return lo + span // 16 + rng.below(span // 4 + 1)
        return lo + span // 2 + rng.below(span // 2 + 1)
    if dist == "bimodal":         # half small, half large
        band = max(span // 16, 1)
        return lo + rng.below(band + 1) if r < 50 else hi - rng.below(band + 1)
    raise ValueError(dist)


def generate(spec: WorkloadSpec, seed: int) -> list[Op]:
    """Deterministic logical operation list for `spec` and `seed`. Pure: no allocator involved."""
    rng = SplitMix64(seed)
    ops: list[Op] = []
    live = _Live(spec.free_policy)
    target = int(spec.target_fill * spec.capacity)
    next_slot = 0

    def do_alloc(size: int) -> None:
        nonlocal next_slot
        is_long = spec.free_policy == "long_short" and rng.below(10_000) < spec.long_fraction * 10_000
        ops.append((ALLOC, next_slot, size))
        live.add(next_slot, size, is_long)
        next_slot += 1

    def do_free() -> None:
        ops.append((FREE, live.pick_free(rng), 0))

    if spec.mode == "mix":
        total = spec.p_alloc + spec.p_free + spec.p_realloc
        a_cut, f_cut = int(1000 * spec.p_alloc / total), int(1000 * (spec.p_alloc + spec.p_free) / total)
        while len(ops) < spec.num_ops:
            r = rng.below(1000)
            kind = ALLOC if r < a_cut else FREE if r < f_cut else REALLOC
            if len(live) == 0:
                kind = ALLOC
            elif live.bytes >= target and kind == ALLOC:
                kind = FREE                      # logical demand cap: keeps the workload meaningful
            elif kind == FREE and spec.free_policy == "long_short" and not live.items and live.bytes < target:
                kind = ALLOC                     # only long-lived blocks remain: the mix does not free those
            if kind == ALLOC:
                do_alloc(_draw_size(rng, spec.size_dist, spec.min_size, spec.max_size))
            elif kind == FREE:
                do_free()
            else:
                slot = live.pick_any(rng)
                size = _draw_size(rng, spec.size_dist, spec.min_size, spec.max_size)
                ops.append((REALLOC, slot, size))
                live.resize(slot, size)
    elif spec.mode == "sequential":
        while len(ops) < spec.num_ops:
            while live.bytes < target and len(ops) < spec.num_ops:
                do_alloc(_draw_size(rng, spec.size_dist, spec.min_size, spec.max_size))
            while len(live) and len(ops) < spec.num_ops:
                do_free()
    elif spec.mode == "fragmentation":
        small_hi = max(spec.min_size, spec.max_size // 4)
        while len(ops) < spec.num_ops:
            order: list[int] = []
            while live.bytes < target and len(ops) < spec.num_ops:       # 1. fill with small blocks
                order.append(next_slot)
                do_alloc(_draw_size(rng, "uniform", spec.min_size, small_hi))
            for slot in order[::2]:                                       # 2. free every other block
                if len(ops) >= spec.num_ops:
                    break
                ops.append((FREE, slot, 0))
                live.bytes -= live.size_of.pop(slot)
            live.items = [s for s in live.items if s in live.size_of]    # drop the freed slots in one pass
            large_target = int(0.9 * spec.capacity)
            n_large = 0
            while live.bytes < large_target and len(ops) < spec.num_ops and n_large < 4096:  # 3. larger requests
                do_alloc(_draw_size(rng, "uniform", spec.min_size, small_hi * 3))  # some fit the holes, some do not
                n_large += 1
            while len(live) and len(ops) < spec.num_ops:                  # 4. drain, start over
                do_free()
    else:
        raise ValueError(spec.mode)
    return ops[: spec.num_ops]


def sequence_hash(ops: list[Op]) -> str:
    h = hashlib.sha256()
    pack = struct.Struct("<BII").pack
    for i in range(0, len(ops), 4096):
        h.update(b"".join(pack(k, s, z) for k, s, z in ops[i:i + 4096]))
    return h.hexdigest()


@dataclass
class OpCounts:
    alloc: int = 0
    free: int = 0
    realloc: int = 0
    slots: int = 0
    peak_logical_live_bytes: int = 0
    extra: dict = field(default_factory=dict)


def count_ops(ops: list[Op]) -> OpCounts:
    c = OpCounts()
    live_size: dict[int, int] = {}
    live = 0
    for kind, slot, size in ops:
        if kind == ALLOC:
            c.alloc += 1
            live_size[slot] = size
            live += size
        elif kind == FREE:
            c.free += 1
            live -= live_size.pop(slot)
        else:
            c.realloc += 1
            live += size - live_size[slot]
            live_size[slot] = size
        c.peak_logical_live_bytes = max(c.peak_logical_live_bytes, live)
    c.slots = c.alloc
    return c

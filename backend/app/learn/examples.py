"""Teaching scripts. Each step is (op, label, explanation, expect).

`op` is a tuple: ("m", name, size) malloc, ("f", name) free, ("r", name, size) realloc.
`explanation` says what to look at; it deliberately avoids hard-coded results that the engine could contradict.
`expect` is NOT shown to learners and is not enforced at runtime: tests execute every script on the real engine and
assert each expectation, so a claim in this file cannot silently drift from the allocator's behaviour.
Constants used in prose (48-byte header, 16-byte alignment) are the documented engine constants (docs/metrics.md)."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class Step:
    op: tuple
    label: str
    explanation: str
    expect: dict[str, Any] = field(default_factory=dict)   # keys: status, stats.<name>, block.<name>.<field>


@dataclass(frozen=True)
class Example:
    id: str
    title: str
    concept: str
    summary: str
    capacity: int
    strategy: str
    steps: tuple[Step, ...]
    compare_strategies: bool = False


EXAMPLES: tuple[Example, ...] = (
    Example(
        "allocation_basics", "What an allocation really occupies", "Headers and alignment",
        "Every block carries a header inside the arena, and payloads are rounded up to a multiple of 16 bytes.",
        1024, "first_fit", (
            Step(("m", "a", 100), "Allocate 100 bytes", "Look at the block: its header (striped grey) sits in front of the payload, and the payload is larger than the 100 bytes requested.",
                 {"status": "ok", "stats.requested_bytes": 100, "stats.allocated_capacity_bytes": 112, "stats.internal_fragmentation_bytes": 12}),
            Step(("m", "b", 200), "Allocate 200 bytes", "The second block starts right after the first block's payload. The unused tail is still one free block.",
                 {"status": "ok", "stats.active_allocations": 2, "stats.free_block_count": 1}),
        )),
    Example(
        "internal_fragmentation", "Internal fragmentation", "Slack inside a block",
        "A 17-byte request cannot occupy 17 bytes: the payload is rounded up, and the difference is wasted inside the block.",
        1024, "first_fit", (
            Step(("m", "a", 17), "Allocate 17 bytes", "The hatched orange part is slack: allocated but not requested.",
                 {"status": "ok", "stats.requested_bytes": 17, "stats.allocated_capacity_bytes": 32, "stats.internal_fragmentation_bytes": 15}),
            Step(("m", "b", 17), "Allocate 17 bytes again", "Slack adds up with every small, oddly sized request.",
                 {"status": "ok", "stats.internal_fragmentation_bytes": 30}),
            Step(("m", "c", 64), "Allocate 64 bytes", "A multiple of 16 wastes nothing: compare this block's slack with the others.",
                 {"status": "ok", "stats.internal_fragmentation_bytes": 30}),
        )),
    Example(
        "splitting", "Splitting a free block", "Reusing a large hole for a small request",
        "When a free block is bigger than needed, the allocator splits it: the front becomes the allocation, the rest stays free.",
        2048, "first_fit", (
            Step(("m", "a", 500), "Allocate 500 bytes", "A large block at the start of the heap.", {"status": "ok"}),
            Step(("m", "guard", 100), "Allocate a neighbour", "This block stops the big one from merging with the free tail later.", {"status": "ok"}),
            Step(("f", "a"), "Free the large block", "It becomes a free hole. Its neighbours are not free, so it cannot merge.", {"status": "ok", "stats.free_block_count": 2}),
            Step(("m", "c", 100), "Allocate 100 bytes", "First Fit uses the lowest-address hole that fits: the freed block. It is split, and the remainder stays free.",
                 {"status": "ok", "stats.free_block_count": 2}),
        )),
    Example(
        "coalescing", "Coalescing neighbours", "Merging adjacent free blocks",
        "Freeing a block merges it with free neighbours on either side, in constant time, using the boundary tags in the headers.",
        1024, "first_fit", (
            Step(("m", "a", 100), "Allocate a", "Three blocks in a row.", {"status": "ok"}),
            Step(("m", "b", 100), "Allocate b", "", {"status": "ok"}),
            Step(("m", "c", 100), "Allocate c", "", {"status": "ok"}),
            Step(("f", "a"), "Free a", "A free hole at the start.", {"status": "ok", "stats.free_block_count": 2}),
            Step(("f", "c"), "Free c", "c merges with the free tail that follows it. Count the free blocks.", {"status": "ok", "stats.free_block_count": 2}),
            Step(("f", "b"), "Free b", "b has a free neighbour on both sides: all three merge into one block and the whole heap is a single free block again.",
                 {"status": "ok", "stats.free_block_count": 1, "stats.block_count": 1}),
        )),
    Example(
        "external_fragmentation", "External fragmentation", "Enough memory, but not in one piece",
        "Free every other block and the free space is shattered into holes. A large request can fail even though plenty of bytes are free.",
        1280, "first_fit", (
            Step(("m", "a", 100), "Allocate a", "Fill the heap with equal blocks.", {"status": "ok"}),
            Step(("m", "b", 100), "Allocate b", "", {"status": "ok"}),
            Step(("m", "c", 100), "Allocate c", "", {"status": "ok"}),
            Step(("m", "d", 100), "Allocate d", "", {"status": "ok"}),
            Step(("m", "e", 100), "Allocate e", "", {"status": "ok"}),
            Step(("m", "f", 100), "Allocate f", "", {"status": "ok"}),
            Step(("m", "g", 100), "Allocate g", "", {"status": "ok"}),
            Step(("m", "h", 100), "Allocate h", "", {"status": "ok"}),
            Step(("f", "b"), "Free b", "", {"status": "ok"}),
            Step(("f", "d"), "Free d", "", {"status": "ok"}),
            Step(("f", "f"), "Free f", "Holes alternate with live blocks and cannot merge.", {"status": "ok"}),
            Step(("m", "big", 300), "Request 300 bytes", "The free bytes add up to more than 300, but no single hole is that big, so the engine reports OOM_FRAGMENTED, not a capacity failure.",
                 {"status": "oom_fragmented", "stats.alloc_fail_fragmented": 1, "stats.alloc_fail_capacity": 0}),
        )),
    Example(
        "capacity_failure", "Capacity vs fragmentation failures", "Two different kinds of out-of-memory",
        "When a request is larger than ALL remaining free memory, the problem is capacity, not fragmentation. The engine tells them apart.",
        1024, "first_fit", (
            Step(("m", "a", 600), "Allocate 600 bytes", "Most of the heap is used.", {"status": "ok"}),
            Step(("m", "b", 600), "Request 600 more", "There is not enough free memory in total, so this is OOM_CAPACITY. Freeing memory elsewhere or a bigger heap would help; reshuffling would not.",
                 {"status": "oom_capacity", "stats.alloc_fail_capacity": 1, "stats.alloc_fail_fragmented": 0}),
        )),
    Example(
        "double_free", "Catching a double free", "Defensive allocator design",
        "Ids are never reused, so the engine can distinguish freeing something twice from freeing something that never existed, and refuse both safely.",
        1024, "first_fit", (
            Step(("m", "a", 100), "Allocate a", "", {"status": "ok"}),
            Step(("f", "a"), "Free a", "", {"status": "ok"}),
            Step(("f", "a"), "Free a again", "A classic bug. The engine detects it and leaves the heap untouched instead of corrupting it.",
                 {"status": "double_free", "stats.free_errors": 1, "stats.block_count": 1}),
        )),
    Example(
        "realloc", "Shrinking and growing with realloc", "In place or moved",
        "Shrinking can always happen in place. Growing is only in place if the next block is free; otherwise the data moves to a new block and the old one is freed.",
        2048, "first_fit", (
            Step(("m", "a", 200), "Allocate a (200 B)", "", {"status": "ok"}),
            Step(("m", "b", 200), "Allocate b (200 B)", "b sits directly after a.", {"status": "ok"}),
            Step(("r", "a", 100), "Shrink a to 100 B", "a keeps its position and id; the surplus is released.", {"status": "ok", "stats.realloc_in_place": 1, "stats.realloc_moved": 0}),
            Step(("r", "a", 600), "Grow a to 600 B", "The next block is not free enough, so a moves: its id stays the same but its payload offset changes.",
                 {"status": "ok", "stats.realloc_moved": 1}),
        )),
    Example(
        "strategy_comparison", "Four strategies, one request", "Where does the next block go?",
        "The same history, then one more request. Each placement strategy picks a different hole. Run all four and compare the last step.",
        1280, "first_fit", (
            Step(("m", "a", 100), "Allocate a", "", {"status": "ok"}),
            Step(("m", "b", 200), "Allocate b", "", {"status": "ok"}),
            Step(("m", "c", 100), "Allocate c", "", {"status": "ok"}),
            Step(("m", "d", 300), "Allocate d", "", {"status": "ok"}),
            Step(("m", "e", 100), "Allocate e", "", {"status": "ok"}),
            Step(("f", "b"), "Free b", "A hole (about 208 B) opens near the start.", {"status": "ok"}),
            Step(("f", "d"), "Free d", "A bigger hole (about 304 B) opens in the middle. The tail is a third, smaller free block.", {"status": "ok"}),
            Step(("m", "f", 90), "Request 90 bytes", "All three holes fit. First Fit takes the lowest address, Best Fit the smallest hole that fits, Worst Fit the largest, Next Fit continues from where the last allocation ended.",
                 {"status": "ok"}),
        ), compare_strategies=True),
)

BY_ID = {e.id: e for e in EXAMPLES}

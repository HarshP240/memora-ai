// GENERATED from backend/app/learn/examples.py (the source of truth) — regenerate rather than edit by hand.
// `expect` is not shown to learners; tests/local/learn.test.ts runs every script on the WASM engine and asserts it.
import type { LearnExampleData } from './learn'

export const EXAMPLES: LearnExampleData[] = [
 {
  "id": "allocation_basics",
  "title": "What an allocation really occupies",
  "concept": "Headers and alignment",
  "summary": "Every block carries a header inside the arena, and payloads are rounded up to a multiple of 16 bytes.",
  "capacity": 1024,
  "strategy": "first_fit",
  "compare_strategies": false,
  "steps": [
   {
    "op": [
     "m",
     "a",
     100
    ],
    "label": "Allocate 100 bytes",
    "explanation": "Look at the block: its header (striped grey) sits in front of the payload, and the payload is larger than the 100 bytes requested.",
    "expect": {
     "status": "ok",
     "stats.requested_bytes": 100,
     "stats.allocated_capacity_bytes": 112,
     "stats.internal_fragmentation_bytes": 12
    }
   },
   {
    "op": [
     "m",
     "b",
     200
    ],
    "label": "Allocate 200 bytes",
    "explanation": "The second block starts right after the first block's payload. The unused tail is still one free block.",
    "expect": {
     "status": "ok",
     "stats.active_allocations": 2,
     "stats.free_block_count": 1
    }
   }
  ]
 },
 {
  "id": "internal_fragmentation",
  "title": "Internal fragmentation",
  "concept": "Slack inside a block",
  "summary": "A 17-byte request cannot occupy 17 bytes: the payload is rounded up, and the difference is wasted inside the block.",
  "capacity": 1024,
  "strategy": "first_fit",
  "compare_strategies": false,
  "steps": [
   {
    "op": [
     "m",
     "a",
     17
    ],
    "label": "Allocate 17 bytes",
    "explanation": "The hatched orange part is slack: allocated but not requested.",
    "expect": {
     "status": "ok",
     "stats.requested_bytes": 17,
     "stats.allocated_capacity_bytes": 32,
     "stats.internal_fragmentation_bytes": 15
    }
   },
   {
    "op": [
     "m",
     "b",
     17
    ],
    "label": "Allocate 17 bytes again",
    "explanation": "Slack adds up with every small, oddly sized request.",
    "expect": {
     "status": "ok",
     "stats.internal_fragmentation_bytes": 30
    }
   },
   {
    "op": [
     "m",
     "c",
     64
    ],
    "label": "Allocate 64 bytes",
    "explanation": "A multiple of 16 wastes nothing: compare this block's slack with the others.",
    "expect": {
     "status": "ok",
     "stats.internal_fragmentation_bytes": 30
    }
   }
  ]
 },
 {
  "id": "splitting",
  "title": "Splitting a free block",
  "concept": "Reusing a large hole for a small request",
  "summary": "When a free block is bigger than needed, the allocator splits it: the front becomes the allocation, the rest stays free.",
  "capacity": 2048,
  "strategy": "first_fit",
  "compare_strategies": false,
  "steps": [
   {
    "op": [
     "m",
     "a",
     500
    ],
    "label": "Allocate 500 bytes",
    "explanation": "A large block at the start of the heap.",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "guard",
     100
    ],
    "label": "Allocate a neighbour",
    "explanation": "This block stops the big one from merging with the free tail later.",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "f",
     "a"
    ],
    "label": "Free the large block",
    "explanation": "It becomes a free hole. Its neighbours are not free, so it cannot merge.",
    "expect": {
     "status": "ok",
     "stats.free_block_count": 2
    }
   },
   {
    "op": [
     "m",
     "c",
     100
    ],
    "label": "Allocate 100 bytes",
    "explanation": "First Fit uses the lowest-address hole that fits: the freed block. It is split, and the remainder stays free.",
    "expect": {
     "status": "ok",
     "stats.free_block_count": 2
    }
   }
  ]
 },
 {
  "id": "coalescing",
  "title": "Coalescing neighbours",
  "concept": "Merging adjacent free blocks",
  "summary": "Freeing a block merges it with free neighbours on either side, in constant time, using the boundary tags in the headers.",
  "capacity": 1024,
  "strategy": "first_fit",
  "compare_strategies": false,
  "steps": [
   {
    "op": [
     "m",
     "a",
     100
    ],
    "label": "Allocate a",
    "explanation": "Three blocks in a row.",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "b",
     100
    ],
    "label": "Allocate b",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "c",
     100
    ],
    "label": "Allocate c",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "f",
     "a"
    ],
    "label": "Free a",
    "explanation": "A free hole at the start.",
    "expect": {
     "status": "ok",
     "stats.free_block_count": 2
    }
   },
   {
    "op": [
     "f",
     "c"
    ],
    "label": "Free c",
    "explanation": "c merges with the free tail that follows it. Count the free blocks.",
    "expect": {
     "status": "ok",
     "stats.free_block_count": 2
    }
   },
   {
    "op": [
     "f",
     "b"
    ],
    "label": "Free b",
    "explanation": "b has a free neighbour on both sides: all three merge into one block and the whole heap is a single free block again.",
    "expect": {
     "status": "ok",
     "stats.free_block_count": 1,
     "stats.block_count": 1
    }
   }
  ]
 },
 {
  "id": "external_fragmentation",
  "title": "External fragmentation",
  "concept": "Enough memory, but not in one piece",
  "summary": "Free every other block and the free space is shattered into holes. A large request can fail even though plenty of bytes are free.",
  "capacity": 1280,
  "strategy": "first_fit",
  "compare_strategies": false,
  "steps": [
   {
    "op": [
     "m",
     "a",
     100
    ],
    "label": "Allocate a",
    "explanation": "Fill the heap with equal blocks.",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "b",
     100
    ],
    "label": "Allocate b",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "c",
     100
    ],
    "label": "Allocate c",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "d",
     100
    ],
    "label": "Allocate d",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "e",
     100
    ],
    "label": "Allocate e",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "f",
     100
    ],
    "label": "Allocate f",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "g",
     100
    ],
    "label": "Allocate g",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "h",
     100
    ],
    "label": "Allocate h",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "f",
     "b"
    ],
    "label": "Free b",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "f",
     "d"
    ],
    "label": "Free d",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "f",
     "f"
    ],
    "label": "Free f",
    "explanation": "Holes alternate with live blocks and cannot merge.",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "big",
     300
    ],
    "label": "Request 300 bytes",
    "explanation": "The free bytes add up to more than 300, but no single hole is that big, so the engine reports OOM_FRAGMENTED, not a capacity failure.",
    "expect": {
     "status": "oom_fragmented",
     "stats.alloc_fail_fragmented": 1,
     "stats.alloc_fail_capacity": 0
    }
   }
  ]
 },
 {
  "id": "capacity_failure",
  "title": "Capacity vs fragmentation failures",
  "concept": "Two different kinds of out-of-memory",
  "summary": "When a request is larger than ALL remaining free memory, the problem is capacity, not fragmentation. The engine tells them apart.",
  "capacity": 1024,
  "strategy": "first_fit",
  "compare_strategies": false,
  "steps": [
   {
    "op": [
     "m",
     "a",
     600
    ],
    "label": "Allocate 600 bytes",
    "explanation": "Most of the heap is used.",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "b",
     600
    ],
    "label": "Request 600 more",
    "explanation": "There is not enough free memory in total, so this is OOM_CAPACITY. Freeing memory elsewhere or a bigger heap would help; reshuffling would not.",
    "expect": {
     "status": "oom_capacity",
     "stats.alloc_fail_capacity": 1,
     "stats.alloc_fail_fragmented": 0
    }
   }
  ]
 },
 {
  "id": "double_free",
  "title": "Catching a double free",
  "concept": "Defensive allocator design",
  "summary": "Ids are never reused, so the engine can distinguish freeing something twice from freeing something that never existed, and refuse both safely.",
  "capacity": 1024,
  "strategy": "first_fit",
  "compare_strategies": false,
  "steps": [
   {
    "op": [
     "m",
     "a",
     100
    ],
    "label": "Allocate a",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "f",
     "a"
    ],
    "label": "Free a",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "f",
     "a"
    ],
    "label": "Free a again",
    "explanation": "A classic bug. The engine detects it and leaves the heap untouched instead of corrupting it.",
    "expect": {
     "status": "double_free",
     "stats.free_errors": 1,
     "stats.block_count": 1
    }
   }
  ]
 },
 {
  "id": "realloc",
  "title": "Shrinking and growing with realloc",
  "concept": "In place or moved",
  "summary": "Shrinking can always happen in place. Growing is only in place if the next block is free; otherwise the data moves to a new block and the old one is freed.",
  "capacity": 2048,
  "strategy": "first_fit",
  "compare_strategies": false,
  "steps": [
   {
    "op": [
     "m",
     "a",
     200
    ],
    "label": "Allocate a (200 B)",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "b",
     200
    ],
    "label": "Allocate b (200 B)",
    "explanation": "b sits directly after a.",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "r",
     "a",
     100
    ],
    "label": "Shrink a to 100 B",
    "explanation": "a keeps its position and id; the surplus is released.",
    "expect": {
     "status": "ok",
     "stats.realloc_in_place": 1,
     "stats.realloc_moved": 0
    }
   },
   {
    "op": [
     "r",
     "a",
     600
    ],
    "label": "Grow a to 600 B",
    "explanation": "The next block is not free enough, so a moves: its id stays the same but its payload offset changes.",
    "expect": {
     "status": "ok",
     "stats.realloc_moved": 1
    }
   }
  ]
 },
 {
  "id": "strategy_comparison",
  "title": "Four strategies, one request",
  "concept": "Where does the next block go?",
  "summary": "The same history, then one more request. Each placement strategy picks a different hole. Run all four and compare the last step.",
  "capacity": 1280,
  "strategy": "first_fit",
  "compare_strategies": true,
  "steps": [
   {
    "op": [
     "m",
     "a",
     100
    ],
    "label": "Allocate a",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "b",
     200
    ],
    "label": "Allocate b",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "c",
     100
    ],
    "label": "Allocate c",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "d",
     300
    ],
    "label": "Allocate d",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "e",
     100
    ],
    "label": "Allocate e",
    "explanation": "",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "f",
     "b"
    ],
    "label": "Free b",
    "explanation": "A hole (about 208 B) opens near the start.",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "f",
     "d"
    ],
    "label": "Free d",
    "explanation": "A bigger hole (about 304 B) opens in the middle. The tail is a third, smaller free block.",
    "expect": {
     "status": "ok"
    }
   },
   {
    "op": [
     "m",
     "f",
     90
    ],
    "label": "Request 90 bytes",
    "explanation": "All three holes fit. First Fit takes the lowest address, Best Fit the smallest hole that fits, Worst Fit the largest, Next Fit continues from where the last allocation ended.",
    "expect": {
     "status": "ok"
    }
   }
  ]
 }
]

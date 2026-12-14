/*
 * memora.h — public C ABI of the Memora allocator engine.
 *
 * Memora is a *simulated* heap allocator. Each instance owns one bounded arena
 * (a single host allocation). It never touches the process-wide malloc state
 * and never exposes raw pointers: callers hold opaque, monotonically increasing
 * allocation IDs and arena *offsets*. Instances are independent; a single
 * instance is NOT thread-safe (the backend serialises access per simulation).
 *
 * ABI rules (so Python ctypes can mirror the structs safely):
 *   - only fixed-width integer types and double in public structs;
 *   - every field is 8-byte aligned (no implicit padding surprises);
 *   - sizes of public structs are exported (memora_sizeof_*) and checked in tests.
 *
 * Complexity notation: N = physical blocks in the arena, F = blocks on the free
 * list, S = latency samples retained.
 */
#ifndef MEMORA_H
#define MEMORA_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32)
#define MEMORA_API __declspec(dllexport)
#else
#define MEMORA_API __attribute__((visibility("default")))
#endif

#define MEMORA_VERSION "0.1.0"

/* ----------------------------------------------------------------------- */
/* Types                                                                    */
/* ----------------------------------------------------------------------- */

typedef struct memora memora_t; /* opaque allocator instance */

typedef enum {
    MEMORA_FIRST_FIT = 0, /* lowest-address free block that fits            */
    MEMORA_BEST_FIT = 1,  /* smallest free block that fits (ties: lowest)   */
    MEMORA_WORST_FIT = 2, /* largest free block that fits (ties: lowest)    */
    MEMORA_NEXT_FIT = 3,  /* First Fit resuming from where the last one ended */
    MEMORA_STRATEGY_COUNT = 4
} memora_strategy_t;

typedef enum {
    MEMORA_OK = 0,
    MEMORA_ERR_INVALID_ARG = -1,     /* NULL pointer, bad config, bad enum   */
    MEMORA_ERR_ZERO_SIZE = -2,       /* size == 0 is rejected (documented)   */
    MEMORA_ERR_OVERFLOW = -3,        /* size arithmetic would overflow       */
    MEMORA_ERR_OOM_CAPACITY = -4,    /* total free memory < request          */
    MEMORA_ERR_OOM_FRAGMENTED = -5,  /* total free >= request, no block fits */
    MEMORA_ERR_INVALID_ID = -6,      /* id was never issued by this instance */
    MEMORA_ERR_DOUBLE_FREE = -7,     /* free() of an already freed id        */
    MEMORA_ERR_USE_AFTER_FREE = -8,  /* realloc/read/write of a freed id     */
    MEMORA_ERR_BOUNDS = -9,          /* read/write outside requested payload */
    MEMORA_ERR_CORRUPT = -10,        /* heap invariant violated              */
    MEMORA_ERR_NO_MEMORY = -11,      /* the *host* could not satisfy bookkeeping */
    MEMORA_ERR_BUFFER_TOO_SMALL = -12
} memora_status_t;

typedef struct {
    uint64_t capacity;            /* arena bytes: multiple of 16, [64, 1 GiB] */
    uint32_t strategy;            /* memora_strategy_t                         */
    uint32_t enable_timing;       /* non-zero: record per-call latency         */
    uint64_t max_latency_samples; /* retained samples per op kind; 0 = 65536   */
} memora_config_t;

/* Aggregate statistics. Cheap to compute: O(F). All formulas: docs/metrics.md */
typedef struct {
    /* --- memory accounting (bytes) --- */
    uint64_t capacity_bytes;
    uint64_t header_bytes_per_block;
    uint64_t metadata_bytes;               /* block_count * header size        */
    uint64_t allocated_capacity_bytes;     /* payload capacity of used blocks  */
    uint64_t requested_bytes;              /* sum of caller-requested sizes    */
    uint64_t free_bytes;                   /* payload capacity of free blocks  */
    uint64_t internal_fragmentation_bytes; /* allocated_capacity - requested   */
    uint64_t active_allocations;
    uint64_t block_count;
    uint64_t free_block_count;
    uint64_t largest_free_block;           /* 0 if none                        */
    uint64_t smallest_free_block;          /* 0 if none                        */
    uint64_t peak_requested_bytes;
    uint64_t peak_allocated_capacity_bytes;
    uint64_t peak_active_allocations;
    /* --- operation counters --- */
    uint64_t op_seq;                       /* ops attempted (1-based numbering) */
    uint64_t alloc_attempts;               /* malloc+calloc that reached search */
    uint64_t alloc_successes;
    uint64_t alloc_failures;
    uint64_t alloc_fail_capacity;
    uint64_t alloc_fail_fragmented;
    uint64_t rejected_requests;            /* zero size / overflow              */
    uint64_t free_successes;
    uint64_t free_errors;                  /* double free / invalid id          */
    uint64_t realloc_attempts;
    uint64_t realloc_successes;
    uint64_t realloc_failures;
    uint64_t realloc_in_place;
    uint64_t realloc_moved;
    uint64_t splits;
    uint64_t coalesces;
    uint64_t search_events;                /* find-fit searches performed       */
    uint64_t blocks_searched_total;
    uint64_t blocks_searched_max;
    uint64_t total_requested_ever;         /* bytes requested by successful allocs */
    uint64_t total_time_ns;                /* sum of timed call durations       */
    uint64_t timed_calls;
    /* --- derived (computed in memora_get_stats) --- */
    double avg_allocation_size;            /* total_requested_ever/alloc_successes */
    double avg_live_allocation_size;       /* requested_bytes/active_allocations   */
    double avg_blocks_searched;            /* blocks_searched_total/search_events  */
    double allocation_success_rate;        /* successes/attempts; 1.0 if none   */
    double external_fragmentation;         /* 1 - largest_free/free_bytes; 0 if free_bytes==0 */
    double internal_fragmentation_ratio;   /* internal/allocated_capacity; 0 if none */
    double memory_utilization;             /* requested_bytes / capacity_bytes  */
    double ops_per_second;                 /* timed_calls / total_time; 0 if untimed */
} memora_stats_t;

typedef enum {
    MEMORA_LAT_ALLOC = 0,   /* malloc + calloc (incl. failed searches) */
    MEMORA_LAT_FREE = 1,    /* successful free                          */
    MEMORA_LAT_REALLOC = 2
} memora_latency_kind_t;

typedef struct {
    uint64_t count;    /* calls observed                                   */
    uint64_t samples;  /* samples retained (<= max_latency_samples)        */
    uint64_t sampled;  /* 1 if count > samples (reservoir sampled), else 0 */
    uint64_t min_ns;
    uint64_t max_ns;
    uint64_t total_ns;
    double mean_ns;
    double median_ns;
    double p95_ns;
    double p99_ns;
} memora_latency_t;

#define MEMORA_BLOCK_FREE 0u
#define MEMORA_BLOCK_ALLOCATED 1u

/* One physical block, in address order. Offsets are relative to arena start. */
typedef struct {
    uint64_t header_offset;
    uint64_t payload_offset;
    uint64_t payload_capacity;
    uint64_t requested;              /* 0 for free blocks                    */
    uint64_t alloc_id;               /* 0 for free blocks                    */
    uint64_t created_op;             /* op number that created the allocation */
    uint64_t internal_fragmentation; /* capacity - requested (allocated only) */
    uint32_t status;                 /* MEMORA_BLOCK_*                        */
    uint32_t reserved;
} memora_block_t;

/* ----------------------------------------------------------------------- */
/* Lifecycle                                                                */
/* ----------------------------------------------------------------------- */

/* O(capacity): allocates and zeroes the arena. */
MEMORA_API memora_status_t memora_init(const memora_config_t *cfg, memora_t **out);
/* O(capacity): back to a single free block; clears stats, ids and op counter. */
MEMORA_API memora_status_t memora_reset(memora_t *m);
/* O(1) + free of host buffers. Accepts NULL. */
MEMORA_API void memora_destroy(memora_t *m);
/* O(1): change strategy on a live heap (resets the Next Fit rover). */
MEMORA_API memora_status_t memora_set_strategy(memora_t *m, uint32_t strategy);

/* ----------------------------------------------------------------------- */
/* Allocation API. All return a status; *out_id is 0 on failure.            */
/* Zero size is rejected (MEMORA_ERR_ZERO_SIZE) rather than returning a      */
/* unique-pointer-or-NULL as C's malloc may — deterministic for the UI.      */
/* ----------------------------------------------------------------------- */

/* Time O(F) worst case (search) + O(1) split. Space: id table +16 B/alloc. */
MEMORA_API memora_status_t memora_malloc(memora_t *m, uint64_t size, uint64_t *out_id);
/* As malloc, plus O(capacity of the block) zeroing. Checks count*size overflow. */
MEMORA_API memora_status_t memora_calloc(memora_t *m, uint64_t count, uint64_t size, uint64_t *out_id);
/*
 * Keeps the same id. Shrink: in place, O(F) (tail goes back to the free list).
 * Grow: in place if the next physical block is free and big enough, else
 * search + copy + free: O(F + size). On ANY failure the original allocation
 * and its data are untouched.
 */
MEMORA_API memora_status_t memora_realloc(memora_t *m, uint64_t id, uint64_t new_size);
/* O(1) coalescing + O(F) sorted insertion into the free list. */
MEMORA_API memora_status_t memora_free(memora_t *m, uint64_t id);

/* Bounds-checked access to allocation payload (against *requested* size). O(len). */
MEMORA_API memora_status_t memora_write(memora_t *m, uint64_t id, uint64_t offset, const void *data, uint64_t len);
MEMORA_API memora_status_t memora_read(const memora_t *m, uint64_t id, uint64_t offset, void *out, uint64_t len);

/* ----------------------------------------------------------------------- */
/* Introspection                                                            */
/* ----------------------------------------------------------------------- */

/* O(F). */
MEMORA_API memora_status_t memora_get_stats(const memora_t *m, memora_stats_t *out);
/* O(S log S): sorts a copy of the retained samples; call sparingly. */
MEMORA_API memora_status_t memora_get_latency(const memora_t *m, uint32_t kind, memora_latency_t *out);
/*
 * O(N). Two-call pattern: pass out=NULL (or max too small) to learn the block
 * count via *count (returns MEMORA_ERR_BUFFER_TOO_SMALL when out is too small).
 */
MEMORA_API memora_status_t memora_get_snapshot(const memora_t *m, memora_block_t *out, uint64_t max, uint64_t *count);
/* O(1): info on one live allocation. */
MEMORA_API memora_status_t memora_get_block(const memora_t *m, uint64_t id, memora_block_t *out);
/*
 * O(N + ids issued). Verifies every structural invariant (see engine/src/memora.c).
 * On failure writes a human-readable reason into msg (if non-NULL).
 */
MEMORA_API memora_status_t memora_validate_heap(const memora_t *m, char *msg, uint64_t msg_len);

/* ----------------------------------------------------------------------- */
/* Constants & utilities                                                    */
/* ----------------------------------------------------------------------- */

MEMORA_API uint64_t memora_header_size(void);   /* bytes of metadata per block */
MEMORA_API uint64_t memora_alignment(void);     /* payload alignment (16)      */
MEMORA_API uint64_t memora_min_payload(void);   /* smallest payload capacity   */
MEMORA_API uint64_t memora_min_capacity(void);
MEMORA_API uint64_t memora_max_capacity(void);
MEMORA_API const char *memora_status_string(int status);
MEMORA_API const char *memora_strategy_name(uint32_t strategy);
MEMORA_API const char *memora_version(void);
/* Mean cost (ns) of one back-to-back clock read pair; subtract-awareness for benchmarks. */
MEMORA_API double memora_timer_overhead_ns(void);
/* ABI layout guards for the Python mirror. */
MEMORA_API uint64_t memora_sizeof_config(void);
MEMORA_API uint64_t memora_sizeof_stats(void);
MEMORA_API uint64_t memora_sizeof_latency(void);
MEMORA_API uint64_t memora_sizeof_block(void);

#ifdef __cplusplus
}
#endif
#endif /* MEMORA_H */

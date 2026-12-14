/*
 * memora.c — implementation of the Memora allocator engine.
 *
 * ARENA LAYOUT
 *   One host buffer of `capacity` bytes, tiled completely by physical blocks:
 *
 *   | hdr | payload ... | hdr | payload ... | hdr | payload ... |
 *   0                                                           capacity
 *
 *   Every block is  sizeof(hdr_t)=48 bytes of metadata + `capacity` payload bytes
 *   (a multiple of 16). Headers are therefore always 16-byte aligned, and so are
 *   payloads. There are no sentinel blocks: the last block ends exactly at
 *   `capacity`.
 *
 * BOUNDARY TAGS
 *   Each header stores its payload capacity (-> offset of the next physical
 *   block) and `prev_off` (offset of the previous physical block). That makes
 *   coalescing with both neighbours O(1) without scanning.
 *
 * FREE LIST
 *   Free blocks form a doubly linked list *sorted by address*; the links live
 *   inside the free block's own payload (so a free block needs >= 16 payload
 *   bytes), which costs no extra memory. Sorted order makes First Fit mean
 *   "lowest address" and keeps results deterministic. Price: inserting a freed
 *   block is O(F) because we must find its place in the list.
 *
 * IDS
 *   Allocation ids are 1,2,3,... and never reused. `ids[id]` records the
 *   header offset and whether the id is LIVE or FREED, so we can tell an
 *   invalid id from a double free in O(1).
 *
 * INVARIANTS (checked by memora_validate_heap)
 *   I1 blocks tile the arena exactly; offsets/capacities 16-aligned
 *   I2 prev_off chain matches physical order
 *   I3 no two adjacent free blocks (always coalesced)
 *   I4 free list == the set of free blocks, address-ordered, links consistent
 *   I5 id table <-> used blocks is a bijection for live ids
 *   I6 incrementally-maintained counters equal values recomputed from blocks
 *   I7 capacity == metadata + allocated_capacity + free_bytes
 */
#define _POSIX_C_SOURCE 200809L
#include "memora.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

/* ----------------------------------------------------------------------- */
/* Constants and internal types                                             */
/* ----------------------------------------------------------------------- */

#define ALIGNMENT 16u
#define MIN_PAYLOAD 16u /* must hold the two free-list links */
#define NO_BLOCK UINT64_MAX
#define MAX_CAPACITY ((uint64_t)1 << 30)
#define DEFAULT_SAMPLES 65536u

#define MAGIC_FREE 0xF3EEB10Cu
#define MAGIC_USED 0xA110CED5u

typedef struct {
    uint64_t capacity;   /* payload bytes (multiple of 16)                    */
    uint64_t prev_off;   /* header offset of previous physical block / NO_BLOCK */
    uint64_t alloc_id;   /* 0 when free                                       */
    uint64_t requested;  /* bytes the caller asked for (0 when free)          */
    uint64_t created_op; /* op number that created this allocation            */
    uint32_t magic;      /* MAGIC_FREE / MAGIC_USED: cheap corruption tripwire */
    uint32_t reserved;
} hdr_t;

#define HDR ((uint64_t)sizeof(hdr_t))
_Static_assert(sizeof(hdr_t) == 48, "header must be 48 bytes (3 x 16)");
_Static_assert(sizeof(hdr_t) % ALIGNMENT == 0, "payloads must stay 16-aligned");

typedef struct {
    uint64_t next; /* header offset of next free block or NO_BLOCK */
    uint64_t prev;
} links_t;
_Static_assert(sizeof(links_t) <= MIN_PAYLOAD, "links must fit in min payload");

enum { ID_UNUSED = 0, ID_LIVE = 1, ID_FREED = 2 };
typedef struct {
    uint64_t offset;
    uint32_t state;
    uint32_t pad;
} id_entry_t;

typedef struct {
    uint32_t *buf;
    uint64_t len;      /* samples stored */
    uint64_t cap;      /* allocated slots */
    uint64_t seen;     /* observations */
    uint64_t total_ns;
    uint64_t min_ns;
    uint64_t max_ns;
    uint64_t rng;      /* reservoir-sampling PRNG state */
} lat_t;

struct memora {
    uint8_t *arena;
    uint64_t capacity;
    uint32_t strategy;
    uint32_t timing;
    uint64_t max_samples;

    uint64_t free_head; /* first free block (lowest address) or NO_BLOCK */
    uint64_t rover;     /* Next Fit: where the next search starts */

    id_entry_t *ids;
    uint64_t ids_cap;
    uint64_t next_id;

    /* Incrementally maintained accounting (cross-checked by the validator) */
    uint64_t block_count;
    uint64_t free_block_count;
    uint64_t free_bytes;
    uint64_t alloc_cap_bytes;
    uint64_t requested_bytes;
    uint64_t active;

    memora_stats_t st; /* raw counters; derived fields filled on demand */
    lat_t lat[3];
};

/* ----------------------------------------------------------------------- */
/* Small helpers                                                            */
/* ----------------------------------------------------------------------- */

static inline hdr_t *H(const memora_t *m, uint64_t off) { return (hdr_t *)(void *)(m->arena + off); }
static inline links_t *L(const memora_t *m, uint64_t off) {
    return (links_t *)(void *)(m->arena + off + HDR);
}
static inline uint8_t *payload(const memora_t *m, uint64_t off) { return m->arena + off + HDR; }
static inline uint64_t phys_next(const memora_t *m, uint64_t off) { return off + HDR + H(m, off)->capacity; }

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts); /* monotonic: immune to NTP/wall-clock jumps */
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

/* Round `size` up to the allocation granule, enforcing the minimum payload.
 * Returns 0 on overflow. Overflow-safe: checks before adding. */
static int align_request(uint64_t size, uint64_t *out) {
    if (size > UINT64_MAX - (ALIGNMENT - 1)) return 0;
    uint64_t a = (size + (ALIGNMENT - 1)) & ~(uint64_t)(ALIGNMENT - 1);
    if (a < MIN_PAYLOAD) a = MIN_PAYLOAD;
    *out = a;
    return 1;
}

static inline void bump_max(uint64_t *dst, uint64_t v) {
    if (v > *dst) *dst = v;
}

static void update_peaks(memora_t *m) {
    bump_max(&m->st.peak_requested_bytes, m->requested_bytes);
    bump_max(&m->st.peak_allocated_capacity_bytes, m->alloc_cap_bytes);
    bump_max(&m->st.peak_active_allocations, m->active);
}

/* ----------------------------------------------------------------------- */
/* Latency recording (reservoir sampling beyond max_samples)                */
/* ----------------------------------------------------------------------- */

static uint64_t xorshift64(uint64_t *s) {
    uint64_t x = *s;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    return *s = x;
}

static void lat_reset(lat_t *l) {
    l->len = l->seen = l->total_ns = l->max_ns = 0;
    l->min_ns = UINT64_MAX;
    l->rng = 0x9E3779B97F4A7C15ull; /* fixed seed: sampling is deterministic */
}

static void lat_record(memora_t *m, lat_t *l, uint64_t ns) {
    l->seen++;
    l->total_ns += ns;
    if (ns < l->min_ns) l->min_ns = ns;
    if (ns > l->max_ns) l->max_ns = ns;
    uint32_t v = ns > UINT32_MAX ? UINT32_MAX : (uint32_t)ns;
    if (l->len < m->max_samples) {
        if (l->len == l->cap) { /* grow geometrically up to max_samples */
            uint64_t nc = l->cap ? l->cap * 2 : 1024;
            if (nc > m->max_samples) nc = m->max_samples;
            uint32_t *nb = realloc(l->buf, nc * sizeof(uint32_t));
            if (!nb) return; /* sampling is best-effort; never fail an allocation for it */
            l->buf = nb;
            l->cap = nc;
        }
        l->buf[l->len++] = v;
    } else { /* Algorithm R: keep each observation with probability max/seen */
        uint64_t j = xorshift64(&l->rng) % l->seen;
        if (j < m->max_samples) l->buf[j] = v;
    }
}

static int cmp_u32(const void *a, const void *b) {
    uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
    return (x > y) - (x < y);
}

/* Nearest-rank percentile on a sorted array, p in (0,100]. */
static double percentile(const uint32_t *sorted, uint64_t n, double p) {
    if (n == 0) return 0.0;
    uint64_t rank = (uint64_t)((p / 100.0) * (double)n + 0.999999999);
    if (rank < 1) rank = 1;
    if (rank > n) rank = n;
    return (double)sorted[rank - 1];
}

/* ----------------------------------------------------------------------- */
/* Free list (address-ordered, doubly linked)                               */
/* ----------------------------------------------------------------------- */

/* O(F): find the insertion point, link in, account. */
static void list_insert_sorted(memora_t *m, uint64_t off) {
    uint64_t prev = NO_BLOCK, cur = m->free_head;
    while (cur != NO_BLOCK && cur < off) {
        prev = cur;
        cur = L(m, cur)->next;
    }
    L(m, off)->prev = prev;
    L(m, off)->next = cur;
    if (prev == NO_BLOCK) m->free_head = off; else L(m, prev)->next = off;
    if (cur != NO_BLOCK) L(m, cur)->prev = off;
    m->free_block_count++;
    m->free_bytes += H(m, off)->capacity;
}

/* O(1): unlink. If the Next Fit rover pointed here it advances to the successor. */
static void list_remove(memora_t *m, uint64_t off) {
    uint64_t p = L(m, off)->prev, n = L(m, off)->next;
    if (p == NO_BLOCK) m->free_head = n; else L(m, p)->next = n;
    if (n != NO_BLOCK) L(m, n)->prev = p;
    if (m->rover == off) m->rover = n;
    m->free_block_count--;
    m->free_bytes -= H(m, off)->capacity;
}

/* O(1): `nw` takes `old`'s position (valid only if address order is preserved).
 * Accounting is done by the caller because capacities have changed. */
static void list_replace(memora_t *m, uint64_t old, uint64_t nw) {
    uint64_t p = L(m, old)->prev, n = L(m, old)->next;
    L(m, nw)->prev = p;
    L(m, nw)->next = n;
    if (p == NO_BLOCK) m->free_head = nw; else L(m, p)->next = nw;
    if (n != NO_BLOCK) L(m, n)->prev = nw;
}

/* ----------------------------------------------------------------------- */
/* Placement strategies: return header offset of a fitting free block       */
/* ----------------------------------------------------------------------- */

static uint64_t find_block(memora_t *m, uint64_t need, uint64_t *searched) {
    uint64_t n = 0, found = NO_BLOCK;
    switch ((memora_strategy_t)m->strategy) {
    case MEMORA_FIRST_FIT:
        for (uint64_t b = m->free_head; b != NO_BLOCK; b = L(m, b)->next) {
            n++;
            if (H(m, b)->capacity >= need) { found = b; break; }
        }
        break;
    case MEMORA_BEST_FIT: {
        uint64_t best_cap = UINT64_MAX;
        for (uint64_t b = m->free_head; b != NO_BLOCK; b = L(m, b)->next) {
            n++;
            uint64_t c = H(m, b)->capacity;
            if (c >= need && c < best_cap) { /* strict < keeps the lowest address on ties */
                best_cap = c;
                found = b;
                if (c == need) break; /* perfect fit: cannot do better */
            }
        }
        break;
    }
    case MEMORA_WORST_FIT: {
        uint64_t worst_cap = 0;
        for (uint64_t b = m->free_head; b != NO_BLOCK; b = L(m, b)->next) {
            n++;
            uint64_t c = H(m, b)->capacity;
            if (c >= need && c > worst_cap) { worst_cap = c; found = b; }
        }
        break;
    }
    case MEMORA_NEXT_FIT: {
        uint64_t start = (m->rover != NO_BLOCK) ? m->rover : m->free_head;
        if (start == NO_BLOCK) break; /* empty free list */
        uint64_t b = start;
        do { /* circular walk over the address-ordered list */
            n++;
            if (H(m, b)->capacity >= need) { found = b; break; }
            b = L(m, b)->next;
            if (b == NO_BLOCK) b = m->free_head;
        } while (b != start);
        break;
    }
    default:
        break;
    }
    *searched = n;
    return found;
}

/* ----------------------------------------------------------------------- */
/* Structural operations                                                    */
/* ----------------------------------------------------------------------- */

static inline void fix_next_prev(memora_t *m, uint64_t off) {
    uint64_t n = phys_next(m, off);
    if (n < m->capacity) H(m, n)->prev_off = off;
}

/* Turn the tail of block `off` (everything beyond `need` payload bytes) into a
 * new free block when the tail can stand alone. Returns the tail's offset or
 * NO_BLOCK. The new block is initialised but NOT yet in the free list. */
static uint64_t cut_tail(memora_t *m, uint64_t off, uint64_t need) {
    hdr_t *h = H(m, off);
    if (h->capacity < need + HDR + MIN_PAYLOAD) return NO_BLOCK;
    uint64_t toff = off + HDR + need;
    hdr_t *t = H(m, toff);
    t->capacity = h->capacity - need - HDR;
    t->prev_off = off;
    t->alloc_id = 0;
    t->requested = 0;
    t->created_op = 0;
    t->magic = MAGIC_FREE;
    t->reserved = 0;
    h->capacity = need;
    fix_next_prev(m, toff);
    m->block_count++;
    m->st.splits++;
    return toff;
}

/*
 * Return block `off` (already marked FREE, header consistent, NOT in the list)
 * to the free list, coalescing with free physical neighbours first.
 */
static void release_block(memora_t *m, uint64_t off) {
    hdr_t *h = H(m, off);

    uint64_t nxt = phys_next(m, off);
    if (nxt < m->capacity && H(m, nxt)->magic == MAGIC_FREE) { /* absorb next */
        list_remove(m, nxt);
        h->capacity += HDR + H(m, nxt)->capacity;
        m->block_count--;
        m->st.coalesces++;
        fix_next_prev(m, off);
    }

    if (h->prev_off != NO_BLOCK && H(m, h->prev_off)->magic == MAGIC_FREE) { /* be absorbed */
        hdr_t *p = H(m, h->prev_off);
        p->capacity += HDR + h->capacity;
        m->free_bytes += HDR + h->capacity; /* p is already in the list: patch accounting */
        m->block_count--;
        m->st.coalesces++;
        fix_next_prev(m, h->prev_off);
        h->magic = 0; /* the stale header now lives inside p's payload */
        return;
    }
    list_insert_sorted(m, off);
}

/* Take free block `off` out of circulation for an allocation of `need` bytes,
 * splitting off the remainder when worthwhile. Sets the Next Fit rover. */
static void carve(memora_t *m, uint64_t off, uint64_t need) {
    uint64_t old_cap = H(m, off)->capacity;
    uint64_t succ = L(m, off)->next;
    uint64_t toff = cut_tail(m, off, need);
    if (toff != NO_BLOCK) {
        list_replace(m, off, toff); /* remainder inherits the list position */
        m->free_bytes = m->free_bytes - old_cap + H(m, toff)->capacity;
        m->rover = toff;
    } else {
        list_remove(m, off);
        m->rover = succ;
    }
}

static void mark_used(memora_t *m, uint64_t off, uint64_t id, uint64_t req, uint64_t op) {
    hdr_t *h = H(m, off);
    h->alloc_id = id;
    h->requested = req;
    h->created_op = op;
    h->magic = MAGIC_USED;
    m->alloc_cap_bytes += h->capacity;
    m->requested_bytes += req;
}

static void unmark_used(memora_t *m, uint64_t off) {
    hdr_t *h = H(m, off);
    m->alloc_cap_bytes -= h->capacity;
    m->requested_bytes -= h->requested;
    h->alloc_id = 0;
    h->requested = 0;
    h->created_op = 0;
    h->magic = MAGIC_FREE;
}

static void init_single_block(memora_t *m) {
    memset(m->arena, 0, m->capacity);
    hdr_t *h = H(m, 0);
    h->capacity = m->capacity - HDR;
    h->prev_off = NO_BLOCK;
    h->alloc_id = 0;
    h->requested = 0;
    h->created_op = 0;
    h->magic = MAGIC_FREE;
    L(m, 0)->next = L(m, 0)->prev = NO_BLOCK;
    m->free_head = 0;
    m->rover = NO_BLOCK;
    m->block_count = 1;
    m->free_block_count = 1;
    m->free_bytes = h->capacity;
    m->alloc_cap_bytes = m->requested_bytes = m->active = 0;
}

/* Grow the id table so that one more id can be issued. Done BEFORE mutating
 * the heap so a host-memory failure can never leave a half-applied operation. */
static memora_status_t ensure_id_slot(memora_t *m) {
    if (m->next_id < m->ids_cap) return MEMORA_OK;
    uint64_t nc = m->ids_cap ? m->ids_cap * 2 : 1024;
    if (nc > UINT64_MAX / sizeof(id_entry_t)) return MEMORA_ERR_NO_MEMORY;
    id_entry_t *n = realloc(m->ids, nc * sizeof(id_entry_t));
    if (!n) return MEMORA_ERR_NO_MEMORY;
    memset(n + m->ids_cap, 0, (nc - m->ids_cap) * sizeof(id_entry_t));
    m->ids = n;
    m->ids_cap = nc;
    return MEMORA_OK;
}

static memora_status_t fail_kind(const memora_t *m, uint64_t need) {
    return m->free_bytes < need ? MEMORA_ERR_OOM_CAPACITY : MEMORA_ERR_OOM_FRAGMENTED;
}

static void note_failure(memora_t *m, memora_status_t s) {
    if (s == MEMORA_ERR_OOM_CAPACITY) m->st.alloc_fail_capacity++;
    else m->st.alloc_fail_fragmented++;
}

static void note_search(memora_t *m, uint64_t searched) {
    m->st.search_events++;
    m->st.blocks_searched_total += searched;
    bump_max(&m->st.blocks_searched_max, searched);
}

/* ----------------------------------------------------------------------- */
/* Lifecycle                                                                */
/* ----------------------------------------------------------------------- */

memora_status_t memora_init(const memora_config_t *cfg, memora_t **out) {
    if (!cfg || !out) return MEMORA_ERR_INVALID_ARG;
    *out = NULL;
    if (cfg->capacity < memora_min_capacity() || cfg->capacity > MAX_CAPACITY ||
        cfg->capacity % ALIGNMENT != 0 || cfg->strategy >= MEMORA_STRATEGY_COUNT)
        return MEMORA_ERR_INVALID_ARG;

    memora_t *m = calloc(1, sizeof *m);
    if (!m) return MEMORA_ERR_NO_MEMORY;
    m->arena = aligned_alloc(ALIGNMENT, cfg->capacity); /* capacity % 16 == 0 as required */
    if (!m->arena) {
        free(m);
        return MEMORA_ERR_NO_MEMORY;
    }
    m->capacity = cfg->capacity;
    m->strategy = cfg->strategy;
    m->timing = cfg->enable_timing ? 1 : 0;
    m->max_samples = cfg->max_latency_samples ? cfg->max_latency_samples : DEFAULT_SAMPLES;
    *out = m;
    memora_reset(m);
    return MEMORA_OK;
}

memora_status_t memora_reset(memora_t *m) {
    if (!m) return MEMORA_ERR_INVALID_ARG;
    init_single_block(m);
    if (m->ids) memset(m->ids, 0, m->ids_cap * sizeof(id_entry_t));
    m->next_id = 1; /* id 0 means "no allocation" */
    memset(&m->st, 0, sizeof m->st);
    for (int i = 0; i < 3; i++) lat_reset(&m->lat[i]);
    return MEMORA_OK;
}

void memora_destroy(memora_t *m) {
    if (!m) return;
    for (int i = 0; i < 3; i++) free(m->lat[i].buf);
    free(m->ids);
    free(m->arena);
    free(m);
}

memora_status_t memora_set_strategy(memora_t *m, uint32_t strategy) {
    if (!m || strategy >= MEMORA_STRATEGY_COUNT) return MEMORA_ERR_INVALID_ARG;
    m->strategy = strategy;
    m->rover = NO_BLOCK;
    return MEMORA_OK;
}

/* ----------------------------------------------------------------------- */
/* malloc / calloc                                                          */
/* ----------------------------------------------------------------------- */

static memora_status_t alloc_common(memora_t *m, uint64_t size, int zero, uint64_t *out_id) {
    if (!m || !out_id) return MEMORA_ERR_INVALID_ARG;
    *out_id = 0;
    uint64_t op = ++m->st.op_seq;

    if (size == 0) { m->st.rejected_requests++; return MEMORA_ERR_ZERO_SIZE; }
    uint64_t need;
    if (!align_request(size, &need)) { m->st.rejected_requests++; return MEMORA_ERR_OVERFLOW; }
    memora_status_t rc = ensure_id_slot(m);
    if (rc != MEMORA_OK) return rc;

    uint64_t t0 = m->timing ? now_ns() : 0;
    m->st.alloc_attempts++;

    uint64_t searched = 0;
    uint64_t off = find_block(m, need, &searched);
    note_search(m, searched);

    if (off == NO_BLOCK) {
        rc = fail_kind(m, need);
        m->st.alloc_failures++;
        note_failure(m, rc);
    } else {
        carve(m, off, need);
        uint64_t id = m->next_id++;
        mark_used(m, off, id, size, op);
        m->ids[id].offset = off;
        m->ids[id].state = ID_LIVE;
        m->active++;
        m->st.alloc_successes++;
        m->st.total_requested_ever += size;
        if (zero) memset(payload(m, off), 0, H(m, off)->capacity);
        update_peaks(m);
        *out_id = id;
        rc = MEMORA_OK;
    }

    if (m->timing) {
        uint64_t dt = now_ns() - t0;
        m->st.total_time_ns += dt;
        m->st.timed_calls++;
        lat_record(m, &m->lat[MEMORA_LAT_ALLOC], dt);
    }
    return rc;
}

memora_status_t memora_malloc(memora_t *m, uint64_t size, uint64_t *out_id) {
    return alloc_common(m, size, 0, out_id);
}

memora_status_t memora_calloc(memora_t *m, uint64_t count, uint64_t size, uint64_t *out_id) {
    if (!m || !out_id) return MEMORA_ERR_INVALID_ARG;
    /* Overflow-safe multiplication: count*size must fit in 64 bits. */
    if (size != 0 && count > UINT64_MAX / size) {
        *out_id = 0;
        m->st.op_seq++;
        m->st.rejected_requests++;
        return MEMORA_ERR_OVERFLOW;
    }
    return alloc_common(m, count * size, 1, out_id);
}

/* ----------------------------------------------------------------------- */
/* free                                                                     */
/* ----------------------------------------------------------------------- */

/* Shared id lookup: validates the id and the header tripwire. */
static memora_status_t lookup_live(const memora_t *m, uint64_t id, int for_free, uint64_t *off) {
    if (id == 0 || id >= m->next_id) return MEMORA_ERR_INVALID_ID;
    const id_entry_t *e = &m->ids[id];
    if (e->state == ID_FREED) return for_free ? MEMORA_ERR_DOUBLE_FREE : MEMORA_ERR_USE_AFTER_FREE;
    if (e->state != ID_LIVE || e->offset >= m->capacity) return MEMORA_ERR_CORRUPT;
    const hdr_t *h = H(m, e->offset);
    if (h->magic != MAGIC_USED || h->alloc_id != id) return MEMORA_ERR_CORRUPT;
    *off = e->offset;
    return MEMORA_OK;
}

memora_status_t memora_free(memora_t *m, uint64_t id) {
    if (!m) return MEMORA_ERR_INVALID_ARG;
    m->st.op_seq++;
    uint64_t off;
    memora_status_t rc = lookup_live(m, id, 1, &off);
    if (rc != MEMORA_OK) {
        m->st.free_errors++;
        return rc;
    }
    uint64_t t0 = m->timing ? now_ns() : 0;
    unmark_used(m, off);
    m->ids[id].state = ID_FREED;
    m->active--;
    release_block(m, off);
    m->st.free_successes++;
    if (m->timing) {
        uint64_t dt = now_ns() - t0;
        m->st.total_time_ns += dt;
        m->st.timed_calls++;
        lat_record(m, &m->lat[MEMORA_LAT_FREE], dt);
    }
    return MEMORA_OK;
}

/* ----------------------------------------------------------------------- */
/* realloc                                                                  */
/* ----------------------------------------------------------------------- */

/* Give back the unused tail of an allocated block after shrinking/absorbing. */
static void trim_allocated(memora_t *m, uint64_t off, uint64_t need) {
    uint64_t old_cap = H(m, off)->capacity;
    uint64_t toff = cut_tail(m, off, need);
    if (toff == NO_BLOCK) return;
    m->alloc_cap_bytes -= old_cap - H(m, off)->capacity;
    release_block(m, toff);
}

memora_status_t memora_realloc(memora_t *m, uint64_t id, uint64_t new_size) {
    if (!m) return MEMORA_ERR_INVALID_ARG;
    m->st.op_seq++;
    if (new_size == 0) { m->st.rejected_requests++; return MEMORA_ERR_ZERO_SIZE; }
    uint64_t off;
    memora_status_t rc = lookup_live(m, id, 0, &off);
    if (rc != MEMORA_OK) return rc;
    uint64_t need;
    if (!align_request(new_size, &need)) { m->st.rejected_requests++; return MEMORA_ERR_OVERFLOW; }

    uint64_t t0 = m->timing ? now_ns() : 0;
    m->st.realloc_attempts++;
    hdr_t *h = H(m, off);
    uint64_t old_req = h->requested;
    uint64_t cap = h->capacity;

    if (need <= cap) { /* same size class or shrink: always in place */
        m->requested_bytes = m->requested_bytes - old_req + new_size;
        h->requested = new_size;
        trim_allocated(m, off, need);
        m->st.realloc_in_place++;
        rc = MEMORA_OK;
    } else {
        uint64_t nxt = phys_next(m, off);
        if (nxt < m->capacity && H(m, nxt)->magic == MAGIC_FREE &&
            cap + HDR + H(m, nxt)->capacity >= need) {
            /* Grow in place by absorbing the free neighbour. */
            list_remove(m, nxt);
            h->capacity = cap + HDR + H(m, nxt)->capacity;
            m->block_count--;
            m->st.coalesces++;
            fix_next_prev(m, off);
            m->alloc_cap_bytes += h->capacity - cap;
            m->requested_bytes = m->requested_bytes - old_req + new_size;
            h->requested = new_size;
            trim_allocated(m, off, need);
            m->st.realloc_in_place++;
            rc = MEMORA_OK;
        } else {
            /* Move: find a new block while the old one is still allocated, so a
             * failure leaves the original completely untouched. */
            uint64_t searched = 0;
            uint64_t noff = find_block(m, need, &searched);
            note_search(m, searched);
            if (noff == NO_BLOCK) {
                rc = fail_kind(m, need);
                m->st.realloc_failures++;
            } else {
                carve(m, noff, need);
                mark_used(m, noff, id, new_size, h->created_op);
                memcpy(payload(m, noff), payload(m, off), old_req); /* grow: old_req < new_size */
                m->ids[id].offset = noff;
                unmark_used(m, off);
                release_block(m, off);
                m->st.realloc_moved++;
                rc = MEMORA_OK;
            }
        }
    }
    if (rc == MEMORA_OK) {
        m->st.realloc_successes++;
        update_peaks(m);
    }
    if (m->timing) {
        uint64_t dt = now_ns() - t0;
        m->st.total_time_ns += dt;
        m->st.timed_calls++;
        lat_record(m, &m->lat[MEMORA_LAT_REALLOC], dt);
    }
    return rc;
}

/* ----------------------------------------------------------------------- */
/* Payload access                                                           */
/* ----------------------------------------------------------------------- */

static memora_status_t check_range(const memora_t *m, uint64_t id, uint64_t offset, uint64_t len,
                                   uint64_t *poff) {
    uint64_t off;
    memora_status_t rc = lookup_live(m, id, 0, &off);
    if (rc != MEMORA_OK) return rc;
    uint64_t req = H(m, off)->requested;
    /* overflow-safe: offset <= req && len <= req - offset */
    if (offset > req || len > req - offset) return MEMORA_ERR_BOUNDS;
    *poff = off;
    return MEMORA_OK;
}

memora_status_t memora_write(memora_t *m, uint64_t id, uint64_t offset, const void *data, uint64_t len) {
    if (!m || (!data && len)) return MEMORA_ERR_INVALID_ARG;
    uint64_t off;
    memora_status_t rc = check_range(m, id, offset, len, &off);
    if (rc != MEMORA_OK) return rc;
    if (len) memcpy(payload(m, off) + offset, data, len);
    return MEMORA_OK;
}

memora_status_t memora_read(const memora_t *m, uint64_t id, uint64_t offset, void *out, uint64_t len) {
    if (!m || (!out && len)) return MEMORA_ERR_INVALID_ARG;
    uint64_t off;
    memora_status_t rc = check_range(m, id, offset, len, &off);
    if (rc != MEMORA_OK) return rc;
    if (len) memcpy(out, payload(m, off) + offset, len);
    return MEMORA_OK;
}

/* ----------------------------------------------------------------------- */
/* Introspection                                                            */
/* ----------------------------------------------------------------------- */

memora_status_t memora_get_stats(const memora_t *m, memora_stats_t *out) {
    if (!m || !out) return MEMORA_ERR_INVALID_ARG;
    *out = m->st;
    out->capacity_bytes = m->capacity;
    out->header_bytes_per_block = HDR;
    out->metadata_bytes = m->block_count * HDR;
    out->allocated_capacity_bytes = m->alloc_cap_bytes;
    out->requested_bytes = m->requested_bytes;
    out->free_bytes = m->free_bytes;
    out->internal_fragmentation_bytes = m->alloc_cap_bytes - m->requested_bytes;
    out->active_allocations = m->active;
    out->block_count = m->block_count;
    out->free_block_count = m->free_block_count;

    uint64_t largest = 0, smallest = UINT64_MAX;
    for (uint64_t b = m->free_head; b != NO_BLOCK; b = L(m, b)->next) {
        uint64_t c = H(m, b)->capacity;
        if (c > largest) largest = c;
        if (c < smallest) smallest = c;
    }
    out->largest_free_block = largest;
    out->smallest_free_block = m->free_block_count ? smallest : 0;

    out->avg_allocation_size =
        m->st.alloc_successes ? (double)m->st.total_requested_ever / (double)m->st.alloc_successes : 0.0;
    out->avg_live_allocation_size = m->active ? (double)m->requested_bytes / (double)m->active : 0.0;
    out->avg_blocks_searched =
        m->st.search_events ? (double)m->st.blocks_searched_total / (double)m->st.search_events : 0.0;
    out->allocation_success_rate =
        m->st.alloc_attempts ? (double)m->st.alloc_successes / (double)m->st.alloc_attempts : 1.0;
    /* External fragmentation = 1 - largest/total_free; defined as 0 when there is no free memory. */
    out->external_fragmentation =
        m->free_bytes ? 1.0 - (double)largest / (double)m->free_bytes : 0.0;
    out->internal_fragmentation_ratio =
        m->alloc_cap_bytes ? (double)(m->alloc_cap_bytes - m->requested_bytes) / (double)m->alloc_cap_bytes : 0.0;
    out->memory_utilization = (double)m->requested_bytes / (double)m->capacity;
    out->ops_per_second =
        (m->timing && m->st.total_time_ns)
            ? (double)m->st.timed_calls * 1e9 / (double)m->st.total_time_ns
            : 0.0;
    return MEMORA_OK;
}

memora_status_t memora_get_latency(const memora_t *m, uint32_t kind, memora_latency_t *out) {
    if (!m || !out || kind > MEMORA_LAT_REALLOC) return MEMORA_ERR_INVALID_ARG;
    const lat_t *l = &m->lat[kind];
    memset(out, 0, sizeof *out);
    out->count = l->seen;
    out->samples = l->len;
    out->sampled = l->seen > l->len;
    if (l->seen == 0) return MEMORA_OK;
    out->min_ns = l->min_ns;
    out->max_ns = l->max_ns;
    out->total_ns = l->total_ns;
    out->mean_ns = (double)l->total_ns / (double)l->seen;
    if (l->len == 0) return MEMORA_OK; /* every sample insert failed on the host */
    uint32_t *tmp = malloc(l->len * sizeof(uint32_t));
    if (!tmp) return MEMORA_ERR_NO_MEMORY;
    memcpy(tmp, l->buf, l->len * sizeof(uint32_t));
    qsort(tmp, l->len, sizeof(uint32_t), cmp_u32);
    out->median_ns = percentile(tmp, l->len, 50.0);
    out->p95_ns = percentile(tmp, l->len, 95.0);
    out->p99_ns = percentile(tmp, l->len, 99.0);
    free(tmp);
    return MEMORA_OK;
}

static void fill_block(const memora_t *m, uint64_t off, memora_block_t *b) {
    const hdr_t *h = H(m, off);
    memset(b, 0, sizeof *b);
    b->header_offset = off;
    b->payload_offset = off + HDR;
    b->payload_capacity = h->capacity;
    b->status = h->magic == MAGIC_USED ? MEMORA_BLOCK_ALLOCATED : MEMORA_BLOCK_FREE;
    if (b->status == MEMORA_BLOCK_ALLOCATED) {
        b->requested = h->requested;
        b->alloc_id = h->alloc_id;
        b->created_op = h->created_op;
        b->internal_fragmentation = h->capacity - h->requested;
    }
}

memora_status_t memora_get_snapshot(const memora_t *m, memora_block_t *out, uint64_t max, uint64_t *count) {
    if (!m || !count) return MEMORA_ERR_INVALID_ARG;
    *count = m->block_count;
    if (!out || max < m->block_count) return MEMORA_ERR_BUFFER_TOO_SMALL;
    uint64_t i = 0, off = 0;
    while (off < m->capacity && i < max) {
        fill_block(m, off, &out[i++]);
        uint64_t n = phys_next(m, off);
        if (n <= off) return MEMORA_ERR_CORRUPT;
        off = n;
    }
    return (i == m->block_count && off == m->capacity) ? MEMORA_OK : MEMORA_ERR_CORRUPT;
}

memora_status_t memora_get_block(const memora_t *m, uint64_t id, memora_block_t *out) {
    if (!m || !out) return MEMORA_ERR_INVALID_ARG;
    uint64_t off;
    memora_status_t rc = lookup_live(m, id, 0, &off);
    if (rc != MEMORA_OK) return rc;
    fill_block(m, off, out);
    return MEMORA_OK;
}

/* ----------------------------------------------------------------------- */
/* Heap validator                                                           */
/* ----------------------------------------------------------------------- */

#define VFAIL(...)                                                          \
    do {                                                                    \
        if (msg && msg_len) snprintf(msg, (size_t)msg_len, __VA_ARGS__);    \
        return MEMORA_ERR_CORRUPT;                                          \
    } while (0)

memora_status_t memora_validate_heap(const memora_t *m, char *msg, uint64_t msg_len) {
    if (!m) return MEMORA_ERR_INVALID_ARG;
    if (msg && msg_len) msg[0] = '\0';

    /* I1, I2, I3, I6 via a physical walk */
    uint64_t off = 0, prev = NO_BLOCK, blocks = 0, free_blocks = 0, used_blocks = 0;
    uint64_t free_bytes = 0, alloc_cap = 0, req = 0;
    int prev_free = 0;
    while (off < m->capacity) {
        if (off % ALIGNMENT) VFAIL("block at %llu is not 16-aligned", (unsigned long long)off);
        if (m->capacity - off < HDR + MIN_PAYLOAD)
            VFAIL("block at %llu cannot fit header+min payload", (unsigned long long)off);
        const hdr_t *h = H(m, off);
        if (h->prev_off != prev)
            VFAIL("block at %llu has prev_off %llu, expected %llu", (unsigned long long)off,
                  (unsigned long long)h->prev_off, (unsigned long long)prev);
        if (h->capacity < MIN_PAYLOAD || h->capacity % ALIGNMENT)
            VFAIL("block at %llu has bad capacity %llu", (unsigned long long)off, (unsigned long long)h->capacity);
        if (h->capacity > m->capacity - off - HDR)
            VFAIL("block at %llu overruns the arena", (unsigned long long)off);
        int is_free = h->magic == MAGIC_FREE;
        if (!is_free && h->magic != MAGIC_USED)
            VFAIL("block at %llu has bad magic 0x%x", (unsigned long long)off, h->magic);
        if (is_free) {
            if (h->alloc_id != 0 || h->requested != 0)
                VFAIL("free block at %llu has id/requested set", (unsigned long long)off);
            if (prev_free) VFAIL("adjacent free blocks at %llu (missed coalesce)", (unsigned long long)off);
            free_blocks++;
            free_bytes += h->capacity;
        } else {
            if (h->requested == 0 || h->requested > h->capacity)
                VFAIL("used block at %llu has requested %llu > capacity %llu", (unsigned long long)off,
                      (unsigned long long)h->requested, (unsigned long long)h->capacity);
            if (h->alloc_id == 0 || h->alloc_id >= m->next_id)
                VFAIL("used block at %llu has bad id %llu", (unsigned long long)off, (unsigned long long)h->alloc_id);
            const id_entry_t *e = &m->ids[h->alloc_id];
            if (e->state != ID_LIVE || e->offset != off)
                VFAIL("id %llu does not map back to block at %llu", (unsigned long long)h->alloc_id,
                      (unsigned long long)off);
            used_blocks++;
            alloc_cap += h->capacity;
            req += h->requested;
        }
        prev_free = is_free;
        prev = off;
        blocks++;
        off += HDR + h->capacity;
    }
    if (off != m->capacity) VFAIL("blocks do not tile the arena (end at %llu)", (unsigned long long)off);

    /* I4: free list */
    uint64_t listed = 0, last = NO_BLOCK, listed_bytes = 0;
    int rover_ok = (m->rover == NO_BLOCK);
    for (uint64_t b = m->free_head; b != NO_BLOCK; b = L(m, b)->next) {
        if (++listed > free_blocks) VFAIL("free list longer than the free block count (cycle?)");
        if (b >= m->capacity || b % ALIGNMENT || H(m, b)->magic != MAGIC_FREE)
            VFAIL("free list node %llu is not a free block", (unsigned long long)b);
        if (last != NO_BLOCK && b <= last) VFAIL("free list not address-ordered at %llu", (unsigned long long)b);
        if (L(m, b)->prev != last) VFAIL("free list prev link broken at %llu", (unsigned long long)b);
        if (b == m->rover) rover_ok = 1;
        listed_bytes += H(m, b)->capacity;
        last = b;
    }
    if (listed != free_blocks) VFAIL("free list has %llu nodes but heap has %llu free blocks",
                                     (unsigned long long)listed, (unsigned long long)free_blocks);
    if (!rover_ok) VFAIL("next-fit rover points outside the free list");

    /* I5/I6: counters */
    if (blocks != m->block_count) VFAIL("block_count %llu != walked %llu", (unsigned long long)m->block_count, (unsigned long long)blocks);
    if (free_blocks != m->free_block_count) VFAIL("free_block_count mismatch");
    if (free_bytes != m->free_bytes || listed_bytes != free_bytes) VFAIL("free_bytes %llu != walked %llu", (unsigned long long)m->free_bytes, (unsigned long long)free_bytes);
    if (alloc_cap != m->alloc_cap_bytes) VFAIL("allocated capacity counter mismatch");
    if (req != m->requested_bytes) VFAIL("requested_bytes counter mismatch");
    if (used_blocks != m->active) VFAIL("active counter %llu != used blocks %llu", (unsigned long long)m->active, (unsigned long long)used_blocks);
    uint64_t live_ids = 0;
    for (uint64_t id = 1; id < m->next_id; id++)
        if (m->ids[id].state == ID_LIVE) live_ids++;
    if (live_ids != used_blocks) VFAIL("live ids %llu != used blocks %llu", (unsigned long long)live_ids, (unsigned long long)used_blocks);

    /* I7 */
    if (blocks * HDR + alloc_cap + free_bytes != m->capacity) VFAIL("accounting identity capacity = metadata + allocated + free violated");
    return MEMORA_OK;
}

/* ----------------------------------------------------------------------- */
/* Constants & utilities                                                    */
/* ----------------------------------------------------------------------- */

uint64_t memora_header_size(void) { return HDR; }
uint64_t memora_alignment(void) { return ALIGNMENT; }
uint64_t memora_min_payload(void) { return MIN_PAYLOAD; }
uint64_t memora_min_capacity(void) { return HDR + MIN_PAYLOAD; }
uint64_t memora_max_capacity(void) { return MAX_CAPACITY; }
const char *memora_version(void) { return MEMORA_VERSION; }

const char *memora_status_string(int s) {
    switch (s) {
    case MEMORA_OK: return "ok";
    case MEMORA_ERR_INVALID_ARG: return "invalid argument";
    case MEMORA_ERR_ZERO_SIZE: return "zero-size request";
    case MEMORA_ERR_OVERFLOW: return "size overflow";
    case MEMORA_ERR_OOM_CAPACITY: return "out of memory: insufficient total free memory";
    case MEMORA_ERR_OOM_FRAGMENTED: return "out of memory: free memory is too fragmented";
    case MEMORA_ERR_INVALID_ID: return "invalid allocation id";
    case MEMORA_ERR_DOUBLE_FREE: return "double free";
    case MEMORA_ERR_USE_AFTER_FREE: return "use after free";
    case MEMORA_ERR_BOUNDS: return "out of bounds access";
    case MEMORA_ERR_CORRUPT: return "heap corruption detected";
    case MEMORA_ERR_NO_MEMORY: return "host out of memory";
    case MEMORA_ERR_BUFFER_TOO_SMALL: return "buffer too small";
    default: return "unknown status";
    }
}

const char *memora_strategy_name(uint32_t s) {
    switch (s) {
    case MEMORA_FIRST_FIT: return "first_fit";
    case MEMORA_BEST_FIT: return "best_fit";
    case MEMORA_WORST_FIT: return "worst_fit";
    case MEMORA_NEXT_FIT: return "next_fit";
    default: return "unknown";
    }
}

double memora_timer_overhead_ns(void) {
    enum { N = 2000 };
    uint64_t acc = 0;
    for (int i = 0; i < N; i++) {
        uint64_t a = now_ns();
        uint64_t b = now_ns();
        acc += b - a;
    }
    return (double)acc / N;
}

uint64_t memora_sizeof_config(void) { return sizeof(memora_config_t); }
uint64_t memora_sizeof_stats(void) { return sizeof(memora_stats_t); }
uint64_t memora_sizeof_latency(void) { return sizeof(memora_latency_t); }
uint64_t memora_sizeof_block(void) { return sizeof(memora_block_t); }

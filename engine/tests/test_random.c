/*
 * Randomized, seeded stress test with a shadow model.
 *
 * For every operation we check independent oracles:
 *   O1  malloc succeeds  <=>  largest free block >= aligned request   (all strategies)
 *   O2  failure code matches the free-memory facts (CAPACITY vs FRAGMENTED)
 *   O3  First/Best/Worst Fit land exactly where their definition says
 *   O4  data written to every live allocation survives all other operations,
 *       including realloc moves (shadow pattern per id)
 *   O5  calloc memory is all zero
 *   O6  a failed realloc leaves the allocation and its data untouched
 *   O7  error paths (double free, invalid id, out-of-bounds write) are reported
 *       and change nothing
 *   O8  memora_validate_heap() passes (every op for small runs, periodically for large)
 */
#include "test_util.h"

typedef struct { uint64_t id, size; } live_t;

static uint64_t align16(uint64_t s) {
    uint64_t a = (s + 15) & ~15ull;
    return a < 16 ? 16 : a;
}

static void fill(memora_t *m, uint64_t id, uint64_t size) {
    uint8_t *b = malloc(size);
    for (uint64_t i = 0; i < size; i++) b[i] = (uint8_t)(id * 131 + i * 7);
    CHECK_ST(memora_write(m, id, 0, b, size), MEMORA_OK);
    free(b);
}

static int verify(memora_t *m, uint64_t id, uint64_t upto) {
    uint8_t *b = malloc(upto ? upto : 1);
    int ok = memora_read(m, id, 0, b, upto) == MEMORA_OK;
    for (uint64_t i = 0; ok && i < upto; i++) ok = b[i] == (uint8_t)(id * 131 + i * 7);
    free(b);
    return ok;
}

static uint64_t pick_size(uint64_t *rng, uint64_t cap) {
    uint64_t r = rng_next(rng) % 100;
    if (r < 70) return 1 + rng_next(rng) % 64;
    if (r < 95) return 65 + rng_next(rng) % 448;
    return 1 + rng_next(rng) % (cap / 3);
}

/* Expected payload offset for strategies with a closed-form definition; UINT64_MAX if none fits. */
static uint64_t expected_placement(memora_t *m, uint32_t strat, uint64_t need) {
    uint64_t n = 0;
    memora_get_snapshot(m, NULL, 0, &n);
    memora_block_t *b = malloc(n * sizeof *b);
    memora_get_snapshot(m, b, n, &n);
    uint64_t pick = UINT64_MAX, pick_cap = 0;
    for (uint64_t i = 0; i < n; i++) {
        if (b[i].status != MEMORA_BLOCK_FREE || b[i].payload_capacity < need) continue;
        uint64_t c = b[i].payload_capacity;
        if (strat == MEMORA_FIRST_FIT) { pick = b[i].payload_offset; break; }
        if (strat == MEMORA_BEST_FIT && (pick == UINT64_MAX || c < pick_cap)) { pick = b[i].payload_offset; pick_cap = c; }
        if (strat == MEMORA_WORST_FIT && (pick == UINT64_MAX || c > pick_cap)) { pick = b[i].payload_offset; pick_cap = c; }
    }
    free(b);
    return pick;
}

static void run(uint32_t strat, uint64_t seed, uint64_t cap, int nops, int validate_every) {
    uint64_t rng = seed * 0x1234567ull + strat;
    memora_t *m = mk(cap, strat);
    live_t *live = calloc((size_t)nops + 1, sizeof *live);
    uint64_t *freed = calloc((size_t)nops + 1, sizeof *freed);
    int nlive = 0, nfreed = 0;

    for (int op = 1; op <= nops; op++) {
        uint64_t r = rng_next(&rng) % 100;
        memora_stats_t s0 = stats(m);
        if (r < 48 || nlive == 0) { /* malloc / calloc */
            int zero = r >= 40 && r < 48;
            uint64_t sz = pick_size(&rng, cap), id = 0, need = align16(sz);
            uint64_t want = (strat == MEMORA_NEXT_FIT) ? UINT64_MAX - 1 : expected_placement(m, strat, need);
            memora_status_t rc = zero ? memora_calloc(m, 1, sz, &id) : memora_malloc(m, sz, &id);
            if (s0.largest_free_block >= need) {                       /* O1 */
                CHECK_ST(rc, MEMORA_OK);
            } else {
                CHECK_ST(rc, s0.free_bytes < need ? MEMORA_ERR_OOM_CAPACITY : MEMORA_ERR_OOM_FRAGMENTED); /* O2 */
                CHECK_EQ(id, 0);
            }
            if (rc == MEMORA_OK) {
                memora_block_t b = blk(m, id);
                if (want != UINT64_MAX - 1) CHECK_EQ(b.payload_offset, want); /* O3 */
                if (zero) {                                                 /* O5 */
                    uint8_t *z = malloc(sz);
                    CHECK_ST(memora_read(m, id, 0, z, sz), MEMORA_OK);
                    int allz = 1;
                    for (uint64_t i = 0; i < sz; i++) allz &= z[i] == 0;
                    CHECK(allz);
                    free(z);
                }
                fill(m, id, sz);
                live[nlive].id = id;
                live[nlive++].size = sz;
            }
        } else if (r < 73) { /* free */
            int k = (int)(rng_next(&rng) % (uint64_t)nlive);
            CHECK(verify(m, live[k].id, live[k].size)); /* O4 */
            CHECK_ST(memora_free(m, live[k].id), MEMORA_OK);
            freed[nfreed++] = live[k].id;
            live[k] = live[--nlive];
        } else if (r < 88) { /* realloc */
            int k = (int)(rng_next(&rng) % (uint64_t)nlive);
            uint64_t nsz = pick_size(&rng, cap), need = align16(nsz);
            uint64_t old = live[k].size, id = live[k].id;
            memora_status_t rc = memora_realloc(m, id, nsz);
            if (rc == MEMORA_OK) {
                CHECK(verify(m, id, old < nsz ? old : nsz)); /* O4: preserved prefix */
                fill(m, id, nsz);
                live[k].size = nsz;
            } else {
                CHECK(rc == MEMORA_ERR_OOM_CAPACITY || rc == MEMORA_ERR_OOM_FRAGMENTED);
                CHECK(s0.largest_free_block < need);          /* it could not have succeeded */
                if (rc == MEMORA_ERR_OOM_CAPACITY) CHECK(s0.free_bytes < need);
                else CHECK(s0.free_bytes >= need);
                CHECK(verify(m, id, old));                    /* O6 */
                CHECK_EQ(blk(m, id).requested, old);
                CHECK_EQ(stats(m).requested_bytes, s0.requested_bytes);
            }
        } else if (r < 94) { /* error paths */
            memora_stats_t before = stats(m);
            if (nfreed && (rng_next(&rng) & 1))
                CHECK_ST(memora_free(m, freed[rng_next(&rng) % (uint64_t)nfreed]), MEMORA_ERR_DOUBLE_FREE);
            else
                CHECK_ST(memora_free(m, before.op_seq + 1000000 + rng_next(&rng) % 1000), MEMORA_ERR_INVALID_ID);
            memora_stats_t after = stats(m);
            CHECK_EQ(after.requested_bytes, before.requested_bytes); /* O7: nothing changed */
            CHECK_EQ(after.free_bytes, before.free_bytes);
            CHECK_EQ(after.block_count, before.block_count);
        } else { /* out-of-bounds write must be refused */
            int k = (int)(rng_next(&rng) % (uint64_t)nlive);
            uint8_t byte = 0xEE;
            CHECK_ST(memora_write(m, live[k].id, live[k].size, &byte, 1), MEMORA_ERR_BOUNDS);
            CHECK_ST(memora_write(m, live[k].id, 0, &byte, live[k].size + 1), MEMORA_ERR_BOUNDS);
        }

        if (validate_every && op % validate_every == 0) { VALID(m); } /* O8 */
        if (op % 97 == 0) { /* full shadow-model audit */
            uint64_t req = 0;
            for (int i = 0; i < nlive; i++) {
                CHECK(verify(m, live[i].id, live[i].size));
                req += live[i].size;
            }
            memora_stats_t s = stats(m);
            CHECK_EQ(s.requested_bytes, req);
            CHECK_EQ(s.active_allocations, (uint64_t)nlive);
            CHECK_EQ(s.metadata_bytes + s.allocated_capacity_bytes + s.free_bytes, cap);
        }
    }

    for (int i = 0; i < nlive; i++) CHECK_ST(memora_free(m, live[i].id), MEMORA_OK);
    VALID(m);
    memora_stats_t s = stats(m);
    CHECK_EQ(s.block_count, 1);              /* complete coalescing after freeing everything */
    CHECK_EQ(s.free_bytes, cap - 48);
    CHECK_EQ(s.active_allocations, 0);
    memora_destroy(m);
    free(live);
    free(freed);
}

static void test_randomized_all_strategies(void) {
    struct { uint64_t cap; int ops, every; } cfgs[] = {{512, 3000, 1}, {4096, 4000, 1}, {65536, 20000, 16}};
    for (uint32_t strat = 0; strat < MEMORA_STRATEGY_COUNT; strat++)
        for (uint64_t seed = 1; seed <= 6; seed++)
            for (unsigned c = 0; c < 3; c++) run(strat, seed, cfgs[c].cap, cfgs[c].ops, cfgs[c].every);
}

/* Same logical sequence => identical layout (determinism is relied on by replay/benchmarks). */
static void test_determinism(void) {
    for (uint32_t strat = 0; strat < MEMORA_STRATEGY_COUNT; strat++) {
        memora_stats_t out[2];
        uint64_t offsets[2][64];
        for (int rep = 0; rep < 2; rep++) {
            uint64_t rng = 42;
            memora_t *m = mk(8192, strat);
            uint64_t ids[64] = {0};
            for (int i = 0; i < 2000; i++) {
                int slot = (int)(rng_next(&rng) % 64);
                if (ids[slot]) { memora_free(m, ids[slot]); ids[slot] = 0; }
                else memora_malloc(m, 1 + rng_next(&rng) % 300, &ids[slot]);
            }
            for (int i = 0; i < 64; i++) offsets[rep][i] = ids[i] ? blk(m, ids[i]).payload_offset : 0;
            out[rep] = stats(m);
            memora_destroy(m);
        }
        CHECK(memcmp(offsets[0], offsets[1], sizeof offsets[0]) == 0);
        CHECK_EQ(out[0].alloc_failures, out[1].alloc_failures);
        CHECK_EQ(out[0].blocks_searched_total, out[1].blocks_searched_total);
        CHECK_EQ(out[0].free_bytes, out[1].free_bytes);
    }
}

int main(void) {
    RUN(test_randomized_all_strategies);
    RUN(test_determinism);
    return test_summary();
}

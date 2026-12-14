/*
 * Unit tests for the Memora engine. Expected numbers are derived by hand from the
 * layout rules: header = 48 bytes, payload alignment = 16, split only when the
 * remainder can hold a header + 16 bytes (>= 64).
 */
#include "test_util.h"

#define HDR 48u

static void fill_pattern(uint8_t *buf, uint64_t n, uint64_t salt) {
    for (uint64_t i = 0; i < n; i++) buf[i] = (uint8_t)(i * 7 + salt);
}
static void write_pattern(memora_t *m, uint64_t id, uint64_t n, uint64_t salt) {
    uint8_t *buf = malloc(n);
    fill_pattern(buf, n, salt);
    CHECK_ST(memora_write(m, id, 0, buf, n), MEMORA_OK);
    free(buf);
}
static int pattern_ok(memora_t *m, uint64_t id, uint64_t n, uint64_t salt) {
    uint8_t *got = malloc(n), *want = malloc(n);
    fill_pattern(want, n, salt);
    int ok = memora_read(m, id, 0, got, n) == MEMORA_OK && memcmp(got, want, n) == 0;
    free(got);
    free(want);
    return ok;
}

static void test_abi_constants(void) {
    CHECK_EQ(memora_header_size(), 48);
    CHECK_EQ(memora_alignment(), 16);
    CHECK_EQ(memora_min_payload(), 16);
    CHECK_EQ(memora_min_capacity(), 64);
    CHECK_EQ(memora_sizeof_config() % 8, 0);
    CHECK_EQ(memora_sizeof_stats() % 8, 0);
    CHECK_EQ(memora_sizeof_latency() % 8, 0);
    CHECK_EQ(memora_sizeof_block(), 64);
    CHECK(strcmp(memora_strategy_name(MEMORA_BEST_FIT), "best_fit") == 0);
}

static void test_init_validation(void) {
    memora_t *m = NULL;
    memora_config_t c = {4096, MEMORA_FIRST_FIT, 0, 0};
    CHECK_ST(memora_init(NULL, &m), MEMORA_ERR_INVALID_ARG);
    CHECK_ST(memora_init(&c, NULL), MEMORA_ERR_INVALID_ARG);
    c.capacity = 0;    CHECK_ST(memora_init(&c, &m), MEMORA_ERR_INVALID_ARG);
    c.capacity = 48;   CHECK_ST(memora_init(&c, &m), MEMORA_ERR_INVALID_ARG); /* below min */
    c.capacity = 100;  CHECK_ST(memora_init(&c, &m), MEMORA_ERR_INVALID_ARG); /* not 16-multiple */
    c.capacity = memora_max_capacity() + 16; CHECK_ST(memora_init(&c, &m), MEMORA_ERR_INVALID_ARG);
    c.capacity = 4096; c.strategy = 99; CHECK_ST(memora_init(&c, &m), MEMORA_ERR_INVALID_ARG);
    CHECK(m == NULL);
    c.strategy = MEMORA_FIRST_FIT;
    CHECK_ST(memora_init(&c, &m), MEMORA_OK);
    CHECK_ST(memora_set_strategy(m, 17), MEMORA_ERR_INVALID_ARG);
    CHECK_ST(memora_set_strategy(m, MEMORA_WORST_FIT), MEMORA_OK);
    VALID(m);
    memora_destroy(m);
    memora_destroy(NULL); /* must be a no-op */
}

static void test_basic_allocation_layout(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    memora_stats_t s = stats(m);
    CHECK_EQ(s.block_count, 1);
    CHECK_EQ(s.free_bytes, 4096 - HDR);
    CHECK_NEAR(s.external_fragmentation, 0.0, 1e-12);
    CHECK_NEAR(s.allocation_success_rate, 1.0, 1e-12); /* documented: no attempts => 1.0 */

    uint64_t id = A(m, 100);
    CHECK_EQ(id, 1);
    s = stats(m);
    CHECK_EQ(s.allocated_capacity_bytes, 112);   /* 100 rounded up to 16 */
    CHECK_EQ(s.requested_bytes, 100);
    CHECK_EQ(s.internal_fragmentation_bytes, 12);
    CHECK_EQ(s.active_allocations, 1);
    CHECK_EQ(s.block_count, 2);
    CHECK_EQ(s.metadata_bytes, 96);
    CHECK_EQ(s.free_bytes, 4096 - 96 - 112);
    CHECK_EQ(s.metadata_bytes + s.allocated_capacity_bytes + s.free_bytes, 4096); /* identity I7 */

    memora_block_t b[2];
    uint64_t n = 0;
    CHECK_ST(memora_get_snapshot(m, b, 2, &n), MEMORA_OK);
    CHECK_EQ(n, 2);
    CHECK_EQ(b[0].header_offset, 0);
    CHECK_EQ(b[0].payload_offset, 48);
    CHECK_EQ(b[0].payload_capacity, 112);
    CHECK_EQ(b[0].status, MEMORA_BLOCK_ALLOCATED);
    CHECK_EQ(b[0].alloc_id, 1);
    CHECK_EQ(b[1].header_offset, 160);
    CHECK_EQ(b[1].status, MEMORA_BLOCK_FREE);
    CHECK_EQ(b[1].payload_capacity, 3888);
    VALID(m);
    memora_destroy(m);
}

static void test_alignment_and_rounding(void) {
    memora_t *m = mk(1 << 18, MEMORA_FIRST_FIT);
    for (uint64_t sz = 1; sz <= 300; sz++) {
        uint64_t id = A(m, sz);
        memora_block_t b = blk(m, id);
        CHECK_EQ(b.payload_offset % 16, 0);
        CHECK(b.payload_capacity >= sz);
        CHECK(sz < 16 ? b.payload_capacity == 16 : b.payload_capacity - sz < 16);
        CHECK_EQ(b.requested, sz);
        CHECK_EQ(b.internal_fragmentation, b.payload_capacity - sz);
    }
    VALID(m);
    memora_destroy(m);
}

static void test_zero_size_and_overflow(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    uint64_t id = 77;
    CHECK_ST(memora_malloc(m, 0, &id), MEMORA_ERR_ZERO_SIZE);
    CHECK_EQ(id, 0);
    CHECK_ST(memora_calloc(m, 0, 8, &id), MEMORA_ERR_ZERO_SIZE);
    CHECK_ST(memora_calloc(m, 8, 0, &id), MEMORA_ERR_ZERO_SIZE);
    uint64_t good = A(m, 32);
    CHECK_ST(memora_realloc(m, good, 0), MEMORA_ERR_ZERO_SIZE); /* realloc(…,0) must NOT free */
    CHECK_EQ(blk(m, good).requested, 32);

    CHECK_ST(memora_malloc(m, UINT64_MAX, &id), MEMORA_ERR_OVERFLOW);
    CHECK_ST(memora_malloc(m, UINT64_MAX - 14, &id), MEMORA_ERR_OVERFLOW); /* rounding would wrap */
    CHECK_ST(memora_malloc(m, UINT64_MAX - 15, &id), MEMORA_ERR_OOM_CAPACITY); /* representable, too big */
    CHECK_ST(memora_calloc(m, 1ull << 32, 1ull << 32, &id), MEMORA_ERR_OVERFLOW); /* n*size wraps to 0 */
    CHECK_ST(memora_calloc(m, UINT64_MAX, 2, &id), MEMORA_ERR_OVERFLOW);
    CHECK_ST(memora_realloc(m, good, UINT64_MAX), MEMORA_ERR_OVERFLOW);
    CHECK_EQ(blk(m, good).requested, 32);

    memora_stats_t s = stats(m);
    CHECK_EQ(s.rejected_requests, 9); /* 4 zero-size + 5 overflow */
    CHECK_EQ(s.alloc_attempts, 2); /* the 32-byte malloc + the representable-but-huge one */
    VALID(m);
    memora_destroy(m);
}

static void test_full_heap_and_exact_fit(void) {
    memora_t *m = mk(256, MEMORA_FIRST_FIT);
    uint64_t id = A(m, 208); /* whole payload: no split possible */
    memora_stats_t s = stats(m);
    CHECK_EQ(s.block_count, 1);
    CHECK_EQ(s.free_bytes, 0);
    CHECK_EQ(s.free_block_count, 0);
    CHECK_EQ(s.largest_free_block, 0);
    CHECK_EQ(s.smallest_free_block, 0);
    CHECK_NEAR(s.external_fragmentation, 0.0, 1e-12); /* documented: no free memory => 0 */
    uint64_t id2 = 99;
    CHECK_ST(memora_malloc(m, 1, &id2), MEMORA_ERR_OOM_CAPACITY);
    CHECK_EQ(id2, 0);
    s = stats(m);
    CHECK_EQ(s.alloc_failures, 1);
    CHECK_EQ(s.alloc_fail_capacity, 1);
    CHECK_NEAR(s.allocation_success_rate, 0.5, 1e-12);
    CHECK_ST(memora_free(m, id), MEMORA_OK);
    CHECK_EQ(stats(m).block_count, 1);
    CHECK_EQ(stats(m).free_bytes, 208);
    VALID(m);
    memora_destroy(m);

    m = mk(64, MEMORA_BEST_FIT); /* minimum legal heap: one 16-byte payload */
    CHECK_EQ(blk(m, A(m, 16)).payload_capacity, 16);
    CHECK_ST(memora_malloc(m, 1, &id), MEMORA_ERR_OOM_CAPACITY);
    VALID(m);
    memora_destroy(m);

    m = mk(4096, MEMORA_FIRST_FIT);
    CHECK_ST(memora_malloc(m, 4049, &id), MEMORA_ERR_OOM_CAPACITY); /* 4064 needed, 4048 free */
    CHECK_EQ(blk(m, A(m, 4048)).payload_capacity, 4048);
    memora_destroy(m);
}

static void test_split_threshold(void) {
    memora_t *m = mk(256, MEMORA_FIRST_FIT); /* single free payload of 208 */
    A(m, 144); /* remainder 64 == header(48)+min payload(16): must split */
    memora_stats_t s = stats(m);
    CHECK_EQ(s.block_count, 2);
    CHECK_EQ(s.free_bytes, 16);
    CHECK_EQ(s.splits, 1);
    memora_destroy(m);

    m = mk(256, MEMORA_FIRST_FIT);
    uint64_t id = A(m, 160); /* remainder 48 < 64: must NOT split; slack becomes internal fragmentation */
    s = stats(m);
    CHECK_EQ(s.block_count, 1);
    CHECK_EQ(s.splits, 0);
    CHECK_EQ(blk(m, id).payload_capacity, 208);
    CHECK_EQ(s.internal_fragmentation_bytes, 48);
    CHECK_NEAR(s.internal_fragmentation_ratio, 48.0 / 208.0, 1e-12);
    VALID(m);
    memora_destroy(m);
}

static void test_coalescing_all_orders(void) {
    static const int perms[6][3] = {{0, 1, 2}, {0, 2, 1}, {1, 0, 2}, {1, 2, 0}, {2, 0, 1}, {2, 1, 0}};
    for (int p = 0; p < 6; p++) {
        memora_t *m = mk(4096, MEMORA_FIRST_FIT);
        uint64_t id[3] = {A(m, 100), A(m, 100), A(m, 100)};
        for (int k = 0; k < 3; k++) {
            CHECK_ST(memora_free(m, id[perms[p][k]]), MEMORA_OK);
            VALID(m);
        }
        memora_stats_t s = stats(m);
        CHECK_EQ(s.block_count, 1);          /* everything merged back */
        CHECK_EQ(s.free_block_count, 1);
        CHECK_EQ(s.free_bytes, 4096 - HDR);
        CHECK_EQ(s.largest_free_block, 4096 - HDR);
        CHECK(s.coalesces >= 3);
        memora_destroy(m);
    }
    /* targeted: freeing the middle then the last merges with both neighbours (prev + tail) */
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    uint64_t a = A(m, 100), b = A(m, 100), c = A(m, 100);
    (void)a;
    memora_free(m, b);
    CHECK_EQ(stats(m).free_block_count, 2); /* hole + tail */
    memora_free(m, c);
    memora_stats_t s = stats(m);
    CHECK_EQ(s.free_block_count, 1);        /* b + c + tail merged */
    CHECK_EQ(s.block_count, 2);
    VALID(m);
    memora_destroy(m);
}

static void test_double_free_and_invalid_ids(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    uint64_t a = A(m, 64), b = A(m, 64);
    CHECK_ST(memora_free(m, a), MEMORA_OK);
    CHECK_ST(memora_free(m, a), MEMORA_ERR_DOUBLE_FREE);
    CHECK_ST(memora_free(m, 0), MEMORA_ERR_INVALID_ID);
    CHECK_ST(memora_free(m, 999), MEMORA_ERR_INVALID_ID);
    CHECK_ST(memora_free(m, UINT64_MAX), MEMORA_ERR_INVALID_ID);
    CHECK_EQ(stats(m).free_errors, 4);
    CHECK_EQ(stats(m).active_allocations, 1);
    VALID(m);
    char buf[8];
    CHECK_ST(memora_read(m, a, 0, buf, 1), MEMORA_ERR_USE_AFTER_FREE);
    CHECK_ST(memora_write(m, a, 0, buf, 1), MEMORA_ERR_USE_AFTER_FREE);
    CHECK_ST(memora_realloc(m, a, 100), MEMORA_ERR_USE_AFTER_FREE);
    CHECK_ST(memora_realloc(m, 12345, 100), MEMORA_ERR_INVALID_ID);
    CHECK_ST(memora_read(m, 0, 0, buf, 1), MEMORA_ERR_INVALID_ID);
    memora_block_t blkinfo;
    CHECK_ST(memora_get_block(m, a, &blkinfo), MEMORA_ERR_USE_AFTER_FREE);
    CHECK_ST(memora_get_block(m, b, &blkinfo), MEMORA_OK);
    /* ids are never reused even when the same memory is handed out again */
    uint64_t c = A(m, 64);
    CHECK(c != a && c != b);
    CHECK_ST(memora_free(m, a), MEMORA_ERR_DOUBLE_FREE);
    VALID(m);
    memora_destroy(m);
}

static void test_bounds_checking(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    uint64_t id = A(m, 20); /* capacity 32, requested 20: slack must not be writable */
    uint8_t buf[64] = {0};
    CHECK_ST(memora_write(m, id, 0, buf, 20), MEMORA_OK);
    CHECK_ST(memora_write(m, id, 0, buf, 21), MEMORA_ERR_BOUNDS);
    CHECK_ST(memora_write(m, id, 19, buf, 2), MEMORA_ERR_BOUNDS);
    CHECK_ST(memora_write(m, id, 20, buf, 0), MEMORA_OK);          /* empty write at the end is fine */
    CHECK_ST(memora_write(m, id, 21, buf, 0), MEMORA_ERR_BOUNDS);
    CHECK_ST(memora_write(m, id, UINT64_MAX - 1, buf, 10), MEMORA_ERR_BOUNDS); /* offset+len would wrap */
    CHECK_ST(memora_read(m, id, 5, buf, UINT64_MAX), MEMORA_ERR_BOUNDS);
    CHECK_ST(memora_write(m, id, 0, NULL, 4), MEMORA_ERR_INVALID_ARG);
    VALID(m);
    memora_destroy(m);
}

static void test_calloc_zeroes_recycled_memory(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    uint64_t id = A(m, 200);
    uint8_t dirty[200];
    memset(dirty, 0xFF, sizeof dirty);
    CHECK_ST(memora_write(m, id, 0, dirty, 200), MEMORA_OK);
    uint64_t off = blk(m, id).payload_offset;
    memora_free(m, id);
    uint64_t z = 0;
    CHECK_ST(memora_calloc(m, 10, 20, &z), MEMORA_OK);
    CHECK_EQ(blk(m, z).payload_offset, off); /* really the recycled memory */
    uint8_t got[200];
    memset(got, 0xAA, sizeof got);
    CHECK_ST(memora_read(m, z, 0, got, 200), MEMORA_OK);
    int all_zero = 1;
    for (int i = 0; i < 200; i++) all_zero &= got[i] == 0;
    CHECK(all_zero);
    CHECK_EQ(blk(m, z).requested, 200);
    VALID(m);
    memora_destroy(m);
}

static void test_realloc_in_place_grow_and_shrink(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    uint64_t id = A(m, 40); /* capacity 48 */
    write_pattern(m, id, 40, 3);
    uint64_t off = blk(m, id).payload_offset;
    CHECK_ST(memora_realloc(m, id, 100), MEMORA_OK); /* next block is free: absorb */
    CHECK_EQ(blk(m, id).payload_offset, off);
    CHECK_EQ(blk(m, id).payload_capacity, 112);
    CHECK_EQ(blk(m, id).requested, 100);
    CHECK(pattern_ok(m, id, 40, 3));
    CHECK_EQ(stats(m).realloc_in_place, 1);
    CHECK_EQ(stats(m).realloc_moved, 0);
    VALID(m);

    CHECK_ST(memora_realloc(m, id, 20), MEMORA_OK); /* shrink: tail returns to the free list */
    CHECK_EQ(blk(m, id).payload_capacity, 32);
    CHECK_EQ(blk(m, id).requested, 20);
    CHECK(pattern_ok(m, id, 20, 3));
    memora_stats_t s = stats(m);
    CHECK_EQ(s.block_count, 2); /* tail merged with the big free block */
    CHECK_EQ(s.metadata_bytes + s.allocated_capacity_bytes + s.free_bytes, 4096);
    CHECK_EQ(s.requested_bytes, 20);
    VALID(m);

    CHECK_ST(memora_realloc(m, id, 25), MEMORA_OK); /* same 32-byte class: requested changes only */
    CHECK_EQ(blk(m, id).payload_capacity, 32);
    CHECK_EQ(stats(m).requested_bytes, 25);
    VALID(m);
    memora_destroy(m);
}

static void test_realloc_moves_and_keeps_id(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    uint64_t a = A(m, 100), b = A(m, 100);
    write_pattern(m, a, 100, 9);
    write_pattern(m, b, 100, 5);
    uint64_t old_off = blk(m, a).payload_offset;
    CHECK_ST(memora_realloc(m, a, 300), MEMORA_OK); /* neighbour b blocks growth: must move */
    memora_block_t nb = blk(m, a);
    CHECK(nb.payload_offset != old_off);
    CHECK_EQ(nb.requested, 300);
    CHECK_EQ(nb.alloc_id, a);                       /* same id */
    CHECK_EQ(nb.created_op, 1);                     /* original creation op is kept */
    CHECK(pattern_ok(m, a, 100, 9));                /* data copied */
    CHECK(pattern_ok(m, b, 100, 5));                /* neighbour untouched */
    CHECK_EQ(stats(m).realloc_moved, 1);
    CHECK_EQ(stats(m).active_allocations, 2);
    VALID(m);
    CHECK_ST(memora_free(m, a), MEMORA_OK);
    CHECK_ST(memora_free(m, b), MEMORA_OK);
    CHECK_EQ(stats(m).block_count, 1);
    VALID(m);
    memora_destroy(m);
}

static void test_failed_realloc_preserves_original(void) {
    /* capacity failure: heap completely full */
    memora_t *m = mk(512, MEMORA_FIRST_FIT);
    uint64_t a = A(m, 200), b = A(m, 200);
    write_pattern(m, a, 200, 1);
    memora_stats_t before = stats(m);
    CHECK_ST(memora_realloc(m, a, 300), MEMORA_ERR_OOM_CAPACITY);
    CHECK(pattern_ok(m, a, 200, 1));
    CHECK_EQ(blk(m, a).requested, 200);
    memora_stats_t after = stats(m);
    CHECK_EQ(after.requested_bytes, before.requested_bytes);
    CHECK_EQ(after.allocated_capacity_bytes, before.allocated_capacity_bytes);
    CHECK_EQ(after.realloc_failures, 1);
    CHECK_EQ(after.active_allocations, 2);
    VALID(m);
    (void)b;
    memora_destroy(m);

    /* fragmentation failure: enough total free memory, but in pieces */
    m = mk(1024, MEMORA_FIRST_FIT);
    uint64_t id[7];
    for (int i = 1; i <= 6; i++) id[i] = A(m, 100);
    CHECK_ST(memora_free(m, id[2]), MEMORA_OK);
    CHECK_ST(memora_free(m, id[4]), MEMORA_OK);
    write_pattern(m, id[5], 100, 7);
    CHECK_ST(memora_realloc(m, id[5], 200), MEMORA_ERR_OOM_FRAGMENTED); /* free 240 >= 208, largest 112 */
    CHECK(pattern_ok(m, id[5], 100, 7));
    CHECK_ST(memora_realloc(m, id[5], 300), MEMORA_ERR_OOM_CAPACITY);   /* 304 > 240 free */
    VALID(m);
    memora_destroy(m);
}

static void test_failure_classification_and_external_fragmentation(void) {
    memora_t *m = mk(1024, MEMORA_FIRST_FIT);
    uint64_t id[7];
    for (int i = 1; i <= 6; i++) id[i] = A(m, 100); /* 6 x (48+112) = 960, tail payload 16 */
    CHECK_ST(memora_free(m, id[1]), MEMORA_OK);
    CHECK_ST(memora_free(m, id[3]), MEMORA_OK);
    CHECK_ST(memora_free(m, id[5]), MEMORA_OK);
    memora_stats_t s = stats(m);
    CHECK_EQ(s.free_block_count, 4);
    CHECK_EQ(s.free_bytes, 3 * 112 + 16);
    CHECK_EQ(s.largest_free_block, 112);
    CHECK_EQ(s.smallest_free_block, 16);
    CHECK_NEAR(s.external_fragmentation, 1.0 - 112.0 / 352.0, 1e-12);
    uint64_t x;
    CHECK_ST(memora_malloc(m, 200, &x), MEMORA_ERR_OOM_FRAGMENTED); /* 352 free in total, 112 largest */
    CHECK_ST(memora_malloc(m, 400, &x), MEMORA_ERR_OOM_CAPACITY);   /* more than all free memory */
    s = stats(m);
    CHECK_EQ(s.alloc_fail_fragmented, 1);
    CHECK_EQ(s.alloc_fail_capacity, 1);
    CHECK_EQ(s.alloc_failures, 2);
    CHECK_EQ(s.alloc_attempts, 8);
    CHECK_NEAR(s.allocation_success_rate, 6.0 / 8.0, 1e-12);
    VALID(m);
    memora_destroy(m);
}

/* Layout: A(208) s(16) B(112) s(16) C(400) s(16) filler(96); then free A,B,C => holes 208/112/400. */
typedef struct { memora_t *m; uint64_t off_a, off_b, off_c; } holes_t;
static holes_t make_holes(uint32_t strat) {
    holes_t h;
    h.m = mk(1200, strat);
    uint64_t a = A(h.m, 200), s1 = A(h.m, 16), b = A(h.m, 100), s2 = A(h.m, 16), c = A(h.m, 400), s3 = A(h.m, 16);
    uint64_t f = A(h.m, 96);
    CHECK_EQ(stats(h.m).free_bytes, 0);
    (void)s1; (void)s2; (void)s3; (void)f;
    h.off_a = blk(h.m, a).payload_offset;
    h.off_b = blk(h.m, b).payload_offset;
    h.off_c = blk(h.m, c).payload_offset;
    memora_free(h.m, a);
    memora_free(h.m, b);
    memora_free(h.m, c);
    CHECK_EQ(stats(h.m).free_block_count, 3);
    CHECK_EQ(stats(h.m).free_bytes, 208 + 112 + 400);
    return h;
}

static void test_strategy_placement(void) {
    struct { uint32_t strat; int which; uint64_t searched; } cases[] = {
        {MEMORA_FIRST_FIT, 'a', 1}, /* lowest address that fits */
        {MEMORA_BEST_FIT, 'b', 2},  /* exact fit (112) found at the 2nd block, search stops */
        {MEMORA_WORST_FIT, 'c', 3}, /* largest hole (400), must inspect all three */
        {MEMORA_NEXT_FIT, 'a', 1},  /* rover starts at the head on a fresh heap */
    };
    for (unsigned i = 0; i < sizeof cases / sizeof *cases; i++) {
        holes_t h = make_holes(cases[i].strat);
        uint64_t id = A(h.m, 100); /* needs 112 */
        uint64_t want = cases[i].which == 'a' ? h.off_a : cases[i].which == 'b' ? h.off_b : h.off_c;
        CHECK_EQ(blk(h.m, id).payload_offset, want);
        memora_stats_t s = stats(h.m);
        CHECK_EQ(s.search_events, 8); /* 7 setup allocs + this one */
        VALID(h.m);
        memora_destroy(h.m);
    }
    /* blocks-searched is observable: compare on a delta */
    for (unsigned i = 0; i < 3; i++) {
        holes_t h = make_holes(cases[i].strat);
        memora_stats_t s0 = stats(h.m);
        A(h.m, 100);
        memora_stats_t s1 = stats(h.m);
        CHECK_EQ(s1.blocks_searched_total - s0.blocks_searched_total, cases[i].searched);
        memora_destroy(h.m);
    }
}

static void test_next_fit_rover_behaviour(void) {
    holes_t h = make_holes(MEMORA_NEXT_FIT);
    uint64_t x = A(h.m, 16);                     /* starts at head: carves from hole A */
    CHECK_EQ(blk(h.m, x).payload_offset, h.off_a);
    uint64_t y = A(h.m, 16);                     /* rover = remainder of A, i.e. right after x */
    CHECK_EQ(blk(h.m, y).payload_offset, h.off_a + 16 + 48);
    memora_free(h.m, y);                         /* merges with the remainder, rover must follow to a valid node */
    VALID(h.m);
    memora_free(h.m, x);
    VALID(h.m);
    memora_destroy(h.m);

    /* Next Fit continues AFTER the last allocation, First Fit goes back to the lowest hole. */
    holes_t hn = make_holes(MEMORA_NEXT_FIT), hf = make_holes(MEMORA_FIRST_FIT);
    uint64_t xn = A(hn.m, 16), xf = A(hf.m, 16);
    memora_free(hn.m, xn); /* hole A is whole again; Next Fit's rover was displaced past it */
    memora_free(hf.m, xf);
    uint64_t yn = A(hn.m, 16), yf = A(hf.m, 16);
    CHECK_EQ(blk(hf.m, yf).payload_offset, hf.off_a); /* First Fit: lowest address */
    CHECK_EQ(blk(hn.m, yn).payload_offset, hn.off_b); /* Next Fit: resumed at the next hole */
    VALID(hn.m);
    VALID(hf.m);
    memora_destroy(hn.m);
    memora_destroy(hf.m);
}

static void test_strategy_switch_on_live_heap(void) {
    holes_t h = make_holes(MEMORA_FIRST_FIT);
    CHECK_ST(memora_set_strategy(h.m, MEMORA_WORST_FIT), MEMORA_OK);
    CHECK_EQ(blk(h.m, A(h.m, 100)).payload_offset, h.off_c);
    VALID(h.m);
    memora_destroy(h.m);
}

static void test_metrics_and_peaks(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    uint64_t a = A(m, 100), b = A(m, 50);
    memora_stats_t s = stats(m);
    CHECK_EQ(s.requested_bytes, 150);
    CHECK_EQ(s.allocated_capacity_bytes, 112 + 64);
    CHECK_EQ(s.internal_fragmentation_bytes, 26);
    CHECK_NEAR(s.internal_fragmentation_ratio, 26.0 / 176.0, 1e-12);
    CHECK_NEAR(s.memory_utilization, 150.0 / 4096.0, 1e-12);
    CHECK_NEAR(s.avg_allocation_size, 75.0, 1e-12);
    CHECK_NEAR(s.avg_live_allocation_size, 75.0, 1e-12);
    memora_free(m, a);
    memora_free(m, b);
    s = stats(m);
    CHECK_EQ(s.requested_bytes, 0);
    CHECK_EQ(s.peak_requested_bytes, 150);
    CHECK_EQ(s.peak_allocated_capacity_bytes, 176);
    CHECK_EQ(s.peak_active_allocations, 2);
    CHECK_EQ(s.free_successes, 2);
    CHECK_NEAR(s.avg_live_allocation_size, 0.0, 1e-12);
    CHECK_EQ(s.op_seq, 4);
    memora_destroy(m);
}

static void test_get_block_and_creation_op(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    uint64_t a = A(m, 10), b = A(m, 20);
    uint64_t bad;
    memora_malloc(m, 0, &bad); /* failed ops consume an op number */
    uint64_t c = A(m, 30);
    CHECK_EQ(blk(m, a).created_op, 1);
    CHECK_EQ(blk(m, b).created_op, 2);
    CHECK_EQ(blk(m, c).created_op, 4);
    CHECK_EQ(blk(m, c).status, MEMORA_BLOCK_ALLOCATED);
    memora_destroy(m);
}

static void test_snapshot_api(void) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    A(m, 100); A(m, 100); A(m, 100);
    uint64_t n = 0;
    CHECK_ST(memora_get_snapshot(m, NULL, 0, &n), MEMORA_ERR_BUFFER_TOO_SMALL);
    CHECK_EQ(n, 4);
    memora_block_t small[2];
    CHECK_ST(memora_get_snapshot(m, small, 2, &n), MEMORA_ERR_BUFFER_TOO_SMALL);
    memora_block_t b[4];
    CHECK_ST(memora_get_snapshot(m, b, 4, &n), MEMORA_OK);
    uint64_t total = 0;
    for (int i = 0; i < 4; i++) {
        total += 48 + b[i].payload_capacity;
        if (i) CHECK_EQ(b[i].header_offset, b[i - 1].payload_offset + b[i - 1].payload_capacity); /* contiguous */
    }
    CHECK_EQ(total, 4096);
    CHECK_ST(memora_get_snapshot(NULL, b, 4, &n), MEMORA_ERR_INVALID_ARG);
    memora_destroy(m);
}

static void test_reset_and_independent_instances(void) {
    memora_t *m1 = mk(4096, MEMORA_FIRST_FIT), *m2 = mk(2048, MEMORA_BEST_FIT);
    uint64_t a1 = A(m1, 100), a2 = A(m2, 100);
    CHECK_EQ(a1, 1);
    CHECK_EQ(a2, 1); /* ids are per instance */
    CHECK_ST(memora_free(m1, a1), MEMORA_OK);
    CHECK_EQ(stats(m2).active_allocations, 1); /* untouched */
    CHECK_ST(memora_free(m2, a2), MEMORA_OK);
    uint64_t b = A(m1, 64);
    CHECK_ST(memora_reset(m1), MEMORA_OK);
    memora_stats_t s = stats(m1);
    CHECK_EQ(s.block_count, 1);
    CHECK_EQ(s.op_seq, 0);
    CHECK_EQ(s.alloc_attempts, 0);
    CHECK_EQ(s.free_bytes, 4096 - 48);
    CHECK_ST(memora_free(m1, b), MEMORA_ERR_INVALID_ID); /* pre-reset ids are gone */
    CHECK_EQ(A(m1, 8), 1);                               /* numbering restarts */
    VALID(m1);
    VALID(m2);
    memora_destroy(m1);
    memora_destroy(m2);
}

static void test_latency_recording(void) {
    memora_config_t cfg = {1 << 20, MEMORA_FIRST_FIT, 1, 0};
    memora_t *m;
    CHECK_ST(memora_init(&cfg, &m), MEMORA_OK);
    uint64_t ids[2000];
    for (int i = 0; i < 2000; i++) ids[i] = A(m, 64);
    for (int i = 0; i < 2000; i++) CHECK_ST(memora_free(m, ids[i]), MEMORA_OK);
    memora_latency_t la, lf, lr;
    CHECK_ST(memora_get_latency(m, MEMORA_LAT_ALLOC, &la), MEMORA_OK);
    CHECK_ST(memora_get_latency(m, MEMORA_LAT_FREE, &lf), MEMORA_OK);
    CHECK_ST(memora_get_latency(m, MEMORA_LAT_REALLOC, &lr), MEMORA_OK);
    CHECK_ST(memora_get_latency(m, 9, &lr), MEMORA_ERR_INVALID_ARG);
    CHECK_EQ(la.count, 2000);
    CHECK_EQ(lf.count, 2000);
    CHECK_EQ(lr.count, 0);
    CHECK_EQ(la.sampled, 0);
    CHECK(la.min_ns <= la.median_ns && la.median_ns <= la.p95_ns && la.p95_ns <= la.p99_ns && la.p99_ns <= (double)la.max_ns);
    memora_stats_t s = stats(m);
    CHECK_EQ(la.total_ns + lf.total_ns + lr.total_ns, s.total_time_ns);
    CHECK_EQ(s.timed_calls, 4000);
    CHECK(s.ops_per_second > 0.0);
    CHECK(memora_timer_overhead_ns() >= 0.0);
    memora_destroy(m);

    memora_config_t cfg2 = {1 << 20, MEMORA_FIRST_FIT, 1, 10}; /* tiny reservoir */
    CHECK_ST(memora_init(&cfg2, &m), MEMORA_OK);
    for (int i = 0; i < 100; i++) A(m, 16);
    CHECK_ST(memora_get_latency(m, MEMORA_LAT_ALLOC, &la), MEMORA_OK);
    CHECK_EQ(la.count, 100);
    CHECK_EQ(la.samples, 10);
    CHECK_EQ(la.sampled, 1);
    memora_destroy(m);

    m = mk(4096, MEMORA_FIRST_FIT); /* timing disabled */
    A(m, 16);
    CHECK_ST(memora_get_latency(m, MEMORA_LAT_ALLOC, &la), MEMORA_OK);
    CHECK_EQ(la.count, 0);
    CHECK_NEAR(stats(m).ops_per_second, 0.0, 1e-12);
    memora_destroy(m);
}

int main(void) {
    RUN(test_abi_constants);
    RUN(test_init_validation);
    RUN(test_basic_allocation_layout);
    RUN(test_alignment_and_rounding);
    RUN(test_zero_size_and_overflow);
    RUN(test_full_heap_and_exact_fit);
    RUN(test_split_threshold);
    RUN(test_coalescing_all_orders);
    RUN(test_double_free_and_invalid_ids);
    RUN(test_bounds_checking);
    RUN(test_calloc_zeroes_recycled_memory);
    RUN(test_realloc_in_place_grow_and_shrink);
    RUN(test_realloc_moves_and_keeps_id);
    RUN(test_failed_realloc_preserves_original);
    RUN(test_failure_classification_and_external_fragmentation);
    RUN(test_strategy_placement);
    RUN(test_next_fit_rover_behaviour);
    RUN(test_strategy_switch_on_live_heap);
    RUN(test_metrics_and_peaks);
    RUN(test_get_block_and_creation_op);
    RUN(test_snapshot_api);
    RUN(test_reset_and_independent_instances);
    RUN(test_latency_recording);
    return test_summary();
}

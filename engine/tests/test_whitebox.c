/*
 * White-box tests: include the implementation so we can deliberately corrupt
 * internal state and prove that memora_validate_heap() really detects it.
 * (A validator that has never been seen to fail proves nothing.)
 */
#include "../src/memora.c"
#include "test_util.h"

/* Build a heap with three allocations and a free tail: A B C [free] */
static memora_t *fresh(uint64_t *a, uint64_t *b, uint64_t *c) {
    memora_t *m = mk(4096, MEMORA_FIRST_FIT);
    *a = A(m, 100);
    *b = A(m, 100);
    *c = A(m, 100);
    VALID(m);
    return m;
}

static void expect_corrupt(memora_t *m, const char *needle) {
    char msg[256] = "";
    memora_status_t rc = memora_validate_heap(m, msg, sizeof msg);
    CHECK_ST(rc, MEMORA_ERR_CORRUPT);
    if (needle) {
        g_checks++;
        if (!strstr(msg, needle)) { g_failed++; printf("  FAIL: message '%s' lacks '%s'\n", msg, needle); }
    }
}

static void test_detects_wrong_prev_offset(void) {
    uint64_t a, b, c;
    memora_t *m = fresh(&a, &b, &c);
    H(m, m->ids[b].offset)->prev_off += 16;
    expect_corrupt(m, "prev_off");
    memora_destroy(m);
}

static void test_detects_bad_capacity_and_overrun(void) {
    uint64_t a, b, c;
    memora_t *m = fresh(&a, &b, &c);
    H(m, m->ids[b].offset)->capacity += 16; /* blocks no longer tile the arena */
    expect_corrupt(m, NULL);
    memora_destroy(m);

    m = fresh(&a, &b, &c);
    H(m, m->ids[a].offset)->capacity = 1000; /* not a multiple of 16 */
    expect_corrupt(m, NULL);
    memora_destroy(m);
}

static void test_detects_bad_magic(void) {
    uint64_t a, b, c;
    memora_t *m = fresh(&a, &b, &c);
    H(m, m->ids[c].offset)->magic = 0xDEADBEEF;
    expect_corrupt(m, "magic");
    memora_destroy(m);
}

static void test_detects_missed_coalesce(void) {
    uint64_t a, b, c;
    memora_t *m = fresh(&a, &b, &c);
    /* Mark C free by hand without merging it with the free tail next to it. */
    uint64_t off = m->ids[c].offset;
    hdr_t *h = H(m, off);
    unmark_used(m, off);
    m->ids[c].state = ID_FREED;
    m->active--;
    list_insert_sorted(m, off); /* bypasses release_block, so no coalescing */
    expect_corrupt(m, "adjacent free");
    (void)h;
    memora_destroy(m);
}

static void test_detects_counter_drift(void) {
    uint64_t a, b, c;
    memora_t *m = fresh(&a, &b, &c);
    m->requested_bytes += 1;
    expect_corrupt(m, "requested_bytes");
    memora_destroy(m);

    m = fresh(&a, &b, &c);
    m->free_bytes -= 16;
    expect_corrupt(m, NULL);
    memora_destroy(m);
}

static void test_detects_free_list_damage(void) {
    uint64_t a, b, c;
    memora_t *m = fresh(&a, &b, &c);
    L(m, m->free_head)->prev = 16; /* head must have prev == NO_BLOCK */
    expect_corrupt(m, "prev link");
    memora_destroy(m);

    m = fresh(&a, &b, &c);
    m->free_head = NO_BLOCK; /* free blocks exist but the list is empty */
    expect_corrupt(m, NULL);
    memora_destroy(m);
}

static void test_detects_id_table_damage(void) {
    uint64_t a, b, c;
    memora_t *m = fresh(&a, &b, &c);
    m->ids[b].offset = m->ids[c].offset; /* two ids claiming one block */
    expect_corrupt(m, NULL);
    memora_destroy(m);
}

static void test_corruption_is_reported_by_api_calls(void) {
    uint64_t a, b, c;
    memora_t *m = fresh(&a, &b, &c);
    H(m, m->ids[b].offset)->magic = 0; /* header tripwire on the block being freed */
    CHECK_ST(memora_free(m, b), MEMORA_ERR_CORRUPT);
    CHECK_ST(memora_realloc(m, b, 200), MEMORA_ERR_CORRUPT);
    memora_destroy(m);
}

int main(void) {
    RUN(test_detects_wrong_prev_offset);
    RUN(test_detects_bad_capacity_and_overrun);
    RUN(test_detects_bad_magic);
    RUN(test_detects_missed_coalesce);
    RUN(test_detects_counter_drift);
    RUN(test_detects_free_list_damage);
    RUN(test_detects_id_table_damage);
    RUN(test_corruption_is_reported_by_api_calls);
    return test_summary();
}

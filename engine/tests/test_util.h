/* Minimal dependency-free test harness (no framework needed to build the engine). */
#ifndef TEST_UTIL_H
#define TEST_UTIL_H

#include "memora.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int g_checks = 0, g_failed = 0, g_tests = 0, g_tests_failed = 0;

#define CHECK(cond)                                                              \
    do {                                                                         \
        g_checks++;                                                              \
        if (!(cond)) {                                                           \
            g_failed++;                                                          \
            printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);             \
        }                                                                        \
    } while (0)

#define CHECK_EQ(a, b)                                                           \
    do {                                                                         \
        unsigned long long _a = (unsigned long long)(a), _b = (unsigned long long)(b); \
        g_checks++;                                                              \
        if (_a != _b) {                                                          \
            g_failed++;                                                          \
            printf("  FAIL %s:%d: %s == %s  (got %llu, expected %llu)\n", __FILE__, __LINE__, #a, #b, _a, _b); \
        }                                                                        \
    } while (0)

#define CHECK_ST(call, expected)                                                 \
    do {                                                                         \
        int _s = (int)(call), _e = (int)(expected);                              \
        g_checks++;                                                              \
        if (_s != _e) {                                                          \
            g_failed++;                                                          \
            printf("  FAIL %s:%d: %s -> '%s', expected '%s'\n", __FILE__, __LINE__, #call, \
                   memora_status_string(_s), memora_status_string(_e));          \
        }                                                                        \
    } while (0)

#define CHECK_NEAR(a, b, eps)                                                    \
    do {                                                                         \
        double _a = (a), _b = (b);                                               \
        g_checks++;                                                              \
        if (fabs(_a - _b) > (eps)) {                                             \
            g_failed++;                                                          \
            printf("  FAIL %s:%d: %s ~= %s (got %.9f, expected %.9f)\n", __FILE__, __LINE__, #a, #b, _a, _b); \
        }                                                                        \
    } while (0)

#define RUN(fn)                                                                  \
    do {                                                                         \
        int _before = g_failed;                                                  \
        g_tests++;                                                               \
        fn();                                                                    \
        if (g_failed != _before) { g_tests_failed++; printf("[FAIL] %s\n", #fn); } \
        else printf("[ ok ] %s\n", #fn);                                         \
    } while (0)

static inline int test_summary(void) {
    printf("\n%d tests, %d failed; %d checks, %d failed\n", g_tests, g_tests_failed, g_checks, g_failed);
    return g_failed ? 1 : 0;
}

/* ---- helpers ---- */
static inline memora_t *mk(uint64_t cap, uint32_t strat) {
    memora_config_t cfg = {cap, strat, 0, 0};
    memora_t *m = NULL;
    memora_status_t rc = memora_init(&cfg, &m);
    if (rc != MEMORA_OK) { printf("  FATAL init failed: %s\n", memora_status_string(rc)); exit(2); }
    return m;
}

static inline void check_valid(memora_t *m, int line) {
    char msg[256];
    memora_status_t rc = memora_validate_heap(m, msg, sizeof msg);
    g_checks++;
    if (rc != MEMORA_OK) { g_failed++; printf("  FAIL line %d: heap invalid: %s\n", line, msg); }
}
#define VALID(m) check_valid((m), __LINE__)

/* malloc that must succeed */
static inline uint64_t A(memora_t *m, uint64_t size) {
    uint64_t id = 0;
    CHECK_ST(memora_malloc(m, size, &id), MEMORA_OK);
    return id;
}

static inline memora_block_t blk(memora_t *m, uint64_t id) {
    memora_block_t b;
    memset(&b, 0, sizeof b);
    CHECK_ST(memora_get_block(m, id, &b), MEMORA_OK);
    return b;
}

static inline memora_stats_t stats(memora_t *m) {
    memora_stats_t s;
    memset(&s, 0, sizeof s);
    CHECK_ST(memora_get_stats(m, &s), MEMORA_OK);
    return s;
}

/* splitmix64: tiny, well-distributed, deterministic PRNG for tests. */
static inline uint64_t rng_next(uint64_t *s) {
    uint64_t z = (*s += 0x9E3779B97F4A7C15ull);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
    return z ^ (z >> 31);
}

#endif

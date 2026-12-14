/*
 * bench_strategies — engine-only benchmark (no Python, no HTTP, no database).
 *
 * One *logical* operation sequence is generated from a seed and replayed against
 * every strategy. Operations refer to "slots", not ids, because ids differ between
 * runs. Fairness rule for failures: if an allocation FAILS, that slot simply stays
 * empty and later free/realloc operations on it are skipped (counted as `skipped`).
 * Every strategy therefore sees the same requests, but a strategy that fails more
 * also executes fewer follow-up operations — reported explicitly.
 *
 * Usage: bench_strategies [ops=200000] [capacity=1048576] [seed=1] [reps=5]
 * Numbers are specific to the machine and build that produced them.
 */
#define _POSIX_C_SOURCE 200809L
#include "memora.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { OP_ALLOC, OP_FREE, OP_REALLOC };
typedef struct { uint8_t kind; uint32_t slot; uint32_t size; } lop_t;

static uint64_t splitmix(uint64_t *s) {
    uint64_t z = (*s += 0x9E3779B97F4A7C15ull);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
    return z ^ (z >> 31);
}

#define SLOTS 2048

static lop_t *generate(uint64_t n, uint64_t seed) {
    lop_t *ops = malloc(n * sizeof *ops);
    uint8_t live[SLOTS] = {0};
    uint64_t rng = seed;
    for (uint64_t i = 0; i < n; i++) {
        uint32_t slot = (uint32_t)(splitmix(&rng) % SLOTS);
        uint64_t r = splitmix(&rng) % 100;
        uint32_t size = r < 80 ? 16 + (uint32_t)(splitmix(&rng) % 240)
                      : r < 97 ? 256 + (uint32_t)(splitmix(&rng) % 1792)
                               : 2048 + (uint32_t)(splitmix(&rng) % 6144);
        if (!live[slot]) { ops[i] = (lop_t){OP_ALLOC, slot, size}; live[slot] = 1; }
        else if (splitmix(&rng) % 10 < 7) { ops[i] = (lop_t){OP_FREE, slot, 0}; live[slot] = 0; }
        else ops[i] = (lop_t){OP_REALLOC, slot, size};
    }
    return ops;
}

typedef struct {
    memora_stats_t st;
    memora_latency_t alloc;
    uint64_t skipped;
} result_t;

static result_t replay(uint32_t strat, uint64_t cap, const lop_t *ops, uint64_t n) {
    memora_config_t cfg = {cap, strat, 1, 0};
    memora_t *m;
    if (memora_init(&cfg, &m) != MEMORA_OK) { fprintf(stderr, "init failed\n"); exit(1); }
    static uint64_t ids[SLOTS];
    memset(ids, 0, sizeof ids);
    result_t r;
    memset(&r, 0, sizeof r);
    for (uint64_t i = 0; i < n; i++) {
        uint64_t *id = &ids[ops[i].slot];
        switch (ops[i].kind) {
        case OP_ALLOC: memora_malloc(m, ops[i].size, id); break; /* id stays 0 on failure */
        case OP_FREE:
            if (*id) { memora_free(m, *id); *id = 0; } else r.skipped++;
            break;
        case OP_REALLOC:
            if (*id) memora_realloc(m, *id, ops[i].size); /* failure keeps the old block */
            else r.skipped++;
            break;
        }
    }
    memora_get_stats(m, &r.st);
    memora_get_latency(m, MEMORA_LAT_ALLOC, &r.alloc);
    char msg[128];
    if (memora_validate_heap(m, msg, sizeof msg) != MEMORA_OK) { fprintf(stderr, "heap corrupt: %s\n", msg); exit(1); }
    memora_destroy(m);
    return r;
}

static int cmp_d(const void *a, const void *b) {
    double x = *(const double *)a, y = *(const double *)b;
    return (x > y) - (x < y);
}

int main(int argc, char **argv) {
    uint64_t n = argc > 1 ? strtoull(argv[1], NULL, 10) : 200000;
    uint64_t cap = argc > 2 ? strtoull(argv[2], NULL, 10) : 1048576;
    uint64_t seed = argc > 3 ? strtoull(argv[3], NULL, 10) : 1;
    int reps = argc > 4 ? atoi(argv[4]) : 5;
    if (reps < 1 || reps > 64) reps = 5;
    lop_t *ops = generate(n, seed);

    printf("ops=%llu capacity=%llu seed=%llu reps=%d (1 warm-up run discarded) timer_overhead=%.1f ns\n\n",
           (unsigned long long)n, (unsigned long long)cap, (unsigned long long)seed, reps, memora_timer_overhead_ns());
    printf("%-10s %9s %9s %10s %10s %10s %10s %12s\n", "strategy", "failed", "skipped", "ext_frag", "avg_search",
           "alloc_p50", "alloc_p95", "ops/s(med)");
    for (uint32_t s = 0; s < MEMORA_STRATEGY_COUNT; s++) {
        replay(s, cap, ops, n); /* warm-up: page in the arena, warm caches/branch predictors */
        double ops_s[64], p50[64], p95[64];
        result_t last;
        for (int r = 0; r < reps; r++) {
            last = replay(s, cap, ops, n);
            ops_s[r] = last.st.ops_per_second;
            p50[r] = last.alloc.median_ns;
            p95[r] = last.alloc.p95_ns;
        }
        qsort(ops_s, (size_t)reps, sizeof(double), cmp_d);
        qsort(p50, (size_t)reps, sizeof(double), cmp_d);
        qsort(p95, (size_t)reps, sizeof(double), cmp_d);
        printf("%-10s %9llu %9llu %10.4f %10.2f %8.0fns %8.0fns %12.0f\n", memora_strategy_name(s),
               (unsigned long long)last.st.alloc_failures, (unsigned long long)last.skipped,
               last.st.external_fragmentation, last.st.avg_blocks_searched, p50[reps / 2], p95[reps / 2],
               ops_s[reps / 2]);
    }
    free(ops);
    return 0;
}

/*
 * memora_cli — command-line demonstration of the Memora allocator.
 * Reads commands from stdin (one per line) so it is scriptable and testable:
 *
 *   init <capacity> <first|best|worst|next>   create/replace the heap
 *   malloc <size>            calloc <count> <size>
 *   realloc <id> <size>      free <id>
 *   strategy <name>          reset
 *   stats                    map                 validate
 *   quit
 *
 * Output is deterministic (no timing values are printed) so it can be diffed
 * against a golden file in CI.
 */
#define _POSIX_C_SOURCE 200809L
#include "memora.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static memora_t *heap;

static int parse_strategy(const char *s, uint32_t *out) {
    for (uint32_t i = 0; i < MEMORA_STRATEGY_COUNT; i++) {
        const char *full = memora_strategy_name(i); /* e.g. "best_fit" */
        size_t n = strlen(s);
        if (strncmp(s, full, n) == 0 && n > 0) { *out = i; return 1; }
    }
    return 0;
}

static int need_heap(void) {
    if (!heap) puts("error: no heap, use: init <capacity> <strategy>");
    return heap != NULL;
}

static void print_map(void) {
    uint64_t n = 0;
    memora_get_snapshot(heap, NULL, 0, &n);
    memora_block_t *b = malloc(n * sizeof *b);
    if (!b) { puts("error: host out of memory"); return; }
    if (memora_get_snapshot(heap, b, n, &n) != MEMORA_OK) { puts("error: snapshot failed"); free(b); return; }
    memora_stats_t st;
    memora_get_stats(heap, &st);
    const int width = 64;
    char bar[128];
    int pos = 0;
    /* proportional bar: 'M' metadata, '#' allocated payload, '.' free payload */
    for (uint64_t i = 0; i < n; i++) {
        uint64_t total = b[i].payload_capacity + st.header_bytes_per_block;
        int cells = (int)((total * (uint64_t)width + st.capacity_bytes / 2) / st.capacity_bytes);
        if (cells < 1) cells = 1;
        for (int c = 0; c < cells && pos < width + 32; c++)
            bar[pos++] = c == 0 ? 'M' : (b[i].status == MEMORA_BLOCK_ALLOCATED ? '#' : '.');
    }
    bar[pos] = '\0';
    printf("[%s]\n", bar);
    printf("%-4s %-8s %-8s %-9s %-9s %-6s %s\n", "#", "header", "payload", "capacity", "requested", "id", "state");
    for (uint64_t i = 0; i < n; i++) {
        if (b[i].status == MEMORA_BLOCK_ALLOCATED)
            printf("%-4llu %-8llu %-8llu %-9llu %-9llu %-6llu allocated (internal frag %llu)\n",
                   (unsigned long long)i, (unsigned long long)b[i].header_offset,
                   (unsigned long long)b[i].payload_offset, (unsigned long long)b[i].payload_capacity,
                   (unsigned long long)b[i].requested, (unsigned long long)b[i].alloc_id,
                   (unsigned long long)b[i].internal_fragmentation);
        else
            printf("%-4llu %-8llu %-8llu %-9llu %-9s %-6s free\n", (unsigned long long)i,
                   (unsigned long long)b[i].header_offset, (unsigned long long)b[i].payload_offset,
                   (unsigned long long)b[i].payload_capacity, "-", "-");
    }
    free(b);
}

static void print_stats(void) {
    memora_stats_t s;
    memora_get_stats(heap, &s);
    printf("capacity=%llu metadata=%llu allocated_capacity=%llu requested=%llu free=%llu\n",
           (unsigned long long)s.capacity_bytes, (unsigned long long)s.metadata_bytes,
           (unsigned long long)s.allocated_capacity_bytes, (unsigned long long)s.requested_bytes,
           (unsigned long long)s.free_bytes);
    printf("active=%llu blocks=%llu free_blocks=%llu largest_free=%llu smallest_free=%llu\n",
           (unsigned long long)s.active_allocations, (unsigned long long)s.block_count,
           (unsigned long long)s.free_block_count, (unsigned long long)s.largest_free_block,
           (unsigned long long)s.smallest_free_block);
    printf("external_frag=%.4f internal_frag=%.4f utilization=%.4f success_rate=%.4f\n",
           s.external_fragmentation, s.internal_fragmentation_ratio, s.memory_utilization,
           s.allocation_success_rate);
    printf("splits=%llu coalesces=%llu avg_blocks_searched=%.2f peak_requested=%llu\n",
           (unsigned long long)s.splits, (unsigned long long)s.coalesces, s.avg_blocks_searched,
           (unsigned long long)s.peak_requested_bytes);
}

static void report(const char *what, memora_status_t rc, uint64_t id) {
    if (rc == MEMORA_OK) {
        if (id) printf("%s -> id %llu\n", what, (unsigned long long)id);
        else printf("%s -> ok\n", what);
    } else {
        printf("%s -> ERROR %s\n", what, memora_status_string(rc));
    }
}

int main(void) {
    char line[256];
    while (fgets(line, sizeof line, stdin)) {
        char cmd[32] = "", a1[64] = "", a2[64] = "";
        int n = sscanf(line, "%31s %63s %63s", cmd, a1, a2);
        if (n < 1 || cmd[0] == '#') continue;
        char echo[300];
        snprintf(echo, sizeof echo, "> %s%s%s%s%s", cmd, n > 1 ? " " : "", a1, n > 2 ? " " : "", a2);
        puts(echo);
        uint64_t id = 0;
        if (!strcmp(cmd, "quit")) break;
        else if (!strcmp(cmd, "init") && n == 3) {
            uint32_t strat;
            if (!parse_strategy(a2, &strat)) { puts("error: unknown strategy"); continue; }
            memora_config_t cfg = {strtoull(a1, NULL, 10), strat, 0, 0};
            memora_destroy(heap);
            heap = NULL;
            memora_status_t rc = memora_init(&cfg, &heap);
            if (rc == MEMORA_OK) printf("heap ready: %s, %s bytes\n", memora_strategy_name(strat), a1);
            else report("init", rc, 0);
        } else if (!need_heap()) continue;
        else if (!strcmp(cmd, "malloc") && n == 2) report(echo + 2, memora_malloc(heap, strtoull(a1, NULL, 10), &id), id);
        else if (!strcmp(cmd, "calloc") && n == 3) report(echo + 2, memora_calloc(heap, strtoull(a1, NULL, 10), strtoull(a2, NULL, 10), &id), id);
        else if (!strcmp(cmd, "realloc") && n == 3) report(echo + 2, memora_realloc(heap, strtoull(a1, NULL, 10), strtoull(a2, NULL, 10)), 0);
        else if (!strcmp(cmd, "free") && n == 2) report(echo + 2, memora_free(heap, strtoull(a1, NULL, 10)), 0);
        else if (!strcmp(cmd, "strategy") && n == 2) {
            uint32_t s;
            if (parse_strategy(a1, &s)) report(echo + 2, memora_set_strategy(heap, s), 0);
            else puts("error: unknown strategy");
        } else if (!strcmp(cmd, "reset")) report("reset", memora_reset(heap), 0);
        else if (!strcmp(cmd, "stats")) print_stats();
        else if (!strcmp(cmd, "map")) print_map();
        else if (!strcmp(cmd, "validate")) {
            char msg[256];
            memora_status_t rc = memora_validate_heap(heap, msg, sizeof msg);
            printf("validate -> %s%s%s\n", rc == MEMORA_OK ? "heap OK" : "CORRUPT: ", rc == MEMORA_OK ? "" : msg, "");
        } else puts("error: unknown command or wrong arguments");
    }
    memora_destroy(heap);
    return 0;
}

#!/usr/bin/env bash
# Compiles the unchanged C engine (engine/src/memora.c) to WebAssembly for the browser-only build.
#
# Output: frontend/src/engine/memora.mjs — an ES module with the .wasm embedded (SINGLE_FILE), so Vite,
# Vitest (Node) and a Web Worker can all import it without serving a separate binary. The output is committed,
# so building the frontend never needs Emscripten; re-run this script whenever engine/src/memora.c changes.
#
# Uses the official emscripten/emsdk Docker image when `emcc` is not installed locally.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT=frontend/src/engine/memora.mjs

EXPORTS=_memora_init,_memora_reset,_memora_destroy,_memora_set_strategy,_memora_malloc,_memora_calloc,\
_memora_realloc,_memora_free,_memora_get_stats,_memora_get_latency,_memora_get_snapshot,_memora_get_block,\
_memora_validate_heap,_memora_header_size,_memora_timer_overhead_ns,_memora_sizeof_config,_memora_sizeof_stats,\
_memora_sizeof_latency,_memora_sizeof_block,_memora_version,_malloc,_free

FLAGS=(
  -std=c17 -O2 -Wall -Wextra -Wpedantic -Wshadow -Wstrict-prototypes -Werror
  -Iengine/include engine/src/memora.c -o "$OUT"
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createMemoraModule -sSINGLE_FILE=1
  -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH=1
  -sEXPORTED_FUNCTIONS="$EXPORTS" -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString
)

cd "$ROOT"
mkdir -p "$(dirname "$OUT")"
if command -v emcc >/dev/null 2>&1; then
  emcc "${FLAGS[@]}"
else
  docker run --rm -v "$ROOT":/src -w /src -u "$(id -u):$(id -g)" emscripten/emsdk:7.0.5 emcc "${FLAGS[@]}"
fi
echo "wrote $OUT ($(wc -c <"$OUT") bytes)"

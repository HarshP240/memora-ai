# Browser-only build (WebAssembly)

## What and why
The full stack (FastAPI + PostgreSQL + worker processes) is single-user and has no authentication, so it must not be put on the internet as is (`docs/deployment.md`). To let anyone try Memora from a link, the app also builds as a **static website** in which everything runs inside the visitor's browser:

```
React pages ─▶ api (same TypeScript surface) ─▶ src/local (TS port of the services) ─▶ memora.c compiled to WebAssembly
                                                 └─ localStorage (op logs, benchmark runs)   └─ Web Worker for benchmarks
```

There is no server to secure, nothing to pay for, and no user data leaves the browser. The trade-off is that some backend logic now exists twice (Python and TypeScript), which is why parity is enforced by tests.

## How the pieces map
| Backend (Python) | Browser build (TypeScript) |
|---|---|
| `workers/engine_ctypes.py` (ctypes, struct mirror, `check_abi`) | `src/engine/engine.ts` (DataView reads of the same structs, same `sizeof` check) |
| gcc/clang → `libmemora.so` | Emscripten → `src/engine/memora.mjs` (same `memora.c`, `-Werror`, wasm embedded) |
| `SimulationService` + DB op log + worker LRU | `src/local/localApi.ts`: op log in localStorage, verified replay, LRU of live engines |
| `benchmarks/{prng,workloads,runner,summary}.py` | `src/local/{workloads,runner,summary}.ts`; runner in `bench.worker.ts` |
| `diagnostics/*.py`, `OfflineProvider` | `src/local/diagnostics.ts` |
| `learn/examples.py` | `src/local/examples.ts` (generated from the Python file) |

The UI does not know which backend it talks to: `services/api.ts` exports either the HTTP client or `localApi` (chosen at build time by `VITE_MEMORA_MODE=browser`), both with the same type. The server build tree-shakes `src/local` out completely.

## CS concepts worth explaining in an interview
- **Same source, different target.** wasm32 has 32-bit pointers, but the engine never stores pointers in the arena: headers hold 64-bit *offsets* (ADR 2), and `hdr_t` is `_Static_assert`ed to 48 bytes. So the heap layout, every offset and every statistic are identical on x86-64 and in wasm. The tests prove it rather than assume it.
- **64-bit integers across the boundary.** Emscripten maps `uint64_t` to JavaScript `BigInt`. Values are converted to `number` once, at the binding, which is safe because arena sizes and counters stay far below 2^53.
- **Determinism as a test oracle.** SplitMix64 needs exact 64-bit wrap-around, so it uses `BigInt`. The TypeScript generator must produce the same op list as Python for any seed. `tests/local/workloads.test.ts` compares SHA-256 sequence hashes for 10 workloads × 2 seeds against values produced by the Python backend, and `localApi.test.ts` compares every deterministic metric and trend point of three full benchmarks with the native engine's results.
- **Event sourcing in the browser.** A reload loses the wasm memory, so each heap is rebuilt by replaying its append-only log. Every replayed op is checked against the logged status, id and engine op number; a tampered log raises `replay_divergence` instead of silently producing a different heap (tested).
- **Keeping the UI responsive.** A benchmark is up to millions of engine calls. It runs in a Web Worker, one run at a time (as on the server), and the page polls its status exactly as it polls the HTTP API.

## Honest limits
- **Timing.** Inside wasm the engine's clock is `performance.now()`, which browsers deliberately coarsen (measured at 100 µs in headless Chromium here). Each run stores the measured resolution. Latency that falls below one tick is shown as "not measurable" (not as zeros, and not as a "tie" in the summary). Throughput sums many calls and is shown, but it is often flagged as noisy. Single-operation `call_ns` is recorded as null.
- **No AI provider.** An API key can never be shipped to a browser safely, so only the offline deterministic narrative exists in this build.
- **Smaller limits.** 16 MiB heaps and 10,000 logged operations per simulation, because localStorage holds about 5 MB per site.
- **No process isolation.** A wasm trap throws a JavaScript error. It cannot corrupt the page, but there are no rlimits or timeouts.
- **Duplicated rules.** Diagnostic thresholds and summary wording are maintained in both languages. Workloads, runner results and learning scripts are parity-tested; rule wording is not.
- **Browsers.** Verified only in Chromium (Playwright); Firefox and Safari are untested.

## Commands
```bash
cd frontend
npm run build:wasm      # after editing engine/src/memora.c (pinned emscripten/emsdk:7.0.5 via Docker; reproducible)
npm run build:browser   # → dist-browser/
npx playwright test -c playwright.browser.config.ts
```

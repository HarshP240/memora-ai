# Changelog
All notable changes. Format: [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]
### Added — Phase 7 (release engineering)
- Dockerfiles (backend multi-stage, frontend + nginx), `docker-compose.yml` with PostgreSQL, `.dockerignore`.
- GitHub Actions CI: engine sanitizers, backend on SQLite + PostgreSQL, frontend lint/typecheck/test/build, API-types drift check, Playwright + axe, Docker build and smoke test.
- ESLint flat config; `psycopg`; `MEMORA_TEST_DATABASE_URL` for running the backend suite on PostgreSQL.
- `docs/deployment.md` (what is verified, what is not, and the auth work required before public hosting); README rewritten with real screenshots.

### Added — Phase 6 (product completion)
- Backend: `GET /simulations/{id}/replay?upto=N`, `GET /learn/examples`, `POST /learn/examples/{id}/run`, `GET /benchmarks/workloads/{key}/preview`, `GET /settings`; 9 engine-verified learning scripts.
- Frontend: Simulation History (search/rename/delete/open/replay), Learning Center, Settings, Playground workload runner, shared theme store, responsive shell.
- Accessibility: axe audit in Playwright (7 pages x dark/light, zero violations); new colour tokens for contrast; valid ARIA on heap blocks.
- Tests: backend 251, Vitest 77, Playwright 16.

### Added — Phase 5 (diagnostics + AI)
- Deterministic diagnostics (heap + benchmark) with evidence on every finding; hole-size histogram.
- AI layer: Offline (default), Anthropic, Ollama providers; strict schema; grounding validator; offline fallback; call rate limit; secret-safe settings.
- Endpoints: `/ai/status`, `/simulations/{id}/diagnostics|analysis`, `/benchmarks/{id}/diagnostics|analysis`.
- Frontend: AI Analyst page, Overview alert strip, "Explain this run".
- Evaluations: 30 heap scenarios + 14 guardrail cases; `run_offline_eval.py`; gated `run_llm_eval.py` (not run).
- Tests: backend 229, Vitest 70, Playwright 10. `docs/ai-evaluation.md`.

### Added — Phase 4 (benchmarking)
- Backend: SplitMix64 PRNG, 10 seeded workloads, logical-op generator with `sequence_hash`, isolated-process runner (trace pass, warm-up, timed repetitions, determinism and heap-validity checks), Alembic 0002, background job + polling, limits, restart recovery, CSV/JSON export, data-derived summary with noise/comparability rules.
- Endpoints: `GET /benchmarks/workloads`, `POST/GET /benchmarks`, `GET/DELETE /benchmarks/{id}`, `GET /benchmarks/{id}/export`.
- Frontend: Benchmark Lab page (validated config, polling, summary, comparison table, 6 charts, export, run history); lazy-loaded route.
- Tests: +58 pytest (91 total), +24 Vitest (58 total), +1 Playwright journey (8 total). `docs/benchmarking.md`.
- `Engine.timer_overhead_ns()` exposed through the ctypes binding.

### Added — Phase 3 (frontend, partial)
- React/TypeScript app: Overview and Memory Playground (horizontal/grid/table/timeline views, zoom, block inspector, allocation controls, operation history, failure explanations), theme toggle, collapsible sidebar, toasts, confirm dialogs.
- OpenAPI-generated TypeScript types; typed API client with a single error envelope mapping.
- Backend: typed `HeapStats`/`LatencyOut`/`ValidateOut` response models; `order=asc|desc` on the operations endpoint.
- Tests: 34 Vitest tests, 7 Playwright journeys against the real stack.

### Added — Phase 2 (backend)
- FastAPI service: simulations CRUD, heap initialise/reset, allocate (malloc/calloc, batch), free, reallocate, snapshot, stats, latency, allocation inspector, validation, paged operation log, health; OpenAPI docs; consistent error envelope; `X-Process-Time-Ms` header.
- ctypes binding with ABI layout guard; isolated `spawn`ed worker processes with RLIMIT_AS/CPU and per-request timeouts.
- Persistent append-only operation log (SQLAlchemy 2 + Alembic); deterministic replay with divergence detection; transparent recovery from worker crash/timeout/eviction/restart; per-simulation locking.
- 33 pytest tests; pinned `requirements*.txt`; `.env.example`.

### Added — Phase 1 (core engine)
- C17 allocator engine (`engine/`): bounded arena, 4 strategies (First/Best/Worst/Next Fit), boundary-tag coalescing, address-ordered free list, block splitting, overflow-checked sizing, bounds-checked read/write, double-free / invalid-id / use-after-free detection, classified OOM (`OOM_CAPACITY` vs `OOM_FRAGMENTED`).
- Statistics and latency API, snapshot API, heap validator (invariants I1–I7).
- CLI demo (`memora_cli`) with a golden-file test; C micro-benchmark (`bench_strategies`).
- Tests: 23 unit tests, seeded randomized shadow-model tests (4 strategies × 6 seeds × 3 sizes), 8 white-box corruption tests; run under ASan+UBSan and valgrind.
- Project docs: `CLAUDE.md`, `docs/algorithms.md`, `docs/metrics.md`.

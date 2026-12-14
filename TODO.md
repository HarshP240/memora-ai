# TODO
Legend: [x] done · [~] partial · [ ] not started

## Phase 1 — Core engine
- [x] allocator, 4 strategies, stats, snapshot, validator, CLI, tests, docs
- [ ] CI workflow running the engine tests (Phase 7)
- [ ] `docs/` ERD, API docs (later phases)

## Phase 2 — Backend
- [x] ctypes wrapper + ABI layout test · worker process (rlimits, timeout, recovery) · models + Alembic · op-log replay · routes · pytest
- [ ] PostgreSQL driver + run the suite against Postgres (Phase 7)
- [x] export endpoints (CSV/JSON) · [ ] Alembic downgrade test
- [ ] Authentication/authorization before any public hosting

## Phase 3 — Frontend
- [x] design system, shell, Overview, Playground (4 views, inspector, controls, history), tests, E2E
- [x] predefined workloads · pause/resume/step/speed · replay of previous operations (Phase 6)
- [x] algorithm comparison (Benchmark Lab) · dashboard diagnostic alerts + AI shortcut (Phase 5)
- [x] pages: Simulation History, Learning Center, Settings (Phase 6) · rename/delete UI for simulations
- [x] axe audit (all 7 pages, dark+light, zero violations) · mobile 390 px overflow check
- [ ] manual keyboard/screen-reader review · frontend coverage report · replay checkpoints (replay is O(upto))
- [x] ESLint config + CI job (Phase 7); all React-hooks lint rules enabled and clean

## Phase 4 — Benchmarking
- [x] PRNG, 10 workloads, runner, persistence, API, summary, export, Benchmark Lab page, tests, docs
- [ ] cancel a running benchmark · multi-seed aggregation · latency histogram (needs engine support)
- [ ] "Explain this benchmark" (needs Phase 5)

## Phase 5 — Diagnostics + AI + evals
- [x] rules, providers, grounding, endpoints, AI Analyst page, dashboard alerts, offline evaluation (30 + 14)
- [ ] run `run_llm_eval.py` against a real model (needs the owner's explicit OK + key; Ollama is free) and record real grounding rates
- [ ] trend-based rules (fragmentation growth over time) · number-word grounding

## Phase 6 — Product completion
- [x] done (see PROJECT_STATUS.md)

## Phase 7 — Docker/CI/README
- [x] Dockerfiles, Compose, CI workflow, ESLint, deployment doc, README
- [x] `docker compose up --build` run locally (macOS arm64): stack works
- [x] CI workflows run on GitHub: all 8 CI jobs and the Pages workflow passed on the first run (2026-12-14)

## Browser-only build
- [x] engine → WebAssembly, TS port of the services, Web Worker benchmarks, parity tests, browser E2E, Pages workflow
- [x] deployed to GitHub Pages: https://harshp240.github.io/memora-ai/
- [ ] browser build in Firefox/Safari (only Chromium verified) · axe audit of the browser build
- [ ] keep `src/local` in sync when backend rules/summary change (parity tests cover workloads, runner and learning scripts; rule thresholds are duplicated by hand)
- [ ] authentication + per-user isolation + quotas + TLS/CSP before any public hosting (docs/deployment.md)
- [ ] real-model grounding evaluation (needs the owner's OK and a key; Ollama is free)

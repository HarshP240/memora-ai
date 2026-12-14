# CLAUDE.md — Memora AI project guide for AI-assisted development

This file is read at the start of every session. Keep it accurate. If code and this file disagree, fix one of them in the same commit.

## 1. Project objectives
Memora AI is a memory-management and performance-analysis platform for CS students and developers. It lets a user run a **real custom allocator** (C17), watch the heap change, compare First/Best/Worst/Next Fit under identical seeded workloads, and get explanations from **deterministic diagnostics** plus **optional** AI (Anthropic Claude, local Ollama).

It is also a portfolio project: the owner is a third-year CS student who must be able to explain every decision in an interview. Therefore: favour clarity over cleverness, write the *why* in comments/docs, and keep `docs/` honest.

Hard truths the project must always respect:
- No fabricated statistics, benchmark numbers, AI responses, screenshots, badges or test results. Every number shown comes from the engine or from a computation on engine data.
- The app is fully usable with no API key (offline deterministic mode).
- No paid services, deployments, publishing or API spend without the owner's explicit approval.

## 2. Technology stack
| Layer | Choice |
|---|---|
| Engine | C17, CMake, gcc/clang, shared lib `libmemora` + static lib for tests |
| Engine↔Python | `ctypes` over a plain C ABI (fixed-width types only) — no build-time deps, easy to isolate in a worker process |
| Backend | Python 3.11+, FastAPI, Pydantic v2, SQLAlchemy 2.x, Alembic; SQLite (local) / PostgreSQL (Compose) |
| Frontend | React + TypeScript + Vite, Tailwind CSS, shadcn/ui, Lucide, Recharts, TanStack Query |
| AI | Provider-independent interface: `AnthropicProvider` (official SDK), `OllamaProvider` (HTTP), `OfflineProvider` (deterministic) |
| Tests | C: custom minimal harness + ASan/UBSan; Python: pytest; Frontend: Vitest; E2E: Playwright |
| DevOps | Docker, Docker Compose, GitHub Actions |

## 3. Architecture
```
engine/  (C)        allocator, strategies, stats, snapshot, validator, CLI demo, C benchmarks
backend/ (Python)   api/ → services/ → workers/ (isolated process hosting libmemora via ctypes)
                    models/ (SQLAlchemy) · schemas/ (Pydantic) · core/ (config, logging, errors)
frontend/ (TS)      pages/ · components/ · hooks/ · services/ (typed API client) · types/
                    engine/ (C engine compiled to wasm + binding) · local/ (in-browser port of the backend, VITE_MEMORA_MODE=browser)
evaluations/        scenarios (JSON), offline + paid-LLM evaluation scripts, results
docs/               architecture, algorithms, benchmarking, ai-evaluation, deployment
```
Request flow: `React → FastAPI route → service → SimulationWorker (own process, rlimits, timeout) → libmemora`.
Browser-only build: `React → api (same surface) → src/local (TS services) → libmemora as WebAssembly`, persisted in localStorage, benchmarks in a Web Worker. Rule thresholds/summary logic are duplicated from the backend: change both (parity tests in `frontend/tests/local`).
Persistence: an **append-only operation log** per simulation is the source of truth; the heap can always be rebuilt by replaying it (allocator is deterministic). Snapshots are an optimisation/validation aid.

## 4. Important architectural decisions (ADR summary)
1. **Own arena, never global malloc.** One `calloc`-ed bounded buffer per instance; metadata (block headers) lives *inside* the arena so overhead is measurable.
2. **Offsets, not pointers.** The public API and the web API expose allocation IDs and arena offsets only. Raw addresses never leave the engine (ASLR leak, meaningless to users).
3. **Monotonic, never-reused allocation IDs** (id → offset table). Gives O(1) lookup, and lets us distinguish *invalid ID* vs *double free* vs *use after free* deterministically.
4. **Boundary-tag style headers** (capacity + previous-block offset) → O(1) coalescing with both physical neighbours.
5. **Address-ordered doubly linked free list** (links stored in the free block payload). First Fit therefore means "lowest address", matching textbooks. Cost: sorted insertion is O(F). Documented trade-off.
6. **Failures are classified**: `OOM_CAPACITY` (total free < request) vs `OOM_FRAGMENTED` (total free ≥ request but no single block fits). Diagnostics and AI rely on this.
7. **Determinism.** Same op sequence + same config ⇒ identical layout. Benchmarks use seeded PRNG (own implementation, not `rand()`), and replay one *logical* op sequence against each strategy.
8. **Process isolation.** Native code runs in a worker process with rlimits and timeouts so a crash/hang cannot take down the API; state is rebuilt from the op log.
9. **AI is an explainer, not an oracle.** Metrics and findings are computed in code first; the LLM only narrates/contextualises them; output is validated by Pydantic and labelled separately from deterministic findings.
10. **ctypes over cffi/pybind11**: zero build dependencies, stable C ABI. Trade-off: struct layout must be mirrored manually (guarded by a size/layout test).

## 5. Coding conventions
- **C**: C17, `-Wall -Wextra -Wpedantic -Werror` in CI, no VLAs, no hidden globals (all state in `memora_t`), every public function documents complexity, every size computation is overflow-checked, fixed-width ints in the public ABI, `memora_` prefix, return a `memora_status_t` (never abort).
- **Python**: type hints everywhere, `ruff` + `mypy --strict`-leaning, Pydantic models at every boundary, no business logic in routes, structured (JSON) logging via `structlog`-style helper in `core/logging.py`, never log secrets or API keys.
- **TypeScript**: `strict` on, no `any`, server state via TanStack Query, components small and typed, accessible by default (labels, focus, contrast, patterns in addition to colour).
- Names describe intent; comments explain *why*. No dead code, no placeholder implementations, no TODO-driven stubs shipped as features (track in TODO.md instead).

## 6. Development rules
1. Before each phase: state what/why/CS concepts/decisions (teaching requirement).
2. After each feature: run its tests, run the full suite for regressions, verify FE↔BE connectivity when relevant, fix failures before moving on, record **actual** results in `PROJECT_STATUS.md`.
3. Never claim a feature is complete if partial; mark it partial in `PROJECT_STATUS.md`/`TODO.md`.
4. Use **Context7** (resolve-library-id → query-docs) before writing code against any third-party library (FastAPI, SQLAlchemy, Alembic, Anthropic SDK, React Query, Recharts, Tailwind, shadcn/ui, Vite…). Use **Playwright** for browser verification. Use the **GitHub** tooling for repo management only when the owner asks (no pushing/publishing/PRs unprompted).
5. UI work follows the design spec in the brief (dark default, palette below). A dedicated "Frontend Design" skill was **not** available in the environment when this file was written; the spec in §8 is the substitute.
6. Keep these files current: `CLAUDE.md`, `PROJECT_STATUS.md`, `CHANGELOG.md`, `README.md`, `TODO.md`.
7. Secrets only via env vars; `.env` is git-ignored; API keys never reach the frontend or logs.
8. Commit only when asked; suggest a message at the end of each phase.

## 7. Testing requirements
- **Engine**: unit tests (alloc, full heap, alignment, zero size, split, coalesce, double free, invalid id, realloc, calloc, failure classification, fragmentation math) + seeded randomized sequences that call `memora_validate_heap` after every operation + a shadow model (data-integrity check). Run under ASan+UBSan.
- **Backend**: endpoints, validation, persistence, simulation isolation, benchmark reproducibility, AI schema validation & failure modes, diagnostic accuracy, concurrency, worker crash recovery.
- **Frontend**: controls, block rendering, stats updates, navigation, benchmark run, error + AI-unavailable states.
- **E2E (Playwright)**: the key journeys (create sim → allocate → inspect → free → analyse offline; benchmark run → export).
- CI runs build + lint + all of the above. Report real numbers only.

## 8. Design system (frontend)
Dark default. bg `#090D14`, sidebar `#0E141E`, card `#121A26`, border `#233044`, primary `#3B82F6`, cyan `#22D3EE`, success `#10B981`, warning `#F59E0B`, error `#EF4444`, text `#F1F5F9` / `#94A3B8`. Fonts: Inter (UI), JetBrains Mono (offsets/numbers). Memory colours: allocated=blue, free=green, internal fragmentation=orange (hatched), failed/warn=red, metadata=grey. Colour is never the only channel (patterns + labels).

## 9. Commands (keep updated)
```bash
# engine
cmake -S engine -B build/engine -DCMAKE_BUILD_TYPE=Debug -DMEMORA_SANITIZE=ON && cmake --build build/engine -j && ctest --test-dir build/engine --output-on-failure
```
```bash
# backend (needs libmemora built: cmake --build build/engine-release)
python3 -m venv .venv && . .venv/bin/activate && pip install -r backend/requirements-dev.txt
cd backend && pytest -q && ruff check app tests --select E,F,I,B,UP --ignore E501,B008,UP007,UP045
uvicorn app.main:app_factory --factory --port 8000
```
```bash
# frontend (cd frontend)
npm install && npm run lint && npm run typecheck && npm test && npm run build
PYTHON=../.venv/bin/python npm run gen:types        # regenerate API types from the backend schema
PW_CHROMIUM=/opt/pw-browsers/chromium npm run e2e   # real backend + Vite + Chromium
npm run build:browser && npx playwright test -c playwright.browser.config.ts   # static wasm build, no backend
npm run build:wasm                                   # after changing engine/src/memora.c (pinned Emscripten via Docker)
```
Frontend notes: TypeScript is pinned to 5.9 (openapi-typescript needs the TS5 compiler API; TS 7 is not compatible yet). `components/ui/` is hand-written in the shadcn pattern (Radix + cva + tailwind-merge).

```bash
# full stack in containers (local, single-user, no auth) — see docs/deployment.md
docker compose up --build
# backend suite on PostgreSQL (wipes that schema): MEMORA_TEST_DATABASE_URL=postgresql+psycopg://... pytest -q
```

## 10. Where things stand
See `PROJECT_STATUS.md` (authoritative) and `TODO.md`.

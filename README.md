# Memora AI
*Understand memory. Diagnose inefficiencies. Optimize performance.*

Memora AI is a memory-management learning and analysis platform built around a **real custom allocator written in C17**. Allocate, free and realloc in a bounded heap, watch fragmentation happen, benchmark First/Best/Worst/Next Fit on identical seeded workloads, and get deterministic diagnostics plus optional AI explanations (Claude or a local Ollama model). **No API key is needed**: everything works offline.

![Memory Playground: proportional heap bar, live statistics](docs/images/playground.png)

## Try it in your browser (no install)
**Live demo: <https://harshp240.github.io/memora-ai/>**

The whole app also ships as a **static website**: the same C allocator source compiled to **WebAssembly** runs inside the page, and your simulations and benchmark runs are kept in your browser's storage. Nothing is sent to a server. Differences from the full version: no AI provider (only the offline deterministic narrative, because an API key can never be put in a public page), smaller limits (16 MiB heaps, 10,000 logged operations per simulation), and per-call latency is not measurable because browsers coarsen their clock (the UI says so instead of showing zeros). Every deterministic number (placement, fragmentation, failures, blocks searched) is identical to the native build: tests pin it against the Python backend. How it works: `docs/browser-build.md`.

## Features
- **Engine (`engine/`)** — C17 allocator with a bounded arena, 48-byte in-arena headers, boundary tags (O(1) coalescing), four placement strategies, classified failures (`OOM_CAPACITY` vs `OOM_FRAGMENTED`), double-free / invalid-id detection, statistics, latency counters and a heap validator. Tested under ASan/UBSan. See `docs/algorithms.md`, `docs/metrics.md`.
- **Backend (`backend/`)** — FastAPI + SQLAlchemy + Alembic (SQLite, or PostgreSQL). The engine runs in isolated worker processes with resource limits and timeouts. An append-only operation log is the source of truth, so any simulation can be replayed deterministically. See `docs/architecture.md`.
- **Memory Playground** — proportional heap bar with zoom, grid / table / timeline views, block inspector, live statistics, and a seeded **workload runner** (play / pause / step).
- **Benchmark Lab** — ten seeded workloads replayed identically across strategies, repetitions with a warm-up, noise detection, CSV/JSON export, and a summary that never declares a universal winner. See `docs/benchmarking.md`.
- **AI Analyst** — deterministic findings with evidence on every claim, plus an optional narrative (offline by default; Anthropic or Ollama if you configure them) that is validated against the measured data and falls back to the offline text with a stated reason. See `docs/ai-evaluation.md`.
- **Simulation History** — search, rename, delete, and replay any past operation (read-only).
- **Learning Center** — nine step-by-step scenarios executed on the real engine, including one request placed by all four strategies side by side.
- **Settings** — theme, read-only server limits and AI status. API keys are never entered in the browser.
- Automated axe accessibility audit (WCAG 2.0/2.1 A+AA) of every page in dark and light themes.

![Benchmark Lab: measured results and caveats](docs/images/benchmark-lab.png)
![AI Analyst: deterministic findings with evidence](docs/images/ai-analyst.png)
![Learning Center: one request, four strategies](docs/images/learning-center.png)

*Screenshots are taken from the running app by `frontend/e2e/screenshots.spec.ts` (`SCREENSHOTS=1`); numbers in them are real engine output on the machine that produced them.*

## Quick start with Docker
```bash
docker compose up --build        # PostgreSQL + backend + frontend
```
Then open <http://127.0.0.1:8080>. The stack is local and single-user: the page is bound to loopback only and there is **no authentication** (read `docs/deployment.md` before exposing it). To enable an AI provider see `.env.example`.

## Quick start without Docker
```bash
cmake -S engine -B build/engine-release -DCMAKE_BUILD_TYPE=Release && cmake --build build/engine-release -j
python3 -m venv .venv && . .venv/bin/activate && pip install -r backend/requirements-dev.txt
(cd backend && uvicorn app.main:app_factory --factory --port 8000) &
cd frontend && npm install && npm run dev                # open http://localhost:5173
```

## Browser-only build
```bash
cd frontend && npm run build:browser     # static site in frontend/dist-browser (open via any static server)
npm run dev:browser                      # same, with hot reload
npx playwright test -c playwright.browser.config.ts   # 5 journeys against the static build, no backend
npm run build:wasm                       # only after changing engine/src/memora.c (Docker or local emcc)
```
`.github/workflows/pages.yml` rebuilds, tests and publishes it to GitHub Pages on every push to `main`.

## Tests and checks
```bash
ctest --test-dir build/engine --output-on-failure        # after: cmake -S engine -B build/engine -DMEMORA_SANITIZE=ON && cmake --build build/engine
(cd backend && pytest -q && ruff check app tests --select E,F,I,B,UP --ignore E501,B008,UP007,UP045)
MEMORA_TEST_DATABASE_URL=postgresql+psycopg://user:pw@localhost/db  pytest -q   # same suite on PostgreSQL (wipes that schema!)
python evaluations/scripts/run_offline_eval.py           # 30 heap scenarios + 14 guardrail cases, no network
(cd frontend && npm run lint && npm run typecheck && npm test && npm run build)
(cd frontend && PW_CHROMIUM=/path/to/chromium npm run e2e) # real backend + Vite + Chromium + axe (omit PW_CHROMIUM after `npx playwright install chromium`)
```
After changing a backend schema: `PYTHON=../.venv/bin/python npm run gen:types` (CI fails if the generated types are stale). Current verified numbers are in `PROJECT_STATUS.md`.

## Measured results (engine only; this machine, Release, gcc 13; not portable numbers)
`bench_strategies 200000 1048576 1 5` — same logical sequence per strategy, median of 5 runs after a warm-up:

| strategy | failed allocs | final ext. frag | avg blocks searched | alloc p50 | alloc p95 |
|---|---|---|---|---|---|
| first_fit | 0 | 0.3821 | 86.61 | 111 ns | 537 ns |
| best_fit | 0 | 0.3187 | 87.34 | 243 ns | 768 ns |
| worst_fit | 2338 | 0.9928 | 625.12 | 3284 ns | 3796 ns |
| next_fit | 579 | 0.9878 | 9.26 | 30 ns | 73 ns |

How to read this honestly: (1) strategies that fail more allocations execute fewer follow-up operations, so final fragmentation values are not like-for-like; (2) latencies include ~28 ns of timer overhead, so Next Fit's 30 ns p50 is mostly clock cost; (3) one workload, one seed — this is **not** a ranking of the algorithms. The Benchmark Lab covers ten workloads with repetitions and refuses to declare a universal winner.

## Honest limits
- Single-user, no authentication. The Anthropic and Ollama providers have only been tested with fake transports, never against a real service. Timing numbers depend on the machine. See `PROJECT_STATUS.md` and `TODO.md`.
- `docker compose up --build` was run on macOS (Apple Silicon, Docker 29): all three containers start and the UI and API work. CI (including the Docker build and smoke test) passes on GitHub.

## License
MIT (see `LICENSE`).

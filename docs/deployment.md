# Deployment notes

## Local Docker stack
`docker compose up --build` starts PostgreSQL 16, the backend (engine compiled in a build stage, non-root user) and an nginx container serving the built frontend and proxying `/api/` to the backend.

- The **only published port** is `127.0.0.1:8080` (loopback). The backend and database are reachable only inside the Compose network.
- The browser talks to one origin, so no CORS configuration and no secrets in the page.
- The database password defaults to `memora` for local use. Set `POSTGRES_PASSWORD` in a git-ignored `.env` if you change the exposure.
- Data lives in the `pgdata` volume. `docker compose down -v` deletes it.
- AI is `offline` unless you set `MEMORA_AI_PROVIDER` in `.env`. A paid provider additionally needs `MEMORA_ANTHROPIC_API_KEY`; it is read at run time, never baked into an image, never returned by any endpoint and never logged. Each AI call is rate limited (`MEMORA_AI_MAX_CALLS_PER_MINUTE`).

## What was and was not verified
Verified by running: the backend suite on SQLite and on PostgreSQL 16 (including both Alembic migrations), a clean engine build and clean `pip install` from `requirements.txt`, the backend booting against PostgreSQL, and `docker compose config`.
**Verified later (2026-12-13, macOS arm64, Docker 29.1):** `docker compose up --build` built both images and started all three containers; `/api/v1/health` returned ok with the database reachable; a simulation was created, allocated into, freed and validated through the nginx proxy; the UI loaded and a Playwright run allocated through it. The GitHub Actions `docker` job has since passed on GitHub as well (2026-12-14).

## Public demo: the static browser build (safe to host)
`npm run build:browser` produces a static site (`frontend/dist-browser`) in which the C engine runs as WebAssembly and all data stays in the visitor's browser. It has no server, database, accounts or API key, so none of the hardening below applies to it: each visitor only ever touches their own copy. It is live at https://harshp240.github.io/memora-ai/, published by `.github/workflows/pages.yml` to GitHub Pages (free; one-time setup: repository Settings → Pages → Source: GitHub Actions). It uses hash URLs (`/#/playground`), so it also works from any other static host or sub-path. Details and limits: `docs/browser-build.md`.

## Before any public hosting of the full stack (not done)
This is a single-user tool. Do **not** expose it as is.
1. **Authentication and authorisation** — every route is open. Add real auth (e.g. OAuth/OIDC or session cookies) and scope every simulation and benchmark to its owner; today any caller can read, replay or delete any simulation.
2. **Per-user quotas** — limits are global (heap size, operations, workers, benchmark size). Add per-user and per-IP rate limits; the engine workers are CPU and memory consumers.
3. **TLS and headers** — terminate TLS at a reverse proxy, add HSTS and a Content-Security-Policy; nginx here only sets basic headers.
4. **Secrets** — use a secret manager for the database password and any provider key; rotate on exposure.
5. **AI cost control** — a public instance with a paid provider needs authenticated, budgeted access. The offline mode has no cost.
6. **Operations** — backups for PostgreSQL, log shipping (logs are JSON), resource limits on the containers, and a decision on `MEMORA_WORKER_MEMORY_MB` / `MEMORA_WORKER_TIMEOUT_S` for your hardware.

"""FastAPI application factory."""
from __future__ import annotations

import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path

from alembic import command
from alembic.config import Config
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware

from app.ai.service import AIService
from app.api.routes import router
from app.core.config import Settings, get_settings
from app.core.errors import install_error_handlers
from app.core.logging import configure_logging, log_event
from app.database.session import make_engine, make_session_factory
from app.services.analysis_service import AnalysisService
from app.services.benchmark_service import BenchmarkService
from app.services.learn_service import LearnService
from app.services.simulation_service import SimulationService
from app.workers.engine_ctypes import Engine, find_library

log = logging.getLogger("memora.app")
BACKEND_DIR = Path(__file__).resolve().parents[1]


def run_migrations(url: str) -> None:
    cfg = Config(str(BACKEND_DIR / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    cfg.set_main_option("sqlalchemy.url", url.replace("%", "%%"))
    command.upgrade(cfg, "head")


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or get_settings()
    configure_logging(settings.log_level)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if settings.auto_migrate:
            run_migrations(settings.database_url)
        app.state.benchmarks.recover_interrupted()
        lib = find_library(settings.engine_lib)  # fail fast at startup if the engine is not built
        probe = Engine(64, "first_fit", lib, timing=False)
        app.state.engine_version = probe.version()
        probe.close()
        log_event(log, "startup", engine=app.state.engine_version, db=settings.database_url.split("://")[0])
        yield
        app.state.service.shutdown()
        app.state.benchmarks.shutdown()
        app.state.db_engine.dispose()

    app = FastAPI(title="Memora AI API", version="0.1.0", lifespan=lifespan,
                  description="Memory allocator simulation, diagnostics and benchmarking API.")
    db_engine = make_engine(settings.database_url)
    app.state.settings = settings
    app.state.db_engine = db_engine
    app.state.session_factory = make_session_factory(db_engine)
    app.state.service = SimulationService(app.state.session_factory, settings)
    app.state.benchmarks = BenchmarkService(app.state.session_factory, settings)
    app.state.analysis = AnalysisService(app.state.service, app.state.benchmarks, AIService(settings))
    app.state.learn = LearnService(settings)
    app.state.engine_version = "unknown"

    app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
                       allow_methods=["*"], allow_headers=["*"], expose_headers=["X-Process-Time-Ms"])

    @app.middleware("http")
    async def timing(request: Request, call_next):
        t0 = time.perf_counter()
        response = await call_next(request)
        # Total API time (routing + validation + service + DB + engine); engine-only time is reported separately.
        response.headers["X-Process-Time-Ms"] = f"{(time.perf_counter() - t0) * 1000:.3f}"
        return response

    install_error_handlers(app)
    app.include_router(router)
    return app


def app_factory() -> FastAPI:  # uvicorn --factory app.main:app_factory
    return create_app()

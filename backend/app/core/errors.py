"""Domain errors and the single JSON error envelope: {"error": {"code","message","details"}}."""
from __future__ import annotations

import logging
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

log = logging.getLogger("memora.errors")


class AppError(Exception):
    status_code = 400
    code = "bad_request"

    def __init__(self, message: str, details: Any = None):
        super().__init__(message)
        self.message = message
        self.details = details


class NotFound(AppError):
    status_code, code = 404, "not_found"


class InvalidRequest(AppError):
    """Semantic validation that needs more than one field (e.g. min_size <= max_size)."""
    status_code, code = 422, "invalid_request"


class Conflict(AppError):
    status_code, code = 409, "conflict"


class LimitExceeded(AppError):
    status_code, code = 429, "limit_exceeded"


class WorkerUnavailable(AppError):
    status_code, code = 503, "engine_unavailable"


class ReplayDivergence(AppError):
    """The deterministic engine produced a different result than the persisted log."""
    status_code, code = 500, "replay_divergence"


def _envelope(status: int, code: str, message: str, details: Any = None) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": {"code": code, "message": message, "details": details}})


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(AppError)
    async def _app_error(_: Request, exc: AppError) -> JSONResponse:
        return _envelope(exc.status_code, exc.code, exc.message, exc.details)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError) -> JSONResponse:
        details = [{"field": ".".join(str(p) for p in e["loc"] if p != "body"), "message": e["msg"]} for e in exc.errors()]
        return _envelope(422, "validation_error", "Request validation failed", details)

    @app.exception_handler(StarletteHTTPException)
    async def _http(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        return _envelope(exc.status_code, "http_error", str(exc.detail))

    @app.exception_handler(Exception)
    async def _unhandled(_: Request, exc: Exception) -> JSONResponse:
        log.exception("unhandled_error")  # full trace in logs only; never leaked to the client
        return _envelope(500, "internal_error", "Internal server error")

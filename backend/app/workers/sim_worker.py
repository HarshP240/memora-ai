"""Isolated worker process hosting one allocator instance.

Isolation model
  * `spawn` (not fork): the child starts clean, with no inherited threads/locks/db handles.
  * The child sets RLIMIT_AS (memory) and RLIMIT_CPU before touching native code, so a
    runaway or buggy engine is killed by the OS instead of starving the API.
  * The parent never trusts the child: every request has a timeout; on timeout or death
    the child is killed and WorkerTimeout/WorkerCrashed is raised. The service then
    rebuilds state by replaying the persisted operation log into a fresh worker.

Protocol: one request dict -> one reply dict over a multiprocessing Pipe.
"""
from __future__ import annotations

import multiprocessing as mp
import resource
import time
from typing import Any

from app.workers.engine_ctypes import STATUS_NAMES, Engine, EngineError


class WorkerError(Exception):
    pass


class WorkerTimeout(WorkerError):
    pass


class WorkerCrashed(WorkerError):
    pass


def _apply_limits(memory_mb: int, cpu_s: int) -> None:
    resource.setrlimit(resource.RLIMIT_AS, (memory_mb * 1024 * 1024, memory_mb * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_CPU, (cpu_s, cpu_s))


def _status(rc: int) -> str:
    return STATUS_NAMES.get(rc, str(rc))


def _handle(engine: Engine | None, req: dict, lib_path: str | None, allow_test_hooks: bool) -> tuple[Engine | None, dict]:
    cmd = req["cmd"]
    if cmd == "init":
        if engine:
            engine.close()
        engine = Engine(req["capacity"], req["strategy"], lib_path)
        return engine, {"ok": True}
    if cmd == "ping":
        return engine, {"ok": True, "pid": __import__("os").getpid()}
    if cmd == "crash" and allow_test_hooks:  # tests prove that a dead worker is recovered
        __import__("os").abort()
    if cmd == "hang" and allow_test_hooks:
        time.sleep(3600)
    if engine is None:
        return engine, {"ok": False, "error": "engine not initialised"}

    if cmd == "op":
        kind = req["kind"]
        t0 = time.perf_counter_ns()
        alloc_id = req.get("target_id", 0)
        if kind == "malloc":
            rc, alloc_id = engine.malloc(req["size"])
        elif kind == "calloc":
            rc, alloc_id = engine.calloc(req["count"], req["size"])
        elif kind == "realloc":
            rc = engine.realloc(req["target_id"], req["size"])
        elif kind == "free":
            rc = engine.free(req["target_id"])
        elif kind == "reset":
            rc = engine.reset()
        elif kind == "set_strategy":
            rc = engine.set_strategy(req["strategy"])
        else:
            return engine, {"ok": False, "error": f"unknown op {kind}"}
        elapsed = time.perf_counter_ns() - t0  # includes ctypes call overhead; labelled as such in the API
        stats = engine.stats()
        return engine, {"ok": True, "rc": rc, "status": _status(rc), "alloc_id": alloc_id,
                        "engine_op": stats["op_seq"], "call_ns": elapsed, "stats": stats}
    if cmd == "stats":
        return engine, {"ok": True, "stats": engine.stats()}
    if cmd == "snapshot":
        return engine, {"ok": True, "blocks": engine.snapshot(), "stats": engine.stats()}
    if cmd == "latency":
        return engine, {"ok": True, "latency": {k: engine.latency(k) for k in ("alloc", "free", "realloc")}}
    if cmd == "block":
        rc, blk = engine.block(req["alloc_id"])
        return engine, {"ok": True, "rc": rc, "status": _status(rc), "block": blk}
    if cmd == "validate":
        valid, msg = engine.validate()
        return engine, {"ok": True, "valid": valid, "message": msg}
    return engine, {"ok": False, "error": f"unknown command {cmd}"}


def worker_main(conn: Any, lib_path: str | None, memory_mb: int, cpu_s: int, allow_test_hooks: bool) -> None:
    _apply_limits(memory_mb, cpu_s)
    engine: Engine | None = None
    try:
        while True:
            try:
                req = conn.recv()
            except EOFError:
                break
            if req.get("cmd") == "shutdown":
                break
            try:
                engine, reply = _handle(engine, req, lib_path, allow_test_hooks)
            except (EngineError, KeyError, MemoryError, ValueError) as exc:
                reply = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
            conn.send(reply)
    finally:
        if engine:
            engine.close()


class WorkerHandle:
    """Parent-side proxy for one worker process."""

    def __init__(self, lib_path: str | None, memory_mb: int, cpu_s: int, timeout_s: float, allow_test_hooks: bool = False):
        ctx = mp.get_context("spawn")
        self._parent, child = ctx.Pipe()
        self._proc = ctx.Process(target=worker_main, args=(child, lib_path, memory_mb, cpu_s, allow_test_hooks), daemon=True)
        self._proc.start()
        child.close()
        self._timeout = timeout_s

    @property
    def pid(self) -> int | None:
        return self._proc.pid

    def alive(self) -> bool:
        return self._proc.is_alive()

    def request(self, **req: Any) -> dict:
        try:
            self._parent.send(req)
            if not self._parent.poll(self._timeout):
                self.kill()
                raise WorkerTimeout(f"worker did not answer '{req.get('cmd')}' within {self._timeout}s")
            reply = self._parent.recv()
        except (BrokenPipeError, EOFError, ConnectionResetError, OSError) as exc:
            self.kill()
            raise WorkerCrashed(f"worker died during '{req.get('cmd')}': {type(exc).__name__}") from exc
        if not reply.get("ok"):
            raise WorkerError(reply.get("error", "worker error"))
        return reply

    def kill(self) -> None:
        if self._proc.is_alive():
            self._proc.kill()
        self._proc.join(timeout=2)
        try:
            self._parent.close()
        except OSError:
            pass

    def close(self) -> None:
        try:
            if self._proc.is_alive():
                self._parent.send({"cmd": "shutdown"})
                self._proc.join(timeout=2)
        except (OSError, BrokenPipeError):
            pass
        self.kill()

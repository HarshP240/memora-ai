"""Run a benchmark in a throw-away `spawn` process with rlimits and a hard timeout.

Same isolation model as the simulation workers (see workers/sim_worker.py): a crash, hang or memory
blow-up in native code cannot take the API down. The parent kills the child on timeout."""
from __future__ import annotations

import multiprocessing as mp
import resource
import traceback
from typing import Any


class BenchmarkFailed(Exception):
    pass


def _child(conn, cfg: dict, lib_path: str | None, memory_mb: int, cpu_s: int) -> None:
    try:
        resource.setrlimit(resource.RLIMIT_AS, (memory_mb << 20, memory_mb << 20))
        resource.setrlimit(resource.RLIMIT_CPU, (cpu_s, cpu_s))
        from app.benchmarks.runner import (
            run_benchmark,  # imported here: native code only lives in the child
        )
        conn.send(("ok", run_benchmark(cfg, lib_path)))
    except BaseException as exc:  # noqa: BLE001  report anything, including MemoryError
        conn.send(("error", f"{type(exc).__name__}: {exc}\n{traceback.format_exc(limit=3)}"))
    finally:
        conn.close()


def run_isolated(cfg: dict, lib_path: str | None, memory_mb: int, cpu_s: int, timeout_s: float) -> dict[str, Any]:
    ctx = mp.get_context("spawn")
    parent, child = ctx.Pipe(duplex=False)
    proc = ctx.Process(target=_child, args=(child, cfg, lib_path, memory_mb, cpu_s), daemon=True)
    proc.start()
    child.close()
    try:
        if not parent.poll(timeout_s):
            raise BenchmarkFailed(f"benchmark exceeded the {timeout_s:.0f}s time limit and was stopped")
        try:
            tag, payload = parent.recv()
        except EOFError as exc:
            raise BenchmarkFailed(f"benchmark process died (exit code {proc.exitcode})") from exc
        if tag != "ok":
            raise BenchmarkFailed(payload)
        return payload
    finally:
        if proc.is_alive():
            proc.kill()
        proc.join(5)
        parent.close()

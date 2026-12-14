"""Runs a learning script step by step on a throw-away engine worker and returns the heap after each step.
Results are deterministic, so they are cached per (example, strategy)."""
from __future__ import annotations

import threading
from typing import Any

from app.core.config import Settings
from app.core.errors import LimitExceeded, NotFound, WorkerUnavailable
from app.learn.examples import BY_ID, EXAMPLES, Example
from app.workers.sim_worker import WorkerError, WorkerHandle

MESSAGES = {"ok": "Succeeded.", "oom_capacity": "Out of memory: the request is larger than all free memory.",
            "oom_fragmented": "Out of memory: enough free memory in total, but no single block is large enough.",
            "double_free": "Double free detected; the heap was not changed.", "invalid_id": "Unknown allocation id."}


def describe(op: tuple) -> str:
    return {"m": lambda: f"malloc({op[2]}) → {op[1]}", "f": lambda: f"free({op[1]})", "r": lambda: f"realloc({op[1]}, {op[2]})"}[op[0]]()


class LearnService:
    def __init__(self, settings: Settings):
        self._s = settings
        self._cache: dict[tuple[str, str], dict[str, Any]] = {}
        self._slots = threading.Semaphore(2)
        self._lock = threading.Lock()

    @staticmethod
    def catalog() -> list[dict]:
        return [{"id": e.id, "title": e.title, "concept": e.concept, "summary": e.summary, "capacity_bytes": e.capacity,
                 "default_strategy": e.strategy, "steps": len(e.steps), "compare_strategies": e.compare_strategies} for e in EXAMPLES]

    def run(self, example_id: str, strategy: str | None) -> dict[str, Any]:
        ex = BY_ID.get(example_id)
        if ex is None:
            raise NotFound(f"Unknown example '{example_id}'")
        strat = strategy or ex.strategy
        with self._lock:
            hit = self._cache.get((ex.id, strat))
        if hit:
            return hit
        if not self._slots.acquire(timeout=5):
            raise LimitExceeded("Too many examples are running; try again in a moment.")
        try:
            result = self._execute(ex, strat)
        finally:
            self._slots.release()
        with self._lock:
            self._cache[(ex.id, strat)] = result
        return result

    def _execute(self, ex: Example, strategy: str) -> dict[str, Any]:
        s = self._s
        handle = WorkerHandle(s.engine_lib, s.worker_memory_mb, s.worker_cpu_s, s.worker_timeout_s)
        ids: dict[str, int] = {}
        steps = []
        try:
            handle.request(cmd="init", capacity=ex.capacity, strategy=strategy)
            first = handle.request(cmd="snapshot")
            steps.append(self._frame(0, "Empty heap", "The arena starts as one big free block.", "—", True, "ok", "", first))
            for i, st in enumerate(ex.steps, 1):
                op = st.op
                if op[0] == "m":
                    r = handle.request(cmd="op", kind="malloc", size=op[2])
                    if r["status"] == "ok":
                        ids[op[1]] = r["alloc_id"]
                elif op[0] == "f":
                    r = handle.request(cmd="op", kind="free", target_id=ids[op[1]])
                else:
                    r = handle.request(cmd="op", kind="realloc", target_id=ids[op[1]], size=op[2])
                snap = handle.request(cmd="snapshot")
                frame = self._frame(i, st.label, st.explanation, describe(op), r["status"] == "ok", r["status"], MESSAGES.get(r["status"], r["status"]), snap)
                frame["alloc_id"] = ids.get(op[1]) if op[0] != "f" else ids.get(op[1])
                steps.append(frame)
        except WorkerError as exc:
            raise WorkerUnavailable(f"Could not run the example: {exc}") from exc
        finally:
            handle.close()
        return {"example_id": ex.id, "strategy": strategy, "capacity_bytes": ex.capacity, "steps": steps, "names": ids}

    @staticmethod
    def _frame(index: int, label: str, explanation: str, op: str, ok: bool, status: str, message: str, snap: dict) -> dict[str, Any]:
        st = snap["stats"]
        return {"index": index, "label": label, "explanation": explanation, "op": op, "ok": ok, "status": status, "message": message,
                "alloc_id": None,
                "snapshot": {"capacity_bytes": st["capacity_bytes"], "header_bytes_per_block": st["header_bytes_per_block"],
                             "blocks": snap["blocks"], "stats": st}}

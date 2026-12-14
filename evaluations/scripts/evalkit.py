"""Shared evaluation code: runs scenarios on the REAL C engine and scores the deterministic diagnostics and the
AI-output guardrails. Used by run_offline_eval.py and by the pytest suite (so the numbers cannot drift apart).

Nothing here calls an LLM. Expected outcomes in the JSON files were reasoned by hand from the allocator's rules
(48-byte headers, 16-byte alignment) before running; where a run disagreed, the rule or the expectation was
re-examined (see PROJECT_STATUS.md), never silently adjusted."""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))

from app.ai.grounding import check  # noqa: E402
from app.ai.models import AIAnalysis, AnalysisInput  # noqa: E402
from app.ai.providers import OfflineProvider  # noqa: E402
from app.diagnostics.rules import diagnose_heap  # noqa: E402
from app.workers.engine_ctypes import Engine  # noqa: E402

SCEN_DIR = ROOT / "evaluations" / "scenarios"


def load_heap_scenarios() -> list[dict]:
    return json.loads((SCEN_DIR / "heap_scenarios.json").read_text())["scenarios"]


def load_guardrail_cases() -> list[dict]:
    return json.loads((SCEN_DIR / "guardrail_cases.json").read_text())["cases"]


def run_ops(engine: Engine, ops: list[str]) -> None:
    ids: dict[str, int] = {}

    def malloc(name: str, size: int) -> None:
        rc, i = engine.malloc(size)
        if rc == 0:
            ids[name] = i

    for line in ops:
        t = line.split()
        cmd = t[0]
        if cmd == "m":
            malloc(t[1], int(t[2]))
        elif cmd == "mn":
            for i in range(1, int(t[2]) + 1):
                malloc(f"{t[1]}{i}", int(t[3]))
        elif cmd == "f":
            engine.free(ids[t[1]])
        elif cmd == "fid":
            engine.free(int(t[1]))
        elif cmd in ("fodd", "feven"):
            for i in range(1, int(t[2]) + 1):
                if (i % 2 == 1) == (cmd == "fodd") and f"{t[1]}{i}" in ids:
                    engine.free(ids[f"{t[1]}{i}"])
        elif cmd == "r":
            engine.realloc(ids[t[1]], int(t[2]))
        elif cmd == "rn":
            for i in range(1, int(t[2]) + 1):
                if f"{t[1]}{i}" in ids:
                    engine.realloc(ids[f"{t[1]}{i}"], int(t[3]))
        else:
            raise ValueError(f"unknown op {line!r}")


def heap_state(sc: dict) -> tuple[dict, list[dict], bool]:
    e = Engine(sc["capacity"], sc["strategy"], timing=False)
    try:
        run_ops(e, sc["ops"])
        valid, _ = e.validate()
        return e.stats(), e.snapshot(), valid
    finally:
        e.close()


def eval_heap_scenario(sc: dict) -> dict:
    stats, blocks, valid = heap_state(sc)
    diag = diagnose_heap(stats, blocks, heap_valid=valid)
    got = {f.id for f in diag.findings}
    miss = [x for x in sc["expect"]["must_have"] if x not in got]
    extra = [x for x in sc["expect"]["must_not_have"] if x in got]
    return {"id": sc["id"], "passed": valid and not miss and not extra, "heap_valid": valid, "findings": sorted(got),
            "missing_expected": miss, "unexpected_present": extra}


def _render(text: str, facts: dict) -> str:
    import re
    def sub(m):
        kind, key = m.group(1), m.group(2)
        v = facts[key]
        return f"{v * 100:.1f}%" if kind == "pct" else f"{v:,}" if isinstance(v, int) else str(v)
    return re.sub(r"\{(fact|pct):([\w.]+)\}", sub, text)


def build_input(sc: dict) -> AnalysisInput:
    stats, blocks, valid = heap_state(sc)
    diag = diagnose_heap(stats, blocks, heap_valid=valid)
    keys = ("capacity_bytes", "free_bytes", "largest_free_block", "free_block_count", "external_fragmentation",
            "alloc_failures", "alloc_fail_fragmented", "alloc_fail_capacity", "memory_utilization", "metadata_bytes")
    return AnalysisInput(kind="simulation", facts={k: stats[k] for k in keys}, findings=diag.findings)


def eval_guardrail_case(case: dict, scenarios: dict[str, dict]) -> dict:
    inp = build_input(scenarios[case["scenario"]])
    if case.get("generate") == "offline":
        analysis = OfflineProvider().generate(inp)
        problems = check(analysis, inp)
    else:
        raw = json.loads(_render(json.dumps(case["output"]), inp.facts))
        try:
            analysis = AIAnalysis.model_validate(raw)
            problems = check(analysis, inp)
        except Exception as exc:  # schema violations count as rejection
            problems = [f"schema: {type(exc).__name__}"]
    accepted = not problems
    return {"id": case["id"], "expected": case["expect"], "passed": accepted == (case["expect"] == "accept"),
            "accepted": accepted, "problems": problems}


def run_all() -> dict:
    heap = load_heap_scenarios()
    by_id = {s["id"]: s for s in heap}
    heap_results = [eval_heap_scenario(s) for s in heap]
    guard_results = [eval_guardrail_case(c, by_id) for c in load_guardrail_cases()]
    rules_seen = sorted({f for r in heap_results for f in r["findings"]})
    return {
        "heap_scenarios": {"total": len(heap_results), "passed": sum(r["passed"] for r in heap_results), "results": heap_results},
        "guardrail_cases": {"total": len(guard_results), "passed": sum(r["passed"] for r in guard_results), "results": guard_results},
        "rules_triggered_at_least_once": rules_seen,
    }

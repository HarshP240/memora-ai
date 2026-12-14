"""Glue: measured data -> deterministic findings -> (optional) AI narrative."""
from __future__ import annotations

from typing import Any

from sqlalchemy.orm import Session

from app.ai.models import AnalysisInput
from app.ai.service import AIService
from app.core.errors import Conflict
from app.diagnostics.benchmark_rules import diagnose_benchmark
from app.diagnostics.models import Diagnostics
from app.diagnostics.rules import diagnose_heap
from app.services.benchmark_service import BenchmarkService
from app.services.simulation_service import SimulationService

SIM_FACTS = ("capacity_bytes", "free_bytes", "largest_free_block", "free_block_count", "block_count", "active_allocations",
             "allocated_capacity_bytes", "requested_bytes", "metadata_bytes", "internal_fragmentation_bytes",
             "external_fragmentation", "internal_fragmentation_ratio", "memory_utilization", "alloc_attempts",
             "alloc_failures", "alloc_fail_capacity", "alloc_fail_fragmented", "free_errors", "rejected_requests",
             "avg_blocks_searched", "realloc_moved", "realloc_in_place")
BENCH_FACTS = ("alloc_failures", "alloc_fail_capacity", "alloc_fail_fragmented", "external_fragmentation",
               "memory_utilization", "avg_blocks_searched")


class AnalysisService:
    def __init__(self, sims: SimulationService, benches: BenchmarkService, ai: AIService):
        self._sims, self._benches, self._ai = sims, benches, ai

    # ------------------------------------------------------------------ simulations
    def simulation_diagnostics(self, db: Session, sim_id: str) -> tuple[Diagnostics, dict[str, Any]]:
        snap = self._sims.snapshot(db, sim_id)
        valid = self._sims.validate(db, sim_id)["valid"]
        return diagnose_heap(snap["stats"], snap["blocks"], heap_valid=valid), snap["stats"]

    def simulation_analysis(self, db: Session, sim_id: str, use_ai: bool) -> dict[str, Any]:
        diag, stats = self.simulation_diagnostics(db, sim_id)
        inp = AnalysisInput(kind="simulation", facts={k: stats[k] for k in SIM_FACTS}, findings=diag.findings)
        return {"diagnostics": diag, "narrative": self._ai.analyze(inp, use_ai)}

    # ------------------------------------------------------------------ benchmarks
    def _completed(self, db: Session, run_id: str) -> dict[str, Any]:
        run = self._benches.get(db, run_id)
        if run["status"] != "completed":
            raise Conflict("Only completed benchmark runs can be analysed.")
        return run

    def benchmark_diagnostics(self, db: Session, run_id: str) -> Diagnostics:
        return diagnose_benchmark(self._completed(db, run_id))

    def benchmark_analysis(self, db: Session, run_id: str, use_ai: bool) -> dict[str, Any]:
        run = self._completed(db, run_id)
        diag = diagnose_benchmark(run)
        facts: dict[str, float | int | str] = {"workload": run["workload"], "seed": run["seed"], "repetitions": run["repetitions"],
                                               "num_ops": run["config"]["num_ops"], "capacity_bytes": run["config"]["capacity"]}
        for r in run["results"]:
            for k in BENCH_FACTS:
                facts[f"{r['strategy']}.{k}"] = r["metrics"][k]
            facts[f"{r['strategy']}.skipped"] = r["skipped"]
        inp = AnalysisInput(kind="benchmark", facts=facts, findings=diag.findings)
        return {"diagnostics": diag, "narrative": self._ai.analyze(inp, use_ai)}

    def ai_status(self) -> dict[str, Any]:
        return self._ai.status()

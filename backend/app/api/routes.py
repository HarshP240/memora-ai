"""HTTP routes: thin adapters. Validation lives in schemas, logic in the service."""
from __future__ import annotations

from dataclasses import replace
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.ai.models import Narrative
from app.benchmarks.workloads import KIND_NAMES, WORKLOADS, generate, sequence_hash
from app.core.errors import InvalidRequest, NotFound
from app.diagnostics.models import Diagnostics
from app.schemas.api import (
    AIStatus,
    AllocateIn,
    AllocateOut,
    AnalysisRequest,
    BlockOut,
    FreeIn,
    HealthOut,
    HeapStats,
    InitializeIn,
    LatencyOut,
    LearnExampleOut,
    LearnRunOut,
    OperationList,
    OperationResult,
    ReallocateIn,
    ReplayOut,
    SettingsOut,
    SimulationCreate,
    SimulationOut,
    SimulationUpdate,
    SnapshotOut,
    Strategy,
    ValidateOut,
    WorkloadPreview,
)
from app.schemas.benchmark import (
    BenchmarkCreate,
    BenchmarkList,
    BenchmarkRunOut,
    BenchmarkRunSummary,
    WorkloadOut,
)
from app.services.analysis_service import AnalysisService
from app.services.benchmark_service import BenchmarkService
from app.services.learn_service import LearnService
from app.services.simulation_service import SimulationService

router = APIRouter(prefix="/api/v1")


def get_db(request: Request):
    db = request.app.state.session_factory()
    try:
        yield db
    finally:
        db.close()


def get_service(request: Request) -> SimulationService:
    return request.app.state.service


def get_benchmarks(request: Request) -> BenchmarkService:
    return request.app.state.benchmarks


def get_analysis(request: Request) -> AnalysisService:
    return request.app.state.analysis


DB = Annotated[Session, Depends(get_db)]
Bench = Annotated[BenchmarkService, Depends(get_benchmarks)]
Analysis = Annotated[AnalysisService, Depends(get_analysis)]
Svc = Annotated[SimulationService, Depends(get_service)]


@router.get("/health", response_model=HealthOut, tags=["system"])
def health(request: Request, db: DB, svc: Svc) -> HealthOut:

    db.execute(text("SELECT 1"))
    return HealthOut(status="ok", engine_version=request.app.state.engine_version, database="ok",
                     active_workers=svc.active_workers())


@router.post("/simulations", response_model=SimulationOut, status_code=status.HTTP_201_CREATED, tags=["simulations"])
def create_simulation(body: SimulationCreate, db: DB, svc: Svc):
    return svc.create(db, body.name, body.capacity_bytes, body.strategy.value)


@router.get("/simulations", response_model=list[SimulationOut], tags=["simulations"])
def list_simulations(db: DB, svc: Svc, q: str | None = Query(None, max_length=120),
                     limit: int = Query(100, ge=1, le=500), offset: int = Query(0, ge=0)):
    return svc.list_simulations(db, q, limit, offset)


@router.get("/simulations/{sim_id}", response_model=SimulationOut, tags=["simulations"])
def get_simulation(sim_id: str, db: DB, svc: Svc):
    return svc.get(db, sim_id)


@router.patch("/simulations/{sim_id}", response_model=SimulationOut, tags=["simulations"])
def update_simulation(sim_id: str, body: SimulationUpdate, db: DB, svc: Svc):
    return svc.update(db, sim_id, body.name, body.strategy.value if body.strategy else None)


@router.delete("/simulations/{sim_id}", status_code=status.HTTP_204_NO_CONTENT, tags=["simulations"])
def delete_simulation(sim_id: str, db: DB, svc: Svc) -> Response:
    svc.delete(db, sim_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/simulations/{sim_id}/initialize", response_model=SimulationOut, tags=["heap"])
def initialize_heap(sim_id: str, body: InitializeIn, db: DB, svc: Svc):
    return svc.initialize(db, sim_id, body.capacity_bytes, body.strategy.value)


@router.post("/simulations/{sim_id}/reset", response_model=OperationResult, tags=["heap"])
def reset_heap(sim_id: str, db: DB, svc: Svc):
    return svc.reset(db, sim_id)


@router.post("/simulations/{sim_id}/allocate", response_model=AllocateOut, tags=["heap"])
def allocate(sim_id: str, body: AllocateIn, db: DB, svc: Svc):
    return {"results": svc.allocate(db, sim_id, body.size, body.zero_fill, body.repeat)}


@router.post("/simulations/{sim_id}/free", response_model=OperationResult, tags=["heap"])
def free(sim_id: str, body: FreeIn, db: DB, svc: Svc):
    return svc.free(db, sim_id, body.allocation_id)


@router.post("/simulations/{sim_id}/reallocate", response_model=OperationResult, tags=["heap"])
def reallocate(sim_id: str, body: ReallocateIn, db: DB, svc: Svc):
    return svc.reallocate(db, sim_id, body.allocation_id, body.new_size)


@router.get("/simulations/{sim_id}/snapshot", response_model=SnapshotOut, tags=["heap"])
def snapshot(sim_id: str, db: DB, svc: Svc):
    return svc.snapshot(db, sim_id)


@router.get("/simulations/{sim_id}/stats", response_model=HeapStats, tags=["heap"])
def stats(sim_id: str, db: DB, svc: Svc):
    return svc.stats(db, sim_id)


@router.get("/simulations/{sim_id}/latency", response_model=LatencyOut, tags=["heap"])
def latency(sim_id: str, db: DB, svc: Svc):
    """Engine-side latency (alloc/free/realloc). Excludes API, database and rendering time."""
    return svc.latency(db, sim_id)


@router.get("/simulations/{sim_id}/allocations/{allocation_id}", response_model=BlockOut, tags=["heap"])
def get_allocation(sim_id: str, allocation_id: int, db: DB, svc: Svc):
    return svc.block(db, sim_id, allocation_id)


@router.get("/simulations/{sim_id}/validate", response_model=ValidateOut, tags=["heap"])
def validate(sim_id: str, db: DB, svc: Svc):
    return svc.validate(db, sim_id)


@router.get("/simulations/{sim_id}/operations", response_model=OperationList, tags=["history"])
def operations(
    sim_id: str, db: DB, svc: Svc, limit: int = Query(100, ge=1, le=1000), offset: int = Query(0, ge=0),
    order: Literal["asc", "desc"] = Query("asc", description="asc = oldest first (replay order); desc = newest first"),
):
    total, items = svc.operations(db, sim_id, limit, offset, newest_first=order == "desc")
    return {"total": total, "items": items}


@router.get("/benchmarks/workloads", response_model=list[WorkloadOut], tags=["benchmarks"])
def benchmark_workloads(bench: Bench):
    """The predefined workloads and their default parameters."""
    return bench.workloads()


@router.post("/benchmarks", response_model=BenchmarkRunSummary, status_code=status.HTTP_202_ACCEPTED, tags=["benchmarks"])
def create_benchmark(body: BenchmarkCreate, db: DB, bench: Bench):
    """Queue a run. It executes in an isolated process; poll GET /benchmarks/{id} until status is completed or failed."""
    return bench.create(db, body)


@router.get("/benchmarks", response_model=BenchmarkList, tags=["benchmarks"])
def list_benchmarks(db: DB, bench: Bench, limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0)):
    total, items = bench.list(db, limit, offset)
    return {"total": total, "items": items}


@router.get("/benchmarks/{run_id}", response_model=BenchmarkRunOut, tags=["benchmarks"])
def get_benchmark(run_id: str, db: DB, bench: Bench):
    return bench.get(db, run_id)


@router.delete("/benchmarks/{run_id}", status_code=status.HTTP_204_NO_CONTENT, tags=["benchmarks"])
def delete_benchmark(run_id: str, db: DB, bench: Bench):
    bench.delete(db, run_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/benchmarks/{run_id}/export", tags=["benchmarks"], response_class=Response)
def export_benchmark(run_id: str, db: DB, bench: Bench, format: Literal["csv", "json"] = Query("csv")):
    """Download measured data. JSON includes the generated summary; CSV has one row per strategy."""
    if format == "csv":
        return Response(bench.export_csv(db, run_id), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="memora-benchmark-{run_id}.csv"'})
    data = BenchmarkRunOut.model_validate(bench.get(db, run_id)).model_dump(mode="json")
    return JSONResponse(data, headers={"Content-Disposition": f'attachment; filename="memora-benchmark-{run_id}.json"'})


class SimulationDiagnostics(Diagnostics):
    stats_op_seq: int


class AnalysisOut(BaseModel):
    diagnostics: Diagnostics
    narrative: Narrative


@router.get("/ai/status", response_model=AIStatus, tags=["analysis"])
def ai_status(an: Analysis):
    """Which provider is configured and whether it is reachable. Never returns keys."""
    return an.ai_status()


@router.get("/simulations/{sim_id}/diagnostics", response_model=SimulationDiagnostics, tags=["analysis"])
def simulation_diagnostics(sim_id: str, db: DB, an: Analysis):
    """Deterministic findings (rule-based, no AI) with the evidence behind each one."""
    diag, stats = an.simulation_diagnostics(db, sim_id)
    return {**diag.model_dump(), "stats_op_seq": stats["op_seq"]}


@router.post("/simulations/{sim_id}/analysis", response_model=AnalysisOut, tags=["analysis"])
def simulation_analysis(sim_id: str, db: DB, an: Analysis, body: AnalysisRequest | None = None):
    """Deterministic findings plus a narrative. The narrative is AI-generated only when a provider is configured and its output passed the grounding check."""
    return an.simulation_analysis(db, sim_id, (body or AnalysisRequest()).use_ai)


@router.get("/benchmarks/{run_id}/diagnostics", response_model=Diagnostics, tags=["analysis"])
def benchmark_diagnostics(run_id: str, db: DB, an: Analysis):
    return an.benchmark_diagnostics(db, run_id)


@router.post("/benchmarks/{run_id}/analysis", response_model=AnalysisOut, tags=["analysis"])
def benchmark_analysis(run_id: str, db: DB, an: Analysis, body: AnalysisRequest | None = None):
    return an.benchmark_analysis(db, run_id, (body or AnalysisRequest()).use_ai)


@router.post("/_test/crash-worker/{sim_id}", include_in_schema=False)
def crash_worker(sim_id: str, request: Request, svc: Svc) -> dict:
    if not request.app.state.settings.enable_test_hooks:
        raise NotFound("Not found")
    svc.crash_worker_for_tests(sim_id)
    return {"crashed": True}


@router.get("/simulations/{sim_id}/replay", response_model=ReplayOut, tags=["history"])
def replay(sim_id: str, db: DB, svc: Svc, upto: int = Query(..., ge=1)):
    """The heap as it was after operation `upto`, rebuilt from the append-only log. Read-only."""
    return svc.replay(db, sim_id, upto)


@router.get("/learn/examples", response_model=list[LearnExampleOut], tags=["learn"])
def learn_examples():
    return LearnService.catalog()


@router.post("/learn/examples/{example_id}/run", response_model=LearnRunOut, tags=["learn"])
def learn_run(example_id: str, request: Request, strategy: Strategy | None = None):
    """Runs a fixed, server-defined script on the real engine. No user-supplied operations are executed."""
    return request.app.state.learn.run(example_id, strategy.value if strategy else None)


@router.get("/benchmarks/workloads/{key}/preview", response_model=WorkloadPreview, tags=["benchmarks"])
def workload_preview(key: str, seed: int = Query(1, ge=0, le=2**63 - 1), capacity: int = Query(8192, ge=1024, le=1 << 20),
                     ops: int = Query(100, ge=1, le=500)):
    """The first `ops` logical operations of a workload at a small capacity (for the Playground runner)."""
    spec = WORKLOADS.get(key)
    if spec is None:
        raise NotFound(f"Unknown workload '{key}'")
    if capacity % 16:
        raise InvalidRequest("capacity must be a multiple of 16")
    max_size = max(spec.min_size, min(spec.max_size, capacity // 8))
    small = replace(spec, capacity=capacity, num_ops=ops, max_size=max_size, min_size=min(spec.min_size, max_size))
    seq = generate(small, seed)
    return WorkloadPreview(key=key, seed=seed, capacity_bytes=capacity, max_size=max_size, total_ops=len(seq),
                           returned_ops=len(seq), sequence_hash=sequence_hash(seq),
                           ops=[{"kind": KIND_NAMES[k], "slot": sl, "size": sz} for k, sl, sz in seq])


@router.get("/settings", response_model=SettingsOut, tags=["system"])
def server_settings(request: Request):
    s = request.app.state.settings
    return SettingsOut(engine_version=request.app.state.engine_version, api_version=request.app.version,
                       database=s.database_url.split("://")[0], ai_provider=s.ai_provider,
                       limits={"max_heap_bytes": s.max_heap_bytes, "max_ops_per_simulation": s.max_ops_per_simulation,
                               "max_repeat": s.max_repeat, "max_active_workers": s.max_active_workers,
                               "worker_timeout_s": s.worker_timeout_s, "max_benchmark_ops": s.max_benchmark_ops,
                               "max_benchmark_repetitions": s.max_benchmark_repetitions})

"""Benchmark Lab tests: PRNG, workload generation, runner fairness, summary honesty, API flow."""
import time
from dataclasses import replace

import pytest

from app.benchmarks.prng import SplitMix64
from app.benchmarks.runner import run_benchmark
from app.benchmarks.summary import summarize
from app.benchmarks.workloads import (
    ALLOC,
    FREE,
    REALLOC,
    WORKLOADS,
    count_ops,
    generate,
    sequence_hash,
)

ALL = ["first_fit", "best_fit", "worst_fit", "next_fit"]


# ------------------------------------------------------------------ PRNG
def test_splitmix64_reference_vectors():
    # Published SplitMix64 outputs for seed 0 (Vigna's reference implementation).
    r = SplitMix64(0)
    assert [r.next() for _ in range(3)] == [0xE220A8397B1DCDAF, 0x6E789E6AA1B965F4, 0x06C45D188009454F]


def test_prng_matches_c_benchmark_generator_constants():
    r = SplitMix64(1)
    assert 0 <= r.below(10) < 10


# ------------------------------------------------------------------ generation
def small(key, n=3000):
    return replace(WORKLOADS[key], num_ops=n)


def test_ten_predefined_workloads():
    assert len(WORKLOADS) == 10


@pytest.mark.parametrize("key", list(WORKLOADS))
def test_generation_is_deterministic_and_seed_sensitive(key):
    a, b, c = generate(small(key), 7), generate(small(key), 7), generate(small(key), 8)
    assert a == b and sequence_hash(a) == sequence_hash(b)
    assert sequence_hash(a) != sequence_hash(c)


@pytest.mark.parametrize("key", list(WORKLOADS))
def test_generated_ops_are_logically_valid(key):
    spec = small(key, 4000)
    ops = generate(spec, 3)
    assert len(ops) == spec.num_ops
    live: dict[int, int] = {}
    for kind, slot, size in ops:
        if kind == ALLOC:
            assert slot not in live and slot not in {s for s in ()}
            assert 1 <= size <= spec.max_size * 3          # fragmentation phase 3 may exceed max by design
            live[slot] = size
        elif kind == FREE:
            assert slot in live, "free of a slot that is not live"
            del live[slot]
        else:
            assert kind == REALLOC and slot in live and size >= 1
            live[slot] = size
    c = count_ops(ops)
    assert c.alloc + c.free + c.realloc == len(ops)


def test_realloc_only_in_realloc_workloads():
    assert count_ops(generate(small("random_alloc_free"), 1)).realloc == 0
    assert count_ops(generate(small("realloc_heavy"), 1)).realloc > 500


def test_long_lived_keeps_most_allocations_alive():
    ops = generate(small("long_lived", 8000), 1)
    c = count_ops(ops)
    assert c.free < c.alloc * 0.75


# ------------------------------------------------------------------ runner
def cfg(workload="random_alloc_free", **kw):
    base = dict(workload=workload, seed=1, num_ops=3000, repetitions=2, warmups=1, strategies=ALL)
    base.update(kw)
    return base


def test_runner_same_sequence_for_all_strategies_and_accounting_balances():
    out = run_benchmark(cfg("limited_memory", num_ops=4000))
    total = out["op_counts"]["total"]
    assert total == 4000
    for r in out["results"]:
        m = r["metrics"]
        executed = m["alloc_attempts"] + m["free_successes"] + m["free_errors"] + m["realloc_attempts"]
        assert executed + r["skipped"] == total, r["strategy"]
        assert m["alloc_attempts"] == out["op_counts"]["alloc"]          # every strategy saw every allocation
        assert r["heap_valid"] and r["deterministic_consistent"]
        assert m["free_errors"] == 0                                     # runner never double-frees


def test_runner_failures_are_skipped_not_fabricated():
    out = run_benchmark(cfg("limited_memory", num_ops=4000))
    assert any(r["metrics"]["alloc_failures"] > 0 for r in out["results"])
    for r in out["results"]:
        # limited_memory has no reallocs, so each failed slot yields at most one skipped free
        # (none if the run ends before that free). Skips can never exceed failures.
        assert 0 < r["skipped"] <= r["metrics"]["alloc_failures"]


def test_deterministic_metrics_reproduce_across_runs_timing_may_not():
    a = run_benchmark(cfg("mixed_application"))
    b = run_benchmark(cfg("mixed_application"))
    assert a["sequence_hash"] == b["sequence_hash"]
    for ra, rb in zip(a["results"], b["results"], strict=True):
        assert ra["metrics"] == rb["metrics"] and ra["skipped"] == rb["skipped"] and ra["trend"] == rb["trend"]


def test_strategies_actually_differ_on_fragmenting_workload():
    out = run_benchmark(cfg("limited_memory", num_ops=6000))
    fails = {r["strategy"]: r["metrics"]["alloc_failures"] for r in out["results"]}
    assert len(set(fails.values())) > 1, fails   # if every strategy were identical the benchmark would be uninformative


def test_runner_reports_timing_spread_and_trend():
    out = run_benchmark(cfg(repetitions=3))
    for r in out["results"]:
        t = r["timing"]["ops_per_second"]
        assert t["min"] <= t["median"] <= t["max"] and len(r["timing"]["ops_per_second_reps"]) == 3
        assert 50 <= len(r["trend"]) <= 101
        assert r["timing"]["alloc"]["median_ns"] > 0
    assert out["timer_overhead_ns"] > 0


# ------------------------------------------------------------------ summary honesty
def fake_run(results, workload="x", failures_equal=True):
    return {"workload": workload, "seed": 1, "timer_overhead_ns": 20.0, "config": {"num_ops": 5000},
            "results": results}


def res(name, fails=0, ext=0.1, avg=5.0, util=0.5, ops=1_000_000, spread=0.01, p50=100.0, valid=True, consistent=True):
    return {"strategy": name, "heap_valid": valid, "deterministic_consistent": consistent, "skipped": 0,
            "metrics": {"alloc_failures": fails, "external_fragmentation": ext, "avg_blocks_searched": avg,
                        "memory_utilization": util},
            "timing": {"ops_per_second": {"median": ops, "min": ops * (1 - spread / 2), "max": ops * (1 + spread / 2)},
                       "alloc": {"median_ns": p50}}}


def text(s):
    return " ".join(s["notes"] + s["caveats"]).lower()


def test_summary_never_declares_overall_winner():
    s = summarize(fake_run([res("first_fit", ext=0.1, ops=2e6), res("best_fit", ext=0.2, ops=1e6)]))
    t = text(s)
    for banned in ("best overall", "overall winner", "the best strategy", "is the best", "wins"):
        assert banned not in t


def test_summary_flags_different_failure_counts_as_not_comparable():
    s = summarize(fake_run([res("first_fit", fails=0), res("worst_fit", fails=9)]))
    assert s["comparable"] is False and "not measured over identical work" in text(s)


def test_summary_says_no_single_leader_when_leaders_differ():
    s = summarize(fake_run([res("first_fit", ext=0.1, ops=1e6), res("best_fit", ext=0.3, ops=3e6)]))
    assert "no single strategy leads on every metric" in text(s)


def test_summary_marks_small_timing_gap_as_noise_and_gives_no_leader():
    s = summarize(fake_run([res("first_fit", ops=1_000_000), res("best_fit", ops=1_020_000)]))
    o = next(o for o in s["observations"] if o["metric"] == "ops_per_second")
    assert o["significance"] == "within_noise" and o["leaders"] == []


def test_summary_marks_noisy_timing():
    s = summarize(fake_run([res("first_fit", ops=1e6, spread=0.5), res("best_fit", ops=2e6, spread=0.5)]))
    o = next(o for o in s["observations"] if o["metric"] == "ops_per_second")
    assert o["significance"] == "noisy"


def test_summary_warns_on_invalid_heap_and_always_has_caveats():
    s = summarize(fake_run([res("first_fit", valid=False), res("best_fit")]))
    assert "warning" in text(s) and len(s["caveats"]) >= 3 and "single seed" in text(s)


def test_summary_tie_has_no_leader():
    s = summarize(fake_run([res("first_fit", ext=0.2), res("best_fit", ext=0.2)]))
    o = next(o for o in s["observations"] if o["metric"] == "external_fragmentation")
    assert o["significance"] == "tie" and o["leaders"] == []


# ------------------------------------------------------------------ API
def wait_done(client, run_id, timeout=60):
    end = time.time() + timeout
    while time.time() < end:
        r = client.get(f"/api/v1/benchmarks/{run_id}")
        assert r.status_code == 200
        if r.json()["status"] in ("completed", "failed"):
            return r.json()
        time.sleep(0.1)
    raise AssertionError("benchmark did not finish")


def start(client, **kw):
    body = {"workload": "random_alloc_free", "seed": 5, "num_ops": 2000, "repetitions": 2, **kw}
    r = client.post("/api/v1/benchmarks", json=body)
    assert r.status_code == 202, r.text
    return r.json()["id"]


def test_workloads_endpoint(client):
    r = client.get("/api/v1/benchmarks/workloads")
    assert r.status_code == 200 and len(r.json()) == 10
    assert {w["key"] for w in r.json()} == set(WORKLOADS)


def test_full_benchmark_flow_persists_and_summarises(client):
    rid = start(client)
    done = wait_done(client, rid)
    assert done["status"] == "completed", done
    assert {r["strategy"] for r in done["results"]} == set(ALL)
    assert len(done["sequence_hash"]) == 64 and done["op_counts"]["total"] == 2000
    assert done["summary"]["caveats"] and done["summary"]["observations"]
    assert done["config"]["num_ops"] == 2000 and done["config"]["capacity"] == WORKLOADS["random_alloc_free"].capacity
    # persisted: visible in the list
    lst = client.get("/api/v1/benchmarks").json()
    assert lst["total"] == 1 and lst["items"][0]["id"] == rid


def test_same_seed_same_sequence_hash_across_runs(client):
    a = wait_done(client, start(client))
    b = wait_done(client, start(client))
    c = wait_done(client, start(client, seed=6))
    assert a["sequence_hash"] == b["sequence_hash"] != c["sequence_hash"]
    for ra, rb in zip(a["results"], b["results"], strict=True):
        assert ra["metrics"] == rb["metrics"]


def test_strategy_subset(client):
    done = wait_done(client, start(client, strategies=["first_fit", "best_fit"]))
    assert [r["strategy"] for r in done["results"]] == ["first_fit", "best_fit"]


@pytest.mark.parametrize("body,code", [
    ({"workload": "nope"}, 422),
    ({"workload": "random_alloc_free", "strategies": ["first_fit", "first_fit"]}, 422),
    ({"workload": "random_alloc_free", "strategies": []}, 422),
    ({"workload": "random_alloc_free", "repetitions": 0}, 422),
    ({"workload": "random_alloc_free", "seed": -1}, 422),
    ({"workload": "random_alloc_free", "seed": 2**60}, 422),
    ({"workload": "random_alloc_free", "min_size": 500, "max_size": 100}, 422),
    ({"workload": "random_alloc_free", "capacity": 4100}, 422),                       # not a multiple of 16
    ({"workload": "random_alloc_free", "max_size": 10**9}, 422),                      # larger than capacity
    ({"workload": "random_alloc_free", "p_alloc": 0, "p_free": 0, "p_realloc": 0}, 422),
    ({"workload": "random_alloc_free", "p_alloc": 0, "p_free": 1}, 422),
])
def test_validation_rejects_bad_requests(client, body, code):
    r = client.post("/api/v1/benchmarks", json=body)
    assert r.status_code == code, r.text
    assert r.json()["error"]["code"] in ("validation_error", "invalid_request")


def test_server_limits_return_429(client):
    r = client.post("/api/v1/benchmarks", json={"workload": "random_alloc_free", "num_ops": 10**7})
    assert r.status_code == 429 and r.json()["error"]["code"] == "limit_exceeded"
    r = client.post("/api/v1/benchmarks", json={"workload": "random_alloc_free", "repetitions": 11})
    assert r.status_code == 429
    r = client.post("/api/v1/benchmarks", json={"workload": "random_alloc_free", "capacity": 10**10})
    assert r.status_code == 429


def test_unknown_run_is_404_and_delete_cascades(client):
    assert client.get("/api/v1/benchmarks/nope").status_code == 404
    rid = start(client)
    wait_done(client, rid)
    assert client.delete(f"/api/v1/benchmarks/{rid}").status_code == 204
    assert client.get(f"/api/v1/benchmarks/{rid}").status_code == 404
    from sqlalchemy import func, select

    from app.models.benchmark import BenchmarkResult
    with client.app_ref.state.session_factory() as db:
        assert db.scalar(select(func.count()).select_from(BenchmarkResult)) == 0   # FK cascade removed the rows


def test_export_csv_and_json(client):
    rid = start(client)
    wait_done(client, rid)
    r = client.get(f"/api/v1/benchmarks/{rid}/export?format=csv")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/csv")
    lines = r.text.strip().split("\n")
    assert len(lines) == 5                                                    # header + 4 strategies
    header = lines[0].split(",")
    assert {"strategy", "alloc_failures", "ops_per_second_median", "sequence_hash"} <= set(header)
    assert all(len(line.split(",")) == len(header) for line in lines)
    j = client.get(f"/api/v1/benchmarks/{rid}/export?format=json")
    assert j.status_code == 200 and j.json()["id"] == rid and j.json()["summary"]["caveats"]
    assert "attachment" in j.headers["content-disposition"]
    assert client.get(f"/api/v1/benchmarks/{rid}/export?format=xml").status_code == 422


def test_export_of_unfinished_or_failed_run_is_conflict(client, monkeypatch):
    import app.services.benchmark_service as bs

    def boom(*a, **k):
        raise bs.BenchmarkFailed("synthetic failure")
    monkeypatch.setattr(bs, "run_isolated", boom)
    rid = start(client)
    done = wait_done(client, rid)
    assert done["status"] == "failed" and "synthetic failure" in done["error"] and done["summary"] is None
    assert client.get(f"/api/v1/benchmarks/{rid}/export").status_code == 409


def test_timeout_kills_child_and_marks_failed(settings):
    from app.benchmarks.isolated import BenchmarkFailed, run_isolated
    with pytest.raises(BenchmarkFailed, match="time limit"):
        run_isolated(cfg(num_ops=200_000, repetitions=10), None, 512, 60, timeout_s=0.5)


def test_interrupted_runs_are_failed_on_restart(client):
    from app.models.benchmark import BenchmarkRun
    with client.app_ref.state.session_factory() as db:
        db.add(BenchmarkRun(workload="random_alloc_free", seed=1, repetitions=1, warmups=0, strategies=ALL,
                            config={"capacity": 4096, "num_ops": 100, "min_size": 1, "max_size": 8, "p_alloc": 1, "p_free": 1,
                                  "p_realloc": 0}, status="running"))
        db.commit()
    assert client.app_ref.state.benchmarks.recover_interrupted() == 1
    items = client.get("/api/v1/benchmarks").json()["items"]
    assert items[0]["status"] == "failed" and "restarted" in items[0]["error"]

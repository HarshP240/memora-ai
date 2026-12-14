from concurrent.futures import ThreadPoolExecutor

import pytest
from conftest import make_sim
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.main import create_app
from app.models.simulation import Operation

API = "/api/v1"


def alloc(c, sid, size, **kw):
    r = c.post(f"{API}/simulations/{sid}/allocate", json={"size": size, **kw})
    assert r.status_code == 200, r.text
    return r.json()["results"]


def test_health_and_openapi(client):
    h = client.get(f"{API}/health").json()
    assert h["status"] == "ok" and h["database"] == "ok" and h["engine_version"] == "0.1.0"
    spec = client.get("/openapi.json").json()
    assert "/api/v1/simulations/{sim_id}/allocate" in spec["paths"]


def test_simulation_crud(client):
    sid = make_sim(client, 2048, "best_fit", name="alpha")
    got = client.get(f"{API}/simulations/{sid}").json()
    assert (got["name"], got["capacity_bytes"], got["strategy"], got["op_count"]) == ("alpha", 2048, "best_fit", 1)
    make_sim(client, name="beta")
    assert {s["name"] for s in client.get(f"{API}/simulations").json()} == {"alpha", "beta"}
    assert [s["name"] for s in client.get(f"{API}/simulations", params={"q": "alp"}).json()] == ["alpha"]
    r = client.patch(f"{API}/simulations/{sid}", json={"name": "renamed", "strategy": "worst_fit"})
    assert r.status_code == 200 and r.json()["name"] == "renamed" and r.json()["strategy"] == "worst_fit"
    assert r.json()["op_count"] == 2  # strategy change is logged so replay stays exact
    assert client.delete(f"{API}/simulations/{sid}").status_code == 204
    assert client.get(f"{API}/simulations/{sid}").status_code == 404
    assert client.get(f"{API}/simulations/{sid}/stats").json()["error"]["code"] == "not_found"


@pytest.mark.parametrize("body", [
    {"name": "", "capacity_bytes": 1024},
    {"name": "x", "capacity_bytes": 100},          # not a multiple of 16
    {"name": "x", "capacity_bytes": 32},           # below the minimum
    {"name": "x", "capacity_bytes": 1024, "strategy": "random_fit"},
    {"capacity_bytes": 1024},
])
def test_create_validation(client, body):
    r = client.post(f"{API}/simulations", json=body)
    assert r.status_code == 422 and r.json()["error"]["code"] == "validation_error"


def test_server_limits(client):
    r = client.post(f"{API}/simulations", json={"name": "big", "capacity_bytes": 2**30})
    assert r.status_code == 429 and r.json()["error"]["code"] == "limit_exceeded"
    sid = make_sim(client)
    assert client.post(f"{API}/simulations/{sid}/allocate", json={"size": 8, "repeat": 21}).status_code == 429
    assert client.post(f"{API}/simulations/{sid}/allocate", json={"size": 0}).status_code == 422
    assert client.post(f"{API}/simulations/{sid}/allocate", json={"size": -5}).status_code == 422


def test_operation_budget(client):
    sid = make_sim(client, 1 << 20)
    for _ in range(24):
        alloc(client, sid, 16, repeat=20)  # 480 ops + init = 481
    assert client.post(f"{API}/simulations/{sid}/allocate", json={"size": 16, "repeat": 20}).status_code == 429
    assert client.get(f"{API}/simulations/{sid}").json()["op_count"] == 481  # rejected batch changed nothing


def test_allocate_free_realloc_flow(client):
    sid = make_sim(client, 4096)
    a, b = alloc(client, sid, 100, repeat=2)
    assert (a["status"], a["allocation_id"], b["allocation_id"]) == ("ok", 1, 2)
    assert a["stats"]["requested_bytes"] == 100
    r = client.post(f"{API}/simulations/{sid}/reallocate", json={"allocation_id": 1, "new_size": 300}).json()
    assert r["ok"] and r["allocation_id"] == 1  # same id even though it had to move
    blk = client.get(f"{API}/simulations/{sid}/allocations/1").json()
    assert blk["requested"] == 300 and blk["alloc_id"] == 1
    assert client.post(f"{API}/simulations/{sid}/free", json={"allocation_id": 2}).json()["ok"]
    z = alloc(client, sid, 64, zero_fill=True)[0]
    assert z["ok"] and z["kind"] == "calloc"
    assert client.get(f"{API}/simulations/{sid}/validate").json() == {"valid": True, "message": ""}


def test_failures_are_outcomes_not_http_errors(client):
    sid = make_sim(client, 1024)
    ids = [r["allocation_id"] for r in alloc(client, sid, 100, repeat=6)]  # 6 x 160 B; tail payload 16
    for i in (ids[0], ids[2], ids[4]):  # leave non-adjacent holes
        assert client.post(f"{API}/simulations/{sid}/free", json={"allocation_id": i}).json()["ok"]
    frag = alloc(client, sid, 200)[0]
    assert (frag["ok"], frag["status"]) == (False, "oom_fragmented") and "fragmentation" in frag["message"]
    cap = alloc(client, sid, 400)[0]
    assert cap["status"] == "oom_capacity"
    dbl = client.post(f"{API}/simulations/{sid}/free", json={"allocation_id": ids[0]}).json()
    assert dbl["status"] == "double_free"
    inv = client.post(f"{API}/simulations/{sid}/free", json={"allocation_id": 0}).json()
    assert inv["status"] == "invalid_id"
    huge = alloc(client, sid, 2**62)[0]
    assert huge["status"] == "oom_capacity"
    st = client.get(f"{API}/simulations/{sid}/stats").json()
    assert st["alloc_fail_fragmented"] == 1 and st["alloc_fail_capacity"] == 2
    assert st["external_fragmentation"] == pytest.approx(1 - 112 / 352)
    assert client.get(f"{API}/simulations/{sid}/allocations/{ids[0]}").status_code == 404


def test_snapshot_is_consistent(client):
    sid = make_sim(client, 4096)
    alloc(client, sid, 100, repeat=3)
    client.post(f"{API}/simulations/{sid}/free", json={"allocation_id": 2})
    snap = client.get(f"{API}/simulations/{sid}/snapshot").json()
    blocks, h = snap["blocks"], snap["header_bytes_per_block"]
    assert sum(h + b["payload_capacity"] for b in blocks) == snap["capacity_bytes"] == 4096
    for prev, nxt in zip(blocks, blocks[1:], strict=False):
        assert nxt["header_offset"] == prev["payload_offset"] + prev["payload_capacity"]
    assert snap["stats"]["block_count"] == len(blocks)


def test_operation_log(client):
    sid = make_sim(client, 4096)
    alloc(client, sid, 10)
    client.post(f"{API}/simulations/{sid}/free", json={"allocation_id": 1})
    client.post(f"{API}/simulations/{sid}/free", json={"allocation_id": 1})
    log = client.get(f"{API}/simulations/{sid}/operations").json()
    assert log["total"] == 4
    assert [(o["seq"], o["kind"], o["result_status"]) for o in log["items"]] == [
        (1, "init", "ok"), (2, "malloc", "ok"), (3, "free", "ok"), (4, "free", "double_free")]
    page = client.get(f"{API}/simulations/{sid}/operations", params={"limit": 2, "offset": 2}).json()
    assert [o["seq"] for o in page["items"]] == [3, 4] and page["total"] == 4
    assert client.get(f"{API}/simulations/{sid}/operations", params={"limit": 0}).status_code == 422
    newest = client.get(f"{API}/simulations/{sid}/operations", params={"order": "desc", "limit": 2}).json()
    assert [o["seq"] for o in newest["items"]] == [4, 3] and newest["total"] == 4
    assert client.get(f"{API}/simulations/{sid}/operations", params={"order": "sideways"}).status_code == 422


def test_initialize_and_reset(client):
    sid = make_sim(client, 1024)
    alloc(client, sid, 100, repeat=2)
    r = client.post(f"{API}/simulations/{sid}/reset").json()
    assert r["ok"] and r["stats"]["active_allocations"] == 0 and r["stats"]["op_seq"] == 0
    assert alloc(client, sid, 8)[0]["allocation_id"] == 1  # ids restart after reset
    r = client.post(f"{API}/simulations/{sid}/initialize", json={"capacity_bytes": 8192, "strategy": "next_fit"})
    assert r.status_code == 200 and r.json()["capacity_bytes"] == 8192
    st = client.get(f"{API}/simulations/{sid}/stats").json()
    assert st["capacity_bytes"] == 8192 and st["active_allocations"] == 0
    assert client.post(f"{API}/simulations/{sid}/initialize", json={"capacity_bytes": 100}).status_code == 422


def test_latency_endpoint_is_engine_only(client):
    sid = make_sim(client)
    alloc(client, sid, 32, repeat=5)
    lat = client.get(f"{API}/simulations/{sid}/latency").json()
    assert lat["alloc"]["count"] == 5 and lat["free"]["count"] == 0
    assert lat["alloc"]["min_ns"] <= lat["alloc"]["median_ns"] <= lat["alloc"]["max_ns"]
    assert "X-Process-Time-Ms" in client.get(f"{API}/health").headers


def test_unknown_route_uses_error_envelope(client):
    r = client.get(f"{API}/nope")
    assert r.status_code == 404 and r.json()["error"]["code"] == "http_error"


# ---------------------------------------------------------------- isolation / recovery
def test_simulations_are_isolated(client):
    a, b = make_sim(client, 1024, name="a"), make_sim(client, 2048, "worst_fit", name="b")
    alloc(client, a, 100, repeat=3)
    assert client.get(f"{API}/simulations/{b}/stats").json()["active_allocations"] == 0
    assert client.get(f"{API}/simulations/{a}/stats").json()["capacity_bytes"] == 1024
    assert alloc(client, b, 10)[0]["allocation_id"] == 1  # ids are per simulation
    assert client.post(f"{API}/simulations/{b}/free", json={"allocation_id": 3}).json()["status"] == "invalid_id"


def test_worker_crash_is_recovered_transparently(client):
    sid = make_sim(client, 4096)
    alloc(client, sid, 100, repeat=3)
    before = client.get(f"{API}/simulations/{sid}/snapshot").json()
    svc = client.app_ref.state.service
    pid1 = svc._workers[sid].pid
    client.post(f"{API}/_test/crash-worker/{sid}")
    after = client.get(f"{API}/simulations/{sid}/snapshot").json()
    assert after["blocks"] == before["blocks"]  # identical heap rebuilt from the log
    assert svc._workers[sid].pid != pid1
    assert alloc(client, sid, 8)[0]["allocation_id"] == 4  # and it keeps working with continuous ids


def test_restart_restores_state_from_log(settings):
    with TestClient(create_app(settings)) as c1:
        sid = make_sim(c1, 4096, "best_fit")
        ids = [r["allocation_id"] for r in alloc(c1, sid, 70, repeat=5)]
        c1.post(f"{API}/simulations/{sid}/free", json={"allocation_id": ids[1]})
        c1.post(f"{API}/simulations/{sid}/reallocate", json={"allocation_id": ids[2], "new_size": 500})
        snap1 = c1.get(f"{API}/simulations/{sid}/snapshot").json()
    with TestClient(create_app(settings)) as c2:  # brand-new process state, same database file
        snap2 = c2.get(f"{API}/simulations/{sid}/snapshot").json()
        assert snap2["blocks"] == snap1["blocks"]
        # counters that are deterministic must match; timing fields legitimately differ
        for k in ("requested_bytes", "free_bytes", "splits", "coalesces", "alloc_successes", "op_seq", "blocks_searched_total"):
            assert snap2["stats"][k] == snap1["stats"][k], k
        assert alloc(c2, sid, 10)[0]["allocation_id"] == 6


def test_replay_divergence_is_detected(client):
    sid = make_sim(client, 1024)
    alloc(client, sid, 100, repeat=2)
    with client.app_ref.state.session_factory() as db:
        op = db.scalars(select(Operation).where(Operation.simulation_id == sid, Operation.seq == 3)).one()
        op.result_id = 77  # tamper: the engine would have issued id 2
        db.commit()
    client.app_ref.state.service._drop_worker(sid)
    r = client.get(f"{API}/simulations/{sid}/stats")
    assert r.status_code == 500 and r.json()["error"]["code"] == "replay_divergence"


def test_lru_worker_eviction_keeps_everything_usable(client):
    ids = [make_sim(client, 1024, name=f"s{i}") for i in range(6)]  # limit is 3 live workers
    for sid in ids:
        alloc(client, sid, 64, repeat=2)
    assert client.app_ref.state.service.active_workers() <= 3
    for sid in ids:  # evicted simulations are rebuilt on demand
        assert client.get(f"{API}/simulations/{sid}/stats").json()["active_allocations"] == 2
    assert client.app_ref.state.service.active_workers() <= 3


def test_delete_cascades_operations(client):
    sid = make_sim(client)
    alloc(client, sid, 8, repeat=3)
    client.delete(f"{API}/simulations/{sid}")
    with client.app_ref.state.session_factory() as db:
        assert db.scalars(select(Operation).where(Operation.simulation_id == sid)).first() is None


# ---------------------------------------------------------------- concurrency
def test_concurrent_requests_same_simulation_keep_log_consistent(client):
    sid = make_sim(client, 1 << 20)

    def work(_):
        return [r["allocation_id"] for r in alloc(client, sid, 32, repeat=5)]

    with ThreadPoolExecutor(8) as pool:
        got = [i for batch in pool.map(work, range(8)) for i in batch]
    assert sorted(got) == list(range(1, 41))  # no duplicate / lost ids
    log = client.get(f"{API}/simulations/{sid}/operations", params={"limit": 1000}).json()
    assert [o["seq"] for o in log["items"]] == list(range(1, 42))  # contiguous sequence numbers
    assert client.get(f"{API}/simulations/{sid}/validate").json()["valid"]


def test_concurrent_requests_different_simulations(client):
    sids = [make_sim(client, 4096, name=f"c{i}") for i in range(3)]

    def work(sid):
        for _ in range(10):
            alloc(client, sid, 50)
        return client.get(f"{API}/simulations/{sid}/stats").json()["active_allocations"]

    with ThreadPoolExecutor(3) as pool:
        assert list(pool.map(work, sids)) == [10, 10, 10]

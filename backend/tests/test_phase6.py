"""Phase 6: replay, learning scripts, workload preview, settings."""
import pytest

from app.learn.examples import EXAMPLES
from tests.conftest import make_sim

API = "/api/v1"
STRATS = ["first_fit", "best_fit", "worst_fit", "next_fit"]


def _drive(client, sim, n=12):
    ids = []
    for size in (100, 200, 100, 300, 100)[:n]:
        ids.append(client.post(f"{API}/simulations/{sim}/allocate", json={"size": size}).json()["results"][0]["allocation_id"])
    client.post(f"{API}/simulations/{sim}/free", json={"allocation_id": ids[1]})
    client.post(f"{API}/simulations/{sim}/free", json={"allocation_id": ids[3]})
    return ids


def test_replay_final_state_equals_live(client):
    sim = make_sim(client, 4096)
    _drive(client, sim)
    total = client.get(f"{API}/simulations/{sim}").json()["op_count"]
    live = client.get(f"{API}/simulations/{sim}/snapshot").json()
    r = client.get(f"{API}/simulations/{sim}/replay", params={"upto": total})
    assert r.status_code == 200
    body = r.json()
    assert body["snapshot"]["blocks"] == live["blocks"]
    assert body["snapshot"]["stats"]["free_bytes"] == live["stats"]["free_bytes"]
    assert body["total"] == total and body["operation"]["seq"] == total


def test_replay_midway_shows_earlier_heap(client):
    sim = make_sim(client, 4096)
    _drive(client, sim)
    # op 1 = init, ops 2..4 = three allocations
    r = client.get(f"{API}/simulations/{sim}/replay", params={"upto": 4}).json()
    assert r["snapshot"]["stats"]["active_allocations"] == 3
    assert r["operation"]["seq"] == 4
    r1 = client.get(f"{API}/simulations/{sim}/replay", params={"upto": 1}).json()
    assert r1["snapshot"]["stats"]["active_allocations"] == 0


def test_replay_is_read_only(client):
    sim = make_sim(client, 4096)
    _drive(client, sim)
    before = client.get(f"{API}/simulations/{sim}").json()["op_count"]
    snap_before = client.get(f"{API}/simulations/{sim}/snapshot").json()
    client.get(f"{API}/simulations/{sim}/replay", params={"upto": 3})
    assert client.get(f"{API}/simulations/{sim}").json()["op_count"] == before
    assert client.get(f"{API}/simulations/{sim}/snapshot").json() == snap_before


def test_replay_crosses_reinitialisation_and_strategy_change(client):
    sim = make_sim(client, 4096)
    client.post(f"{API}/simulations/{sim}/allocate", json={"size": 64})
    client.post(f"{API}/simulations/{sim}/initialize", json={"capacity_bytes": 2048, "strategy": "best_fit"})
    client.post(f"{API}/simulations/{sim}/allocate", json={"size": 32})
    total = client.get(f"{API}/simulations/{sim}").json()["op_count"]
    live = client.get(f"{API}/simulations/{sim}/snapshot").json()
    r = client.get(f"{API}/simulations/{sim}/replay", params={"upto": total}).json()
    assert r["snapshot"]["capacity_bytes"] == 2048 == live["capacity_bytes"]
    assert r["snapshot"]["blocks"] == live["blocks"]


@pytest.mark.parametrize("upto", [0, -1])
def test_replay_rejects_bad_upto(client, upto):
    sim = make_sim(client)
    assert client.get(f"{API}/simulations/{sim}/replay", params={"upto": upto}).status_code == 422


def test_replay_upto_beyond_log_is_422_and_unknown_sim_404(client):
    sim = make_sim(client)
    r = client.get(f"{API}/simulations/{sim}/replay", params={"upto": 999})
    assert r.status_code == 422 and r.json()["error"]["code"]
    assert client.get(f"{API}/simulations/nope/replay", params={"upto": 1}).status_code == 404


# ---------------------------------------------------------------- learning scripts
def _expect_ok(step, frame):
    stats = frame["snapshot"]["stats"]
    for key, want in step.expect.items():
        if key == "status":
            assert frame["status"] == want, f"{step.label}: status {frame['status']} != {want}"
        elif key.startswith("stats."):
            assert stats[key[6:]] == want, f"{step.label}: {key} = {stats[key[6:]]} != {want}"
        else:
            raise AssertionError(f"unknown expectation key {key}")


@pytest.mark.parametrize("ex", EXAMPLES, ids=lambda e: e.id)
def test_every_learning_script_matches_the_engine(client, ex):
    r = client.post(f"{API}/learn/examples/{ex.id}/run")
    assert r.status_code == 200, r.text
    steps = r.json()["steps"]
    assert len(steps) == len(ex.steps) + 1 and steps[0]["index"] == 0
    for step, frame in zip(ex.steps, steps[1:], strict=True):
        _expect_ok(step, frame)


def test_catalog_lists_all_examples(client):
    got = client.get(f"{API}/learn/examples").json()
    assert [e["id"] for e in got] == [e.id for e in EXAMPLES]


def test_strategy_comparison_places_the_request_differently(client):
    placed = {}
    for s in STRATS:
        steps = client.post(f"{API}/learn/examples/strategy_comparison/run", params={"strategy": s}).json()["steps"]
        last = steps[-1]
        blk = [b for b in last["snapshot"]["blocks"] if b["alloc_id"] == last["alloc_id"]][0]
        placed[s] = blk["header_offset"]
    # a is 112+48; b's hole starts right after it. Tail starts after e. Worst fit = d's (larger) hole.
    assert placed["first_fit"] == 160
    assert placed["worst_fit"] == 576
    assert placed["best_fit"] == placed["next_fit"] == 1088
    assert len(set(placed.values())) == 3


def test_unknown_example_404_and_bad_strategy_422(client):
    assert client.post(f"{API}/learn/examples/nope/run").status_code == 404
    assert client.post(f"{API}/learn/examples/splitting/run", params={"strategy": "bogus"}).status_code == 422


# ---------------------------------------------------------------- preview and settings
def test_preview_is_deterministic_and_seed_sensitive(client):
    a = client.get(f"{API}/benchmarks/workloads/random_alloc_free/preview", params={"seed": 5, "ops": 80}).json()
    b = client.get(f"{API}/benchmarks/workloads/random_alloc_free/preview", params={"seed": 5, "ops": 80}).json()
    c = client.get(f"{API}/benchmarks/workloads/random_alloc_free/preview", params={"seed": 6, "ops": 80}).json()
    assert a == b and a["sequence_hash"] != c["sequence_hash"]
    assert a["returned_ops"] == len(a["ops"]) == 80
    assert all(o["size"] <= a["max_size"] for o in a["ops"] if o["kind"] != "free")
    assert a["max_size"] <= a["capacity_bytes"] // 8


def test_preview_validation(client):
    base = f"{API}/benchmarks/workloads"
    assert client.get(f"{base}/nope/preview").status_code == 404
    assert client.get(f"{base}/sequential/preview", params={"capacity": 512}).status_code == 422
    assert client.get(f"{base}/sequential/preview", params={"capacity": 2001}).status_code == 422  # not a multiple of 16
    assert client.get(f"{base}/sequential/preview", params={"ops": 501}).status_code == 422


def test_settings_has_limits_and_no_secrets(client):
    r = client.get(f"{API}/settings")
    assert r.status_code == 200
    body = r.json()
    assert body["limits"]["max_heap_bytes"] > 0
    text = r.text.lower()
    assert "key" not in text.replace("keys", "") and "sqlite:///" not in text and "/home" not in text

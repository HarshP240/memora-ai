"""Diagnostics + analysis endpoints, end to end through the real engine worker."""
import json
import time

import pytest
from conftest import make_sim

from app.ai.providers import AnthropicProvider
from app.ai.service import AIService
from tests.test_ai import GOOD, KEY, FakeAnthropic  # noqa: F401  (fake transport reused)

API = "/api/v1"


def alloc(client, sid, size, repeat=1):
    out = []
    while repeat > 0:                                    # the test server limits `repeat` to 20 per call
        n = min(repeat, 20)
        r = client.post(f"{API}/simulations/{sid}/allocate", json={"size": size, "repeat": n})
        assert r.status_code == 200, r.text
        out += r.json()["results"]
        repeat -= n
    return out


def fragmented_sim(client):
    sid = make_sim(client, capacity=8192)
    res = alloc(client, sid, 100, repeat=50)
    for r in res[1::2]:
        client.post(f"{API}/simulations/{sid}/free", json={"allocation_id": r["allocation_id"]})
    assert alloc(client, sid, 500)[0]["ok"] is False
    return sid


def test_ai_status_defaults_to_offline(client):
    r = client.get(f"{API}/ai/status")
    assert r.status_code == 200 and r.json()["provider"] == "offline" and r.json()["available"] is True


def test_empty_heap_diagnostics(client):
    sid = make_sim(client)
    r = client.get(f"{API}/simulations/{sid}/diagnostics")
    assert r.status_code == 200
    assert [f["id"] for f in r.json()["findings"]] == ["NO_ACTIVITY"] and r.json()["note"].startswith("Computed by deterministic rules")


def test_fragmented_heap_findings_have_evidence_matching_live_stats(client):
    sid = fragmented_sim(client)
    d = client.get(f"{API}/simulations/{sid}/diagnostics").json()
    stats = client.get(f"{API}/simulations/{sid}/stats").json()
    by = {f["id"]: f for f in d["findings"]}
    assert {"HIGH_EXTERNAL_FRAGMENTATION", "FRAGMENTATION_FAILURES"} <= set(by) and "CAPACITY_FAILURES" not in by
    for f in by.values():
        for e in f["evidence"]:
            if e["metric"] in stats:
                assert e["value"] == stats[e["metric"]], (f["id"], e["metric"])
    assert d["stats_op_seq"] == stats["op_seq"] and sum(b["count"] for b in d["hole_histogram"]) == stats["free_block_count"]


def test_offline_analysis_is_labelled_and_grounded(client):
    sid = fragmented_sim(client)
    r = client.post(f"{API}/simulations/{sid}/analysis", json={})
    assert r.status_code == 200
    body = r.json()
    n = body["narrative"]
    assert n["provider_used"] == "offline" and n["status"] == "ok" and "no AI model" in n["label"] and n["grounding_checked"] is False
    assert {x["finding_id"] for x in n["analysis"]["finding_notes"]} == {f["id"] for f in body["diagnostics"]["findings"]}
    assert n["analysis"]["suggestions"] and n["analysis"]["limitations"]


def test_analysis_body_is_optional(client):
    sid = make_sim(client)
    assert client.post(f"{API}/simulations/{sid}/analysis").status_code == 200


def test_unknown_simulation_is_404(client):
    for path in (f"{API}/simulations/nope/diagnostics",):
        assert client.get(path).status_code == 404
    assert client.post(f"{API}/simulations/nope/analysis", json={}).status_code == 404


def use_fake_ai(client, fake):
    client.app_ref.state.analysis._ai = AIService(client.app_ref.state.settings,
                                                  provider=AnthropicProvider(KEY, "claude-sonnet-5-5", 5, 512, client=fake))


def test_ai_narrative_is_used_when_grounded_and_rejected_when_not(client):
    sid = fragmented_sim(client)
    stats = client.get(f"{API}/simulations/{sid}/stats").json()
    good = json.dumps({"summary": f"External fragmentation is {stats['external_fragmentation'] * 100:.1f}% with {stats['free_block_count']} free blocks.",
                       "finding_notes": [{"finding_id": "HIGH_EXTERNAL_FRAGMENTATION", "explanation": f"Largest free block is {stats['largest_free_block']} bytes."}],
                       "suggestions": [], "limitations": ""})
    fake = FakeAnthropic(good)
    use_fake_ai(client, fake)
    n = client.post(f"{API}/simulations/{sid}/analysis", json={"use_ai": True}).json()["narrative"]
    assert n["provider_used"] == "anthropic" and n["grounding_checked"] is True and "Claude" in n["label"] and len(fake.calls) == 1
    # a hallucinating model is caught and replaced
    use_fake_ai(client, FakeAnthropic(json.dumps({"summary": "98765 allocations failed at 0xdeadbeef.", "finding_notes": [], "suggestions": []})))
    n = client.post(f"{API}/simulations/{sid}/analysis", json={"use_ai": True}).json()["narrative"]
    assert n["status"] == "fallback" and n["provider_used"] == "offline" and "not grounded" in n["fallback_reason"]
    assert "98765" not in json.dumps(n) and "deadbeef" not in json.dumps(n)
    # explicit opt-out never calls the provider
    fake3 = FakeAnthropic(good)
    use_fake_ai(client, fake3)
    client.post(f"{API}/simulations/{sid}/analysis", json={"use_ai": False})
    assert fake3.calls == []


def test_no_endpoint_ever_returns_the_api_key(client):
    use_fake_ai(client, FakeAnthropic(GOOD))
    sid = fragmented_sim(client)
    texts = [client.get(f"{API}/ai/status").text, client.get(f"{API}/health").text,
             client.post(f"{API}/simulations/{sid}/analysis", json={}).text, client.get(f"{API}/simulations/{sid}/diagnostics").text,
             client.get("/openapi.json").text]
    assert all(KEY not in t for t in texts)


def wait_done(client, rid):
    end = time.time() + 60
    while time.time() < end:
        j = client.get(f"{API}/benchmarks/{rid}").json()
        if j["status"] in ("completed", "failed"):
            return j
        time.sleep(0.1)
    raise AssertionError("timeout")


def bench(client, **kw):
    r = client.post(f"{API}/benchmarks", json={"workload": "limited_memory", "seed": 3, "num_ops": 3000, "repetitions": 2, **kw})
    assert r.status_code == 202, r.text
    return wait_done(client, r.json()["id"])


def test_benchmark_diagnostics_and_analysis(client):
    run = bench(client)
    assert run["status"] == "completed"
    d = client.get(f"{API}/benchmarks/{run['id']}/diagnostics")
    assert d.status_code == 200
    ids = {f["id"] for f in d.json()["findings"]}
    fails = {r["strategy"]: r["metrics"]["alloc_failures"] for r in run["results"]}
    assert ("BENCH_FAILURES_DIFFER" in ids) == (len(set(fails.values())) > 1)
    for f in d.json()["findings"]:                                     # evidence equals stored measurements
        for e in f["evidence"]:
            if e["metric"].endswith(".alloc_failures"):
                assert e["value"] == fails[e["metric"].split(".")[0]]
    a = client.post(f"{API}/benchmarks/{run['id']}/analysis", json={}).json()
    assert a["narrative"]["provider_used"] == "offline" and a["narrative"]["analysis"]["finding_notes"]
    assert "overall winner" not in json.dumps(a).lower() and "best overall" not in json.dumps(a).lower()


def test_benchmark_analysis_requires_completed_run(client, monkeypatch):
    import app.services.benchmark_service as bs
    monkeypatch.setattr(bs, "run_isolated", lambda *a, **k: (_ for _ in ()).throw(bs.BenchmarkFailed("synthetic")))
    r = client.post(f"{API}/benchmarks", json={"workload": "limited_memory", "num_ops": 500, "repetitions": 1}).json()
    assert wait_done(client, r["id"])["status"] == "failed"
    assert client.get(f"{API}/benchmarks/{r['id']}/diagnostics").status_code == 409
    assert client.post(f"{API}/benchmarks/{r['id']}/analysis", json={}).status_code == 409
    assert client.get(f"{API}/benchmarks/nope/diagnostics").status_code == 404


@pytest.mark.parametrize("workload", ["fragmentation_stress", "mixed_application"])
def test_ai_over_benchmark_is_grounded_with_real_numbers(client, workload):
    """A faithful model restating only measured benchmark numbers is accepted; the facts it was given include every strategy's metrics."""
    run = bench(client, workload=workload, num_ops=2000)
    r0 = run["results"][0]
    good = json.dumps({"summary": f"{r0['strategy']} had {r0['metrics']['alloc_failures']} failed allocations.", "finding_notes": [], "suggestions": [], "limitations": "Single seed."})
    fake = FakeAnthropic(good)
    use_fake_ai(client, fake)
    n = client.post(f"{API}/benchmarks/{run['id']}/analysis", json={"use_ai": True}).json()["narrative"]
    assert n["provider_used"] == "anthropic", n
    sent = json.loads(fake.calls[0]["messages"][0]["content"])
    assert sent["kind"] == "benchmark" and f"{r0['strategy']}.alloc_failures" in sent["facts"] and "sequence_hash" not in json.dumps(sent)

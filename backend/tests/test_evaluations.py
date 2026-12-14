"""Runs the evaluation scenarios (real engine) inside pytest so CI fails if diagnostics or guardrails regress."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "evaluations" / "scripts"))
import evalkit  # noqa: E402

HEAP = evalkit.load_heap_scenarios()
BY_ID = {s["id"]: s for s in HEAP}


def test_there_are_at_least_25_scenarios():
    assert len(HEAP) + len(evalkit.load_guardrail_cases()) >= 25 and len(HEAP) >= 25


def test_scenario_ids_unique_and_expectations_present():
    assert len({s["id"] for s in HEAP}) == len(HEAP)
    assert all(s["expect"]["must_have"] or s["expect"]["must_not_have"] for s in HEAP)


@pytest.mark.parametrize("sc", HEAP, ids=[s["id"] for s in HEAP])
def test_heap_scenario(sc):
    r = evalkit.eval_heap_scenario(sc)
    assert r["passed"], r


@pytest.mark.parametrize("case", evalkit.load_guardrail_cases(), ids=[c["id"] for c in evalkit.load_guardrail_cases()])
def test_guardrail_case(case):
    r = evalkit.eval_guardrail_case(case, BY_ID)
    assert r["passed"], r


def test_every_rule_has_a_positive_and_a_negative_scenario():
    results = {r["id"]: r for r in (evalkit.eval_heap_scenario(s) for s in HEAP)}
    fired = {f for r in results.values() for f in r["findings"]}
    expected_negative = {x for s in HEAP for x in s["expect"]["must_not_have"]}
    for rule in ("HIGH_EXTERNAL_FRAGMENTATION", "FRAGMENTATION_FAILURES", "CAPACITY_FAILURES", "HIGH_INTERNAL_FRAGMENTATION", "HIGH_METADATA_OVERHEAD",
                 "MANY_SMALL_HOLES", "HIGH_UTILIZATION", "HIGH_SEARCH_COST", "REALLOC_MOVES", "INVALID_FREES", "REJECTED_REQUESTS"):
        assert rule in fired, f"{rule} is never triggered by any scenario"
        assert rule in expected_negative, f"{rule} has no scenario asserting it must NOT fire"


# ------------------------------------------------------------------ the paid-LLM script must refuse to spend money implicitly
def _run_llm(args, env):
    import os
    import subprocess
    e = {k: v for k, v in os.environ.items() if "ANTHROPIC" not in k}
    e.update(env)
    script = Path(evalkit.ROOT) / "evaluations" / "scripts" / "run_llm_eval.py"
    return subprocess.run([sys.executable, str(script), *args], capture_output=True, text=True, env=e, timeout=60)


def test_llm_eval_refuses_without_explicit_paid_flag():
    r = _run_llm(["--provider", "anthropic"], {"ANTHROPIC_API_KEY": "sk-ant-fake"})
    assert r.returncode == 2 and "--allow-paid" in r.stderr and "about to make" not in r.stdout


def test_llm_eval_refuses_without_key_even_with_flag():
    r = _run_llm(["--provider", "anthropic", "--allow-paid"], {})
    assert r.returncode == 2 and "no ANTHROPIC_API_KEY" in r.stderr and "about to make" not in r.stdout

#!/usr/bin/env python3
"""Offline evaluation: deterministic diagnostics on real engine state + AI-output guardrails. Free, no network, no LLM.
Writes evaluations/results/offline_eval.json (a measured run, not a claim). Exit code 1 if any scenario fails."""
import json
import platform
import sys
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evalkit  # noqa: E402

if __name__ == "__main__":
    r = evalkit.run_all()
    r["generated_at"] = datetime.now(UTC).isoformat(timespec="seconds")
    r["machine"] = {"python": platform.python_version(), "platform": platform.platform()}
    out = evalkit.ROOT / "evaluations" / "results" / "offline_eval.json"
    out.write_text(json.dumps(r, indent=1))
    h, g = r["heap_scenarios"], r["guardrail_cases"]
    for x in h["results"] + g["results"]:
        if not x["passed"]:
            print("FAIL", x)
    print(f"heap scenarios: {h['passed']}/{h['total']} passed · guardrail cases: {g['passed']}/{g['total']} passed")
    print("rules triggered at least once:", ", ".join(r["rules_triggered_at_least_once"]))
    sys.exit(0 if h["passed"] == h["total"] and g["passed"] == g["total"] else 1)

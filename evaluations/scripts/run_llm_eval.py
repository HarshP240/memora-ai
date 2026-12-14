#!/usr/bin/env python3
"""OPTIONAL evaluation of a real LLM provider on the heap scenarios. Not run by CI, never run implicitly.

  Anthropic (PAID): needs --allow-paid AND ANTHROPIC_API_KEY (or MEMORA_ANTHROPIC_API_KEY) in the environment.
  Ollama (local, free): needs a running Ollama server.

It sends only measured facts and findings (never names or free text), makes at most --max-scenarios calls, prints the
call count BEFORE the first call, and records: accepted-as-grounded vs fell back (with the category of problem).
This measures how often a model stays within the measured data; it does not score prose quality."""
import argparse
import json
import os
import sys
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evalkit  # noqa: E402

from app.ai.service import AIService  # noqa: E402
from app.core.config import Settings  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--provider", choices=["anthropic", "ollama"], required=True)
    ap.add_argument("--allow-paid", action="store_true", help="required for anthropic: confirms you accept API charges")
    ap.add_argument("--max-scenarios", type=int, default=5)
    ap.add_argument("--model", default=None)
    a = ap.parse_args(argv)

    key = os.environ.get("MEMORA_ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_API_KEY")
    if a.provider == "anthropic":
        if not a.allow_paid:
            print("refusing: anthropic calls are billed. Re-run with --allow-paid if you accept the charges.", file=sys.stderr)
            return 2
        if not key:
            print("refusing: no ANTHROPIC_API_KEY / MEMORA_ANTHROPIC_API_KEY in the environment.", file=sys.stderr)
            return 2
    kw: dict = {"ai_provider": a.provider, "ai_max_calls_per_minute": max(a.max_scenarios, 1)}
    if a.provider == "anthropic":
        kw["anthropic_api_key"] = key
        if a.model:
            kw["anthropic_model"] = a.model
    elif a.model:
        kw["ollama_model"] = a.model
    svc = AIService(Settings(_env_file=None, **kw))
    scenarios = [s for s in evalkit.load_heap_scenarios() if s["expect"]["must_have"]][: a.max_scenarios]
    print(f"about to make {len(scenarios)} {a.provider} call(s)", flush=True)
    rows = []
    for sc in scenarios:
        n = svc.analyze(evalkit.build_input(sc))
        rows.append({"scenario": sc["id"], "accepted_as_grounded": n.status == "ok" and n.provider_used == a.provider,
                     "fallback_reason": n.fallback_reason})
    out = {"provider": a.provider, "model": svc.status()["model"], "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
           "calls": len(rows), "accepted": sum(r["accepted_as_grounded"] for r in rows), "rows": rows}
    path = evalkit.ROOT / "evaluations" / "results" / f"llm_eval_{a.provider}.json"
    path.write_text(json.dumps(out, indent=1))
    print(f"{out['accepted']}/{out['calls']} outputs were grounded; wrote {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

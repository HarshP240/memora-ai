# Diagnostics, AI layer and evaluation

## 1. Two layers, kept separate
| Layer | What it is | Where |
|---|---|---|
| **Findings** | Deterministic rules over measured data (heap stats + snapshot, or a completed benchmark run). Each finding has a stable id, severity, explanation, recommendation and **evidence** = the exact metric values it was derived from. | `backend/app/diagnostics/` |
| **Narrative** | Prose that explains the findings. Either the **offline** deterministic text, or text from a model (Claude / Ollama) that passed the grounding check. | `backend/app/ai/` |

The UI labels them differently ("computed by rules · not AI" vs "Not AI" / "AI-generated").

## 2. Rules (thresholds are named constants in `rules.py`)
`HEAP_INVALID`, `NO_ACTIVITY`, `HIGH_EXTERNAL_FRAGMENTATION` (≥ 50%, critical ≥ 75%, needs ≥ 2 holes), `FRAGMENTATION_FAILURES`, `CAPACITY_FAILURES`, `HIGH_INTERNAL_FRAGMENTATION` (≥ 15%), `HIGH_METADATA_OVERHEAD` (headers ≥ 15% of the arena), `MANY_SMALL_HOLES` (≥ 8 holes, median ≤ 256 B), `HIGH_UTILIZATION` (free payload ≤ 10% of the arena), `HIGH_SEARCH_COST` (≥ 32 blocks/search over ≥ 20 searches), `REALLOC_MOVES`, `INVALID_FREES`, `REJECTED_REQUESTS`, `HEALTHY`. Benchmark rules (`benchmark_rules.py`): `BENCH_FAILURES_DIFFER`, `BENCH_SAME_FAILURES`, `BENCH_FRAGMENTATION_SPREAD`, `BENCH_SEARCH_COST_SPREAD`, `BENCH_TIMING_NOISY`, `BENCH_INVALID`, …
Thresholds are engineering heuristics: a finding means "this measurement crosses the threshold", not "this is a bug". `HEALTHY` means only that none of these rules fired.

## 3. Providers
`AIProvider` interface with `OfflineProvider` (default), `AnthropicProvider` (official SDK, `messages.create`), `OllamaProvider` (`POST /api/chat`, `stream:false`, `format:"json"`).
* **Default is offline.** Claude needs `MEMORA_AI_PROVIDER=anthropic` **and** a key in the backend environment. The key is a `SecretStr`, never returned by any endpoint, never logged (tested, including inside provider exceptions).
* The UI never triggers an AI call by itself: findings load automatically (free); the narrative is generated only on a click, and AI only if the box is ticked. The backend rate-limits provider calls (`MEMORA_AI_MAX_CALLS_PER_MINUTE`, default 6).
* Providers receive only `AnalysisInput`: measured facts + findings. No simulation names or other user-typed text, so there is no prompt-injection surface from stored data. The model is not given tools and nothing it returns is executed.

## 4. Grounding check (`ai/grounding.py`) — model output is untrusted input
Output must parse as the strict `AIAnalysis` schema (unknown fields rejected, length limits) and then every text field is scanned. Rejected if it contains: a standalone number that is not one of the input values (in a plain, thousands-separated, rounded, or — for ratios only — percentage form); a hexadecimal address; a finding id that was not produced by the rules; code fences / shell-like text; URLs; a universal-winner claim. Any failure (not configured, timeout, bad JSON, schema mismatch, ungrounded text) **falls back to the offline narrative** and says why. Violation messages are generic by design: the rejected text is never shown.
**Limits:** number *words* ("three") are not checked; a model can still mis-attribute a true number to the wrong metric or write misleading prose around true numbers. The check removes invented figures; it does not prove the prose is right.

## 5. Evaluation (what was actually run)
`evaluations/scenarios/heap_scenarios.json`: 30 heap scenarios, each a short op script executed on the **real C engine**, with the findings that must and must not appear, reasoned by hand from the allocator rules before running. `guardrail_cases.json`: 14 hand-written candidate model outputs (8 deliberately bad, 3 faithful, 3 schema/format cases) that the validator must accept/reject.
```bash
python3 evaluations/scripts/run_offline_eval.py     # free, offline; writes evaluations/results/offline_eval.json
```
The same scenarios run inside pytest, plus a meta-test requiring every rule to have a scenario where it fires **and** one where it must not.

`evaluations/scripts/run_llm_eval.py` measures how often a *real* model stays grounded. It refuses to run without `--allow-paid` and a key in the environment, prints the number of calls before the first one, and caps calls (`--max-scenarios`, default 5). **It has not been run: no results exist, and none are claimed.** Tests only verify that it refuses to spend money implicitly. The Anthropic and Ollama providers have been tested with fake transports only; no real API call has been made by this project.

## 6. Known limitations
Rules are single-snapshot heuristics (no trend analysis yet); benchmark findings reflect one workload and seed; the offline narrative restates findings rather than reasoning about them; grounding limits above; no auth (single-user local).

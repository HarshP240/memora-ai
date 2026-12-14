"""Grounding validator: treats model output as untrusted input.

Rejects anything that is not traceable to the measured data it was given:
  * any standalone number that is not one of the input values (in a recognised format);
  * any hexadecimal address;
  * references to finding ids that were not in the input;
  * code fences, shell/command-like text, URLs (the AI must not tell the user to run things, and cannot execute any);
  * universal-winner claims about allocation strategies.
Known limits (documented): number *words* ("three") are not checked, and a model can still reorder or mis-attribute
true numbers; the check removes invented figures, it does not prove the prose is correct."""
from __future__ import annotations

import re

from app.ai.models import AIAnalysis, AnalysisInput

_NUM = re.compile(r"(?<![\w.])-?\d[\d,]*(?:\.\d+)?(?![\w])")
_HEX = re.compile(r"\b0x[0-9a-fA-F]+\b")
_COMPLEXITY = re.compile(r"O\([^)]*\)")
_CODE = re.compile(r"```|`[^`]*\b(?:sudo|rm|curl|wget|chmod|kill)\b|^\s*\$ |\b(?:sudo|rm -rf|curl|wget|os\.system|subprocess|eval\(|exec\()|\$\(", re.I | re.M)
_URL = re.compile(r"https?://|www\.", re.I)
_WINNER = re.compile(r"(overall|universal|absolute)\w*\s+(best|winner)|best\s+(strategy\s+)?overall|always\s+(the\s+)?best|"
                     r"(is|are)\s+the\s+(best|winner)|\bwins\s+(overall|everywhere)|clear\s+winner", re.I)
MAX_FORMAT_DECIMALS = 4


def _formats(v: float | int) -> set[str]:
    """Every textual form a legitimate number may take: plain, thousands-separated, rounded, as a percentage."""
    out: set[str] = set()
    if isinstance(v, bool):
        return out
    forms = [float(v)]
    if isinstance(v, float) and 0.0 <= v <= 1.0:
        forms.append(v * 100)               # only ratios may appear as percentages
    for x in forms:
        for d in range(0, MAX_FORMAT_DECIMALS + 1):
            r = round(x, d)
            out.add(f"{r:.{d}f}")
            out.add(f"{r:,.{d}f}")
            if d and f"{r:.{d}f}".rstrip("0").rstrip(".") != f"{r:.{d}f}":
                out.add(f"{r:.{d}f}".rstrip("0").rstrip("."))
        if x == int(x):
            out.add(str(int(x)))
            out.add(f"{int(x):,}")
    if isinstance(v, int) and v >= 1024:  # bytes shown as KiB / MiB
        for div in (1024, 1024 * 1024):
            for d in (0, 1, 2):
                out.add(f"{round(v / div, d):.{d}f}")
    return out


def allowed_numbers(inp: AnalysisInput) -> set[str]:
    vals: list[float | int] = [v for v in inp.facts.values() if isinstance(v, (int, float))]
    for f in inp.findings:
        vals += [e.value for e in f.evidence if isinstance(e.value, (int, float))]
        vals.append(len(f.evidence))
    vals += [len(inp.findings), 16]   # the allocation alignment is a documented constant, not a measurement
    allowed: set[str] = set()
    for v in vals:
        allowed |= _formats(v)
    return allowed


def _texts(a: AIAnalysis) -> list[str]:
    return [a.summary, a.limitations, *a.suggestions, *(n.explanation for n in a.finding_notes)]


def check(analysis: AIAnalysis, inp: AnalysisInput) -> list[str]:
    """Returns violation categories; an empty list means the output is grounded.
    Messages deliberately do NOT quote the offending text: rejected model output must never reach the user, even inside an error."""
    problems: list[str] = []
    ids = {f.id for f in inp.findings}
    for n in analysis.finding_notes:
        if n.finding_id not in ids:
            problems.append("references a finding id that the rules did not produce")
    allowed = allowed_numbers(inp)
    for t in _texts(analysis):
        scan = _COMPLEXITY.sub("", t)
        for m in _NUM.findall(scan):
            tok = m.replace(",", "") if re.fullmatch(r"-?\d{1,3}(,\d{3})+(\.\d+)?", m) else m
            if m not in allowed and tok not in allowed and tok.lstrip("-") not in allowed:
                problems.append("contains a number that is not in the measured data")
        if _HEX.search(t):
            problems.append("contains a memory address that is not in the measured data")
        if _CODE.search(t):
            problems.append("contains code or command-like text")
        if _URL.search(t):
            problems.append("contains a URL")
        if _WINNER.search(t):
            problems.append("claims a universal winner")
    return sorted(set(problems))

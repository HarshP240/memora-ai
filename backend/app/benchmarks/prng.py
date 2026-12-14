"""SplitMix64 (Steele, Lea & Flood 2014). Own implementation instead of `random`/`rand()` so a seed
means the same sequence on every Python version and platform, and matches the C benchmark generator."""
from __future__ import annotations

MASK = (1 << 64) - 1


class SplitMix64:
    __slots__ = ("state",)

    def __init__(self, seed: int):
        self.state = seed & MASK

    def next(self) -> int:
        self.state = (self.state + 0x9E3779B97F4A7C15) & MASK
        z = self.state
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK
        return z ^ (z >> 31)

    def below(self, n: int) -> int:
        """Uniform-ish integer in [0, n). Modulo bias is < n/2^64: negligible for n <= 2^32."""
        return self.next() % n

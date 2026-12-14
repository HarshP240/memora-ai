"""Application settings (environment variables, prefix MEMORA_). No secrets are logged."""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import AliasChoices, Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parents[3]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="MEMORA_", env_file=".env", extra="ignore")

    database_url: str = f"sqlite:///{REPO_ROOT / 'memora.db'}"
    auto_migrate: bool = True
    log_level: str = "INFO"
    engine_lib: str | None = Field(default=None, description="Path to libmemora.so; autodetected if unset")

    # Resource limits (public-facing deployments should keep these small)
    max_heap_bytes: int = 64 * 1024 * 1024
    max_ops_per_simulation: int = 100_000
    max_repeat: int = 100
    max_active_workers: int = 8
    worker_timeout_s: float = 10.0
    worker_memory_mb: int = 512
    worker_cpu_s: int = 300
    # Benchmark Lab limits
    max_benchmark_ops: int = 200_000
    max_benchmark_repetitions: int = 10
    benchmark_timeout_s: float = 120.0
    benchmark_memory_mb: int = 1024
    # AI layer. Default is fully offline. A paid provider needs BOTH ai_provider=anthropic AND a key in the
    # backend environment; the key is a SecretStr (masked in repr/logs) and is never returned by any endpoint.
    ai_provider: Literal["offline", "anthropic", "ollama"] = "offline"
    anthropic_api_key: SecretStr | None = Field(default=None, validation_alias=AliasChoices("MEMORA_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"))
    anthropic_model: str = "claude-sonnet-5-5"
    ollama_base_url: str = "http://127.0.0.1:11434"
    ollama_model: str = "llama3.1"
    ai_timeout_s: float = 30.0
    ai_max_output_tokens: int = 1024
    ai_max_calls_per_minute: int = 6   # guards against accidental spend loops
    # Test-only: lets tests crash the worker on purpose. Never enable in production.
    enable_test_hooks: bool = False


@lru_cache
def get_settings() -> Settings:
    return Settings()

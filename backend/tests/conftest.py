import os
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.core.config import Settings  # noqa: E402
from app.main import create_app  # noqa: E402


def _database_url(tmp_path) -> str:
    """SQLite by default. Set MEMORA_TEST_DATABASE_URL to run the same suite on PostgreSQL (the schema is wiped first)."""
    url = os.environ.get("MEMORA_TEST_DATABASE_URL")
    if not url:
        return f"sqlite:///{tmp_path/'test.db'}"
    eng = create_engine(url)
    with eng.begin() as conn:
        conn.execute(text("DROP SCHEMA public CASCADE"))
        conn.execute(text("CREATE SCHEMA public"))
    eng.dispose()
    return url


@pytest.fixture
def settings(tmp_path):
    return Settings(database_url=_database_url(tmp_path), worker_timeout_s=5.0, enable_test_hooks=True,
                    max_active_workers=3, max_ops_per_simulation=500, max_repeat=20, _env_file=None)


@pytest.fixture
def client(settings):
    app = create_app(settings)
    with TestClient(app) as c:  # entering the context runs lifespan => migrations + engine probe
        c.app_ref = app
        yield c


def make_sim(client, capacity=4096, strategy="first_fit", name="t"):
    r = client.post("/api/v1/simulations", json={"name": name, "capacity_bytes": capacity, "strategy": strategy})
    assert r.status_code == 201, r.text
    return r.json()["id"]

import pytest

from app.workers.sim_worker import (
    WorkerCrashed,
    WorkerError,
    WorkerHandle,
    WorkerTimeout,
)


@pytest.fixture
def worker():
    w = WorkerHandle(None, 512, 60, 1.5, allow_test_hooks=True)
    yield w
    w.close()


def test_roundtrip(worker):
    worker.request(cmd="init", capacity=1024, strategy="first_fit")
    r = worker.request(cmd="op", kind="malloc", size=10)
    assert r["status"] == "ok" and r["alloc_id"] == 1 and r["engine_op"] == 1 and r["call_ns"] > 0


def test_command_before_init_is_an_error_not_a_crash(worker):
    with pytest.raises(WorkerError):
        worker.request(cmd="stats")
    assert worker.alive()


def test_crash_is_detected(worker):
    worker.request(cmd="ping")
    with pytest.raises(WorkerCrashed):
        worker.request(cmd="crash")
    assert not worker.alive()


def test_hang_times_out_and_worker_is_killed(worker):
    worker.request(cmd="ping")
    with pytest.raises(WorkerTimeout):
        worker.request(cmd="hang")
    assert not worker.alive()


def test_memory_limit_kills_runaway_allocation():
    """RLIMIT_AS turns a too-large arena into a clean failure instead of exhausting the host."""
    w = WorkerHandle(None, 128, 60, 5, allow_test_hooks=False)  # 128 MiB address-space cap
    try:
        with pytest.raises(WorkerError):
            w.request(cmd="init", capacity=1 << 29, strategy="first_fit")  # 512 MiB arena
    finally:
        w.close()

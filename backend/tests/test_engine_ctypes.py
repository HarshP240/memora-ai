"""The ctypes mirror must match the C structs exactly (size AND field order)."""
import ctypes

import pytest

from app.workers import engine_ctypes as ec
from app.workers.engine_ctypes import Engine, EngineError


def test_struct_sizes_match_c():
    e = Engine(4096, "first_fit")
    lib = e._lib
    assert lib.memora_sizeof_stats() == ctypes.sizeof(ec._Stats)
    assert lib.memora_sizeof_block() == ctypes.sizeof(ec._Block)
    assert lib.memora_sizeof_latency() == ctypes.sizeof(ec._Latency)
    assert lib.memora_sizeof_config() == ctypes.sizeof(ec._Config)
    e.close()


def test_field_order_matches_c_on_known_heap():
    """Same-size fields could be swapped without changing sizeof, so check values hand-derived from the C docs."""
    e = Engine(4096, "first_fit")
    rc, i = e.malloc(100)
    assert (rc, i) == (0, 1)
    s = e.stats()
    assert (s["capacity_bytes"], s["header_bytes_per_block"], s["metadata_bytes"]) == (4096, 48, 96)
    assert (s["allocated_capacity_bytes"], s["requested_bytes"], s["free_bytes"]) == (112, 100, 3888)
    assert (s["internal_fragmentation_bytes"], s["active_allocations"], s["block_count"], s["free_block_count"]) == (12, 1, 2, 1)
    assert (s["largest_free_block"], s["smallest_free_block"], s["op_seq"], s["alloc_successes"], s["splits"]) == (3888, 3888, 1, 1, 1)
    assert s["memory_utilization"] == pytest.approx(100 / 4096)
    assert s["internal_fragmentation_ratio"] == pytest.approx(12 / 112)
    b = e.snapshot()
    assert [x["status"] for x in b] == ["allocated", "free"]
    assert (b[0]["payload_offset"], b[0]["payload_capacity"], b[0]["created_op"], b[0]["alloc_id"]) == (48, 112, 1, 1)
    assert (b[1]["header_offset"], b[1]["payload_capacity"]) == (160, 3888)
    e.close()


def test_errors_and_latency():
    e = Engine(1024, "best_fit")
    assert e.malloc(0)[0] == -2
    rc, i = e.malloc(50)
    assert e.free(i) == 0 and e.free(i) == -7 and e.free(999) == -6
    assert e.latency("alloc")["count"] == 1  # zero-size is rejected before timing
    assert e.validate() == (True, "")
    assert e.block(999)[0] == -6
    e.close()


def test_bad_arguments():
    with pytest.raises(EngineError):
        Engine(100, "first_fit")  # not a multiple of 16
    with pytest.raises(KeyError):
        Engine(1024, "no_such_strategy")

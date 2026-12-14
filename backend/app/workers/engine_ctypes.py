"""ctypes binding to libmemora.

Why ctypes: zero build dependencies and a plain C ABI. The price is that struct layouts
are mirrored by hand, so `Engine.check_abi()` compares every struct's size with the C
`sizeof` exported by the library, and tests assert field values on a known heap.

This module is imported ONLY inside the worker process (see sim_worker.py) so a native
crash can never take the API server down. No raw pointers ever leave the engine: only
allocation ids and arena offsets cross this boundary.
"""
from __future__ import annotations

import ctypes as C
import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]

STATUS_NAMES = {
    0: "ok", -1: "invalid_arg", -2: "zero_size", -3: "overflow", -4: "oom_capacity",
    -5: "oom_fragmented", -6: "invalid_id", -7: "double_free", -8: "use_after_free",
    -9: "bounds", -10: "corrupt", -11: "host_no_memory", -12: "buffer_too_small",
}
STRATEGIES = {"first_fit": 0, "best_fit": 1, "worst_fit": 2, "next_fit": 3}
STRATEGY_NAMES = {v: k for k, v in STRATEGIES.items()}
LAT_KINDS = {"alloc": 0, "free": 1, "realloc": 2}

_U64 = C.c_uint64
_U32 = C.c_uint32
_F64 = C.c_double


class _Config(C.Structure):
    _fields_ = [("capacity", _U64), ("strategy", _U32), ("enable_timing", _U32), ("max_latency_samples", _U64)]


_STATS_U64 = (
    "capacity_bytes header_bytes_per_block metadata_bytes allocated_capacity_bytes requested_bytes free_bytes "
    "internal_fragmentation_bytes active_allocations block_count free_block_count largest_free_block "
    "smallest_free_block peak_requested_bytes peak_allocated_capacity_bytes peak_active_allocations op_seq "
    "alloc_attempts alloc_successes alloc_failures alloc_fail_capacity alloc_fail_fragmented rejected_requests "
    "free_successes free_errors realloc_attempts realloc_successes realloc_failures realloc_in_place "
    "realloc_moved splits coalesces search_events blocks_searched_total blocks_searched_max "
    "total_requested_ever total_time_ns timed_calls"
).split()
_STATS_F64 = (
    "avg_allocation_size avg_live_allocation_size avg_blocks_searched allocation_success_rate "
    "external_fragmentation internal_fragmentation_ratio memory_utilization ops_per_second"
).split()


class _Stats(C.Structure):
    _fields_ = [(n, _U64) for n in _STATS_U64] + [(n, _F64) for n in _STATS_F64]


class _Latency(C.Structure):
    _fields_ = [(n, _U64) for n in ("count", "samples", "sampled", "min_ns", "max_ns", "total_ns")] + [
        (n, _F64) for n in ("mean_ns", "median_ns", "p95_ns", "p99_ns")
    ]


class _Block(C.Structure):
    _fields_ = [
        (n, _U64)
        for n in ("header_offset", "payload_offset", "payload_capacity", "requested", "alloc_id", "created_op",
                  "internal_fragmentation")
    ] + [("status", _U32), ("reserved", _U32)]


class EngineError(RuntimeError):
    pass


def find_library(explicit: str | None = None) -> str:
    candidates = [explicit, os.environ.get("MEMORA_ENGINE_LIB")]
    for sub in ("engine-release", "engine", "engine-shared"):
        candidates.append(str(REPO_ROOT / "build" / sub / "libmemora.so"))
        candidates.append(str(REPO_ROOT / "build" / sub / "libmemora.dylib"))
    for c in candidates:
        if c and Path(c).exists():
            return c
    raise EngineError("libmemora not found; build it: cmake -S engine -B build/engine-release && cmake --build build/engine-release")


def _load(path: str) -> C.CDLL:
    lib = C.CDLL(path)
    p, u64, u64p = C.c_void_p, _U64, C.POINTER(_U64)
    sig = {
        "memora_init": (C.c_int, [C.POINTER(_Config), C.POINTER(p)]),
        "memora_reset": (C.c_int, [p]),
        "memora_destroy": (None, [p]),
        "memora_set_strategy": (C.c_int, [p, _U32]),
        "memora_malloc": (C.c_int, [p, u64, u64p]),
        "memora_calloc": (C.c_int, [p, u64, u64, u64p]),
        "memora_realloc": (C.c_int, [p, u64, u64]),
        "memora_free": (C.c_int, [p, u64]),
        "memora_get_stats": (C.c_int, [p, C.POINTER(_Stats)]),
        "memora_get_latency": (C.c_int, [p, _U32, C.POINTER(_Latency)]),
        "memora_get_snapshot": (C.c_int, [p, C.POINTER(_Block), u64, u64p]),
        "memora_get_block": (C.c_int, [p, u64, C.POINTER(_Block)]),
        "memora_validate_heap": (C.c_int, [p, C.c_char_p, u64]),
        "memora_version": (C.c_char_p, []),
        "memora_header_size": (u64, []),
        "memora_timer_overhead_ns": (C.c_double, []),
        "memora_sizeof_config": (u64, []),
        "memora_sizeof_stats": (u64, []),
        "memora_sizeof_latency": (u64, []),
        "memora_sizeof_block": (u64, []),
    }
    for name, (res, args) in sig.items():
        fn = getattr(lib, name)
        fn.restype, fn.argtypes = res, args
    return lib


class Engine:
    """One allocator instance. Not thread-safe (the worker process is single-threaded)."""

    def __init__(self, capacity: int, strategy: str, lib_path: str | None = None, timing: bool = True):
        self._lib = _load(find_library(lib_path))
        self.check_abi()
        self._h = C.c_void_p()
        cfg = _Config(capacity, STRATEGIES[strategy], 1 if timing else 0, 0)
        rc = self._lib.memora_init(C.byref(cfg), C.byref(self._h))
        if rc != 0:
            raise EngineError(f"memora_init failed: {STATUS_NAMES.get(rc, rc)}")
        self.capacity = capacity

    # -- ABI guard ---------------------------------------------------------
    def check_abi(self) -> None:
        pairs = [("memora_sizeof_config", _Config), ("memora_sizeof_stats", _Stats),
                 ("memora_sizeof_latency", _Latency), ("memora_sizeof_block", _Block)]
        for fn, st in pairs:
            if getattr(self._lib, fn)() != C.sizeof(st):
                raise EngineError(f"ABI mismatch for {st.__name__}: C={getattr(self._lib, fn)()} py={C.sizeof(st)}")

    def version(self) -> str:
        return self._lib.memora_version().decode()

    def timer_overhead_ns(self) -> float:
        """Measured cost of one clock read pair; it is included in every latency sample."""
        return float(self._lib.memora_timer_overhead_ns())

    def header_size(self) -> int:
        return int(self._lib.memora_header_size())

    # -- lifecycle ---------------------------------------------------------
    def close(self) -> None:
        if self._h:
            self._lib.memora_destroy(self._h)
            self._h = C.c_void_p()

    def reset(self) -> int:
        return self._lib.memora_reset(self._h)

    def set_strategy(self, strategy: str) -> int:
        return self._lib.memora_set_strategy(self._h, STRATEGIES[strategy])

    # -- operations: return (status_code, allocation_id) --------------------
    def malloc(self, size: int) -> tuple[int, int]:
        out = _U64(0)
        rc = self._lib.memora_malloc(self._h, size, C.byref(out))
        return rc, out.value

    def calloc(self, count: int, size: int) -> tuple[int, int]:
        out = _U64(0)
        rc = self._lib.memora_calloc(self._h, count, size, C.byref(out))
        return rc, out.value

    def realloc(self, alloc_id: int, size: int) -> int:
        return self._lib.memora_realloc(self._h, alloc_id, size)

    def free(self, alloc_id: int) -> int:
        return self._lib.memora_free(self._h, alloc_id)

    # -- introspection -----------------------------------------------------
    @staticmethod
    def _struct_dict(s: C.Structure) -> dict:
        return {name: getattr(s, name) for name, _ in s._fields_ if name != "reserved"}

    def stats(self) -> dict:
        s = _Stats()
        self._check(self._lib.memora_get_stats(self._h, C.byref(s)))
        return self._struct_dict(s)

    def latency(self, kind: str) -> dict:
        s = _Latency()
        self._check(self._lib.memora_get_latency(self._h, LAT_KINDS[kind], C.byref(s)))
        return self._struct_dict(s)

    def snapshot(self) -> list[dict]:
        n = _U64(0)
        self._lib.memora_get_snapshot(self._h, None, 0, C.byref(n))  # BUFFER_TOO_SMALL is expected: it reports the count
        buf = (_Block * max(n.value, 1))()
        self._check(self._lib.memora_get_snapshot(self._h, buf, n.value, C.byref(n)))
        out = []
        for b in buf[: n.value]:
            d = self._struct_dict(b)
            d["status"] = "allocated" if b.status == 1 else "free"
            out.append(d)
        return out

    def block(self, alloc_id: int) -> tuple[int, dict | None]:
        b = _Block()
        rc = self._lib.memora_get_block(self._h, alloc_id, C.byref(b))
        if rc != 0:
            return rc, None
        d = self._struct_dict(b)
        d["status"] = "allocated"
        return rc, d

    def validate(self) -> tuple[bool, str]:
        buf = C.create_string_buffer(256)
        rc = self._lib.memora_validate_heap(self._h, buf, 256)
        return rc == 0, buf.value.decode(errors="replace")

    @staticmethod
    def _check(rc: int) -> None:
        if rc != 0:
            raise EngineError(STATUS_NAMES.get(rc, str(rc)))

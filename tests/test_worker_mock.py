import threading
import time

import pytest

from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.models import EtherCatState
from ethercat_debug_tool.worker.ethercat_worker import EtherCatWorker


class FailingStartupBackend(MockBackend):
    def __init__(self) -> None:
        raise RuntimeError("backend startup failed")


def test_readiness_waits_for_backend_initialization_and_preserves_startup_failure() -> None:
    entered = threading.Event()
    release = threading.Event()

    def delayed_backend():
        entered.set()
        release.wait(2)
        return MockBackend()

    worker = EtherCatWorker(delayed_backend)
    worker.start()
    try:
        assert entered.wait(1)
        with pytest.raises(TimeoutError):
            worker.wait_ready(timeout_s=0.01)
        release.set()
        worker.wait_ready(timeout_s=1)
        assert worker.submit("enumerate_adapters").result(timeout=1)[0].name == "demo0"
    finally:
        release.set()
        worker.shutdown()

    failed = EtherCatWorker(FailingStartupBackend)
    failed.start()
    with pytest.raises(RuntimeError, match="backend startup failed"):
        failed.wait_ready(timeout_s=1)
    failed.shutdown()


def test_mock_p0_and_worker_serialization() -> None:
    worker = EtherCatWorker(MockBackend)
    worker.start()
    try:
        assert worker.submit("enumerate_adapters").result(timeout=2)[0].name == "demo0"
        worker.submit("connect", "demo0").result(timeout=2)
        assert len(worker.submit("scan").result(timeout=2)) == 3
        states = worker.submit("request_state", 1, EtherCatState.SAFE_OP, 1000).result(timeout=2)
        assert states[0].state is EtherCatState.SAFE_OP
        assert worker.submit("sdo_read", 1, 0x1018, 1, 4).result(timeout=2) == bytes.fromhex("34120000")
    finally:
        assert worker.shutdown()


def test_output_width_is_guarded() -> None:
    backend = MockBackend()
    backend.connect("demo0")
    try:
        backend.set_output(1, b"\x00" * 6)
        try:
            backend.set_output(1, b"\x00")
            raise AssertionError("short output should be rejected")
        except ValueError:
            pass
    finally:
        backend.disconnect()


def test_worker_mock_merges_output_entries_and_rejects_invalid_values() -> None:
    worker = EtherCatWorker(MockBackend)
    worker.start()
    try:
        worker.submit("connect", "demo0").result(timeout=2)
        worker.submit("set_output", 1, bytes.fromhex("A5 5A 12 34 56 78")).result(timeout=2)
        first = worker.submit("set_output_entry", 1, 5, 8, "96")
        second = worker.submit("set_output_entry", 1, 0, 3, "2")
        assert first.result(timeout=2) == bytes.fromhex("C5 52 12 34 56 78")
        assert second.result(timeout=2) == bytes.fromhex("C2 52 12 34 56 78")
        for offset, length, value in [(47, 2, "0"), (0, 3, "8"), (0, 3, "0x1"), (0, 0, "0")]:
            with pytest.raises(ValueError):
                worker.submit("set_output_entry", 1, offset, length, value).result(timeout=2)
        last = worker.submit("set_output_entry", 1, 0, 1, "0")
        assert last.result(timeout=2) == bytes.fromhex("C2 52 12 34 56 78")
    finally:
        assert worker.shutdown()


def test_worker_startup_failure_fails_requests_instead_of_hanging() -> None:
    worker = EtherCatWorker(FailingStartupBackend)
    worker.start()
    deadline = time.monotonic() + 1
    events = []
    while time.monotonic() < deadline and not events:
        events.extend(worker.poll_events())
        time.sleep(0.005)

    assert any(event.kind == "worker_fatal" for event in events)
    with pytest.raises(RuntimeError, match="not running"):
        worker.submit("enumerate_adapters").result(timeout=0.1)
    assert worker.shutdown()


def test_worker_queue_is_bounded_during_native_stall() -> None:
    worker = EtherCatWorker(MockBackend, queue_limit=1)
    worker.start()
    started = threading.Event()
    release = threading.Event()

    def blocked(_backend: object) -> None:
        started.set()
        release.wait(1)

    first = worker.submit(blocked)
    assert started.wait(1)
    second = worker.submit("enumerate_adapters")
    rejected = worker.submit("enumerate_adapters")
    with pytest.raises(RuntimeError, match="queue is full"):
        rejected.result(timeout=0.1)
    release.set()
    first.result(timeout=1)
    second.result(timeout=1)
    assert worker.shutdown()

from __future__ import annotations

import io
import os
import struct
import threading
import time
from concurrent.futures import Future
from uuid import uuid4

import pytest

from ethercat_debug_tool.bridge import JsonWriter
from ethercat_debug_tool.framing import (
    FrameError,
    IncrementalFrameReader,
    WindowsPipeReader,
    encode_frame,
    read_frame,
)


class CaptureStream:
    def __init__(self, max_chunk: int | None = None) -> None:
        self.data = bytearray()
        self.closed = False
        self._lock = threading.Lock()
        self.max_chunk = max_chunk

    def write(self, data: bytes | memoryview) -> int:
        count = len(data) if self.max_chunk is None else min(len(data), self.max_chunk)
        with self._lock:
            self.data.extend(data[:count])
        return count

    def flush(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True


def test_incremental_reader_waits_for_complete_frames_and_retains_following_frame() -> None:
    first = encode_frame({"id": 1}, 1024)
    second = encode_frame({"id": 2}, 1024)
    reader = IncrementalFrameReader(1024)

    reader.feed(first[:3])
    assert not reader._frames
    reader.feed(first[3:] + second)

    assert reader._frames.popleft() == {"id": 1}
    assert reader._frames.popleft() == {"id": 2}


def test_incremental_reader_rejects_oversized_length_before_allocating_payload() -> None:
    reader = IncrementalFrameReader(16)

    with pytest.raises(FrameError, match="frame too large"):
        reader.feed(struct.pack("<I", 17))


def test_json_writer_serializes_on_its_dedicated_writer_thread() -> None:
    stream = CaptureStream(max_chunk=3)
    writer = JsonWriter(stream, 1024)

    writer.send({"type": "response", "id": 7})
    writer.close()

    assert stream.closed
    assert read_frame(io.BytesIO(stream.data), 1024) == {"type": "response", "id": 7}


@pytest.fixture
def windows_request_pipe():
    if os.name != "nt":
        pytest.skip("Windows named pipes")
    import _winapi
    import msvcrt

    name = r"\\.\pipe\benchcat-test-" + uuid4().hex
    # PIPE_ACCESS_OUTBOUND, byte mode
    handle = _winapi.CreateNamedPipe(name, 2, _winapi.PIPE_WAIT, 1, 4096, 0, 0, 0)
    with open(msvcrt.open_osfhandle(handle, os.O_WRONLY | os.O_BINARY), "wb", buffering=0) as server:
        client = WindowsPipeReader(name)
        try:
            try:
                _winapi.ConnectNamedPipe(handle)
            except OSError as exc:
                if exc.winerror != _winapi.ERROR_PIPE_CONNECTED:
                    raise
            yield server, client
        finally:
            client.close()


@pytest.mark.parametrize("prefix_size", [0, 2, 6])
def test_request_pipe_reader_reports_peer_disconnect(windows_request_pipe, prefix_size) -> None:
    server, client = windows_request_pipe
    reader = IncrementalFrameReader(1024)
    if prefix_size:
        server.write(encode_frame({"id": 1}, 1024)[:prefix_size])
        reader.feed(client.read(65_536))
    server.close()
    if prefix_size:
        with pytest.raises(FrameError, match="truncated frame"):
            reader.read(client)
    else:
        with pytest.raises(EOFError):
            reader.read(client)


def test_idle_request_pipe_waits_once_and_wakes_on_writer_failure(windows_request_pipe, monkeypatch) -> None:
    import _winapi

    _, client = windows_request_pipe
    waiting = threading.Event()
    outcome = Future()
    waits = []
    wait_for_events = _winapi.WaitForMultipleObjects

    def watch_wait(handles, wait_all, timeout):
        waits.append(timeout)
        waiting.set()
        return wait_for_events(handles, wait_all, timeout)

    def read_request() -> None:
        try:
            outcome.set_result(IncrementalFrameReader(1024).read(client))
        except BaseException as exc:
            outcome.set_exception(exc)

    class BrokenResponsePipe(CaptureStream):
        def write(self, data: bytes | memoryview) -> int:
            raise BrokenPipeError("response pipe closed")

    monkeypatch.setattr(_winapi, "WaitForMultipleObjects", watch_wait)
    reader = threading.Thread(target=read_request, daemon=True)
    writer = JsonWriter(BrokenResponsePipe(), 1024, on_failure=client.stop)
    reader.start()
    try:
        assert waiting.wait(1)
        time.sleep(0.05)
        assert not outcome.done()
        assert waits == [_winapi.INFINITE]
        writer.send({"type": "response", "id": 1})
        with pytest.raises(OSError, match="transport writer stopped"):
            outcome.result(timeout=1)
    finally:
        client.stop()
        reader.join(1)
        writer.close()

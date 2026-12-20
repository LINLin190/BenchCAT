from __future__ import annotations

import json
import os
import struct
import threading
from collections import deque
from typing import Any, BinaryIO

if os.name == "nt":
    import _overlapped
    import _winapi


class FrameError(RuntimeError):
    pass


class TruncatedFrameError(FrameError):
    pass


def encode_frame(message: dict[str, Any], max_bytes: int) -> bytes:
    payload = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(payload) > max_bytes:
        raise FrameError(f"frame too large: {len(payload)} > {max_bytes}")
    return struct.pack("<I", len(payload)) + payload


def _read_exact(stream: BinaryIO, size: int) -> bytes:
    chunks: list[bytes] = []
    remaining = size
    while remaining:
        chunk = stream.read(remaining)
        if not chunk:
            raise EOFError("transport closed while reading a frame")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_frame(stream: BinaryIO, max_bytes: int) -> dict[str, Any]:
    size = struct.unpack("<I", _read_exact(stream, 4))[0]
    if size > max_bytes:
        raise FrameError(f"frame too large: {size} > {max_bytes}")
    value = json.loads(_read_exact(stream, size).decode("utf-8"))
    if not isinstance(value, dict):
        raise FrameError("frame root must be a JSON object")
    return value


class WindowsPipeReader:
    """Own the request pipe and wait for data or a response-writer failure."""

    def __init__(self, path: str) -> None:
        self._stop_lock = threading.Lock()
        self._handle = _winapi.CreateFile(
            path, _winapi.GENERIC_READ, 0, 0, _winapi.OPEN_EXISTING,
            _winapi.FILE_FLAG_OVERLAPPED, 0,
        )
        try:
            self._stop_event: int | None = _overlapped.CreateEvent(None, True, False, None)
        except BaseException:
            _winapi.CloseHandle(self._handle)
            raise

    def stop(self) -> None:
        with self._stop_lock:
            if self._stop_event is not None:
                _overlapped.SetEvent(self._stop_event)

    def close(self) -> None:
        with self._stop_lock:
            _winapi.CloseHandle(self._stop_event)
            self._stop_event = None
        _winapi.CloseHandle(self._handle)

    def read(self, size: int) -> bytes:
        if _winapi.WaitForSingleObject(self._stop_event, 0) == _winapi.WAIT_OBJECT_0:
            raise OSError("transport writer stopped")
        try:
            operation, status = _winapi.ReadFile(self._handle, size, overlapped=True)
            if status == _winapi.ERROR_IO_PENDING:
                try:
                    signaled = _winapi.WaitForMultipleObjects(
                        (self._stop_event, operation.event), False, _winapi.INFINITE,
                    )
                    if signaled == _winapi.WAIT_OBJECT_0:
                        raise OSError("transport writer stopped")
                except BaseException:
                    operation.cancel()
                    # Keep the OVERLAPPED and its buffer alive until cancellation completes.
                    try:
                        operation.GetOverlappedResult(True)
                    except OSError:
                        pass
                    raise
            _, status = operation.GetOverlappedResult(False)
            if status != 0:
                raise OSError(f"request pipe read failed ({status})")
            return operation.getbuffer()
        except OSError as exc:
            if getattr(exc, "winerror", None) in {_winapi.ERROR_BROKEN_PIPE, _winapi.ERROR_NO_DATA}:
                return b""
            raise


class IncrementalFrameReader:
    """Assemble complete frames from a blocking byte stream."""

    def __init__(self, max_bytes: int) -> None:
        self._max_bytes = max_bytes
        self._buffer = bytearray()
        self._frames: deque[dict[str, Any]] = deque()

    def feed(self, data: bytes) -> None:
        self._buffer.extend(data)
        while len(self._buffer) >= 4:
            size = struct.unpack_from("<I", self._buffer)[0]
            if size > self._max_bytes:
                raise FrameError(f"frame too large: {size} > {self._max_bytes}")
            frame_size = 4 + size
            if len(self._buffer) < frame_size:
                return
            payload = bytes(self._buffer[4:frame_size])
            del self._buffer[:frame_size]
            value = json.loads(payload.decode("utf-8"))
            if not isinstance(value, dict):
                raise FrameError("frame root must be a JSON object")
            self._frames.append(value)

    def read(self, stream: BinaryIO | WindowsPipeReader) -> dict[str, Any]:
        while not self._frames:
            chunk = stream.read(65_536)
            if not chunk:
                if self._buffer:
                    raise TruncatedFrameError("transport closed with a truncated frame")
                raise EOFError("transport closed while waiting for a frame")
            self.feed(chunk)
        return self._frames.popleft()


def write_frame(stream: BinaryIO, message: dict[str, Any], max_bytes: int) -> None:
    remaining = memoryview(encode_frame(message, max_bytes))
    while remaining:
        written = stream.write(remaining)
        if written is None or written <= 0:
            raise OSError("transport closed while writing a frame")
        remaining = remaining[written:]
    stream.flush()

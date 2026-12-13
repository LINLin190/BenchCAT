from __future__ import annotations

import ctypes as c
import json
import logging
import os
import threading
import time
import uuid
from collections import deque
from pathlib import Path

logger = logging.getLogger(__name__)

_FILTER = b"ether proto 0x88a4"
_SEGMENT_BYTES = 128 * 1024**2
_TOTAL_BYTES = 512 * 1024**2
_EVENT_LIMIT = 4096
_HOST_HIPREC = 2
_WARNING_TSTAMP_TYPE_NOTSUP = 3
_FILETIME_EPOCH_TICKS = 116_444_736_000_000_000


class _BpfProgram(c.Structure):
    _fields_ = [("length", c.c_uint), ("instructions", c.c_void_p)]


def _load_pcap() -> c.CDLL:
    dll = c.CDLL("wpcap.dll")
    ptr, integer, string = c.c_void_p, c.c_int, c.c_char_p
    signatures = {
        "pcap_create": (ptr, [string, ptr]),
        "pcap_set_snaplen": (integer, [ptr, integer]),
        "pcap_set_buffer_size": (integer, [ptr, integer]),
        "pcap_set_timeout": (integer, [ptr, integer]),
        "pcap_activate": (integer, [ptr]),
        "pcap_datalink": (integer, [ptr]),
        "pcap_geterr": (string, [ptr]),
        "pcap_compile": (integer, [ptr, c.POINTER(_BpfProgram), string, integer, c.c_uint32]),
        "pcap_setfilter": (integer, [ptr, c.POINTER(_BpfProgram)]),
        "pcap_freecode": (None, [c.POINTER(_BpfProgram)]),
        "pcap_setnonblock": (integer, [ptr, integer, ptr]),
        "pcap_dispatch": (integer, [ptr, integer, ptr, ptr]),
        "pcap_dump_open": (ptr, [ptr, string]),
        "pcap_dump_ftell64": (c.c_int64, [ptr]),
        "pcap_dump_flush": (integer, [ptr]),
        "pcap_dump_close": (None, [ptr]),
        "pcap_stats": (integer, [ptr, c.POINTER(c.c_uint)]),
        "pcap_close": (None, [ptr]),
    }
    for name, (result, arguments) in signatures.items():
        function = getattr(dll, name)
        function.restype = result
        function.argtypes = arguments
    set_timestamp = getattr(dll, "pcap_set_tstamp_type", None)
    if set_timestamp is not None:
        set_timestamp.restype = integer
        set_timestamp.argtypes = [ptr, integer]
    return dll


def trace_directory() -> Path | None:
    if os.environ.get("BENCHCAT_FRAME_TRACE") != "1":
        return None
    override = os.environ.get("BENCHCAT_FRAME_TRACE_DIR")
    if override:
        return Path(override)
    return Path(os.environ.get("LOCALAPPDATA") or Path.cwd()) / "BenchCAT" / "logs" / "frame-traces"


class FrameCapture:
    """One thread owns one capture handle and all trace files for an adapter connection."""

    def __init__(self, root: Path, adapter: str) -> None:
        trace_id = uuid.uuid4().hex
        self.directory = root / f"{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{trace_id}"
        self.adapter = adapter
        self._events: deque[dict] = deque()
        self._event_drops = 0
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, name="EtherCAT capture", daemon=True)
        self._manifest = {
            "schema_version": 1,
            "trace_id": trace_id,
            "adapter": adapter,
            "filter": _FILTER.decode(),
            "link_type": 1,
            "timestamp_resolution_ns": 1000,
            "wall_clock_resolution_ns": 100,
            "timestamp_type": "host_default",
            "started_epoch_ns": time.time_ns(),
            "segments": [],
            "capture_stats": None,
            "events_dropped": 0,
            "stop_reason": None,
        }

    def start(self) -> bool:
        try:
            self._thread.start()
        except RuntimeError:
            logger.exception("Could not start frame capture for %s", self.adapter)
            return False
        if not self._ready.wait(2):
            logger.warning("Frame capture setup timed out for %s", self.adapter)
            self._stop.set()
        return not self._stop.is_set()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=1)
        if self._thread.is_alive():
            logger.warning("Frame capture is still closing %s", self.directory)

    def record(self, event: dict) -> None:
        if self._stop.is_set():
            return
        # Only the bus worker appends. The capture thread can only decrease the size.
        if len(self._events) < _EVENT_LIMIT:
            self._events.append(event)
        else:
            self._event_drops += 1

    def _write_events(self, stream, *, limit: int = 256) -> None:
        for _ in range(limit):
            try:
                event = self._events.popleft()
            except IndexError:
                break
            stream.write(json.dumps(event, separators=(",", ":")) + "\n")

    @staticmethod
    def _anchor(stream, precise_time) -> None:
        wall = c.c_uint64()
        before = time.perf_counter_ns()
        precise_time(c.byref(wall))
        after = time.perf_counter_ns()
        stream.write(json.dumps({"type": "clock_anchor", "epoch_ns": (wall.value - _FILETIME_EPOCH_TICKS) * 100,
                                 "mono_ns": (before + after) // 2, "span_ns": after - before}) + "\n")

    def _write_manifest(self) -> None:
        temporary = self.directory / "manifest.json.partial"
        temporary.write_text(json.dumps(self._manifest, indent=2) + "\n", encoding="utf-8")
        temporary.replace(self.directory / "manifest.json")

    def _run(self) -> None:
        dll = handle = None
        try:
            self.directory.mkdir(parents=True)
            dll = _load_pcap()
            error = c.create_string_buffer(256)
            handle = dll.pcap_create(self.adapter.encode("ascii"), error)
            if not handle:
                raise OSError(error.value)
            for setter, value in ((dll.pcap_set_snaplen, 65535),
                                  (dll.pcap_set_buffer_size, 4 * 1024**2), (dll.pcap_set_timeout, 10)):
                if setter(handle, value) != 0:
                    raise OSError(dll.pcap_geterr(handle))
            set_timestamp = getattr(dll, "pcap_set_tstamp_type", None)
            timestamp_status = set_timestamp(handle, _HOST_HIPREC) if set_timestamp is not None else None
            activated = dll.pcap_activate(handle)
            if activated < 0:
                raise OSError(dll.pcap_geterr(handle))
            if timestamp_status == 0 and activated != _WARNING_TSTAMP_TYPE_NOTSUP:
                self._manifest["timestamp_type"] = "host_hiprec"
            self._manifest.update(timestamp_type_status=timestamp_status, activation_status=activated)
            if dll.pcap_datalink(handle) != 1:
                raise OSError("Frame capture requires Ethernet link-layer headers")
            program = _BpfProgram()
            if dll.pcap_compile(handle, c.byref(program), _FILTER, 1, 0xFFFFFFFF) != 0:
                raise OSError(dll.pcap_geterr(handle))
            try:
                if dll.pcap_setfilter(handle, c.byref(program)) != 0:
                    raise OSError(dll.pcap_geterr(handle))
            finally:
                dll.pcap_freecode(c.byref(program))
            if dll.pcap_setnonblock(handle, 1, error) != 0:
                raise OSError(error.value)
            precise_time = c.WinDLL("kernel32").GetSystemTimePreciseAsFileTime
            precise_time.argtypes = [c.POINTER(c.c_uint64)]
            precise_time.restype = None
            with (self.directory / "events.jsonl").open("w", encoding="utf-8") as events:
                self._manifest["stop_reason"] = self._capture(dll, handle, events, precise_time)
                self._stop.set()
                self._write_events(events, limit=_EVENT_LIMIT)
                self._anchor(events, precise_time)
        except Exception:
            self._manifest["stop_reason"] = "capture_error"
            logger.exception("Frame capture failed for %s", self.adapter)
        finally:
            self._stop.set()
            self._ready.set()
            if handle:
                stats = (c.c_uint * 6)()
                if dll.pcap_stats(handle, stats) == 0:
                    self._manifest["capture_stats"] = dict(zip(("ps_recv", "ps_drop", "ps_ifdrop"), stats[:3]))
                dll.pcap_close(handle)
            self._manifest.update(events_dropped=self._event_drops, ended_epoch_ns=time.time_ns())
            if self.directory.is_dir():
                try:
                    self._write_manifest()
                except OSError:
                    logger.exception("Could not write frame capture manifest to %s", self.directory)

    def _capture(self, dll, handle, events, precise_time) -> str:
        # Pass the native dumper directly so packet callbacks stay in C.
        dump = c.cast(dll.pcap_dump, c.c_void_p)
        closed_bytes = 0
        next_anchor = 0.0
        segments = self._manifest["segments"]
        while True:
            name = f"{len(segments) + 1:04d}.pcap"
            path = self.directory / name
            partial = path.with_suffix(".pcap.partial")
            dumper = dll.pcap_dump_open(handle, str(partial).encode("mbcs"))
            if not dumper:
                raise OSError(dll.pcap_geterr(handle))
            segments.append({"file": partial.name, "packets": 0, "size_bytes": None})
            segment = segments[-1]
            try:
                self._write_manifest()
                while True:
                    now = time.monotonic()
                    if now >= next_anchor:
                        self._anchor(events, precise_time)
                        events.flush()
                        if dll.pcap_dump_flush(dumper) != 0:
                            raise OSError("Could not flush PCAP")
                        next_anchor = now + 1
                    if not self._ready.is_set():
                        self._ready.set()
                    stopping = self._stop.is_set()
                    count = dll.pcap_dispatch(handle, 128, dump, dumper)
                    if count < 0:
                        raise OSError(dll.pcap_geterr(handle))
                    segment["packets"] += count
                    self._write_events(events)
                    size = dll.pcap_dump_ftell64(dumper)
                    if size < 0:
                        raise OSError("Could not read PCAP file position")
                    at_limit = closed_bytes + size + events.tell() >= _TOTAL_BYTES
                    # When stopping, drain the frames already buffered before closing.
                    if stopping and count < 128 or size >= _SEGMENT_BYTES or at_limit:
                        break
                    if not count:
                        self._stop.wait(0.01)
                if dll.pcap_dump_flush(dumper) != 0:
                    raise OSError("Could not flush PCAP")
            finally:
                dll.pcap_dump_close(dumper)
            partial.replace(path)
            segment.update(file=name, size_bytes=size)
            closed_bytes += size
            if at_limit:
                return "size_limit"
            if stopping and count < 128:
                return "closed"

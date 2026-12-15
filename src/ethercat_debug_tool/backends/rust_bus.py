from __future__ import annotations

import logging
import os
import subprocess
import threading
import time
from collections import deque
from concurrent.futures import Future
from pathlib import Path
from typing import Any

from ..framing import FrameError, read_frame, write_frame
from ..models import AdapterInfo, ObjectDictionaryEntry
from ..sii.parser import validate_eeprom_range
from .base import TopologyChangedError
from .passive_discovery import PassiveDiscoveryError, PassiveMediaDisconnected, PassiveNoResponse

MAX_FRAME_BYTES = 8 * 1024 * 1024
DEFAULT_EXECUTABLE = Path(__file__).resolve().parents[3] / "bus" / "target" / "release" / "benchcat-bus.exe"


class RustNotSent(PassiveDiscoveryError):
    pass


class RustUnconfirmed(PassiveDiscoveryError):
    pass


class RustStationAddressError(PassiveDiscoveryError, TopologyChangedError):
    pass


ERROR_TYPES = {
    "no_response": PassiveNoResponse,
    "not_sent": RustNotSent,
    "unconfirmed": RustUnconfirmed,
    "media_disconnected": PassiveMediaDisconnected,
    "station_address": RustStationAddressError,
    "failed": PassiveDiscoveryError,
    "invalid": ValueError,
}
logger = logging.getLogger(__name__)


class RustSdoAbort(PassiveDiscoveryError):
    def __init__(self, abort_code: int, desc: str) -> None:
        super().__init__(desc)
        self.abort_code = abort_code
        self.desc = desc


def rust_bus_enabled() -> bool:
    return os.environ.get("BENCHCAT_BUS_ENGINE") == "rust"


class RustBusTransport:
    def __init__(self, adapter_name: str) -> None:
        self.adapter_name = adapter_name
        self._process: subprocess.Popen[bytes] | None = None
        self._request_id = 0
        self._lifecycle = threading.RLock()
        self._lock = threading.Lock()
        self._reader: threading.Thread | None = None
        self._reader_error: PassiveDiscoveryError | None = None
        self._pending: dict[int, Future[dict[str, Any]]] = {}
        self._events: deque[tuple[str, dict[str, Any]]] = deque()
        self._latest_cycle: dict[str, Any] | None = None

    @staticmethod
    def _start() -> subprocess.Popen[bytes]:
        executable = os.environ.get("BENCHCAT_BUS_EXECUTABLE") or DEFAULT_EXECUTABLE
        try:
            return subprocess.Popen(
                [executable], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        except OSError as exc:
            raise PassiveDiscoveryError(f"无法启动 benchcat-bus：{exc}") from exc

    def _start_reader(self) -> None:
        process = self._start()
        with self._lock:
            self._process = process
            self._reader_error = None
        self._reader = threading.Thread(
            target=self._read_responses, args=(process,), name="benchcat-bus-reader", daemon=True,
        )
        self._reader.start()

    def _read_responses(self, process: subprocess.Popen[bytes]) -> None:
        assert process.stdout is not None
        try:
            with process.stdout:
                while True:
                    message = read_frame(process.stdout, MAX_FRAME_BYTES)
                    with self._lock:
                        if "event" in message:
                            kind, data = message["event"], message["data"]
                            if kind == "process_data":
                                self._latest_cycle = data
                            else:
                                if kind == "cycle_fault":
                                    self._latest_cycle = None
                                self._events.append((kind, data))
                        else:
                            future = self._pending.pop(message["id"], None)
                            if future is None:
                                raise FrameError("benchcat-bus 响应编号不符")
                            future.set_result(message)
        except (EOFError, OSError, FrameError, ValueError, KeyError, TypeError) as exc:
            error = PassiveDiscoveryError(f"benchcat-bus 通信失败：{exc}")
            with self._lock:
                self._reader_error = error
                for future in self._pending.values():
                    future.set_exception(error)
                self._pending.clear()

    def _request(self, method: str, **params: Any) -> Any:
        future: Future[dict[str, Any]] = Future()
        with self._lock:
            if self._reader_error is not None:
                raise self._reader_error
            process = self._process
            if process is None or process.stdin is None:
                raise PassiveDiscoveryError("benchcat-bus 通信失败：transport closed")
            self._request_id += 1
            request_id = self._request_id
            self._pending[request_id] = future
            try:
                write_frame(process.stdin, {"id": request_id, "method": method, "params": params}, MAX_FRAME_BYTES)
            except (OSError, FrameError, ValueError) as exc:
                del self._pending[request_id]
                raise PassiveDiscoveryError(f"benchcat-bus 通信失败：{exc}") from exc
        response = future.result()
        if not response["ok"]:
            error = response["error"]
            raise ERROR_TYPES.get(error["kind"], PassiveDiscoveryError)(error["message"])
        return response["result"]

    @classmethod
    def list_adapters(cls) -> list[AdapterInfo]:
        channel = cls("")
        channel._start_reader()
        try:
            return [AdapterInfo(**item) for item in channel._request("list_adapters")]
        finally:
            channel.close()

    def open(self) -> None:
        with self._lifecycle:
            if self._process is not None:
                return
            self._start_reader()
            try:
                self._request("open", adapter=self.adapter_name)
            except Exception:
                self.close()
                raise

    def close(self) -> None:
        with self._lifecycle:
            with self._lock:
                process, self._process = self._process, None
            if process is not None:
                # Keep draining stdout while EOF stops the Rust cycle and releases the NIC.
                assert process.stdin is not None and self._reader is not None
                process.stdin.close()
                self._reader.join()
                process.wait()
                self._reader = None
            with self._lock:
                self._events.clear()
                self._latest_cycle = None

    def cycle_start(self, period_ms: float) -> None:
        self.open()
        self._request("cycle_start", period_ms=period_ms)

    def cycle_stop(self) -> None:
        self._request("cycle_stop")

    def poll_events(self, limit: int = 100) -> list[tuple[str, dict[str, Any]]]:
        with self._lock:
            events = [self._events.popleft() for _ in range(min(limit, len(self._events)))]
            if len(events) < limit and self._latest_cycle is not None:
                events.append(("process_data", self._latest_cycle))
                self._latest_cycle = None
            return events

    def brd(self, address: int, length: int, timeout_us: int | None = None) -> tuple[bytes, int]:
        self.open()
        data, wkc = self._request("brd", ado=address, length=length, timeout_us=timeout_us)
        return bytes.fromhex(data), wkc

    def invalidate_topology(self) -> None:
        self.open()
        self._request("invalidate_topology")

    def build_topology(self, fingerprints: list[dict[int, bytes]]) -> None:
        serialized = [[(address, data.hex()) for address, data in station.items()] for station in fingerprints]
        self._request("build_topology", fingerprints=serialized)

    def check_write_topology(self, position: int | None) -> None:
        self._request("check_write_topology", position=position)

    def aprd(
        self, position: int, address: int, length: int, timeout_us: int | None = None,
    ) -> tuple[bytes, int]:
        self.open()
        data, wkc = self._request("aprd", position=position, ado=address, length=length, timeout_us=timeout_us)
        return bytes.fromhex(data), wkc

    def read_many(
        self, command: int, adp: int, requests: list[tuple[int, int]], timeout_us: int = 2000,
    ) -> list[tuple[bytes, int]]:
        self.open()
        results = self._request("read_many", cmd=command, adp=adp, requests=requests, timeout_us=timeout_us)
        return [(bytes.fromhex(data), wkc) for data, wkc in results]

    def station_read(
        self, position: int, address: int, length: int, timeout_us: int | None = None,
    ) -> tuple[bytes, int]:
        data, wkc = self._request("station_read", position=position, ado=address, length=length,
                                  timeout_us=timeout_us)
        return bytes.fromhex(data), wkc

    def station_read_many(
        self, position: int, requests: list[tuple[int, int]], timeout_us: int,
    ) -> list[tuple[bytes, int]]:
        results = self._request("station_read_many", position=position, requests=requests, timeout_us=timeout_us)
        return [(bytes.fromhex(data), wkc) for data, wkc in results]

    def eeprom_read(self, position: int, start_word: int, word_count: int) -> bytes:
        validate_eeprom_range(start_word, word_count * 2)
        self.open()
        return bytes.fromhex(self._request("eeprom_read", position=position, start_word=start_word, word_count=word_count))

    def write(
        self, command: int, adp: int, ado: int, data: bytes, timeout_us: int | None = None,
    ) -> int:
        self.open()
        return int(self._request(
            "write", cmd=command, adp=adp, ado=ado, data=bytes(data).hex(), timeout_us=timeout_us,
        ))

    def apwr(
        self, position: int, address: int, data: bytes, timeout_us: int | None = None,
    ) -> None:
        self.open()
        self._request(
            "apwr", position=position, ado=address, data=bytes(data).hex(), timeout_us=timeout_us,
        )

    def fp_rd(self, position: int, address: int, length: int) -> bytes:
        self.open()
        return bytes.fromhex(self._request("fp_rd", position=position, ado=address, length=length))

    def fp_wr(self, position: int, address: int, data: bytes) -> None:
        self.open()
        self._request("fp_wr", position=position, ado=address, data=bytes(data).hex())

    def eeprom_write(self, position: int, word_address: int, data: bytes) -> None:
        if len(data) != 2:
            raise ValueError("EEPROM writes are exactly one 16-bit word")
        validate_eeprom_range(word_address, len(data))
        self.open()
        self._request(
            "eeprom_write", position=position, word_address=word_address, data=bytes(data).hex(),
        )

    def read_mailbox_sm_config(self, position: int, deadline: float) -> bytes:
        self.open()
        remaining_us = max(0, int((deadline - time.monotonic()) * 1_000_000))
        return bytes.fromhex(self._request(
            "read_mailbox_sm_config", position=position, timeout_us=remaining_us,
        ))

    def _coe_request(self, method: str, position: int, **params: Any) -> Any:
        self.open()
        result = self._request(method, position=position, **params)
        for emergency in result["emergencies"]:
            logger.warning(
                "CoE Emergency: slave=%d code=0x%04X register=0x%02X data=%s",
                position, emergency["code"], emergency["register"], bytes(emergency["data"]).hex(" "),
            )
        if error := result.get("error"):
            if error["kind"] == "sdo_abort":
                raise RustSdoAbort(error["abort_code"], error["message"])
            raise ERROR_TYPES.get(error["kind"], PassiveDiscoveryError)(error["message"])
        return result["data"]

    def sdo_read(self, position: int, index: int, subindex: int, size: int = 0) -> bytes:
        return bytes.fromhex(self._coe_request("sdo_read", position, index=index, subindex=subindex, size=size))

    def sdo_write(self, position: int, index: int, subindex: int, data: bytes) -> None:
        self._coe_request("sdo_write", position, index=index, subindex=subindex, data=bytes(data).hex())

    def read_object_dictionary(self, position: int) -> list[ObjectDictionaryEntry]:
        return [
            ObjectDictionaryEntry(**{**entry, "name": bytes(entry["name"])})
            for entry in self._coe_request("object_dictionary", position)
        ]

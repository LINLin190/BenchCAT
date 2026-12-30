from __future__ import annotations

import logging
import os
import subprocess
import sys
import threading
import time
from collections import deque
from concurrent.futures import Future
from dataclasses import replace
from pathlib import Path
from typing import Any

from ..framing import FrameError, read_frame, write_frame
from ..models import (
    AdapterInfo,
    EtherCatState,
    ProcessDataSnapshot,
    SlaveIdentity,
    SlaveInfo,
    SlaveWkc,
)
from ..sii.parser import validate_eeprom_range
from .base import TopologyChangedError
from .passive_discovery import PassiveDiscoveryError, PassiveMediaDisconnected, PassiveNoResponse

MAX_FRAME_BYTES = 8 * 1024 * 1024
if getattr(sys, "frozen", False):
    DEFAULT_EXECUTABLE = Path(sys.executable).resolve().parent / "benchcat-bus.exe"
else:
    DEFAULT_EXECUTABLE = Path(__file__).resolve().parents[3] / "bus" / "target" / "release" / "benchcat-bus.exe"


class RustNotSent(PassiveDiscoveryError):
    pass


class RustUnconfirmed(PassiveDiscoveryError):
    pass


class RustStationAddressError(PassiveDiscoveryError, TopologyChangedError):
    pass


class RustTransitionTimeout(PassiveDiscoveryError):
    pass


class RustAlError(PassiveDiscoveryError):
    pass


class RustDcSyncError(PassiveDiscoveryError):
    pass


class RustLayoutError(PassiveDiscoveryError):
    pass


class RustUnsupportedLayoutError(PassiveDiscoveryError):
    pass


class RustNotInCycle(PassiveDiscoveryError):
    pass


class RustOutputLength(ValueError):
    pass


class RustNotConfigured(PassiveDiscoveryError):
    pass


class RustCoeUnsupported(PassiveDiscoveryError):
    pass


class RustCoeInfoUnavailable(PassiveDiscoveryError):
    pass


class RustIsolationError(PassiveDiscoveryError):
    adapter_label: str | None = None


ERROR_TYPES = {
    "isolation_failed": RustIsolationError,
    "no_response": PassiveNoResponse,
    "not_sent": RustNotSent,
    "unconfirmed": RustUnconfirmed,
    "media_disconnected": PassiveMediaDisconnected,
    "station_address": RustStationAddressError,
    "transition_timeout": RustTransitionTimeout,
    "al_error": RustAlError,
    "dc_sync": RustDcSyncError,
    "layout": RustLayoutError,
    "unsupported_layout": RustUnsupportedLayoutError,
    "not_in_cycle": RustNotInCycle,
    "output_length": RustOutputLength,
    "not_configured": RustNotConfigured,
    "coe_unsupported": RustCoeUnsupported,
    "coe_info_unavailable": RustCoeInfoUnavailable,
    "failed": PassiveDiscoveryError,
    "invalid": ValueError,
}
logger = logging.getLogger(__name__)


class RustSdoAbort(PassiveDiscoveryError):
    def __init__(self, abort_code: int, desc: str) -> None:
        super().__init__(desc)
        self.abort_code = abort_code
        self.desc = desc


def _build_error(error: dict[str, Any]) -> Exception:
    kind = str(error.get("kind", "failed"))
    exception_type = ERROR_TYPES.get(kind, PassiveDiscoveryError)
    exception = exception_type(str(error.get("message", "")))
    for key, value in error.items():
        if key in {"kind", "message"}:
            continue
        setattr(exception, key, value)
    setattr(exception, "kind", kind)
    return exception


class RustBusTransport:
    def __init__(self, adapter_name: str, allow_isolation: bool = False) -> None:
        self.adapter_name = adapter_name
        self.allow_isolation = allow_isolation
        self.isolated = False
        self.events_ready: threading.Event | None = None
        self._process: subprocess.Popen[bytes] | None = None
        self._request_id = 0
        self._lifecycle = threading.RLock()
        self._lock = threading.Lock()
        self._reader: threading.Thread | None = None
        self._reader_error: PassiveDiscoveryError | None = None
        self._pending: dict[int, Future[dict[str, Any]]] = {}
        self._slaves: list[SlaveInfo] = []
        self._positions: tuple[int, ...] = ()
        self._cycle_positions: tuple[int, ...] = ()
        self._event_session_id: int | None = None
        self._events: deque[tuple[str, Any, int | None]] = deque()
        self._latest_snapshot: tuple[ProcessDataSnapshot, int | None] | None = None

    @staticmethod
    def _start() -> subprocess.Popen[bytes]:
        executable = os.environ.get("BENCHCAT_BUS_EXECUTABLE") or DEFAULT_EXECUTABLE
        try:
            return subprocess.Popen(
                [executable], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        except OSError as exc:
            raise PassiveDiscoveryError(f"无法启动通信服务（{exc}）") from exc

    def _start_reader(self) -> None:
        process = self._start()
        with self._lock:
            self._process = process
            self._reader_error = None
        self._reader = threading.Thread(
            target=self._read_responses, args=(process,), name="benchcat-bus-reader", daemon=True,
        )
        self._reader.start()

    def set_slaves(self, slaves: list[SlaveInfo]) -> None:
        with self._lock:
            # Commands and asynchronous fault readbacks must update the same station records.
            self._slaves = slaves
            self._positions = tuple(sorted(slave.position for slave in self._slaves))

    def merge_state_refresh(
        self, originals: list[SlaveInfo], refreshed: list[SlaveInfo],
    ) -> None:
        with self._lock:
            for index, current in enumerate(self._slaves):
                if current is originals[index]:
                    continue
                # A fault or readback replaced this station after its AL read.
                fresh = refreshed[index]
                refreshed[index] = replace(
                    current, input_size=fresh.input_size, output_size=fresh.output_size,
                    pdo_size_source=fresh.pdo_size_source, eeprom_status=fresh.eeprom_status,
                    eeprom_status_error=fresh.eeprom_status_error, scan_errors=fresh.scan_errors,
                    dl_status=fresh.dl_status, pdi_type=fresh.pdi_type, esc_config=fresh.esc_config,
                    pdi_config=fresh.pdi_config, sync_latch_config=fresh.sync_latch_config,
                )
            self._slaves[:] = refreshed

    def set_event_session(self, session_id: int | None) -> None:
        with self._lock:
            self._event_session_id = session_id

    def clear_events(self) -> None:
        with self._lock:
            self._events.clear()
            self._latest_snapshot = None

    def _process_data_snapshot(self, data: dict[str, Any]) -> ProcessDataSnapshot:
        members = {int(item["position"]): item for item in data.get("slaves", [])}
        positions = self._positions
        if not positions and members:
            positions = tuple(range(1, max(members) + 1))
        inputs: list[bytes] = []
        outputs: list[bytes] = []
        input_valid: list[bool] = []
        slave_wkc: list[SlaveWkc | None] = [None] * max(positions, default=0)
        actual_wkc = 0
        expected_wkc = 0
        for position in positions:
            item = members.get(position)
            if item is None:
                inputs.append(b"")
                outputs.append(b"")
                input_valid.append(False)
                continue
            inputs.append(bytes.fromhex(str(item.get("inputs", ""))))
            input_valid.append(bool(item.get("input_valid", False)))
            outputs.append(bytes.fromhex(str(item.get("outputs", ""))))
            actual = int(item.get("actual_wkc", 0))
            expected = int(item.get("expected_wkc", 0))
            actual_wkc += actual
            expected_wkc += expected
            errors = item.get("wkc_errors")
            if errors is not None:
                slave_wkc[position - 1] = SlaveWkc(actual, expected, int(errors))
        return ProcessDataSnapshot(
            tuple(inputs),
            tuple(outputs),
            actual_wkc,
            expected_wkc,
            int(data.get("cycle_count", 0)),
            int(data.get("timeout_count", 0)),
            int(data.get("wkc_error_count", 0)),
            int(data.get("consecutive_errors", 0)),
            time.time(),
            tuple(input_valid),
            int(data.get("period_us", 0)),
            int(data.get("late_count", 0)),
            int(data.get("max_interval_us", 0)),
            int(data["max_jitter_us"]) if data.get("max_jitter_us") is not None else None,
            int(data.get("missed_ticks", 0)),
            dc_state=tuple(str(members.get(position, {}).get("dc_state", "off")) for position in positions),
            dc_diff_ns=tuple(members.get(position, {}).get("dc_diff_ns") for position in positions),
            dc_reference=data.get("dc_reference"),
            slave_wkc=tuple(slave_wkc),
            lost_frames=int(data.get("lost_frames", 0)),
        )

    def _slave_info(self, position: int) -> SlaveInfo:
        for info in self._slaves:
            if info.position == position:
                return info
        return SlaveInfo(
            position, f"Slave {position}", SlaveIdentity(0, 0, 0, 0), EtherCatState.NONE, 0, None, None,
        )

    def _member_slaves(self, positions: list[int]) -> list[SlaveInfo]:
        return [self._slave_info(position) for position in positions]

    def _apply_slave_changes(self, updates: list[dict[str, Any]]) -> None:
        slots = {info.position: index for index, info in enumerate(self._slaves)}
        for item in updates:
            position = int(item["position"])
            if position not in slots:
                continue
            slot = slots[position]
            old = self._slaves[slot]
            raw_value = item.get("al_status")
            code_value = item.get("al_code")
            if raw_value is None or code_value is None or int(raw_value) & 0x0F not in {1, 2, 3, 4, 8}:
                answered = raw_value is not None and code_value is not None
                self._slaves[slot] = replace(
                    old, state=EtherCatState.NONE,
                    raw_state=int(raw_value) if answered else None, observed_al_status=int(code_value) if answered else None,
                    state_error=f"AL 状态值无效：0x{int(raw_value):04X}" if answered else f"从站 {position} 状态未确认",
                    state_error_kind="invalid_state" if answered else "no_response",
                    last_confirmed_state=old.last_confirmed_state if old.state_error else old.state,
                    last_confirmed_raw_state=old.last_confirmed_raw_state if old.state_error else old.raw_state,
                    last_confirmed_al_status=old.last_confirmed_al_status if old.state_error else old.al_status,
                )
                continue
            raw_state, al_code = int(raw_value), int(code_value)
            state = EtherCatState(raw_state & 0x0F)
            self._slaves[slot] = replace(
                old,
                state=state,
                raw_state=raw_state,
                al_status=al_code,
                observed_al_status=al_code,
                state_error=None,
                state_error_kind=None,
                last_confirmed_state=state,
                last_confirmed_raw_state=raw_state,
                last_confirmed_al_status=al_code,
            )

    def _record_event(self, message: dict[str, Any]) -> None:
        kind, data = message["event"], message["data"]
        session = self._event_session_id
        if kind == "process_data":
            self._latest_snapshot = (self._process_data_snapshot(data), session)
        elif kind == "cycle_fault":
            self._latest_snapshot = None
            positions = [int(position) for position in data.get("positions", [])]
            self._events.append(("cycle_fault", {
                "reason": str(data.get("reason", "")), "positions": positions,
            }, session))
            # The follow-up AL read reports only the stations that answered.
            affected = positions or self._cycle_positions
            if affected:
                self._apply_slave_changes([{"position": position} for position in affected])
                self._events.append(("slaves_changed", None, session))
        elif kind == "cycle_members":
            positions = [int(position) for position in data.get("positions", [])]
            self._cycle_positions = tuple(positions)
            if positions:
                self._events.append(("cycle_started", self._member_slaves(positions), session))
            else:
                self._latest_snapshot = None
                self._events.append(("cycle_stopped", [], session))
        elif kind == "slaves_changed":
            self._apply_slave_changes(data.get("slaves", []))
            self._events.append(("slaves_changed", None, session))
        else:
            if kind == "coe_emergency":
                logger.warning(
                    "CoE Emergency: slave=%d code=0x%04X register=0x%02X data=%s",
                    data["position"], data["code"], data["register"], bytes(data["data"]).hex(" "),
                )
            self._events.append((kind, data, session))
        if self.events_ready is not None:
            self.events_ready.set()

    def _read_responses(self, process: subprocess.Popen[bytes]) -> None:
        assert process.stdout is not None
        try:
            with process.stdout:
                while True:
                    message = read_frame(process.stdout, MAX_FRAME_BYTES)
                    with self._lock:
                        if "event" in message:
                            self._record_event(message)
                        else:
                            future = self._pending.pop(message["id"], None)
                            if future is None:
                                raise FrameError("通信服务响应异常")
                            future.set_result(message)
        except (EOFError, OSError, FrameError, ValueError, KeyError, TypeError) as exc:
            error = PassiveDiscoveryError(f"与通信服务通信出错：{exc}")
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
                raise PassiveDiscoveryError("通信服务连接已断开")
            self._request_id += 1
            request_id = self._request_id
            self._pending[request_id] = future
            try:
                write_frame(process.stdin, {"id": request_id, "method": method, "params": params}, MAX_FRAME_BYTES)
            except (OSError, FrameError, ValueError) as exc:
                del self._pending[request_id]
                raise PassiveDiscoveryError(f"与通信服务通信出错：{exc}") from exc
        response = future.result()
        if not response["ok"]:
            raise _build_error(response["error"])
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
                params: dict[str, Any] = {"adapter": self.adapter_name}
                if self.allow_isolation:
                    params["allow_isolation"] = True
                result = self._request("open", **params)
                self.isolated = bool(result.get("isolated", False)) if isinstance(result, dict) else False
            except Exception:
                self.close()
                raise

    def link_up(self) -> bool | None:
        return self._request("link_up", adapter=self.adapter_name)

    def isolation_authorized(self) -> bool:
        return bool(self._request("isolation_status", adapter=self.adapter_name))

    def close(self) -> dict[str, Any] | None:
        with self._lifecycle:
            with self._lock:
                process = self._process
            result = None
            if process is not None:
                # Keep draining stdout while close stops the cycle and releases the NIC.
                assert process.stdin is not None and self._reader is not None
                if self.isolated:
                    try:
                        result = self._request("close")
                    except PassiveDiscoveryError as exc:
                        result = {"restored": False, "restore_error": str(exc)}
                process.stdin.close()
                self._reader.join()
                process.wait()
                self._reader = None
                self.isolated = False
                with self._lock:
                    self._process = None
            with self._lock:
                self._events.clear()
                self._latest_snapshot = None
                self._cycle_positions = ()
                self._event_session_id = None
            return result

    def cycle_stop(self) -> None:
        self._request("cycle_stop")

    def stop_station(self, position: int, timeout_us: int) -> dict[str, Any]:
        return self._request("stop_station", position=position, timeout_us=timeout_us)

    def frame_stats(self) -> dict[str, Any]:
        return self._request("frame_stats")

    def clear_frame_stats(self) -> dict[str, Any]:
        return self._request("clear_frame_stats")

    def request_state(
        self, position: int, state: int, period_ms: int, timeout_us: int, *, sync: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self.open()
        return self._request(
            "request_state", position=position, state=state, period_ms=period_ms, timeout_us=timeout_us,
            **({"sync": sync} if sync is not None else {}),
        )

    def set_curve(self, revision: int, variables: list[dict[str, Any]]) -> None:
        self._request("set_curve", revision=revision, variables=variables)

    def set_output(self, position: int, data: bytes) -> dict[str, Any]:
        self.open()
        return self._request("set_output", position=position, data=bytes(data).hex())

    def set_output_entry(self, position: int, bit_offset: int, bit_length: int, value: str) -> dict[str, Any]:
        self.open()
        return self._request(
            "set_output_entry", position=position, bit_offset=bit_offset, bit_length=bit_length, value=value,
        )

    def esc_reset(self, position: int) -> None:
        self.open()
        self._request("esc_reset", position=position)

    def sm_expectations(self, position: int, mailbox_ready: bool) -> list[list[int | None]]:
        self.open()
        return self._request("sm_expectations", position=position, mailbox_ready=mailbox_ready)

    def process_layout(self, position: int) -> dict[str, Any]:
        self.open()
        return self._request("process_layout", position=position)

    def poll_events_with_session(self, limit: int = 100) -> list[tuple[str, Any, int | None]]:
        with self._lock:
            events = []
            for _ in range(min(limit, len(self._events))):
                kind, payload, session = self._events.popleft()
                # A queued readback must not undo a later command on another station.
                events.append((kind, list(self._slaves) if kind == "slaves_changed" else payload, session))
            if len(events) < limit and self._latest_snapshot is not None:
                snapshot, session = self._latest_snapshot
                self._latest_snapshot = None
                events.append(("process_data", snapshot, session))
            return events

    def poll_events(self, limit: int = 100) -> list[tuple[str, Any]]:
        return [(kind, payload) for kind, payload, _session in self.poll_events_with_session(limit)]

    def brd(self, address: int, length: int, timeout_us: int | None = None) -> tuple[bytes, int]:
        self.open()
        data, wkc = self._request("brd", ado=address, length=length, timeout_us=timeout_us)
        return bytes.fromhex(data), wkc

    def invalidate_topology(self) -> None:
        self.open()
        self._request("invalidate_topology")

    def build_topology(self, fingerprints: list[dict[int, bytes]]) -> list[int]:
        serialized = [[(address, data.hex()) for address, data in station.items()] for station in fingerprints]
        addresses = self._request("build_topology", fingerprints=serialized)
        with self._lock:
            if fingerprints and not self._slaves:
                self._positions = tuple(range(1, len(fingerprints) + 1))
        return addresses

    def check_write_topology(self, position: int | None) -> None:
        self._request("check_write_topology", position=position)

    def bus_topology(self) -> dict[str, Any]:
        return self._request("bus_topology")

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
        if error := result.get("error"):
            if error["kind"] == "sdo_abort":
                raise RustSdoAbort(error["abort_code"], error["message"])
            raise _build_error(error)
        return result["data"]

    def sdo_read(self, position: int, index: int, subindex: int, size: int = 0) -> bytes:
        return bytes.fromhex(self._coe_request("sdo_read", position, index=index, subindex=subindex, size=size))

    def sdo_write(self, position: int, index: int, subindex: int, data: bytes) -> None:
        self._coe_request("sdo_write", position, index=index, subindex=subindex, data=bytes(data).hex())

    def read_coe_dictionary(self, position: int) -> list[dict[str, Any]]:
        return self._coe_request("coe_dictionary", position)

    def read_coe_entry_descriptions(
        self, position: int, entries: list[dict[str, int]], objects: list[int] | None = None,
    ) -> dict[str, Any]:
        return self._coe_request(
            "coe_entry_descriptions", position, entries=entries, objects=list(objects or ()),
        )

    def sdo_read_batch(self, position: int, items: list[dict[str, int]]) -> list[dict[str, bytes | str]]:
        return [
            {"data": bytes.fromhex(item["data"])} if "data" in item else item
            for item in self._coe_request("sdo_read_batch", position, items=items)
        ]

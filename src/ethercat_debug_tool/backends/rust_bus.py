from __future__ import annotations

import logging
import os
import subprocess
import time
from pathlib import Path
from typing import Any

from ..framing import FrameError, read_frame, write_frame
from ..models import AdapterInfo, ObjectDictionaryEntry
from ..sii.parser import validate_eeprom_range
from .passive_discovery import PassiveDiscoveryError, PassiveMediaDisconnected, PassiveNoResponse

MAX_FRAME_BYTES = 8 * 1024 * 1024
DEFAULT_EXECUTABLE = Path(__file__).resolve().parents[3] / "bus" / "target" / "release" / "benchcat-bus.exe"
ERROR_TYPES = {
    "no_response": PassiveNoResponse,
    "media_disconnected": PassiveMediaDisconnected,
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

    def _request(self, method: str, **params: Any) -> Any:
        process = self._process
        assert process is not None and process.stdin is not None and process.stdout is not None
        self._request_id += 1
        try:
            write_frame(process.stdin, {"id": self._request_id, "method": method, "params": params}, MAX_FRAME_BYTES)
            response = read_frame(process.stdout, MAX_FRAME_BYTES)
        except (EOFError, OSError, FrameError, ValueError) as exc:
            raise PassiveDiscoveryError(f"benchcat-bus 通信失败：{exc}") from exc
        if response.get("id") != self._request_id:
            raise PassiveDiscoveryError("benchcat-bus 响应编号不符")
        if not response["ok"]:
            error = response["error"]
            raise ERROR_TYPES.get(error["kind"], PassiveDiscoveryError)(error["message"])
        return response["result"]

    @classmethod
    def list_adapters(cls) -> list[AdapterInfo]:
        channel = cls("")
        channel._process = cls._start()
        try:
            return [AdapterInfo(**item) for item in channel._request("list_adapters")]
        finally:
            channel.close()

    def open(self) -> None:
        if self._process is not None:
            return
        self._process = self._start()
        try:
            self._request("open", adapter=self.adapter_name)
        except Exception:
            self.close()
            raise

    def close(self) -> None:
        process, self._process = self._process, None
        if process is not None:
            # Closing stdin lets the service release its Npcap handle before exiting.
            assert process.stdin is not None and process.stdout is not None
            process.stdin.close()
            process.stdout.close()
            process.wait()

    def brd(self, address: int, length: int, timeout_us: int | None = None) -> tuple[bytes, int]:
        self.open()
        data, wkc = self._request("brd", ado=address, length=length, timeout_us=timeout_us)
        return bytes.fromhex(data), wkc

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

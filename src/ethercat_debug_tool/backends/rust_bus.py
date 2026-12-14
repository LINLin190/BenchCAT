from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any

from ..framing import FrameError, read_frame, write_frame
from ..models import AdapterInfo
from ..sii.parser import validate_eeprom_range
from .passive_discovery import PassiveDiscoveryError, PassiveMediaDisconnected, PassiveNoResponse

MAX_FRAME_BYTES = 8 * 1024 * 1024
DEFAULT_EXECUTABLE = Path(__file__).resolve().parents[3] / "bus" / "target" / "release" / "benchcat-bus.exe"
ERROR_TYPES = {
    "no_response": PassiveNoResponse,
    "media_disconnected": PassiveMediaDisconnected,
    "failed": PassiveDiscoveryError,
}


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

    def brd(self, address: int, length: int) -> tuple[bytes, int]:
        self.open()
        data, wkc = self._request("brd", ado=address, length=length)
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

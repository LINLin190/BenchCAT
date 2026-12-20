from __future__ import annotations

from typing import Any

from ..backends.base import CommunicationError


def read_sync_mapping(backend: Any, position: int) -> dict[str, Any]:
    def read(requests: list[tuple[int, int]]) -> dict[int, bytes]:
        replies = backend.register_read_many(position, requests, 2000)
        values = {}
        for (address, size), reply in zip(requests, replies, strict=True):
            if reply.wkc != 1 or len(reply.data) != size:
                raise CommunicationError(f"从站 {position} 寄存器 0x{address:04X} 读取失败（WKC={reply.wkc}）")
            values[address] = reply.data
        return values

    # The counter is safe to read. Reading 0x0440 can acknowledge a watchdog event.
    regs = read([(0x0004, 2), (0x0130, 2), (0x0400, 2), (0x0420, 2), (0x0442, 1), (0x0980, 2)])
    fmmu_count, sm_count = regs[4]
    if sm_count > 16 or fmmu_count > 16:
        raise CommunicationError(f"从站 {position} 的 SM 或 FMMU 数量超出寄存器范围")
    blocks = [(0x0800, sm_count * 8), (0x0600, fmmu_count * 16)]
    if sm_count or fmmu_count:
        regs.update(read([item for item in blocks if item[1]]))
    state = regs[0x0130][0] & 15
    expected = backend.sm_expectations(position, state in (2, 4, 8)) if sm_count else []
    sms = []
    for i in range(sm_count):
        raw = regs[0x0800][8 * i:8 * i + 8]
        kind, length = expected[i] if i < len(expected) else (None, None)
        active = bool(raw[6] & 1 and not raw[7] & 1)
        start = int.from_bytes(raw[:2], "little")
        size = int.from_bytes(raw[2:4], "little")
        if kind or start or size or active:
            sms.append(dict(index=i, kind=kind, start=start, expected=length, length=size,
                            active=active, watchdog=bool(raw[4] & 0x40)))
    fmmus = []
    for i in range(fmmu_count):
        raw = regs[0x0600][16 * i:16 * i + 16]
        if raw[12] & 1:
            fmmus.append(dict(index=i, logical=int.from_bytes(raw[:4], "little"),
                              length=int.from_bytes(raw[4:6], "little"),
                              physical=int.from_bytes(raw[8:10], "little"), access=raw[11] & 3))
    watchdog_ns = (int.from_bytes(regs[0x0400], "little") + 2) * 40 * int.from_bytes(regs[0x0420], "little")
    return dict(sms=sms, fmmus=fmmus, watchdog_ns=watchdog_ns, timeouts=regs[0x0442][0],
                dc_control=regs[0x0980][0], dc_activation=regs[0x0980][1])

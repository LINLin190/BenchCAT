from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from ..backends.base import CommunicationError, EtherCatBackend, TopologyChangedError
from ..backends.passive_discovery import PassiveMediaDisconnected
from ..backends.rust_bus import RustCoeInfoUnavailable, RustNotSent
from ..esi import EsiDevice, EsiEntry, EsiObjectEntry
from ..esi.coe_dictionary import coe_data_type_name
from ..master_state import StaleMasterSession

ASSIGNMENT = {"rx": 0x1C12, "tx": 0x1C13}
INTERRUPT_ERRORS = (StaleMasterSession, TopologyChangedError, RustNotSent, PassiveMediaDisconnected, TimeoutError)


class PdoError(CommunicationError):
    def __init__(self, message: str, result: str = "unchanged") -> None:
        super().__init__(message)
        self.assignment_result = result


class DriveBlocked(PdoError):
    pass


def _values(
    backend: EtherCatBackend, position: int, keys: list[tuple[int, int]], size: int,
    *, optional: bool = False,
) -> dict[tuple[int, int], int]:
    result = {}
    for start in range(0, len(keys), 32):
        batch = keys[start:start + 32]
        items = [{"index": i, "subindex": s} for i, s in batch]
        values = backend.sdo_read_batch(position, items)
        for key, item in zip(batch, values, strict=True):
            if optional and "error" in item:
                continue
            data = item.get("data")
            if not isinstance(data, bytes) or len(data) != size:
                reason = item.get("reason") or item.get("error") or "数据长度不符"
                raise PdoError(f"无法读取 0x{key[0]:04X}:{key[1]:02X}（{reason}）")
            result[key] = int.from_bytes(data, "little")
    return result


def read_records(
    backend: EtherCatBackend, position: int, indices: Iterable[int], size: int = 2,
    *, optional: bool = False,
) -> dict[int, list[int]]:
    counts = _values(backend, position, [(i, 0) for i in indices], 1, optional=optional)
    keys = [(i, sub) for (i, _), count in counts.items() for sub in range(1, count + 1)]
    values = _values(backend, position, keys, size)
    return {i: [values[i, sub] for sub in range(1, count + 1)] for (i, _), count in counts.items()}


def _direction(
    backend: EtherCatBackend, position: int, key: str, assigned: list[int],
    objects: dict[int, dict[str, Any]] | None, device: EsiDevice | None, exact: bool,
) -> dict[str, Any]:
    assignment = ASSIGNMENT[key]
    start = 0x1600 if key == "rx" else 0x1A00
    slots = device.slots if device else ()
    direct = (device.rx_pdos if key == "rx" else device.tx_pdos) if device else ()
    if objects is None:
        candidates = {pdo.index for pdo in direct}
        if slots:
            candidates.update(pdo.index for module in slots[0] for pdo in getattr(module, key))
        editable = bool(device and device.coe_details & 4)
        maximum = None
    else:
        candidates = set(objects)
        descriptor = objects.get(assignment, {})
        writable = {e["subindex"] for e in descriptor.get("entries", []) if e["access"] & 0x08}
        editable = {0, 1} <= writable
        maximum = descriptor.get("max_subindex")

    candidates = {i for i in candidates if start <= i < start + 0x200}
    mappings = read_records(backend, position, sorted(candidates | set(assigned)), 4, optional=objects is None)
    for index in assigned:
        if index not in mappings:
            raise PdoError(f"无法读取已分配的 PDO 0x{index:04X}")

    conflicts = {i: set() for i in mappings}
    if not exact:
        # Some slaves accept alternatives of the same data together and then compute a wrong length.
        contents = {i: {value >> 8 for value in mapping if value >> 16} for i, mapping in mappings.items()}
        for index, content in contents.items():
            conflicts[index].update(i for i, other in contents.items() if i != index and content & other)
    definitions = []
    for slot in slots:
        groups = [getattr(module, key) for module in slot]
        indices = {pdo.index for group in groups for pdo in group}
        for group in groups:
            definitions.extend(group)
            others = indices - {pdo.index for pdo in group}
            for pdo in group:
                if exact and pdo.index in mappings:
                    conflicts[pdo.index].update(others & mappings.keys())
    definitions.extend(direct)
    mandatory = set()
    pdo_names = {}
    names = {}
    types = {}

    def remember(entry: EsiEntry | EsiObjectEntry, *keys: tuple[int, ...]) -> None:
        for key in keys:
            if entry.name:
                names.setdefault(key, entry.name)
            if entry.data_type:
                types.setdefault(key, entry.data_type)

    for pdo in definitions:
        if exact and pdo.index in mappings:
            if pdo.flags & 1:
                mandatory.add(pdo.index)
            for other in pdo.excludes:
                if other in mappings and other != pdo.index:
                    conflicts[pdo.index].add(other)
                    conflicts[other].add(pdo.index)
        if pdo.name:
            pdo_names.setdefault(pdo.index, pdo.name)
        for entry in pdo.entries:
            remember(entry, (pdo.index, entry.index, entry.subindex), (entry.index, entry.subindex))
    if device:
        for entry in device.objects:
            remember(entry, (entry.index, entry.subindex))

    def prefer(esi: str | None, sdo: str | None) -> str | None:
        return (esi or sdo) if exact else (sdo or esi)

    dictionary = objects or {}
    sdo_entries = {(i, e["subindex"]): e for i, obj in dictionary.items() for e in obj.get("entries", [])}
    pdos = []
    for index, mapping in mappings.items():
        entries = []
        for value in mapping:
            obj, sub = value >> 16, (value >> 8) & 0xFF
            entry = {"index": obj, "subindex": sub, "bit_length": value & 0xFF, "name": "", "data_type": None}
            # Index 0 is padding: it has no name, but it moves everything after it.
            if obj:
                sdo = sdo_entries.get((obj, sub), {})
                entry["name"] = prefer(names.get((index, obj, sub)) or names.get((obj, sub)), sdo.get("name")) or ""
                entry["data_type"] = prefer(types.get((index, obj, sub)) or types.get((obj, sub)),
                                            coe_data_type_name(sdo.get("data_type", 0)))
            entries.append(entry)
        pdos.append({
            "index": index, "name": prefer(pdo_names.get(index), dictionary.get(index, {}).get("name")) or "",
            "bit_length": sum(value & 0xFF for value in mapping), "mandatory": index in mandatory,
            "excludes": sorted(conflicts[index]), "entries": entries,
        })
    fixed = (len(pdos) <= 1 and bool(assigned)) or (len(mandatory) == len(pdos) and mandatory <= set(assigned))
    return {"assignment": assignment, "assigned": assigned, "editable": editable and not fixed,
            "max_count": maximum, "pdos": pdos}


def read_options(
    backend: EtherCatBackend, position: int, device: EsiDevice | None, exact: bool,
) -> dict[str, Any]:
    try:
        objects = {obj["index"]: obj for obj in backend.read_coe_dictionary(position)}
    except RustCoeInfoUnavailable:
        objects = None
    current = read_records(backend, position, ASSIGNMENT.values())
    options = {key: _direction(backend, position, key, current[i], objects, device, exact)
               for key, i in ASSIGNMENT.items()}
    presets = []
    if device and device.slots:
        first = device.slots[0]
        available = {key: {pdo["index"] for pdo in options[key]["pdos"]} for key in ASSIGNMENT}
        if all(set(options[key]["assigned"]) <= {p.index for m in first for p in getattr(m, key)}
               for key in ASSIGNMENT):
            for module in first:
                preset = {key: [p.index for p in getattr(module, key)] for key in ASSIGNMENT}
                if any(preset.values()) and all(set(preset[k]) <= available[k] for k in ASSIGNMENT):
                    presets.append({"name": module.name, **preset})
    return {**options, "presets": presets, "exclusions_known": exact}


def validate_changes(options: dict[str, Any], params: dict[str, Any]) -> dict[int, list[int]]:
    changes = {}
    for key, index in ASSIGNMENT.items():
        if key not in params:
            continue
        direction = options[key]
        target = params[key]
        if not isinstance(target, list) or any(type(i) is not int for i in target):
            raise PdoError("PDO 索引无效")
        selected = set(target)
        if len(selected) != len(target):
            raise PdoError("不能重复分配同一个 PDO")
        maximum = direction["max_count"]
        if len(target) > (maximum if maximum is not None else 255):
            raise PdoError(f"0x{index:04X} 的 PDO 数量超过上限")
        pdos = {pdo["index"]: pdo for pdo in direction["pdos"]}
        if not selected <= pdos.keys():
            raise PdoError("所选 PDO 不在候选列表中，请重新读取")
        if not direction["editable"]:
            raise PdoError(f"0x{index:04X} 的分配固定，不能修改")
        for pdo in pdos.values():
            i = pdo["index"]
            if pdo["mandatory"] and i in direction["assigned"] and i not in selected:
                raise PdoError(f"不能去掉 PDO 0x{i:04X}")
            if i in selected and selected.intersection(pdo["excludes"]):
                raise PdoError("所选 PDO 不能同时使用")
        if target != direction["assigned"]:
            changes[index] = target
    return changes


def check_drive(backend: EtherCatBackend, position: int, options: dict[str, Any]) -> None:
    mapped = [(e["index"], e["subindex"]) for key in ASSIGNMENT for pdo in options[key]["pdos"]
              if pdo["index"] in options[key]["assigned"] for e in pdo["entries"]
              if 0x6000 <= e["index"] <= 0x9FFF]
    if not any(sub == 0 and i % 0x800 in (0x40, 0x41) for i, sub in mapped):
        device_type = _values(backend, position, [(0x1000, 0)], 4)[0x1000, 0]
        if device_type & 0xFFFF != 402:
            return
    axes = {(i - 0x6000) // 0x800 for i, _ in mapped} or {0}
    try:
        words = _values(backend, position, [(0x6041 + axis * 0x800, 0) for axis in sorted(axes)], 2)
    except INTERRUPT_ERRORS:
        raise
    except Exception as exc:
        if isinstance(exc.__cause__, INTERRUPT_ERRORS):
            raise
        raise DriveBlocked("无法读取驱动器状态字，请检查从站") from exc
    for (index, _), word in words.items():
        if word & 0x6F == 0x27:
            reason = "已运行使能"
        elif word & 0x6F == 0x07:
            reason = "正在快速停止"
        elif word & 0x4F == 0x0F:
            reason = "正在处理故障"
        else:
            continue
        raise DriveBlocked(f"驱动器{reason}，不能修改 PDO 分配（状态字 0x{index:04X}）")

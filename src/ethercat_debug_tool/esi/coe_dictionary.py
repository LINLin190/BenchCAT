from __future__ import annotations

import re
from typing import Any

from .parser import EsiObjectEntry

COE_DATA_TYPES = {
    "BOOL": 1, "SINT": 2, "INT": 3, "DINT": 4, "USINT": 5, "UINT": 6, "UDINT": 7,
    "REAL": 8, "STRING": 9, "VISIBLE_STRING": 9, "OCTET_STRING": 10, "LREAL": 0x11,
    "LINT": 0x15, "ULINT": 0x1B,
}


COE_TYPE_NAMES: dict[int, str] = {
    0x0001: "BOOL",
    0x0002: "SINT",
    0x0003: "INT",
    0x0004: "DINT",
    0x0005: "USINT",
    0x0006: "UINT",
    0x0007: "UDINT",
    0x0008: "REAL",
    0x0009: "STRING",
    0x000A: "OCTET_STRING",
    0x000B: "WSTRING",
    0x000F: "DOMAIN",
    0x0010: "INT24",
    0x0011: "LREAL",
    0x0015: "LINT",
    0x0016: "UINT24",
    0x001B: "ULINT",
}


def coe_data_type_name(data_type: int) -> str | None:
    if 0x0030 <= data_type <= 0x0037:
        return f"BIT{data_type - 0x002F}"
    return COE_TYPE_NAMES.get(data_type)


def _state_bits(restrictions: str) -> int:
    if not restrictions:
        return 0x07
    states = re.split(r"[,\s]+", restrictions.upper())
    return sum(1 << bit for bit, state in enumerate(("PREOP", "SAFEOP", "OP")) if state in states)


def dictionary_from_esi(entries: tuple[EsiObjectEntry, ...]) -> list[dict[str, Any]]:
    objects: dict[int, dict[str, Any]] = {}
    for entry in entries:
        obj = objects.setdefault(entry.index, {
            "index": entry.index, "name": entry.object_name or entry.name,
            "object_code": entry.object_code, "max_subindex": 0, "entries": [],
        })
        obj["max_subindex"] = max(obj["max_subindex"], entry.subindex)
        permissions = entry.access.lower()
        access = 0
        if permissions in {"ro", "rw"}:
            access |= _state_bits(entry.read_restrictions)
        if permissions in {"wo", "rw"}:
            access |= _state_bits(entry.write_restrictions) << 3
        mapping = entry.pdo_mapping.upper()
        if "R" in mapping:
            access |= 0x40
        if "T" in mapping:
            access |= 0x80
        type_name = entry.data_type.upper()
        if re.fullmatch(r"STRING\(\d+\)", type_name):
            type_name = "STRING"
        elif re.fullmatch(r"ARRAY\s*\[.*\]\s*OF\s+BYTE", type_name):
            type_name = "OCTET_STRING"
        data_type = COE_DATA_TYPES.get(type_name, 0)
        value = {
            "subindex": entry.subindex, "name": entry.name or obj["name"],
            "data_type": data_type, "bit_length": entry.bit_length, "access": access,
        }
        if data_type == 0:
            value["type_name"] = entry.data_type
        obj["entries"].append(value)
    return list(objects.values())

"""Analyze BenchCAT frame trace bundles without opening an adapter."""

from __future__ import annotations

import argparse
import json
import math
import struct
from bisect import bisect_right
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path

_COMMANDS = "NOP APRD APWR APRW FPRD FPWR FPRW BRD BWR BRW LRD LWR LRW ARMW FRMW".split()
_MOVING_ADP = {1, 2, 3, 7, 8, 9, 13}
_LOGICAL = {10, 11, 12}
_PCAP_FORMAT = {
    b"\xd4\xc3\xb2\xa1": ("<", 1000), b"\xa1\xb2\xc3\xd4": (">", 1000),
    b"\x4d\x3c\xb2\xa1": ("<", 1), b"\xa1\xb2\x3c\x4d": (">", 1),
}


@dataclass(slots=True)
class Datagram:
    cmd: int
    idx: int
    adp: int | None
    ado: int | None
    logical_address: int | None
    length: int
    wkc: int

    def shape(self) -> tuple:
        adp = None if self.cmd in _MOVING_ADP else self.adp
        return self.cmd, self.idx, adp, self.ado, self.logical_address, self.length


@dataclass(slots=True)
class Frame:
    segment: str
    packet_no: int
    timestamp_ns: int
    captured_len: int
    original_len: int
    source: str
    datagrams: list[Datagram]
    parse_error: str | None = None

    def key(self) -> tuple:
        mac = bytearray.fromhex(self.source.replace(":", ""))
        # The ESC can set this bit on return. It is not a direction flag.
        mac[0] &= 0xFD
        return bytes(mac), self.datagrams[0].idx, tuple(item.shape() for item in self.datagrams)


def _parse_datagrams(packet: bytes) -> list[Datagram]:
    if len(packet) < 16 or packet[12:14] != b"\x88\xa4":
        raise ValueError("not_ethercat")
    header, = struct.unpack_from("<H", packet, 14)
    end = 16 + (header & 0x7FF)
    if header >> 12 != 1 or end > len(packet):
        raise ValueError("invalid_ethercat_header")
    items = []
    offset = 16
    while offset + 12 <= end:
        cmd, idx, adp, ado, flags, _irq = struct.unpack_from("<BBHHHH", packet, offset)
        length = flags & 0x7FF
        wkc_at = offset + 10 + length
        if wkc_at + 2 > end:
            break
        wkc, = struct.unpack_from("<H", packet, wkc_at)
        if cmd in _LOGICAL:
            items.append(Datagram(cmd, idx, None, None, adp | (ado << 16), length, wkc))
        else:
            items.append(Datagram(cmd, idx, adp, ado, None, length, wkc))
        offset = wkc_at + 2
        if not flags & 0x8000:
            if offset == end:
                return items
            break
    raise ValueError("invalid_datagram_chain")


def _read_frames(directory: Path, segments: list[dict], incomplete: list[str]):
    for segment in segments:
        name = segment["file"]
        path = directory / name
        if name.endswith(".partial"):
            incomplete.append(name)
            if not path.exists():
                path = path.with_suffix("")
        with path.open("rb") as stream:
            header = stream.read(24)
            if len(header) != 24 or header[:4] not in _PCAP_FORMAT:
                raise ValueError(f"Invalid PCAP header in {name}")
            endian, resolution = _PCAP_FORMAT[header[:4]]
            snaplen, link_type = struct.unpack_from(f"{endian}II", header, 16)
            if link_type & 0xFFFF != 1:
                raise ValueError(f"Expected Ethernet PCAP in {name}")
            packet_header = struct.Struct(f"{endian}IIII")
            packet_no = 0
            while record := stream.read(packet_header.size):
                if len(record) != packet_header.size:
                    incomplete.append(name)
                    break
                sec, fraction, caplen, original_len = packet_header.unpack(record)
                if caplen > snaplen or caplen > original_len:
                    raise ValueError(f"Invalid captured length in {name}")
                packet = stream.read(caplen)
                if len(packet) != caplen:
                    incomplete.append(name)
                    break
                packet_no += 1
                timestamp_ns = sec * 1_000_000_000 + fraction * resolution
                frame = Frame(name, packet_no, timestamp_ns, caplen, original_len, packet[6:12].hex(":"), [])
                try:
                    frame.datagrams = _parse_datagrams(packet)
                except ValueError as exc:
                    frame.parse_error = str(exc)
                yield frame


@dataclass(slots=True)
class _Window:
    start: int
    end: int
    fields: dict


class _Timeline:
    def __init__(self, events: list[dict], clock_resolution: int) -> None:
        starts = {}
        windows = []
        anchors = []
        for event in events:
            kind = event["type"]
            if kind == "clock_anchor":
                anchors.append(event)
            elif kind == "operation_start":
                starts[event["task_seq"]] = event
            elif kind == "operation_end" and event["task_seq"] in starts:
                start = starts.pop(event["task_seq"])
                fields = {name: start[name] for name in ("operation_id", "method", "task_seq", "session_id")}
                windows.append(_Window(start["mono_ns"], event["mono_ns"], fields))
            elif kind == "cycle":
                fields = {name: event[name] for name in ("cycle_id", "cycle_seq")}
                fields.update(method="pdo_cycle", operation_id=f"cycle:{event['cycle_id']}")
                windows.append(_Window(event["start_ns"], event["end_ns"], fields))
        self.windows = sorted(windows, key=lambda window: window.start)
        self.starts = [window.start for window in self.windows]
        self.ends = []
        furthest = 0
        for window in self.windows:
            furthest = max(furthest, window.end)
            self.ends.append(furthest)
        self.anchors = anchors
        self.epochs = [anchor["epoch_ns"] for anchor in anchors]
        self.clock_ordered = all(left < right for left, right in zip(self.epochs, self.epochs[1:]))
        self.clock_resolution = clock_resolution

    def clock_range(self, timestamp_ns: int) -> tuple[int, int] | None:
        position = bisect_right(self.epochs, timestamp_ns)
        if not self.clock_ordered or not 0 < position < len(self.anchors):
            return None
        left, right = self.anchors[position - 1:position + 1]
        offsets = [anchor["mono_ns"] - anchor["epoch_ns"] for anchor in (left, right)]
        margin = self.clock_resolution + max(left["span_ns"], right["span_ns"]) // 2
        return timestamp_ns + min(offsets) - margin, timestamp_ns + max(offsets) + margin

    def owner(self, timestamp_ns: int) -> tuple[_Window | None, str | None]:
        bounds = self.clock_range(timestamp_ns)
        if bounds is None:
            return None, "clock_unavailable_or_discontinuous"
        low, high = bounds
        index = bisect_right(self.starts, high) - 1
        candidates = []
        while index >= 0 and self.ends[index] > low:
            window = self.windows[index]
            if window.end > low:
                candidates.append(window)
            index -= 1
        if not candidates:
            return None, "outside_operation_windows"
        if len(candidates) != 1 or not candidates[0].start <= low <= high < candidates[0].end:
            return None, "operation_window_ambiguous"
        return candidates[0], None


def _pair_frames(frames, timeline: _Timeline):
    pending: dict[tuple, Frame | None] = {}
    for frame in frames:
        if frame.parse_error:
            yield frame, None, "unmatched", frame.parse_error, "unknown"
            continue
        key = frame.key()
        response = any(item.wkc for item in frame.datagrams)
        if not response:
            if key not in pending:
                pending[key] = frame
            else:
                if (previous := pending[key]) is not None:
                    yield previous, None, "ambiguous", "repeated_zero_wkc", "unknown"
                yield frame, None, "ambiguous", "repeated_zero_wkc", "unknown"
                pending[key] = None
        elif key not in pending:
            yield frame, None, "unmatched", "no_request_seen", "rx"
        elif (request := pending.pop(key)) is None:
            yield frame, None, "ambiguous", "multiple_request_candidates", "rx"
        else:
            window, _ = timeline.owner(request.timestamp_ns)
            response_time = timeline.clock_range(frame.timestamp_ns)
            if frame.timestamp_ns < request.timestamp_ns:
                reason = "timestamp_reversed"
            elif window is not None and response_time is not None and response_time[0] >= window.end:
                reason = "response_after_operation_window"
            else:
                yield request, frame, "paired", None, "tx"
                continue
            yield request, None, "ambiguous", reason, "tx"
            yield frame, None, "ambiguous", reason, "rx"
    for request in pending.values():
        if request is not None:
            yield request, None, "unmatched", "no_response_seen", "tx"


def _distribution(values: list[float]) -> dict:
    ordered = sorted(values)
    result = {"samples": len(ordered)}
    for label, rank in (("p50", 0.50), ("p95", 0.95), ("p99", 0.99), ("max", 1.0)):
        result[label] = ordered[math.ceil(rank * len(ordered)) - 1] if ordered else None
    return result


def _cycle_summary(events: list[dict]) -> list[dict]:
    groups = defaultdict(list)
    for event in events:
        if event["type"] == "cycle":
            groups[event["period_ns"]].append(event)
    result = []
    for period, rows in sorted(groups.items()):
        intervals = []
        missing = 0
        previous = {}
        for row in rows:
            prior = previous.get(row["cycle_id"])
            expected_seq = prior["cycle_seq"] + 1 if prior is not None else 1
            if row["cycle_seq"] > expected_seq:
                missing += row["cycle_seq"] - expected_seq
            elif prior is not None and row["cycle_seq"] == expected_seq:
                intervals.append(row["start_ns"] - prior["start_ns"])
            previous[row["cycle_id"]] = row
        result.append({
            "period_ms": period / 1e6, "cycles": len(rows), "missing_cycle_records": missing,
            "interval_us": _distribution([value / 1000 for value in intervals]),
            "period_error_us": _distribution([(value - period) / 1000 for value in intervals]),
            "over_1_5_periods": sum(2 * value > 3 * period for value in intervals),
            "over_2_periods": sum(value > 2 * period for value in intervals),
            "wkc_anomalies": sum(row["actual_wkc"] is not None and row["actual_wkc"] != row["expected_wkc"]
                                 for row in rows),
            "wkc_missing": sum(row["actual_wkc"] is None for row in rows),
        })
    return result


def _command_name(cmd: int) -> str:
    return _COMMANDS[cmd] if cmd < len(_COMMANDS) else f"0x{cmd:02x}"


def analyze(directory: Path) -> dict:
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("schema_version") != 1:
        raise ValueError("Expected frame trace schema version 1")
    events = []
    event_path = directory / "events.jsonl"
    if event_path.exists():
        with event_path.open(encoding="utf-8") as stream:
            events = [json.loads(line) for line in stream if line.endswith("\n") and line.strip()]
    timeline = _Timeline(events, manifest.get("wall_clock_resolution_ns", 0) + manifest["timestamp_resolution_ns"])
    counts: Counter = Counter()
    groups = defaultdict(lambda: {"frames": Counter(), "rtts": [], "wkc": defaultdict(Counter)})
    incomplete: list[str] = []
    frames = _read_frames(directory, manifest["segments"], incomplete)
    with (directory / "frames.jsonl").open("w", encoding="utf-8") as output:
        for frame, peer, status, reason, direction in _pair_frames(frames, timeline):
            window, owner_reason = timeline.owner(frame.timestamp_ns) if direction == "tx" else (None, "tx_unresolved")
            owner = window.fields if window is not None else {"operation_id": None}
            rtt = (peer.timestamp_ns - frame.timestamp_ns) / 1000 if peer is not None else None
            legs = [(frame, peer, direction)] if peer is None else [(frame, peer, "tx"), (peer, frame, "rx")]
            for leg, other, leg_direction in legs:
                counts[status] += 1
                row = asdict(leg)
                row.update(owner, status=status, direction=leg_direction, reason=reason, rtt_us=rtt,
                           operation_reason=owner_reason,
                           peer={"segment": other.segment, "packet_no": other.packet_no} if other else None)
                output.write(json.dumps(row, separators=(",", ":")) + "\n")
                commands = {_command_name(item.cmd) for item in leg.datagrams}
                method = owner.get("method", "unassigned")
                for command in commands:
                    group = groups[(method, command)]
                    group["frames"][status] += 1
                    if leg_direction == "tx" and rtt is not None:
                        group["rtts"].append(rtt)
                for item in leg.datagrams:
                    groups[(method, _command_name(item.cmd))]["wkc"][leg_direction][item.wkc] += 1
    summary = {
        "schema_version": 1, "trace_id": manifest["trace_id"], "frames": sum(counts.values()),
        "paired_frames": counts["paired"], "unmatched_frames": counts["unmatched"],
        "ambiguous_frames": counts["ambiguous"], "capture_stats": manifest.get("capture_stats"),
        "events_dropped": manifest.get("events_dropped"), "stop_reason": manifest.get("stop_reason"),
        "incomplete_segments": sorted(set(incomplete)),
        "by_operation_command": [
            {"operation": method, "command": command, "frames": sum(group["frames"].values()),
             "unmatched": group["frames"]["unmatched"], "ambiguous": group["frames"]["ambiguous"],
             "rtt_us": _distribution(group["rtts"]), "wkc": group["wkc"]}
            for (method, command), group in sorted(groups.items())
        ],
        "cycles": _cycle_summary(events),
    }
    (directory / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    try:
        summary = analyze(args.directory)
    except (OSError, ValueError, KeyError) as exc:
        parser.exit(1, f"{exc}\n")
    stats = summary["capture_stats"] or {}
    print(f"Frames {summary['frames']}: paired {summary['paired_frames']}, "
          f"unmatched {summary['unmatched_frames']}, ambiguous {summary['ambiguous_frames']}. "
          f"Capture drops {stats.get('ps_drop', 'unknown')}.")
    for group in summary["by_operation_command"]:
        rtt = "/".join(str(group["rtt_us"][p]) for p in ("p50", "p95", "p99", "max"))
        wkc = json.dumps(group["wkc"], separators=(",", ":"))
        print(f"{group['operation']} / {group['command']}: {group['frames']} frames, "
              f"RTT p50/p95/p99/max us {rtt}, unmatched {group['unmatched']}, "
              f"ambiguous {group['ambiguous']}, WKC {wkc}.")
    for cycle in summary["cycles"]:
        print(f"PDO {cycle['period_ms']:g} ms: {cycle['cycles']} cycles, "
              f"interval p99 {cycle['interval_us']['p99']} us, max {cycle['interval_us']['max']} us, "
              f">1.5x {cycle['over_1_5_periods']}, >2x {cycle['over_2_periods']}, WKC errors {cycle['wkc_anomalies']}.")


if __name__ == "__main__":
    main()

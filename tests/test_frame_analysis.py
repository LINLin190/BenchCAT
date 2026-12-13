import json
import struct
import subprocess
import sys
from pathlib import Path

from ethercat_debug_tool.frame_analysis import analyze

_EPOCH = 1_700_000_000
_SOURCE = bytes.fromhex("010101010101")
_RETURN = bytes.fromhex("030101010101")
_RAW = bytes.fromhex("020102030405")


def _packet(source, *datagrams):
    payload = bytearray()
    for position, (cmd, idx, adp, ado, data, wkc) in enumerate(datagrams):
        flags = len(data) | (0x8000 if position + 1 < len(datagrams) else 0)
        payload.extend(struct.pack("<BBHHHH", cmd, idx, adp, ado, flags, 0))
        payload.extend(data)
        payload.extend(struct.pack("<H", wkc))
    packet = b"\xff" * 6 + source + b"\x88\xa4" + struct.pack("<H", 0x1000 | len(payload)) + payload
    return packet.ljust(60, b"\x00")


def _bundle(directory: Path, segments, events=()):
    files = []
    for number, records in enumerate(segments, start=1):
        name = f"{number:04d}.pcap"
        with (directory / name).open("wb") as pcap:
            pcap.write(struct.pack("<IHHIIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 1))
            for offset_us, packet in records:
                pcap.write(struct.pack("<IIII", _EPOCH, offset_us, len(packet), len(packet)))
                pcap.write(packet)
        files.append({"file": name, "packets": len(records)})
    manifest = {"schema_version": 1, "trace_id": "synthetic", "segments": files,
                "timestamp_resolution_ns": 1000, "capture_stats": {"ps_recv": 6, "ps_drop": 0, "ps_ifdrop": 0},
                "stop_reason": "closed", "events_dropped": 0}
    (directory / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    anchors = [{"type": "clock_anchor", "epoch_ns": _EPOCH * 10**9 + stamp, "mono_ns": stamp,
                "span_ns": 0} for stamp in (0, 1_000_000_000)]
    (directory / "events.jsonl").write_text(
        "".join(json.dumps(event) + "\n" for event in (*anchors, *events)), encoding="utf-8",
    )


def _window(seq, method, start_us, end_us):
    return (
        {"type": "operation_start", "task_seq": seq, "operation_id": f"user:{seq}", "method": method,
         "session_id": 1, "mono_ns": start_us * 1000},
        {"type": "operation_end", "task_seq": seq, "mono_ns": end_us * 1000},
    )


def _frames(directory):
    return [json.loads(line) for line in (directory / "frames.jsonl").read_text(encoding="utf-8").splitlines()]


def _cycle(seq, start_us, wkc):
    return {"type": "cycle", "cycle_id": 9, "cycle_seq": seq, "period_ns": 2_000_000,
            "scheduled_ns": start_us * 1000, "start_ns": start_us * 1000,
            "end_ns": (start_us + 60) * 1000, "actual_wkc": wkc, "expected_wkc": 3}


def test_trace_bundle_cli(tmp_path):
    tx = _packet(_SOURCE, (1, 1, 0xFFFF, 0x0130, b"\0\0", 0), (4, 1, 0x1002, 0x0134, b"\0\0", 0))
    rx = _packet(_RETURN, (1, 1, 2, 0x0130, b"\x02\0", 1), (4, 1, 0x1002, 0x0134, b"\0\0", 1))
    logical_tx = _packet(_SOURCE, (12, 3, 0x5678, 0x1234, b"\0", 0))
    logical_rx = _packet(_SOURCE, (12, 3, 0x5678, 0x1234, b"\x01", 3))
    _bundle(tmp_path, [[(100, tx)], [(180, rx), (10_020, logical_tx), (10_040, logical_rx)]],
            (*_window(1, "register_read", 80, 210), _cycle(1, 10_000, 3), _cycle(2, 12_000, 3),
             _cycle(3, 16_500, 1), _cycle(5, 20_500, None)))
    result = subprocess.run([sys.executable, "-m", "ethercat_debug_tool.frame_analysis", str(tmp_path)],
                            check=True, capture_output=True, text=True)
    assert "Frames 4: paired 4, unmatched 0, ambiguous 0. Capture drops 0." in result.stdout
    assert "PDO 2 ms: 4 cycles, interval p99 4500.0 us, max 4500.0 us, >1.5x 1, >2x 1, WKC errors 1." in result.stdout
    print(result.stdout, end="")
    summary = json.loads((tmp_path / "summary.json").read_text(encoding="utf-8"))
    assert summary["cycles"][0]["missing_cycle_records"] == 1
    assert summary["cycles"][0]["wkc_missing"] == 1
    assert summary["by_operation_command"][1]["rtt_us"] == {"samples": 1, "p50": 80, "p95": 80, "p99": 80, "max": 80}
    sent, returned, logical_request, _ = _frames(tmp_path)
    assert sent["peer"] == {"segment": "0002.pcap", "packet_no": 1}
    assert sent["operation_id"] == returned["operation_id"] == "user:1"
    assert [d["adp"] for d in returned["datagrams"]] == [2, 0x1002]
    assert [d["wkc"] for d in returned["datagrams"]] == [1, 1]
    assert logical_request["datagrams"][0]["logical_address"] == 0x12345678
    assert logical_request["cycle_seq"] == 1


def test_unmatched_and_ambiguous_are_not_timed(tmp_path):
    def packet(idx, wkc, adp=0x1001):
        return _packet(_RAW, (4, idx, adp, 0x130, b"\0\0", wkc))

    bad = packet(7, 0)[:18]
    _bundle(tmp_path, [[(100, packet(16, 0)), (110, packet(16, 0)), (120, packet(16, 1)),
                       (130, packet(17, 0)), (140, packet(17, 1, 0x1002)), (150, bad),
                       (160, packet(18, 0)), (170, packet(18, 0))]])
    summary = analyze(tmp_path)
    assert summary["paired_frames"] == 0
    assert summary["ambiguous_frames"] == 5
    assert summary["unmatched_frames"] == 3
    rows = _frames(tmp_path)
    assert all(row["rtt_us"] is None for row in rows)
    assert {row["reason"] for row in rows if row["status"] == "unmatched"} == {
        "no_response_seen", "no_request_seen", "invalid_ethercat_header",
    }


def test_operation_overlap_and_late_response(tmp_path):
    def packet(idx, wkc):
        return _packet(_RAW, (1, idx, wkc, 0x130, b"\0\0", wkc))

    _bundle(tmp_path, [[(100, packet(16, 0)), (110, packet(16, 1)),
                       (195, packet(17, 0)), (250, packet(17, 1))]],
            (*_window(1, "read_one", 80, 220), *_window(2, "read_two", 90, 130)))
    summary = analyze(tmp_path)
    assert summary["ambiguous_frames"] == 2
    sent, returned, late_sent, late_returned = _frames(tmp_path)
    assert sent["operation_id"] is returned["operation_id"] is None
    assert sent["operation_reason"] == "operation_window_ambiguous"
    assert late_sent["operation_id"] == "user:1"
    assert late_returned["operation_id"] is None
    assert late_returned["reason"] == "response_after_operation_window"
    assert late_returned["rtt_us"] is None

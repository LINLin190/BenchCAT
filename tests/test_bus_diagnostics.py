from ethercat_debug_tool.backends.base import CommunicationError
from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.backends.rust_bus import RustBusTransport
from ethercat_debug_tool.bridge import BridgeRuntime, _json_value
from ethercat_debug_tool.models import RegisterRead


class CounterBackend(MockBackend):
    def __init__(self):
        super().__init__()
        self.reads = []
        self.writes = []

    def register_read_many(self, position, requests, timeout_us):
        self.reads.append((position, requests, timeout_us))
        if position == 2:
            raise CommunicationError("应答超时")
        return [
            RegisterRead(position, 0x0110, b"\x34\x12", 1, 0, 0),
            RegisterRead(position, 0x0300, bytes(range(20)), 0 if position == 3 else 1, 0, 0),
        ]

    def register_write_raw(self, position, address, data, timeout_us):
        self.writes.append((position, address, data, timeout_us))
        return 1


class EventSink:
    def event(self, *args):
        pass


def test_bus_counters_parse_and_isolate_failed_stations(tmp_path):
    backend = CounterBackend()
    audit_path = tmp_path / "audit.jsonl"
    runtime = BridgeRuntime(EventSink(), backend_factory=lambda: backend, audit_path=audit_path)
    try:
        runtime.dispatch("connect", {"adapter": "demo0"})
        runtime.dispatch("scan", {})
        first, second, third = runtime.dispatch("bus_counters", {})["slaves"]
        assert backend.reads == [(p, [(0x0110, 2), (0x0300, 20)], 2000) for p in (1, 2, 3)]
        assert first == {
            "position": 1,
            "dl_status": 0x1234,
            "ports": [
                {"invalid_frame": 0, "rx_error": 1, "forwarded": 8, "lost_link": 16},
                {"invalid_frame": 2, "rx_error": 3, "forwarded": 9, "lost_link": 17},
                {"invalid_frame": 4, "rx_error": 5, "forwarded": 10, "lost_link": 18},
                {"invalid_frame": 6, "rx_error": 7, "forwarded": 11, "lost_link": 19},
            ],
            "processing_unit": 12,
            "pdi": 13,
            "pdi_error_code": 0x0F0E,
        }
        assert second == {"position": 2, "error": "应答超时"}
        assert third["position"] == 3 and "WKC=0" in third["error"]
        assert not audit_path.exists()

        assert runtime.dispatch("clear_counters", {"positions": [2]}) == {"cleared": [2]}
        assert backend.writes == [(2, address, b"\x00", 2000) for address in (0x0300, 0x0310, 0x030C, 0x030D)]
    finally:
        runtime.shutdown()


def test_mock_bus_counters_preserve_raw_pdi_error_code(tmp_path):
    backend = MockBackend()
    runtime = BridgeRuntime(EventSink(), backend_factory=lambda: backend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("connect", {"adapter": "demo0"})
        runtime.dispatch("scan", {})
        assert runtime.dispatch("bus_counters", {"positions": [1]})["slaves"][0]["pdi_error_code"] == 0
        backend.register_write(1, 0x030D, b"\x03\x34\x12", 2000)
        result = runtime.dispatch("bus_counters", {"positions": [1]})["slaves"][0]
        assert result["pdi"] == 3
        assert result["pdi_error_code"] == 0x1234
        runtime.dispatch("clear_counters", {"positions": [1]})
        result = runtime.dispatch("bus_counters", {"positions": [1]})["slaves"][0]
        assert result["pdi"] == 0
        assert result["pdi_error_code"] == 0x1234
    finally:
        runtime.shutdown()


def test_process_data_reports_wkc_only_for_cycle_members():
    channel = RustBusTransport("adapter")
    snapshot = channel._process_data_snapshot({
        "lost_frames": 7,
        "slaves": [
            {"position": 2, "actual_wkc": 0, "expected_wkc": 0, "wkc_errors": None},
            {"position": 3, "actual_wkc": 2, "expected_wkc": 3, "wkc_errors": 4},
            {"position": 4, "actual_wkc": 3, "expected_wkc": 3, "wkc_errors": 0},
        ],
    })
    assert (snapshot.actual_wkc, snapshot.expected_wkc) == (5, 6)
    assert _json_value(snapshot)["lost_frames"] == 7
    assert _json_value(snapshot)["slave_wkc"] == [
        None, None, {"actual": 2, "expected": 3, "errors": 4}, {"actual": 3, "expected": 3, "errors": 0},
    ]


def test_mock_frame_stats_through_bridge(tmp_path):
    runtime = BridgeRuntime(EventSink(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("connect", {"adapter": "demo0"})
        first = runtime.dispatch("frame_stats", {})
        cleared = runtime.dispatch("clear_frame_stats", {})
        assert cleared["timestamp_ms"] >= first["timestamp_ms"]
        for stats in (first, cleared):
            assert {key: value for key, value in stats.items() if key != "timestamp_ms"} == {
                "cyclic_sent": 0, "acyclic_sent": 0, "cyclic_lost": 0, "acyclic_lost": 0,
                "cyclic_late": 0, "acyclic_late": 0, "tx_errors": 0, "rx_errors": 0,
            }
    finally:
        runtime.shutdown()

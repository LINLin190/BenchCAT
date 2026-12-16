from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.models import EtherCatState


def test_mock_state_refresh_does_not_replace_hardware_snapshot():
    backend = MockBackend()
    backend.connect("demo0")
    first = backend.scan()
    backend._registers[0][0xE00] ^= 0xFF
    assert backend.read_states() == first
    assert backend.request_state(1, EtherCatState.SAFE_OP, 2000)[0].esc_hardware == first[0].esc_hardware
    assert backend.scan()[0].esc_hardware != first[0].esc_hardware

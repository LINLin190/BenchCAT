from ethercat_debug_tool.al_status import _catalog, al_status_info


def test_shared_al_status_catalog_is_complete() -> None:
    assert len(_catalog()) == 63
    eeprom = al_status_info(0x0050)
    assert eeprom.known and eeprom.name == "EEPROM 无访问权"
    assert al_status_info(0x001A).detail == "从站与主站失去同步"
    assert al_status_info(0x0023).name == "从站需要 SAFEOP"


def test_al_status_fallback_distinguishes_vendor_specific_values() -> None:
    assert al_status_info(0x0005).name == "未知 AL 状态码"
    assert al_status_info(0x8001).name == "厂商自定义 AL 状态码"


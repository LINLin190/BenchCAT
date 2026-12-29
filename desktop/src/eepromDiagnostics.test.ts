import { describe, expect, it } from "vitest";
import { decodeEepromPrefix, decodeEepromStatus, eepromDiagnostics } from "./eepromDiagnostics";

describe("EEPROM control/status decoding", () => {
  it("omits undefined availability and keeps capacity and fault fields in details", () => {
    for (const family of ["LAN9252", "LAN9253"] as const) {
      const result = decodeEepromStatus(0x40c0, family)!;
      expect(result.fields.find(field => field.shift === 3)).toBeUndefined();
      expect(result.fields.find(field => field.shift === 7)?.detail).toBe("32 Kbit–4 Mbit EEPROM");
      expect(result.fields.find(field => field.shift === 14)?.error).toBe(true);
    }
  });

  it("lists only documented bits, so no row carries an empty value or description", () => {
    for (const value of [0x0000, 0x0010, 0x0006, 0x40c0, 0xffff]) {
      const fields = decodeEepromStatus(value)!.fields;
      expect(fields.map((field) => field.bits)).toEqual(["15", "14", "13", "12", "11", "10:8", "7", "6", "5", "3", "0"]);
      expect(fields.every((field) => field.binary.length > 0 && Boolean(field.description))).toBe(true);
    }
  });

  it("keeps loading status separate from busy and shows every command encoding", () => {
    const fields = decodeEepromStatus(0x1008)!.fields;
    expect(fields.find((field) => field.bits === "12")?.description).toBe("未加载");
    expect(fields.find((field) => field.bits === "15")?.description).toBe("空闲");
    expect(fields.find((field) => field.bits === "3")?.description).toBe("不存在");
    expect(fields.find((field) => field.bits === "7")?.description).toBe("1 B 地址");
    expect(fields.find((field) => field.bits === "7")?.detail).toBe("1 Kbit–16 Kbit EEPROM");
    for (let command = 0; command < 8; command++) {
      expect(decodeEepromStatus(command << 8)!.fields.find((field) => field.bits === "10:8")?.binary).toBe(command.toString(2).padStart(3, "0"));
    }
  });

  it("does not manufacture zero values from missing or invalid data", () => {
    for (const value of [null, undefined, -1, 65536, NaN]) expect(decodeEepromStatus(value)).toBeUndefined();
    expect(decodeEepromStatus(0)?.raw).toBe("0x0000");
  });
});

const PREFIX = "8D 0E 03 44 88 13 00 00 00 00 00 00 00 00 E4 00";

describe("EEPROM configuration prefix decoding", () => {
  it("lists one row per documented word with its 16-bit value and a one-line decode", () => {
    const result = decodeEepromPrefix(PREFIX, "LAN9252")!;
    expect(result.words.map((row) => `${row.word}|${row.value}`)).toEqual([
      "0x0000|0x0E8D",
      "0x0001|0x4403",
      "0x0002|0x1388",
      "0x0003|0x0000",
      "0x0004|0x0000",
      "0x0005|0x0000",
      "0x0007|0x00E4",
    ]);
  });

  it("decodes word 0x0000 as the PDI type plus the ESC configuration flags", () => {
    const row = decodeEepromPrefix(PREFIX, "LAN9252")!.words[0];
    expect(row.parse).toBe(
      "0x8D：PDI = HBI Index 16bit；0x0E：Device Emulation=0、Enhanced Link Detection All Ports=1、DC SYNC Out=1、DC Latch In=1、Enhanced Link Port 0=0、Enhanced Link Port 1=0、Enhanced Link Port 2=0",
    );
  });

  it("names the SYNC driver polarity for both SYNC units", () => {
    const row = decodeEepromPrefix(PREFIX, "LAN9252")!.words[1];
    expect(row.parse).toContain("0x44：SYNC0，推挽低有效、SYNC1，推挽低有效");
    expect(row.parse).toContain("SYNC0/LATCH0=SYNC 输出");
    expect(row.parse).toContain("SYNC1/LATCH1=SYNC 输出");
  });

  it("converts the sync impulse length into a pulse width", () => {
    expect(decodeEepromPrefix(PREFIX)!.words[2].parse).toBe("SYNC 脉宽：50 µs");
    const short = decodeEepromPrefix("00 00 00 00 64 00 00 00 00 00 00 00 00 00 00 00")!;
    expect(short.words[2].parse).toBe("SYNC 脉宽：1 µs");
  });

  it("states when a zeroed word carries no configuration", () => {
    const words = decodeEepromPrefix(PREFIX)!.words;
    expect(words[3].parse).toBe("扩展 PDI 配置：0");
    expect(words[4].parse).toBe("站别名：未设置（0）");
    expect(words[5].parse).toBe("ESC 扩展配置：0");
    const aliased = decodeEepromPrefix("00 00 00 00 00 00 00 00 05 00 00 00 00 00 00 00")!;
    expect(aliased.words[4].parse).toBe("站别名：5");
  });

  it("shows the checksum as read, without claiming a verdict", () => {
    expect(decodeEepromPrefix(PREFIX)!.words[6]).toMatchObject({ word: "0x0007", value: "0x00E4", parse: "CRC 校验：0xE4" });
  });

  it("never lists the fully reserved word 0x0006", () => {
    expect(decodeEepromPrefix(PREFIX)!.words.map((row) => row.word)).not.toContain("0x0006");
  });

  it("falls back to a neutral marker for an unpublished PDI type", () => {
    const unknown = decodeEepromPrefix(PREFIX.replace("8D", "7F"))!;
    expect(unknown.words[0].parse).toContain("PDI = 未知");
  });

  it("names enhanced link ports 1 and 2 only where the ESC family defines them", () => {
    const et = decodeEepromPrefix(PREFIX, "ET1100")!.words[0].parse;
    expect(et).not.toContain("Enhanced Link Port 0");
    expect(et.split("、")).toHaveLength(4);
    for (const family of ["LAN9252", "LAN9253"] as const) {
      const parse = decodeEepromPrefix(PREFIX, family)!.words[0].parse;
      expect(parse).toContain("Enhanced Link Port 2=0");
      expect(parse.split("、")).toHaveLength(7);
    }
  });

  it("keeps the PDI configuration drivers in the word 0x0001 decode", () => {
    const parse = decodeEepromPrefix(PREFIX)!.words[1].parse;
    expect(parse).toContain("BUSY output driver / polarity = 开源（高有效）");
    expect(parse).toContain("Read BUSY delay = 延迟读取 BUSY 输出");
  });

  it("rejects anything that is not the sixteen-byte prefix", () => {
    expect(decodeEepromPrefix(null)).toBeUndefined();
    expect(decodeEepromPrefix(PREFIX.slice(3))).toBeUndefined();
    expect(decodeEepromPrefix(PREFIX.replace("8D", "XX"))).toBeUndefined();
  });
});

const station = {
  position: 1, name: "test", identity: { vendor_id: 1, product_code: 2, revision: 3, serial_number: 4 },
  state: 2, al_status: 0, input_size: 0, output_size: 0, chip_model: "E252", register_family: "LAN9252",
  eeprom_status: 0x81, dl_status: 0x5a37, eeprom_prefix: PREFIX,
  pdi_type: 0x8d, esc_config: 2, pdi_config: 0, sync_latch_config: 0x44,
  sii_status: "header_valid" as const, eeprom_capacity: 2048,
};

describe("EEPROM diagnostics", () => {
  it("requires both registers, distinguishes contradictions and only treats busy reload as loading", () => {
    expect(eepromDiagnostics(station).rows.every(row => !row.different && row.note !== "未对照")).toBe(true);
    expect(eepromDiagnostics({ ...station, pdi_config: null }).rows[2].note).toBe("未对照");
    expect(eepromDiagnostics({ ...station, dl_status: null }).tag).toEqual({ text: "未确认", note: "0x0502 = 0x0081 · 0x0110 = —" });
    expect(eepromDiagnostics({ ...station, dl_status: 0 }).tag).toMatchObject({ text: "加载未确认", tone: "warn" });
    expect(eepromDiagnostics({ ...station, eeprom_status: 0x8400 }).tag.text).toBe("加载中");
    expect(eepromDiagnostics({ ...station, eeprom_status: 0x8100 }).tag.text).toBe("已加载");
    expect(eepromDiagnostics({ ...station, state_error: "offline" }).tag.text).toBe("未确认");
  });
  it("uses real data, rather than bit 13, and avoids wiring advice for PDI emulation", () => {
    const failed = { ...station, eeprom_prefix_error: "error", eeprom_status: 0x2000 };
    expect(eepromDiagnostics(failed).read.text).toBe("正常");
    const unread = eepromDiagnostics({ ...failed, eeprom_prefix: null });
    expect(unread.tag.text).toBe("已加载");
    expect(unread.read.text).toBe("无应答");
    const emulated = eepromDiagnostics({ ...failed, eeprom_prefix: null, eeprom_status: 0x3020, dl_status: 0 });
    expect(emulated.warning).not.toContain("接线");
    expect(emulated.action).toBeUndefined();
  });
  it("checks local CRC, suppresses comparisons on failure, and distinguishes blank from unread", () => {
    const bad = eepromDiagnostics({ ...station, eeprom_prefix: PREFIX.replace("E4", "E5") });
    expect(bad.crc.note).toBe("应为 0xE4，实际 0xE5");
    expect(bad.tag.text).toBe("校验错误");
    expect(bad.rows.some(row => row.different)).toBe(false);
    expect(bad.info.text).toBe("—");
    for (const value of ["FF", "00"]) {
      const blank = { ...station, eeprom_prefix: Array(16).fill(value).join(" ") };
      expect(eepromDiagnostics(blank).tag).toEqual({ text: "配置区空白", tone: "err" });
      expect(eepromDiagnostics({ ...blank, dl_status: 0, eeprom_status: 0x1000 }).tag).toEqual({ text: "配置区空白", tone: "err" });
    }
  });
  it("reports the device information behind the checksummed area", () => {
    expect(eepromDiagnostics(station).info).toEqual({ text: "正常", tone: "ok", note: "声明容量 2048 B" });
    const invalid = eepromDiagnostics({ ...station, sii_status: "invalid", sii_error: "SII 设备身份无效" });
    expect(invalid.info).toEqual({ text: "无效", tone: "err", note: "SII 设备身份无效" });
    expect(invalid.tag).toEqual({ text: "设备信息无效", tone: "err" });
    expect(invalid.action).toBe("去烧录");
    const unread = eepromDiagnostics({ ...station, sii_status: "unreadable", sii_error: "WKC=0" });
    expect(unread.info).toEqual({ text: "读取失败", tone: "err", note: "可重新扫描" });
    expect(unread.tag.text).toBe("已加载");
    // The scan result describes the old content once new content has been written, or an interrupted write discarded it.
    for (const stale of [{ eeprom_written: true }, { sii_status: "unknown" as const }]) {
      expect(eepromDiagnostics({ ...station, ...stale }).info).toEqual({ text: "—", note: "重新扫描后显示" });
    }
  });
  it("offers flashing for invalid device information, whatever else is wrong", () => {
    const invalid = { ...station, sii_status: "invalid" as const };
    const different = eepromDiagnostics({ ...invalid, pdi_config: 4 });
    expect(different.tag.text).toBe("配置不一致");
    expect(different.action).toBe("去烧录");
    const unloaded = eepromDiagnostics({ ...invalid, eeprom_status: 0x1880, dl_status: 0x5a30 });
    expect(unloaded.action).toBe("去烧录");
    expect(unloaded.warning).toBe("设备信息无效，请核对 EEPROM 内容后重新烧录");
  });
  it("uses variant masks, recognizes fixed values and requires a write before offering reset", () => {
    const changed = { ...station, pdi_config: 4 };
    expect(eepromDiagnostics(changed).tag.text).toBe("配置不一致");
    expect(eepromDiagnostics({ ...changed, eeprom_written: true }).action).toBe("复位 ESC");
    expect(eepromDiagnostics({ ...changed, eeprom_written: true, eeprom_readback_mismatch: true }))
      .toMatchObject({ tag: { text: "回读不一致", tone: "err" }, action: "去烧录" });
    const unloaded = { ...station, eeprom_status: 0x1880, dl_status: 0x5a30 };
    expect(eepromDiagnostics(unloaded).action).toBe("复位 ESC");
    expect(eepromDiagnostics({ ...unloaded, eeprom_prefix: PREFIX.replace("E4", "E5") }).action).toBe("去烧录");
    expect(eepromDiagnostics({ ...changed, esc_config: 0x0e }, "F28P65").rows.map(row => row.note)).toEqual(["芯片固定", "", "芯片固定", "芯片固定"]);
    const spi = { ...station, eeprom_prefix: "05 0E 03 44 10 27 00 00 00 00 00 00 00 00 3C 00", pdi_type: 5, pdi_config: 7 };
    expect(eepromDiagnostics(spi, "LAN9253").rows.every(row => !row.different && row.note !== "未对照")).toBe(true);
    expect(eepromDiagnostics(spi, "ET1100").rows[2].different).toBe(true);
    expect(eepromDiagnostics({ ...station, pdi_type: 0x81 }).rows[2].note).toBe("未对照");
  });
});

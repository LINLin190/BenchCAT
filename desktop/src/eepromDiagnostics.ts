import { defaultRegisterProfile } from "./escHardware";
import { isSlaveStateUnknown } from "./slaveState";
import type { SlaveInfo } from "./types";
import { hexWord, pdiMeaning } from "./eepromConfig";

// EEPROM Control/Status, 0x0502–0x0503. Every value is decoded from one 16-bit read.
// Only bits with a documented definition are listed: a reserved bit would add a row whose
// Value and Description cells are both empty.
const statusBits = [
  [15, 1, "Busy", ["空闲", "忙"]],
  [14, 1, "Write Enable Error", ["无错误", "错误"]],
  [13, 1, "ACK/Command Error", ["无错误", "错误"]],
  [12, 1, "Loading Status", ["已加载", "未加载"]],
  [11, 1, "Checksum Error", ["校验正常", "校验错误"]],
  [8, 3, "Command", ["空闲 / 无命令", "读取", "写入", "保留 / 无效", "重新加载", "保留 / 无效", "保留 / 无效", "保留 / 无效"]],
  [7, 1, "EEPROM Algorithm", ["1 B 地址", "2 B 地址"]],
  [6, 1, "Read Size", ["4 B", "8 B"]],
  [5, 1, "EEPROM Emulation", ["物理 I²C EEPROM", "PDI 模拟 EEPROM"]],
  [3, 1, "EEPROM Availability", ["存在", "不存在"]],
  [0, 1, "ECAT Write Enable", ["禁止写入", "允许写入"]],
] as const;

const errorBits = [15, 14, 13, 12, 11, 3];

interface StatusField {
  bits: string;
  shift: number;
  name: string;
  binary: string;
  description: string;
  detail?: string;
  error: boolean;
}

export interface EepromStatus {
  raw: string;
  binary: string;
  fields: StatusField[];
}

function statusField(shift: number, width: number, name: string, descriptions: readonly string[], value: number): StatusField {
  const raw = (value >> shift) & ((1 << width) - 1);
  // The capacity range is the actionable half of the addressing algorithm.
  const detail = shift === 7 ? (raw ? "32 Kbit–4 Mbit EEPROM" : "1 Kbit–16 Kbit EEPROM") : undefined;
  return {
    bits: width === 1 ? `${shift}` : `${shift + width - 1}:${shift}`,
    shift,
    name,
    binary: raw.toString(2).padStart(width, "0"),
    description: descriptions[raw],
    detail,
    error: errorBits.includes(shift) && raw !== 0,
  };
}

export function decodeEepromStatus(value: number | null | undefined, family: EepromFamily = "ET1100"): EepromStatus | undefined {
  if (value == null || !Number.isInteger(value) || value < 0 || value > 0xFFFF) return undefined;
  const fields = statusBits.filter(([shift]) => shift !== 3 || !family.startsWith("LAN")).map(([shift, width, name, descriptions]) =>
    statusField(shift, width, name, descriptions, value));
  return {
    raw: hexWord(value),
    binary: value.toString(2).padStart(16, "0").match(/.{4}/g)!.join(" "),
    fields,
  };
}

// EEPROM configuration area, words 0x0000–0x0007 (the first 16 bytes of SII).
// Byte order is little endian: the low byte of a word is at the lower byte offset.
export interface EepromBitsField {
  bits: string;
  name: string;
  value: string;
  meaning: string;
}

/** One row of the full prefix decode: word address, its 16-bit value, one-line decode. */
export interface EepromWordRow {
  word: string;
  value: string;
  parse: string;
}

export type EepromFamily = "ET1100" | "LAN9252" | "LAN9253" | "F28P65";

/** Decodes a byte (or a wider field) selected by a consecutive bit range. */
function bitsOf(byte: number, high: number, low: number) {
  const width = high - low + 1;
  return { value: (byte >> low) & ((1 << width) - 1), width };
}

function field(bits: string, name: string, descriptions: readonly string[], byte: number): EepromBitsField {
  const [high, low = high] = bits.split(":").map(Number);
  const { value, width } = bitsOf(byte, high, low);
  return {
    bits,
    name,
    value: width === 1 ? `${value}` : value.toString(2).padStart(width, "0"),
    meaning: descriptions[value] ?? "未知",
  };
}

// Word 0x0140 low byte. The PDI type comes from the shared vocabulary so that the
// overview and the EEPROM flashing pages can never disagree.
const PDI_CONTROL_FIELDS = (pdiCode: number): EepromBitsField[] => [
  { bits: "7:0", name: "Process data interface", value: pdiCode.toString(2).padStart(8, "0"), meaning: pdiMeaning(pdiCode) },
];

const PDI_CONFIGURATION_FIELDS = (value: number): EepromBitsField[] => [
  field("1:0", "BUSY output driver / polarity", ["推挽低有效", "开漏（低有效）", "推挽高有效", "开源（高有效）"], value),
  field("4", "BHE / byte enable polarity", ["低有效", "高有效"], value),
  field("0", "Read BUSY delay", ["正常读取 BUSY 输出", "延迟读取 BUSY 输出"], value),
  field("7", "RD polarity", ["低有效", "高有效"], value),
];

const SYNC_LATCH_FIELDS = (value: number): EepromBitsField[] => [
  field("1:0", "SYNC0/2 output driver / polarity", ["推挽低有效", "开漏（低有效）", "推挽高有效", "开源（高有效）"], value),
  field("2", "SYNC0/LATCH0 configuration", ["LATCH 输入", "SYNC 输出"], value),
  field("3", "SYNC0/2 mapped to AL event", ["禁用", "启用"], value),
  field("5:4", "SYNC1/3 output driver / polarity", ["推挽低有效", "开漏（低有效）", "推挽高有效", "开源（高有效）"], value),
  field("6", "SYNC1/LATCH1 configuration", ["LATCH 输入", "SYNC 输出"], value),
  field("7", "SYNC1/3 mapped to AL event", ["禁用", "启用"], value),
];

/** ESC configuration A0 bit labels, in the order the public datasheets list them. */
const ESC_FLAG_NAMES = [
  "Device Emulation",
  "Enhanced Link Detection All Ports",
  "DC SYNC Out",
  "DC Latch In",
  "Enhanced Link Port 0",
  "Enhanced Link Port 1",
  "Enhanced Link Port 2",
] as const;

const driverText = (fields: EepromBitsField[], bits: string, port: string) =>
  `${port}，${fields.find((item) => item.bits === bits)?.meaning ?? ""}`;

/** Compact flag list, e.g. `Enhanced Link Detection All Ports=1、DC SYNC Out=1`. */
const flagText = (value: number, family: EepromFamily) => {
  const limit = family === "F28P65" ? 6 : family === "ET1100" ? 4 : 7;
  return Array.from({ length: limit }, (_, bit) => `${ESC_FLAG_NAMES[bit]}=${(value >> bit) & 1}`).join("、");
};

/**
 * Decodes the first 16 EEPROM bytes (SII words 0x0000–0x0007). The `family` selects the
 * ESC-specific bit definitions of word 0x0141: ET1100 documentation stops at bit 3, while
 * F28P65 has ports 0 and 1, and LAN9252/LAN9253 also document port 2.
 */
export function decodeEepromPrefix(raw: string | null | undefined, family: EepromFamily = "ET1100") {
  const parts = raw?.trim().split(/\s+/);
  if (!parts || parts.length !== 16 || parts.some((part) => !/^[\da-f]{2}$/i.test(part))) return undefined;
  const bytes = parts.map((part) => parseInt(part, 16));
  const word = (index: number) => bytes[index * 2] | (bytes[index * 2 + 1] << 8);
  const wordValue = (index: number) => hexWord(word(index));
  const byteText = (index: number) => `0x${bytes[index].toString(16).toUpperCase().padStart(2, "0")}`;
  const pdiCode = bytes[0];
  const fixedPdi = family === "F28P65";

  const pdiFields = PDI_CONTROL_FIELDS(pdiCode);
  const pdiConfigFields = PDI_CONFIGURATION_FIELDS(bytes[2]);
  const syncFields = SYNC_LATCH_FIELDS(bytes[3]);

  // Full decode of the prefix; word 0x0006 is fully reserved and is not listed.
  const words: EepromWordRow[] = [
    { word: hexWord(0), value: wordValue(0), parse: `${byteText(0)}：${fixedPdi ? "PDI（芯片不加载）" : `PDI = ${pdiFields[0].meaning}`}；${byteText(1)}：${flagText(bytes[1], family)}` },
    {
      word: hexWord(1),
      value: wordValue(1),
      // SPRUIZ1B Table 26-15: the EEPROM cannot override these three registers.
      parse: fixedPdi ? "硬件固定配置为 0x0150 = 0x00 · 0x0151 = 0x66" :
        `${byteText(2)}：PDI 接口配置（${pdiConfigFields.map((item) => `${item.name} = ${item.meaning}`).join("；")}）；` +
        `${byteText(3)}：${driverText(syncFields, "1:0", "SYNC0")}、${driverText(syncFields, "5:4", "SYNC1")}，` +
        `SYNC0/LATCH0=${syncFields.find((item) => item.bits === "2")?.meaning}，SYNC1/LATCH1=${syncFields.find((item) => item.bits === "6")?.meaning}`,
    },
    // Sync impulse length counts 10 ns units, so the pulse width is the value times 10 ns.
    { word: hexWord(2), value: wordValue(2), parse: fixedPdi ? "SYNC 脉宽固定为 100 ns" : word(2) === 0 ? "SYNC 脉宽：ACK 模式" : `SYNC 脉宽：${(word(2) * 10) / 1000} µs` },
    { word: hexWord(3), value: wordValue(3), parse: word(3) === 0 ? "扩展 PDI 配置：0" : `扩展 PDI 配置：${wordValue(3)}` },
    { word: hexWord(4), value: wordValue(4), parse: word(4) === 0 ? "站别名：未设置（0）" : `站别名：${word(4)}` },
    { word: hexWord(5), value: wordValue(5), parse: word(5) === 0 ? "ESC 扩展配置：0" : `ESC 扩展配置：${wordValue(5)}` },
    { word: hexWord(7), value: wordValue(7), parse: `CRC 校验：${byteText(14)}` },
  ];

  return {
    raw: parts.join(" ").toUpperCase(),
    family,
    pdiCode,
    pdiControl: byteText(0),
    bytes,
    words,
  };
}

type Tone = "ok" | "warn" | "err";
type Check = { text: string; note?: string; tone?: Tone };

const byteHex = (v?: number | null) => v == null ? "—" : `0x${v.toString(16).toUpperCase().padStart(2, "0")}`;
const register = (address: string, v?: number | null) => `${address} = ${v == null ? "—" : hexWord(v)}`;

// 0x0150 variants in Beckhoff ESC II and LAN9252 §12.14.28 / LAN9253 §11.16.29.
// LAN9252 §12.5: with SPI the whole register reflects the EEPROM byte.
function pdiMask(family: EepromFamily, pdi?: number | null): number | undefined {
  if (pdi == null) return;
  if (pdi === 0x04) return 0xff;
  if (family === "ET1100") {
    if (pdi === 0x05) return 0x3f;
    if (pdi === 0x08 || pdi === 0x09) return 0x9f;
    if (pdi === 0x0a || pdi === 0x0b) return 0xff;
  }
  if (family === "LAN9252" && pdi === 0x80) return 0xff;
  if (family === "LAN9252" && pdi >= 0x88 && pdi <= 0x8d) return 0xfc;
  if (family === "LAN9253") {
    if (pdi === 0x05) return 0x33;
    if (pdi === 0x80 || pdi === 0x82) return 0x07;
    if ((pdi >= 0x88 && pdi <= 0x8d) || (pdi >= 0x90 && pdi <= 0x95)) return 0xff;
  }
}

export function checksum(bytes?: number[]): Check {
  if (!bytes) return { text: "—" };
  if ((bytes[0] === 0xff || bytes[0] === 0) && bytes.every(value => value === bytes[0])) {
    return { text: "空白", tone: "err", note: `前 16 B 均为 ${byteHex(bytes[0])}` };
  }
  let crc = 0xff;
  for (const byte of bytes.slice(0, 14)) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ ((crc & 0x80) ? 7 : 0)) & 0xff;
  }
  return crc === bytes[14] ? { text: "正确", tone: "ok", note: byteHex(crc) }
    : { text: "错误", tone: "err", note: `应为 ${byteHex(crc)}，实际 ${byteHex(bytes[14])}` };
}

export function eepromDiagnostics(slave: SlaveInfo, profile = slave.diagnostic_profile ?? slave.chip_model) {
  const family = defaultRegisterProfile(profile) as EepromFamily;
  const unavailable = isSlaveStateUnknown(slave);
  const status = unavailable ? null : slave.eeprom_status;
  const dl = unavailable ? null : slave.dl_status;
  const prefix = decodeEepromPrefix(unavailable ? null : slave.eeprom_prefix, family);
  const bytes = prefix?.bytes;
  const rawStatus = register("0x0502", status), rawDl = register("0x0110", dl);
  const emulated = Boolean((status ?? 0) & 0x20);
  const type: Check = status == null ? { text: "—" } : {
    text: emulated ? "PDI 模拟" : "物理 I²C", note: status & 0x80 ? "2 B 地址（32 Kbit–4 Mbit）" : "1 B 地址（1–16 Kbit）",
  };
  const failed = !unavailable && !bytes && Boolean(slave.eeprom_prefix_error);
  const nack = failed && Boolean((status ?? 0) & 0x2000);
  const inspect = emulated ? "请检查从站程序的 EEPROM 模拟功能" : "请检查 EEPROM 芯片、接线和容量引脚";
  const read: Check = bytes ? { text: "正常", tone: "ok", note: rawStatus }
    : nack ? { text: "无应答", tone: "err", note: inspect }
    : failed ? { text: "读取失败", tone: "err", note: rawStatus } : { text: "—" };
  const crc = checksum(bytes);
  let load: Check = { text: "未确认", note: `${rawStatus} · ${rawDl}` };
  if (status != null && dl != null) {
    if ((status & 0x8700) === 0x8400) load = { text: "加载中", note: rawStatus };
    else if (!(status & 0x1000) && (dl & 1)) load = { text: "已加载", tone: "ok", note: rawDl };
    else if ((status & 0x1000) && !(dl & 1)) load = { text: "未加载", tone: "err", note: rawDl };
    else load.tone = "warn";
  }

  // The checksum covers only the configuration area; the scan also parses the device information behind it.
  let info: Check = { text: "—" };
  if (crc.text === "正确") {
    const sii = slave.eeprom_written ? undefined : slave.sii_status;
    if (sii === "header_valid") info = { text: "正常", tone: "ok", note: `声明容量 ${slave.eeprom_capacity} B` };
    else if (sii === "invalid") info = { text: "无效", tone: "err", note: slave.sii_error ?? undefined };
    else if (sii === "unreadable") info = { text: "读取失败", tone: "err", note: "可重新扫描" };
    else info.note = "重新扫描后显示";
  }
  const invalid = info.text === "无效";

  const fixed = family === "F28P65";
  const masks = [0xff, fixed ? 0x3f : family === "ET1100" ? 0x0f : 0x73, pdiMask(family, slave.pdi_type), 0xff];
  const live = [slave.pdi_type, slave.esc_config, slave.pdi_config, slave.sync_latch_config];
  const compare = load.text === "已加载" && crc.text === "正确";
  const rows = ["PDI 控制", "ESC 配置", "PDI 配置", "SYNC / LATCH 配置"].map((name, i) => {
    const current = unavailable ? null : live[i], mask = masks[i];
    const constant = fixed && i !== 1;
    const checked = compare && !constant && current != null && mask != null;
    const different = checked && Boolean((bytes![i] ^ current) & mask);
    const note = constant ? "芯片固定" : i === 0 && current != null ? pdiMeaning(current)
      : !compare ? "" : mask == null || current == null ? "未对照" : different ? "不一致" : "";
    return { name, address: ["0x0140", "0x0141", "0x0150", "0x0151"][i], note,
      value: byteHex(bytes?.[i]), current: byteHex(current), different };
  });
  const differences = rows.filter(row => row.different).length;
  if (slave.eeprom_readback_mismatch) {
    const tag: Check = { text: "回读不一致", tone: "err" };
    return { family, prefix, type, read, crc, load, info, rows, tag, warning: "回读不一致，请重新烧录", action: "去烧录" };
  }
  const pending = differences > 0 && slave.eeprom_written;

  let tag: Check = load;
  if (load.tone === "warn") tag = { text: "加载未确认", tone: "warn" };
  else if (load.text === "未加载" && crc.text === "空白") tag = { text: "配置区空白", tone: "err" };
  else if (load.text === "已加载") {
    if (crc.text === "错误") tag = { text: "校验错误", tone: "err" };
    else if (crc.text === "空白") tag = { text: "配置区空白", tone: "err" };
    else if (differences) tag = { text: pending ? "待复位" : "配置不一致", tone: "warn" };
    else if (invalid) tag = { text: "设备信息无效", tone: "err" };
  }
  const reason = nack ? "EEPROM 无应答" : crc.text === "空白" ? "配置区空白"
    : crc.text === "错误" ? "配置区校验错误" : invalid ? "设备信息无效" : "";
  // The stored content is valid, so a reset is enough to load it.
  const reload = load.text === "未加载" && crc.text === "正确" && !invalid;
  const warning = reload ? "EEPROM 校验正确，复位 ESC 后重新加载" : load.text === "未加载"
    ? !bytes && !nack ? "未读到 EEPROM 内容，请到 EEPROM 页重新读取"
      : [reason, nack ? inspect : "请核对 EEPROM 内容后重新烧录"].filter(Boolean).join("，") : "";
  const action = !bytes ? undefined : pending || reload ? "复位 ESC"
    : invalid || ["未加载", "配置区空白", "校验错误"].includes(tag.text) ? "去烧录" : undefined;
  return { family, prefix, type, read, crc, load, info, rows, tag, warning, action };
}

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

/** Summary rows follow the documented bit order, so the card reads like the register. */
const summaryBits = [7, 5, 3, 11, 12];
/** Fault bits: a non-zero value is an error the operator must see, not just a state. */
const errorBits = [15, 14, 13, 12, 11, 3];

interface StatusField {
  bits: string;
  shift: number;
  name: string;
  binary: string;
  description: string;
  detail?: string;
  error: boolean;
  summary: boolean;
}

export interface EepromStatus {
  raw: string;
  binary: string;
  fields: StatusField[];
  summary: StatusField[];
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
    summary: summaryBits.includes(shift),
  };
}

export function decodeEepromStatus(value: number | null | undefined): EepromStatus | undefined {
  if (value == null || !Number.isInteger(value) || value < 0 || value > 0xFFFF) return undefined;
  const fields = statusBits.map(([shift, width, name, descriptions]) =>
    statusField(shift, width, name, descriptions, value));
  return {
    raw: hexWord(value),
    binary: value.toString(2).padStart(16, "0").match(/.{4}/g)!.join(" "),
    fields,
    summary: summaryBits
      .map((shift) => fields.find((field) => field.shift === shift)!)
      .filter(Boolean),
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

/** One row of the default prefix summary: the configuration byte an operator compares against
 *  the ESI file. Only the bytes that carry a decision are listed. */
export interface EepromConfigRow {
  /** ESC register address of the byte, e.g. 0x0140. */
  register: string;
  name: string;
  /** Raw byte value taken straight from the prefix, e.g. 0x8D. */
  value: string;
  /** Decoded meaning; empty when the byte has no single headline meaning. */
  headline: string;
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
  const limit = family === "F28P65" ? 6 : family === "ET1100" ? 5 : 7;
  return Array.from({ length: limit }, (_, bit) => `${ESC_FLAG_NAMES[bit]}=${(value >> bit) & 1}`).join("、");
};

/**
 * Decodes the first 16 EEPROM bytes (SII words 0x0000–0x0007). The `family` selects the
 * ESC-specific bit definitions of word 0x0141: ET1100 documentation stops at bit 4, while
 * F28P65 has ports 0 and 1, and LAN9252/LAN9253 also document port 2.
 */
export function decodeEepromPrefix(raw: string | null | undefined, family: EepromFamily = "ET1100",
  live: { pdi?: number | null; pdiConfig?: number | null } = {}) {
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

  // Default summary: the two bytes the operator compares against the ESI file, shown with the
  // value of the byte itself rather than the enclosing 16-bit word.
  // F28P65 does not load these EEPROM bytes (0x0140 reads 0x08 whatever the EEPROM holds;
  // SPRUIZ1B Table 26-15 fixes 0x0150), so the rows show the live registers instead.
  const liveByte = (value?: number | null) => value == null ? "—" : `0x${value.toString(16).toUpperCase().padStart(2, "0")}`;
  const rows: EepromConfigRow[] = fixedPdi ? [
    { register: "0x0140", name: "PDI Control", value: liveByte(live.pdi),
      headline: `${live.pdi == null ? "" : `${pdiMeaning(live.pdi)} · `}EEPROM 中为 ${byteText(0)}，芯片不加载` },
    { register: "0x0150", name: "PDI Configuration", value: liveByte(live.pdiConfig), headline: `EEPROM 中为 ${byteText(2)}，芯片不加载` },
  ] : [
    { register: "0x0140", name: "PDI Control", value: byteText(0), headline: pdiFields[0].meaning },
    { register: "0x0150", name: "PDI Configuration", value: byteText(2), headline: "" },
  ];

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
    // The checksum is shown as read; verifying it would require the ESC CRC-8 definition.
    { word: hexWord(7), value: wordValue(7), parse: `CRC 校验：${byteText(14)}` },
  ];

  return {
    raw: parts.join(" ").toUpperCase(),
    family,
    pdiCode,
    pdiControl: byteText(0),
    rows,
    words,
  };
}

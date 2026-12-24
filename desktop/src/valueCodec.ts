export interface ValueSpec {
  bit_length: number;
  data_type?: string;
  integer?: "signed" | "unsigned";
}

const SIGNED = new Set(["SINT", "INT", "DINT", "LINT", "INTEGER8", "INTEGER16", "INTEGER32", "INTEGER64"]);
const UNSIGNED = new Set(["BOOL", "BIT", "USINT", "UINT", "UDINT", "ULINT", "UNSIGNED8", "UNSIGNED16", "UNSIGNED32", "UNSIGNED64", "BYTE", "WORD", "DWORD", "LWORD"]);
const FLOAT = new Set(["REAL", "REAL32", "LREAL", "REAL64"]);
const unsignedType = (type: string) => UNSIGNED.has(type) || /^BIT\d+$/.test(type);
const entryType = (entry: ValueSpec) => (entry.data_type ?? "").trim().toUpperCase();
export const entryHex = (raw: bigint, bits: number) => `0x${raw.toString(16).toUpperCase().padStart(Math.ceil(bits / 4), "0")}`;

function floatDraft(value: number, bits: number) {
  if (Object.is(value, -0)) return "-0";
  if (bits === 32 && value !== 0 && Number.isFinite(value)) {
    // Find the fewest significant digits that round back to this float32.
    const exponent = Math.floor(Math.log10(Math.abs(value)));
    for (let digits = 1; digits <= 9; digits++) {
      const candidate = Number(value.toPrecision(digits));
      if (Math.fround(candidate) === value) return String(candidate);
      // At powers of two the rounding interval is wider away from zero.
      if (Math.abs(candidate) < Math.abs(value)) {
        const next = candidate + Math.sign(value) * 10 ** (exponent - digits + 1);
        const adjacent = Number(next.toPrecision(digits));
        if (Math.fround(adjacent) === value) return String(adjacent);
      }
    }
  }
  return String(value);
}

export function formatEntryValue(raw: bigint, entry: ValueSpec, editing = false): { decimal?: string; hex?: string } {
  const bits = entry.bit_length;
  if (bits === 1) return { decimal: raw.toString() };
  const type = entryType(entry);
  const hexText = entryHex(raw, bits);
  if (FLOAT.has(type) && bits === 32) {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, Number(raw), true);
    const value = view.getFloat32(0, true);
    return { decimal: editing ? floatDraft(value, bits) : String(Number(value.toPrecision(7))), hex: hexText };
  }
  if (FLOAT.has(type) && bits === 64) {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, raw, true);
    const value = view.getFloat64(0, true);
    return { decimal: editing ? floatDraft(value, bits) : String(Number(value.toPrecision(15))), hex: hexText };
  }
  const kind = integerKind(entry);
  if (kind === "signed") return { decimal: BigInt.asIntN(bits, raw).toString(), hex: hexText };
  if (kind === "unsigned") return { decimal: raw.toString(), hex: hexText };
  return { hex: hexText };
}

export function parseDraft(draft: string, entry: ValueSpec): { raw: bigint } | { error: string } {
  const text = draft.trim();
  const bits = entry.bit_length;
  if (bits < 1 || bits > 64) return { error: "仅支持 1–64 位数值" };
  const type = entryType(entry);
  const rawMax = (1n << BigInt(bits)) - 1n;
  if (/^0x[0-9a-f]+$/i.test(text)) {
    const raw = BigInt(text);
    if (text.length - 2 > Math.ceil(bits / 4) || raw > rawMax) {
      return { error: `超出 ${bits} 位范围（0x0–${entryHex(rawMax, bits)}）` };
    }
    return { raw };
  }

  if (FLOAT.has(type) && (bits === 32 || bits === 64)) {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return { error: "不是有效数字" };
    const value = Number(text);
    const rounded = bits === 32 ? Math.fround(value) : value;
    if (!Number.isFinite(rounded)) return { error: `超出 ${type} 范围` };
    const view = new DataView(new ArrayBuffer(bits / 8));
    if (bits === 32) {
      view.setFloat32(0, value, true);
      return { raw: BigInt(view.getUint32(0, true)) };
    }
    view.setFloat64(0, value, true);
    return { raw: view.getBigUint64(0, true) };
  }

  if (!/^[+-]?\d+$/.test(text)) return { error: "不是有效数字" };
  const value = BigInt(text);
  const signed = bits > 1 && integerKind(entry) === "signed";
  const high = signed ? rawMax >> 1n : rawMax;
  const low = signed ? -high - 1n : 0n;
  if (value < low || value > high) return { error: `超出 ${type || `${bits} 位`} 范围（${low}–${high}）` };
  return { raw: BigInt.asUintN(bits, value) };
}

export function integerKind(entry: ValueSpec) {
  if (entry.integer) return entry.integer;
  const type = entryType(entry);
  if (SIGNED.has(type)) return "signed";
  if (unsignedType(type)) return "unsigned";
}

export function littleEndianValue(data: string, bits: number) {
  // The bridge sends bytes as spaced hex ("52 30 48 26").
  const hex = data.replace(/\s+/g, "");
  if (bits <= 0 || hex.length < Math.ceil(bits / 8) * 2) return undefined;
  let raw = 0n;
  for (let byte = Math.ceil(bits / 8) - 1; byte >= 0; byte--) {
    raw = (raw << 8n) | BigInt(parseInt(hex.slice(byte * 2, byte * 2 + 2), 16));
  }
  return BigInt.asUintN(bits, raw);
}

export function littleEndianHex(raw: bigint, bits: number) {
  return Array.from({ length: Math.ceil(bits / 8) }, (_, byte) =>
    ((raw >> BigInt(byte * 8)) & 0xFFn).toString(16).toUpperCase().padStart(2, "0"),
  ).join("");
}

export type StringMode = "ascii" | "octets";

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function formatSdoString(data: string, mode: StringMode): string {
  const bytes: string[] = data.match(/[0-9a-f]{2}/gi) ?? [];
  if (mode === "octets") return bytes.join(" ").toUpperCase();
  const end = bytes.indexOf("00");
  const text = Uint8Array.from(end < 0 ? bytes : bytes.slice(0, end), byte => parseInt(byte, 16));
  try {
    return utf8.decode(text);
  } catch {
    // Preserve the original byte-for-character display for non-UTF-8 devices.
    return Array.from(text, byte => String.fromCharCode(byte)).join("");
  }
}

/** A variable written on its own since the draft was taken replaces its whole range in the draft;
    following byte by byte could join two values into one that nobody entered. */
export function followImage(draft: string, base: string, live: string, entries: { bit_offset: number; bit_length: number }[]): string {
  draft = draft.replace(/\s+/g, "");
  base = base.replace(/\s+/g, "");
  live = live.replace(/\s+/g, "");
  if (draft.length !== live.length || base.length !== live.length) return draft;
  const bits = live.length * 4;
  const [edited, before, now] = [draft, base, live].map(text => littleEndianValue(text, bits) ?? 0n);
  let follow = before ^ now;
  for (const { bit_offset, bit_length } of entries) {
    const range = ((1n << BigInt(bit_length)) - 1n) << BigInt(bit_offset);
    if ((before ^ now) & range) follow |= range;
  }
  return littleEndianHex((edited & ~follow) | (now & follow), bits);
}

export function parseSdoString(text: string, mode: StringMode): { data: string } | { error: string } {
  if (mode === "ascii") {
    if (/[^\x00-\x7F]/.test(text)) return { error: "请输入 ASCII 字符" };
    return { data: Array.from(text, char => char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")).join("") };
  }
  if (!/^(?:[0-9a-f]{2}\s*)*$/i.test(text.trim())) return { error: "每个字节输入两位十六进制数" };
  return { data: text.replace(/\s+/g, "").toUpperCase() };
}

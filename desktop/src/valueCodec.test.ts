import { describe, expect, it } from "vitest";
import { formatEntryValue, formatSdoString, littleEndianHex, littleEndianValue, parseDraft, parseSdoString } from "./valueCodec";

describe("value codec", () => {
  it("preserves signed values at the range boundary and on the wire", () => {
    const int = { data_type: "INT", bit_length: 16 };
    expect(parseDraft("-32768", int)).toEqual({ raw: 0x8000n });
    expect(parseDraft("32768", int)).toHaveProperty("error");
    expect(formatEntryValue(0x8000n, int)).toEqual({ decimal: "-32768", hex: "0x8000" });
    expect(littleEndianHex(0x8000n, 16)).toBe("0080");
    expect(littleEndianValue("0080", 16)).toBe(0x8000n);
    expect(littleEndianValue("52 30 48 26", 32)).toBe(0x26483052n);
  });

  it("limits hexadecimal writes to the exact width and masks reads", () => {
    const bits = { data_type: "BIT3", bit_length: 3 };
    expect(parseDraft("0x7", bits)).toEqual({ raw: 7n });
    expect(parseDraft("0x8", bits)).toHaveProperty("error");
    expect(littleEndianValue("FF", 3)).toBe(7n);
    expect(littleEndianValue("00", 16)).toBeUndefined();
  });

  it("rounds REAL display while preserving float32 bits", () => {
    const real = { data_type: "REAL", bit_length: 32 };
    expect(parseDraft("0.1", real)).toEqual({ raw: 0x3DCCCCCDn });
    expect(parseDraft("1e40", real)).toHaveProperty("error");
    expect(formatEntryValue(0x3DCCCCCDn, real)).toEqual({ decimal: "0.1", hex: "0x3DCCCCCD" });
    expect(littleEndianHex(0x3DCCCCCDn, 32)).toBe("CDCCCC3D");
  });

  it("handles ASCII terminators and validates OCTET_STRING byte pairs", () => {
    expect(formatSdoString("41420043", "ascii")).toBe("AB");
    expect(parseSdoString("AB", "ascii")).toEqual({ data: "4142" });
    expect(parseSdoString("中", "ascii")).toHaveProperty("error");
    expect(formatSdoString("a100fF", "octets")).toBe("A1 00 FF");
    expect(parseSdoString("a1 00 FF", "octets")).toEqual({ data: "A100FF" });
    expect(parseSdoString("A 1", "octets")).toHaveProperty("error");
  });
});

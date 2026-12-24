import { describe, expect, it } from "vitest";
import { followImage, formatEntryValue, formatSdoString, littleEndianHex, littleEndianValue, parseDraft, parseSdoString } from "./valueCodec";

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

  it("keeps the draft of other variables when one is written on its own", () => {
    const entries = [{ bit_offset: 0, bit_length: 16 }, { bit_offset: 16, bit_length: 32 }, { bit_offset: 48, bit_length: 16 }];
    // The control word was edited; the target position (bytes 2-5) was written on its own afterwards.
    expect(followImage("0700393000000800", "0F 00 39 30 00 00 08 00", "0F 00 14 00 00 00 08 00", entries)).toBe("0700140000000800");
    expect(followImage("0f00", "0F 00", "0F 01", [])).toBe("0F01");
    expect(followImage("0F", "0F 00", "0F 01", [])).toBe("0F");
  });

  it("never joins a drafted value with one written on its own", () => {
    // Draft 12346 (3A 30), then 1000 (E8 03) written: byte by byte this became 3A 03, which is 826.
    const target = [{ bit_offset: 0, bit_length: 32 }];
    expect(followImage("3A 30 00 00", "39 30 00 00", "E8 03 00 00", target)).toBe("E8030000");
    // Bits that share a byte: only the range written on its own follows.
    const bits = [{ bit_offset: 0, bit_length: 3 }, { bit_offset: 3, bit_length: 5 }];
    expect(followImage("0D", "00", "02", bits)).toBe("0A");
  });

  it("rounds REAL display while preserving float32 bits", () => {
    const real = { data_type: "REAL", bit_length: 32 };
    expect(parseDraft("0.1", real)).toEqual({ raw: 0x3DCCCCCDn });
    expect(parseDraft("1e40", real)).toHaveProperty("error");
    expect(formatEntryValue(0x3DCCCCCDn, real)).toEqual({ decimal: "0.1", hex: "0x3DCCCCCD" });
    expect(littleEndianHex(0x3DCCCCCDn, 32)).toBe("CDCCCC3D");
  });

  it.each([
    [32, 0x3F800001n, "1.0000001"], [32, 0x3DCCCCCDn, "0.1"], [32, 1n, "1e-45"],
    [32, 0x0F800000n, "1.2621775e-29"], [32, 0xEB000000n, "-1.5474251e+26"],
    [64, 0x3FF0000000000001n, "1.0000000000000002"], [64, 0x8000000000000000n, "-0"],
  ] as const)("round-trips %i-bit float %s in the editor", (bit_length, raw, draft) => {
    const spec = { bit_length, data_type: bit_length === 32 ? "REAL" : "LREAL" };
    expect(formatEntryValue(raw, spec, true).decimal).toBe(draft);
    expect(parseDraft(draft, spec)).toEqual({ raw });
  });

  it("decodes valid UTF-8 up to NUL and preserves bytes on any decoding error", () => {
    expect(formatSdoString("E4 B8 AD E6 96 87 00 FF", "ascii")).toBe("中文");
    expect(formatSdoString("E4 B8 AD E6 96", "ascii")).toBe("\xE4\xB8\xAD\xE6\x96");
    expect(formatSdoString("E4 B8 AD", "octets")).toBe("E4 B8 AD");
  });

  it("handles ASCII terminators and validates OCTET_STRING byte pairs", () => {
    expect(formatSdoString("41420043", "ascii")).toBe("AB");
    expect(parseSdoString("AB", "ascii")).toEqual({ data: "4142" });
    expect(parseSdoString("中", "ascii")).toHaveProperty("error");
    expect(formatSdoString("a100fF", "octets")).toBe("A1 00 FF");
    expect(parseSdoString("a1 00 FF", "octets")).toEqual({ data: "A100FF" });
    expect(parseSdoString("A 1", "octets")).toHaveProperty("error");
    for (const text of ["FF F", "FF ZZ", "GG"]) expect(parseSdoString(text, "octets")).toHaveProperty("error");
    expect(formatSdoString("41004200", "octets")).toBe("41 00 42 00");
  });
});

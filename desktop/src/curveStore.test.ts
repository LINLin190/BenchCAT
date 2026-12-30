import { describe, expect, it } from "vitest";
import { CurveStore, eligible, readPoint, stepped, traceFor, type CurveBatch } from "./curveStore";
import { plot } from "./curvePlot";

function variable(index = 0x6041, name = "Status Word", data_type = "UINT", bit_length = 16) {
  return traceFor(2, { direction: "tx", pdo_index: 0x1a00, bit_offset: 0, subindex: 0, index, name, data_type, bit_length }, true);
}

function send(store: CurveStore, rows: [number, number, ...bigint[]][], overrides: Partial<CurveBatch> = {}) {
  const stride = 9 + 8 * (rows[0].length - 2);
  const buffer = new DataView(new ArrayBuffer(rows.length * stride));
  rows.forEach(([time, flags, ...values], i) => {
    buffer.setBigUint64(i * stride, BigInt(time), true);
    buffer.setUint8(i * stride + 8, flags);
    values.forEach((value, j) => buffer.setBigUint64(i * stride + 9 + 8 * j, value, true));
  });
  store.append({ anchor_us: 0, revision: store.revision, period_us: 1000, widths: [], fault: null,
    rows: [...new Uint8Array(buffer.buffer)].map(b => b.toString(16).padStart(2, "0")).join(""), ...overrides });
}

describe("cycle traces", () => {
  it("merges batches and clips the first partial block at exactly one minute", () => {
    const store = new CurveStore();
    store.show(variable());
    send(store, [[0, 1, 8n], [1000, 1, 7n]]);
    send(store, [[60_000_000, 1, 2n]]);
    expect(store.blocks[0].first).toBe(1);
    expect(store.nearest(0)).toBeUndefined();
    expect(store.nearest(1000)?.index).toBe(1);
    expect(store.csv().split("\r\n").slice(1)).toEqual([expect.stringContaining(",0.000,7"), expect.stringContaining(",59999.000,2"), ""]);
  });

  it("keeps a complete fault tail, ignores old events and clears history on close or session change", () => {
    const store = new CurveStore();
    const trace = variable();
    store.show(trace);
    const revision = store.revision;
    send(store, [[0, 1, 536n]]);
    send(store, [[1000, 0, 2n]], { fault: 2 });
    send(store, [[2000, 1, 3n]]);
    expect(store.paused).toBe(true);
    expect(store.last).toBe(1000);
    expect(store.current(trace)).toEqual({ raw: 536n, text: "536" });
    expect(readPoint(store.blocks[1], 0, trace)).toBeUndefined();
    expect(store.csv()).toContain(",1.000,\r\n");
    store.pause();
    send(store, [[3000, 1, 4n]], { revision });
    expect(store.last).toBe(1000);
    send(store, [[4000, 129, 4n]]);
    expect(store.last).toBe(4000);
    store.close();
    expect(store.traces).toHaveLength(1);
    expect(store.blocks).toHaveLength(0);
    store.reset();
    expect(store.traces).toHaveLength(0);
  });

  it("joins an old revision's pending tail to the first adjacent cycle of the new selection", () => {
    const store = new CurveStore();
    const retained = variable(), added = variable(0x6064, "Position", "DINT", 32);
    store.show(retained);
    const revision = store.revision;
    store.show(added);
    send(store, [[0, 1, 31n]], { revision });
    send(store, [[1000, 3, 32n, 44n]]);
    store.remove(added);
    send(store, [[2000, 1, 33n]]);
    expect(store.blocks.map(block => block.times[0])).toEqual([0, 1000, 2000]);
    expect(store.blocks.map(block => block.gaps[0])).toEqual([0, 0, 0]);
    expect(plot(store.blocks, retained, 0, 3000, 300).points).toEqual([NaN, NaN, 0, 31, 100, 32, 200, 33]);
  });

  it("uses the last valid value of each paused trace without filling invalid rows", () => {
    const store = new CurveStore();
    const first = variable(), other = variable(0x6064, "Position", "DINT", 32);
    store.show(first);
    store.show(other);
    send(store, [[0, 3, 536n, 9n], [1000, 2, 0n, 10n], [2000, 0, 0n, 0n]]);
    expect(store.current(first)).toBeUndefined();
    store.pause();
    expect(store.current(first)?.raw).toBe(536n);
    expect(store.current(other)?.raw).toBe(10n);
    expect(readPoint(store.blocks[0], 2, other)).toBeUndefined();
  });

  it("keeps the other channel when a variable is added, remapped and removed", () => {
    const store = new CurveStore();
    const first = variable(), other = variable(0x6064, "Position", "DINT", 32);
    store.show(first);
    send(store, [[0, 1, 123n]]);
    store.show(other);
    send(store, [[1000, 3, 456n, 12n]]);
    expect(store.csv()).toContain(",0.000,123,\r\n");
    store.remap(2, { tx: [{ ...first, bit_offset: 16 }], rx: [] });
    expect(store.traces).toHaveLength(1);
    expect(first.bit_offset).toBe(16);
    expect(store.csv()).toContain(",0.000,123\r\n");
    expect(store.csv()).toContain(",1.000,456\r\n");
  });

  it("preserves one-cycle extrema in a single pixel and breaks on invalid or missing cycles", () => {
    const store = new CurveStore();
    const trace = variable();
    store.show(trace);
    send(store, [[0, 1, 2n], [1000, 1, 99n], [2000, 1, 1n], [3000, 1, 2n], [4000, 0, 90n],
      [5000, 1, 2n], [8000, 1, 2n], [9000, 129, 3n]]);
    const series = plot(store.blocks, trace, 0, 10_000, 1);
    expect(series.points.slice(2, 10)).toEqual([0, 2, 0, 99, 0, 1, 0, 2]);
    expect(series.points.filter(Number.isNaN)).toHaveLength(8);
    expect([series.low, series.high]).toEqual(["1", "99"]);
    expect(stepped(trace)).toBe(true);
    expect(eligible({ ...trace, data_type: "OCTET_STRING" })).toBe(false);
    expect(eligible({ ...trace, index: 0 })).toBe(false);
    expect(eligible({ ...trace, bit_length: 65 })).toBe(false);
  });

  it("retains a peak inside an optimized group and stops accepting rows on manual pause", () => {
    const store = new CurveStore();
    const trace = variable();
    store.show(trace);
    send(store, Array.from({ length: 64 }, (_, i) => [i * 1000, 1, i === 27 ? 800n : i === 31 ? 0n : 1n]));
    const result = plot(store.blocks, trace, 0, 60_000_000, 600);
    expect(result.points).toContain(800);
    expect([result.min, result.max]).toEqual([0, 800]);
    const revision = store.revision;
    store.pause();
    send(store, [[64_000, 1, 22n]], { revision });
    expect(store.last).toBe(63_000);
  });

  it("exports signed, unsigned and floating point values, quoted names, microseconds and blanks", () => {
    const store = new CurveStore();
    store.show(variable(0x6000, '=1,"注意"\n+1', "LINT", 64));
    store.show(variable(0x6001, "count", "ULINT", 64));
    store.show(variable(0x6002, "f", "REAL", 32));
    store.show(variable(0x6003, "d", "LREAL", 64));
    send(store, [[0, 15, -2n, -1n, 0x3fc00000n, 0xc004000000000000n], [1234, 2, 1n, -2n, 12n, 1n]]);
    expect(store.csv()).toContain('"从站 2 · =1,""注意""\n+1 (0x6000:00)"');
    expect(store.csv()).toContain(",0.000,-2,18446744073709551615,1.5,-2.5\r\n");
    expect(store.csv()).toContain(",1.234,,18446744073709551614,,\r\n");
    expect(plot(store.blocks, store.traces[1], 0, 5000, 5).min).toBe(-1);
  });
});

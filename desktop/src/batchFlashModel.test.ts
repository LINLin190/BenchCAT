import { describe, expect, it } from "vitest";
import { assignBatchXml, batchTargets, canContinueBatch, initialBatchRows, selectDeviceOrdinal,
  type BatchRow, type EsiResult } from "./batchFlashModel";
import type { SlaveInfo, WorkbenchStatus } from "./types";

const station = (position: number, product: number, revision: number): SlaveInfo => ({
  position, name: "Drive", chip_model: "ET1100", register_family: "ET1100_COMPATIBLE",
  state: 2, al_status: 0, input_size: 0, output_size: 0, identity_valid: true,
  identity: { vendor_id: 1, product_code: product, revision, serial_number: position },
});
const slaves = [station(1, 9, 1), station(2, 7, 1), station(3, 7, 2)];
const status: WorkbenchStatus = {
  connected: true, isolated: false, cycle_running: false, phase: "bus_scanned",
  session_id: 7, host_generation: 2, revision: 8, slaves,
};
const xml: EsiResult = {
  path: "drive.xml", document_id: "a", sha256: "a", vendor_id: 1, vendor_name: "Vendor",
  devices: [1, 2].map(revision => ({ revision, product_code: 7, type_name: "Drive", name: "Drive", serial_number: 0 })),
};
const single = { ...xml, path: "other.xml", document_id: "b", devices: [xml.devices[0]] };

describe("batch XML assignment", () => {
  it("selects the same vendor and product across revisions, excluding unreadable identities", () => {
    const unknown = { ...station(4, 7, 1), identity_valid: false };
    const other = { ...station(5, 7, 1), identity: { ...slaves[1].identity, vendor_id: 3 } };
    const list = [...slaves, unknown, other];
    expect(initialBatchRows(list, slaves[1]).map(r => r.checked)).toEqual([false, true, true, false, false]);
    expect(initialBatchRows(list, unknown).map(r => r.checked)).toEqual([false, false, false, true, false]);
  });

  it("fills checked empty rows first, then replaces all checked rows without clearing unchecked files", () => {
    const initial = initialBatchRows(slaves, slaves[1]);
    const assigned = assignBatchXml(initial, slaves, xml);
    expect(assigned.map(row => row.ordinal)).toEqual([-1, 0, 1]);
    const changed = assigned.map(row => ({ ...row, checked: row.position !== 3 }));
    const filled = assignBatchXml(changed, slaves, single);
    expect(filled.map(row => row.document)).toEqual([single, xml, xml]);
    expect(filled[0].ordinal).toBe(0);
    const replaced = assignBatchXml(filled, slaves, single);
    expect(replaced.map(row => row.document)).toEqual([single, single, xml]);
    expect(replaced[2]).toBe(filled[2]);
  });

  it("preserves completed rows on replacement or failure until the whole selection succeeds", () => {
    const rows = assignBatchXml(initialBatchRows(slaves, slaves[1]), slaves, xml);
    rows[1].result = "success";
    rows[2].result = "skipped";
    const failed = assignBatchXml(rows, slaves);
    expect(failed[1]).toBe(rows[1]);
    expect(failed[2]).toMatchObject({ ordinal: -1, document: undefined, result: undefined });
    expect(assignBatchXml(rows, slaves, single).map(row => row.document)).toEqual([undefined, xml, single]);
    rows[2].result = "success";
    expect(assignBatchXml(rows, slaves, single).map(row => row.result)).toEqual([undefined, undefined, undefined]);
  });

  it("prefers a valid history selection, otherwise matches all three fields or asks for an ordinal", () => {
    expect(selectDeviceOrdinal(xml, slaves[2], 0)).toBe(0);
    expect(selectDeviceOrdinal(xml, slaves[2], 99)).toBe(1);
    expect(selectDeviceOrdinal(xml, slaves[0])).toBe(-1);
    expect(selectDeviceOrdinal({ ...xml, vendor_id: 2 }, slaves[1])).toBe(-1);
    expect(selectDeviceOrdinal({ ...xml, devices: [xml.devices[0], xml.devices[0]] }, slaves[1])).toBe(-1);
    expect(selectDeviceOrdinal(single, slaves[0])).toBe(0);
    expect(selectDeviceOrdinal(xml, { ...slaves[1], identity_valid: false })).toBe(-1);
  });
});

describe("batch recovery", () => {
  it("continues only if all stations answer on the same connection", () => {
    expect(canContinueBatch(status, { ...status, revision: 9 }, slaves)).toBe(true);
    for (const change of [{ connected: false }, { session_id: 8 }, { host_generation: 3 }, { slaves: slaves.slice(1) }]) {
      expect(canContinueBatch(status, { ...status, ...change }, slaves)).toBe(false);
    }
    expect(canContinueBatch(status, status, [...slaves, station(4, 7, 1)])).toBe(false);
    expect(canContinueBatch(status, status, [{ ...slaves[0], state: 0 }, ...slaves.slice(1)])).toBe(false);
    expect(canContinueBatch(status, status, [{ ...slaves[0], state_error: "无应答" }, ...slaves.slice(1)])).toBe(false);
    expect(canContinueBatch(status, status, [{ ...slaves[0], state_error_kind: "link_disconnected" }, ...slaves.slice(1)])).toBe(false);
  });

  it("retries only checked failed and unstarted stations in position order", () => {
    const rows: BatchRow[] = [
      { position: 4, checked: true, ordinal: 0, result: "skipped" },
      { position: 3, checked: false, ordinal: 0, result: "failed" },
      { position: 2, checked: true, ordinal: 0, result: "failed", identity: { preserved: true, station_alias: 11, serial_number: 1001 } },
      { position: 1, checked: true, ordinal: 0, result: "success" },
    ];
    expect(batchTargets(rows, true)).toEqual([rows[2], rows[0]]);
    expect(batchTargets([{ ...rows[2], result: "unverified" }], true)).toHaveLength(1);
    const edited: BatchRow = { position: 5, checked: true, ordinal: 0 };
    expect(batchTargets([...rows, edited], false).map(row => row.position)).toEqual([2, 4, 5]);
  });
});

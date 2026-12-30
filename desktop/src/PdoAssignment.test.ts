import { describe, expect, it, vi } from "vitest";
import { assignmentDiff, assignmentOrder, listedPdos, selectionError, smRows, togglePdo } from "./PdoAssignment";

vi.mock("./api", () => ({}));

const pdos = [0x1600, 0x1601, 0x1602].map((index, i) => ({
  index, name: "", bit_length: 32, mandatory: i === 2, excludes: i < 2 ? [0x1601 - i] : [],
  entries: [
    { index: 0x6040, subindex: 0, bit_length: 16, name: "Control Word" },
    { index: 0x607A + i, subindex: 0, bit_length: 16, name: ["Target Position", "Target Velocity", "Torque"][i] },
  ],
}));
const direction = { assignment: 0x1C12, assigned: [0x1602, 0x1600], editable: true, max_count: 2, pdos };

describe("PDO assignment", () => {
  it("replaces an excluded PDO even at the limit and keeps mandatory PDOs", () => {
    const next = togglePdo(direction.assigned, pdos[1]);
    expect(next).toEqual([0x1602, 0x1601]);
    expect(selectionError(direction, next)).toBeUndefined();
    expect(selectionError(direction, [0x1600])).toContain("必须保留");
    expect(selectionError(direction, [...next, 0x1600])).toContain("最多可选 2");
    expect(selectionError({ ...direction, max_count: null }, [...next, 0x1600])).toContain("不能同时使用");
  });

  it("sorts new assignments but never reorders a slave that uses its own order", () => {
    expect(assignmentOrder(direction, [0x1600, 0x1602])).toEqual(direction.assigned);
    expect(assignmentOrder({ ...direction, assigned: [0x1600, 0x1602] }, [0x1602, 0x1601])).toEqual([0x1601, 0x1602]);
    expect(assignmentOrder(direction, [0x1602, 0x1601])).toEqual([0x1602, 0x1601]);
    const extra = { ...pdos[2], index: 0x1500, mandatory: false };
    expect(assignmentOrder({ ...direction, pdos: [...pdos, extra] }, [0x1500, 0x1601, 0x1602])).toEqual([0x1602, 0x1601, 0x1500]);
    expect(assignmentOrder(direction, [])).toEqual([]);
  });

  it("lists changed variables under their PDO and leaves out padding and kept variables", () => {
    const padded = { ...direction, pdos: pdos.map(pdo => ({ ...pdo, entries: [...pdo.entries, { index: 0, subindex: 0, bit_length: 8, name: "" }] })) };
    expect(assignmentDiff(padded, [0x1602, 0x1601])).toEqual({ removed: ["0x1600 Target Position"], added: ["0x1601 Target Velocity"] });
    expect(assignmentDiff(padded, [0x1602])).toEqual({ removed: ["0x1600 Control Word、Target Position"], added: [] });
    expect(assignmentDiff(padded, [0x1600]).removed).toEqual(["0x1602 Control Word、Torque"]);
  });

  it("searches PDOs by their variables and shows only the PDOs in use when the direction is fixed", () => {
    const found = (options: Partial<typeof direction>, query: string) => listedPdos({ ...direction, ...options }, query).map(pdo => pdo.index);
    expect(found({}, "607b")).toEqual([0x1601]);
    expect(found({}, "torque")).toEqual([0x1602]);
    expect(found({ editable: false, assigned: [0x1600] }, "")).toEqual([0x1600]);
  });

  it("ties SM2 and SM3 to their PDOs and keeps both rows when the slave reports nothing for them", () => {
    const options = { rx: { assignment: 0x1C12 }, tx: { assignment: 0x1C13 } };
    const sm = (index: number) => ({ index, kind: 1, start: 0x1000, expected: 128, length: 128, active: true, watchdog: false });
    const rows = (...indexes: number[]) => smRows(options, indexes.map(sm)).map(row => [row.index, row.dir, row.sm?.index]);
    expect(rows(0, 1, 2, 3, 4)).toEqual([[0, undefined, 0], [1, undefined, 1], [2, "rx", 2], [3, "tx", 3], [4, undefined, 4]]);
    expect(rows(0, 1)).toEqual([[0, undefined, 0], [1, undefined, 1], [2, "rx", undefined], [3, "tx", undefined]]);
  });

  it("distinguishes equal variables from a different variable order when changing PDOs", () => {
    const options = { ...direction, assigned: [0x1600], pdos: [
      pdos[0], { ...pdos[1], entries: pdos[0].entries }, { ...pdos[2], entries: [...pdos[0].entries].reverse() },
    ] };
    expect(assignmentDiff(options, [0x1601]).summary).toBe("0x1600 → 0x1601，变量相同");
    expect(assignmentDiff(options, [0x1602]).summary).toBe("0x1600 → 0x1602，变量顺序改变");
  });
});

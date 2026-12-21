import { describe, expect, it } from "vitest";
import { layoutTopology } from "./layoutTopology";

const station = (position: number, parent: number | null, parent_port: number | null = null) => ({ position, parent, parent_port });
const node = (position: number, column: number, row: number, parent: number | null, reversed = false) => ({ position, column, row, parent, reversed });
const master = node(0, 0, 0, null);
const first = node(1, 1, 0, 0);
const chain = (count: number) => Array.from({ length: count }, (_, i) => i ? station(i + 1, i, 1) : station(1, null));

describe("layoutTopology", () => {
  it("places a chain of three stations on the first row", () => {
    expect(layoutTopology([station(3, 2, 1), station(1, null), station(2, 1, 1)]))
      .toEqual([master, first, node(2, 2, 0, 1), node(3, 3, 0, 2)]);
  });

  it.each([3, 2])("starts the port %i branch on its own row", port => {
    expect(layoutTopology([station(1, null), station(2, 1, port), station(3, 1, 1)]))
      .toEqual([master, first, node(3, 2, 0, 1), node(2, 2, 1, 1)]);
  });

  it("extends a branch on its row through port 1", () => {
    expect(layoutTopology([station(1, null), station(2, 1, 3), station(3, 2, 1), station(4, 1, 2)]))
      .toEqual([master, first, node(2, 2, 1, 1), node(3, 3, 1, 2), node(4, 2, 2, 1)]);
  });

  it("places the trunk first, then branches by parent position and port 3 before port 2", () => {
    expect(layoutTopology([
      station(1, null), station(2, 1, 3), station(3, 2, 2), station(4, 1, 1),
      station(5, 4, 3), station(6, 5, 2), station(7, 1, 2),
    ])).toEqual([
      master, first, node(4, 2, 0, 1), node(2, 2, 1, 1), node(7, 2, 2, 1),
      { ...node(3, 1, 3, 2), detached: true }, { ...node(5, 1, 4, 4), detached: true }, node(6, 2, 5, 5),
    ]);
  });

  it("places every unknown attachment on a new row in column 1", () => {
    expect(layoutTopology([station(1, null), station(2, null), station(3, 1, 3), station(4, null), station(5, 2, 1)]))
      .toEqual([master, first, node(3, 2, 1, 1), node(2, 1, 2, null), node(5, 2, 2, 2), node(4, 1, 3, null)]);
  });

  it.each([[4, 4, 0], [5, 4, 1], [8, 1, 1], [9, 0, 1], [10, 0, 2], [14, 4, 2], [15, 4, 3]])("ends a chain of %i stations in column %i of row %i", (count, column, row) => {
    const nodes = layoutTopology(chain(count), 5);
    expect(nodes.at(-1)).toEqual(node(count, column, row, count - 1, row % 2 === 1));
    expect(nodes.map(n => n.position)).toEqual(Array.from({ length: count + 1 }, (_, i) => i));
  });

  it("labels branches across a turn or an intervening row without reordering them", () => {
    const nodes = layoutTopology([
      station(1, null), station(2, 1, 3), station(3, 1, 1), station(4, 3, 1),
      station(5, 4, 1), station(6, 5, 1), station(7, 6, 2),
    ], 5);
    expect(nodes.slice(-3)).toEqual([
      node(6, 4, 1, 5, true), { ...node(2, 1, 2, 1), detached: true }, { ...node(7, 1, 3, 6), detached: true },
    ]);
  });

  it("runs the branches of a reversed row in the same direction", () => {
    const nodes = layoutTopology([...chain(6), station(7, 6, 3), station(8, 7, 1), station(9, 6, 2)], 5);
    expect(nodes.slice(-4)).toEqual([node(6, 3, 1, 5, true), node(7, 2, 2, 6, true), node(8, 1, 2, 7, true), node(9, 2, 3, 6, true)]);
  });

  it("wraps a long branch before drawing the sibling branch", () => {
    const nodes = layoutTopology([
      station(1, null), station(2, 1, 3), station(3, 2, 1), station(4, 3, 1),
      station(5, 4, 1), station(6, 1, 1), station(7, 1, 2),
    ], 5);
    expect(nodes).toEqual([
      master, first, node(6, 2, 0, 1), node(2, 2, 1, 1), node(3, 3, 1, 2),
      node(4, 4, 1, 3), node(5, 4, 2, 4, true), { ...node(7, 1, 3, 1), detached: true },
    ]);
  });

  it("puts the first branch of an edge station right below it and labels the second", () => {
    const nodes = layoutTopology([...chain(4), station(5, 4, 3), station(6, 5, 1), station(7, 4, 2), station(8, null)], 5);
    expect(nodes.slice(-4)).toEqual([
      node(5, 4, 1, 4, true), node(6, 3, 1, 5, true), { ...node(7, 1, 2, 4), detached: true }, node(8, 1, 3, null),
    ]);
  });
});

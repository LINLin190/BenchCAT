import { describe, expect, it } from "vitest";
import { layoutTopology } from "./layoutTopology";

const station = (position: number, parent: number | null, parent_port: number | null = null) => ({ position, parent, parent_port });
const node = (position: number, column: number, row: number, parent: number | null) => ({ position, column, row, parent });
const master = node(0, 0, 0, null);
const first = node(1, 1, 0, 0);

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

  it("completes the port 1 subtree before allocating rows for ports 3 and 2", () => {
    expect(layoutTopology([
      station(1, null), station(2, 1, 2), station(3, 1, 3), station(4, 3, 2),
      station(5, 1, 1), station(6, 5, 3), station(7, 6, 2),
    ])).toEqual([
      master, first, node(5, 2, 0, 1), node(6, 3, 1, 5), node(7, 4, 2, 6),
      node(3, 2, 3, 1), node(4, 3, 4, 3), node(2, 2, 5, 1),
    ]);
  });

  it("places every unknown attachment on a new row in column 1", () => {
    expect(layoutTopology([station(1, null), station(2, null), station(3, 1, 3), station(4, null), station(5, 2, 1)]))
      .toEqual([master, first, node(3, 2, 1, 1), node(2, 1, 2, null), node(5, 2, 2, 2), node(4, 1, 3, null)]);
  });
});

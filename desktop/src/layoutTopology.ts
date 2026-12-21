import type { BusTopologySlave } from "./types";

type Attachment = Pick<BusTopologySlave, "position" | "parent" | "parent_port">;
type Placement = { position: number; column: number; row: number; parent: number | null; reversed: boolean; detached?: boolean };

/** Rows run back and forth, so a chain that reaches the edge continues right below its last station. */
export function layoutTopology(slaves: readonly Attachment[], columns = Infinity): Placement[] {
  const ordered = [...slaves].sort((a, b) => a.position - b.position);
  const children = new Map<number, Map<number, number>>();
  for (const slave of ordered) {
    if (slave.position === 1 || slave.parent === null || slave.parent_port === null) continue;
    const siblings = children.get(slave.parent) ?? new Map<number, number>();
    siblings.set(slave.parent_port, slave.position);
    children.set(slave.parent, siblings);
  }

  const placed = new Map<number, Placement>([[0, { position: 0, column: 0, row: 0, parent: null, reversed: false }]]);
  let lastRow = 0;
  const following = (node: Placement) => node.column + (node.reversed ? -1 : 1);
  const hasRoom = (node: Placement) => following(node) >= 0 && following(node) < columns;
  const placeChain = (node: Placement) => {
    while (!placed.has(node.position)) {
      placed.set(node.position, node);
      const next = children.get(node.position)?.get(1);
      if (next === undefined) break;
      node = hasRoom(node)
        ? { position: next, parent: node.position, column: following(node), row: lastRow, reversed: node.reversed }
        : { position: next, parent: node.position, column: node.column, row: ++lastRow, reversed: !node.reversed };
    }
  };

  // Complete each port 1 chain, then visit branch sources in bus order.
  for (const { position } of ordered) {
    if (position === 1) placeChain({ position, column: 1, row: 0, parent: 0, reversed: false });
    if (!placed.has(position)) placeChain({ position, column: 1, row: ++lastRow, parent: null, reversed: false });
    const parent = placed.get(position)!;
    let direct = parent.row === lastRow;
    for (const port of [3, 2]) {
      const child = children.get(position)?.get(port);
      if (child === undefined) continue;
      const row = ++lastRow;
      const node = { position: child, parent: position, row };
      if (!direct) placeChain({ ...node, column: 1, reversed: false, detached: true });
      else if (hasRoom(parent)) placeChain({ ...node, column: following(parent), reversed: parent.reversed });
      else placeChain({ ...node, column: parent.column, reversed: !parent.reversed });
      // Only sibling branches can share a clear vertical route past the previous row.
      direct &&= hasRoom(parent) && lastRow === row;
    }
  }
  return [...placed.values()];
}

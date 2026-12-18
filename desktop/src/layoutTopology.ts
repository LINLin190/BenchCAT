import type { BusTopologySlave } from "./types";

type Attachment = Pick<BusTopologySlave, "position" | "parent" | "parent_port">;
type Placement = { position: number; column: number; row: number; parent: number | null };
const childPorts = [1, 3, 2];

export function layoutTopology(slaves: readonly Attachment[]): Placement[] {
  const ordered = [...slaves].sort((a, b) => a.position - b.position);
  const children = new Map<number, Attachment[]>();
  for (const slave of ordered) {
    if (slave.position === 1 || slave.parent === null) continue;
    const siblings = children.get(slave.parent) ?? [];
    siblings.push(slave);
    children.set(slave.parent, siblings);
  }

  const nodes: Placement[] = [{ position: 0, column: 0, row: 0, parent: null }];
  const placed = new Set<number>();
  let lastRow = 0;
  const place = (position: number, column: number, row: number, parent: number | null) => {
    nodes.push({ position, column, row, parent });
    placed.add(position);
    const branches = children.get(position) ?? [];
    for (const port of childPorts) {
      const child = branches.find(slave => slave.parent_port === port && !placed.has(slave.position));
      if (child) place(child.position, column + 1, port === 1 ? row : ++lastRow, position);
    }
  };

  if (ordered.some(slave => slave.position === 1)) place(1, 1, 0, 0);
  for (const slave of ordered) {
    if (!placed.has(slave.position)) place(slave.position, 1, ++lastRow, null);
  }
  return nodes;
}

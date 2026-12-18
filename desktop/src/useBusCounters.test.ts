import { describe, expect, it, vi } from "vitest";
import { appendBusCounterSample, busPortConnections, calculateBranchLevels, counterIncrements, findSuspiciousLinks, type CounterIncrement } from "./useBusCounters";
import type { BusCounterSlave, BusPortCounters, BusTopologySlave } from "./types";

vi.mock("./api", () => ({ bridgeRequest: vi.fn() }));

const slave = (position: number, parent: number | null, parent_port: number | null, entry_port: number | null = 0): BusTopologySlave =>
  ({ position, parent, parent_port, entry_port, ports: Array.from({ length: 4 }, () => ({ type: "mii", link: true, loop_closed: false, communication: true })) });
const counters = (port: number, values: Partial<BusPortCounters>) => Array.from({ length: 4 }, (_, index) => ({
  invalid_frame: 0, rx_error: 0, forwarded: 0, lost_link: 0, ...(index === port ? values : {}),
}));
const increment = (ports: BusPortCounters[], processing_unit = 0, pdi = 0): CounterIncrement => ({ ports, processing_unit, pdi });
const reading = (position: number, ports: BusPortCounters[], processing_unit = 0, pdi = 0): BusCounterSlave =>
  ({ position, ports, dl_status: 0, processing_unit, pdi, pdi_error_code: 0 });
const sample = (time: number, ...slaves: BusCounterSlave[]) => ({ time, slaves: new Map(slaves.map(item => [item.position, item])) });
const findLinks = (topology: BusTopologySlave[], readings: BusCounterSlave[], changes: ReadonlyMap<number, CounterIncrement>) =>
  findSuspiciousLinks(new Map(topology.map(item => [item.position, item])), busPortConnections(topology), readings, changes);

describe("calculateBranchLevels", () => {
  it("keeps port 1 continuations at the same level", () => {
    const topology = [slave(1, null, null), slave(2, 1, 1), slave(3, 2, 1)];
    expect([...calculateBranchLevels(topology).values()]).toEqual([0, 0, 0]);
  });

  it("adds a level for each ancestor edge through port 2 or 3", () => {
    const topology = [slave(1, null, null), slave(2, 1, 3), slave(3, 2, 1), slave(4, 3, 2), slave(5, 1, 1)];
    expect([...calculateBranchLevels(topology).values()]).toEqual([0, 1, 1, 2, 0]);
  });

  it("starts disconnected branches at level zero", () => {
    const topology = [slave(1, null, null), slave(2, 1, 3), slave(3, null, null), slave(4, 3, 2)];
    expect([...calculateBranchLevels(topology).values()]).toEqual([0, 1, 0, 1]);
  });
});

describe("findSuspiciousLinks", () => {
  it("combines invalid-frame and receive-error growth and ignores forwarded, processing unit and PDI errors", () => {
    const topology = [slave(1, null, null), slave(2, 1, 3, 1)];
    const readings = [reading(1, counters(3, { forwarded: 255 }), 255, 255), reading(2, counters(1, { invalid_frame: 30, rx_error: 7 }))];
    const changes = new Map([[1, increment(counters(3, { forwarded: 5 }), 2, 3)], [2, increment(counters(1, { invalid_frame: 2, rx_error: 3 }))]]);
    expect(findLinks(topology, readings, changes)).toEqual([{
      from: { position: 2, port: 1 }, to: { position: 1, port: 3 },
      errors: [{ port: { position: 2, port: 1 }, receive: 5, totalReceive: 37, lostLink: 0, receiveSaturated: false, lostLinkSaturated: false }],
    }]);
  });

  it("groups both ends of a link and finds lost-link growth on the master link", () => {
    const topology = [slave(1, null, null, 2), slave(2, 1, 1)];
    const masterChanges = counters(1, { lost_link: 1 });
    masterChanges[2].lost_link = 2;
    const changes = new Map([[1, increment(masterChanges)], [2, increment(counters(0, { lost_link: 3 }))]]);
    const links = findLinks(topology, [reading(1, masterChanges), reading(2, changes.get(2)!.ports)], changes);
    expect(links.map(link => ({ to: link.to, lostLink: link.errors.map(error => error.lostLink) }))).toEqual([
      { to: { position: 2, port: 0 }, lostLink: [1, 3] }, { to: "master", lostLink: [2] },
    ]);
  });

  it("keeps the other end unknown when the entry port is unknown", () => {
    const topology = [slave(1, null, null, null)];
    const changes = counters(0, { lost_link: 1 });
    expect(findLinks(topology, [reading(1, changes)], new Map([[1, increment(changes)]]))[0]?.to).toBeUndefined();
  });

  it.each(["invalid_frame", "rx_error", "lost_link"] as const)("prioritizes saturated %s even with no increase", field => {
    const topology = [slave(1, null, null), slave(2, 1, 1)];
    const readings = [reading(1, counters(0, { rx_error: 1 })), reading(2, counters(0, { [field]: 255 }))];
    const changes = new Map([[1, increment(counters(0, { rx_error: 1 }))]]);
    const links = findLinks(topology, readings, changes);
    expect(links.map(link => link.to)).toEqual([{ position: 1, port: 1 }, "master"]);
    expect(links[0].errors[0]).toMatchObject({ receive: 0, lostLink: 0, receiveSaturated: field !== "lost_link", lostLinkSaturated: field === "lost_link" });
  });

  it("skips nonexistent and unconfigured ports even with saturation or growth", () => {
    const node = slave(1, null, null);
    node.ports[0].type = "none";
    node.ports[1].type = "unconfigured";
    const ports = counters(0, { invalid_frame: 255 });
    ports[1].lost_link = 255;
    expect(findLinks([node], [reading(1, ports)], new Map([[1, increment(ports)]]))).toEqual([]);
  });

  it("skips a failed slave rather than using older gains from that slave", () => {
    const topology = [slave(1, null, null), slave(2, 1, 1)];
    const readings = [{ position: 1, error: "读取超时" }, reading(2, counters(0, { rx_error: 255 }))];
    const changes = new Map([[1, increment(counters(0, { rx_error: 8 }))]]);
    expect(findLinks(topology, readings, changes).map(link => link.from.position)).toEqual([2]);
  });
});

describe("counter samples", () => {
  it("drops increases before a clear and counts fresh increases afterward", () => {
    const topology = [slave(1, null, null)];
    const cleared = reading(1, counters(0, { invalid_frame: 0, rx_error: 0, lost_link: 0 }));
    const samples = [sample(0, reading(1, counters(0, { invalid_frame: 25, rx_error: 5, lost_link: 1 }), 3, 5)),
      sample(1000, reading(1, counters(0, { invalid_frame: 255, rx_error: 7, lost_link: 2 }), 8, 255)), sample(2000, cleared)];
    const clearedDelta = counterIncrements(samples);
    expect(clearedDelta.get(1)).toEqual(increment(counters(0, {})));
    expect(findLinks(topology, [cleared], clearedDelta)).toEqual([]);
    const fresh = reading(1, counters(0, { invalid_frame: 1, rx_error: 2 }), 4, 6);
    const freshDelta = counterIncrements(appendBusCounterSample(samples, sample(3000, fresh)));
    expect(freshDelta.get(1)).toEqual(increment(counters(0, { invalid_frame: 1, rx_error: 2 }), 4, 6));
    expect(findLinks(topology, [fresh], freshDelta)[0]?.errors[0].receive).toBe(3);
  });

  it("keeps the 10-second boundary and drops samples older than it", () => {
    const samples = appendBusCounterSample([
      sample(0, reading(1, counters(0, { rx_error: 1 }), 1, 2)),
      sample(1, reading(1, counters(0, { rx_error: 8 }), 5, 8)),
    ], sample(10_001, reading(1, counters(0, { rx_error: 10 }), 9, 10)));
    expect(samples.map(item => item.time)).toEqual([1, 10_001]);
    expect(counterIncrements(samples).get(1)).toEqual(increment(counters(0, { rx_error: 2 }), 4, 2));
  });
});

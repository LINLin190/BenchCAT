import { useEffect, useRef, useState } from "react";
import { bridgeRequest } from "./api";
import type { BusCounterSlave, BusPortCounters, BusTopologySlave } from "./types";

export function isBranchPort(port: number | null): port is 2 | 3 {
  return port === 2 || port === 3;
}

export function calculateBranchLevels(slaves: readonly BusTopologySlave[]) {
  const levels = new Map<number, number>();
  for (const slave of [...slaves].sort((a, b) => a.position - b.position)) {
    const parentLevel = slave.parent === null ? undefined : levels.get(slave.parent);
    levels.set(slave.position, parentLevel === undefined ? 0 : parentLevel + Number(isBranchPort(slave.parent_port)));
  }
  return levels;
}

type SlavePort = { position: number; port: number };
type LinkEnd = SlavePort | "master";
const portKey = (position: number, port: number) => `${position}:${port}`;

export function busPortConnections(slaves: readonly BusTopologySlave[]) {
  const connections = new Map<string, LinkEnd>();
  const knownEntries = new Set(slaves.filter(slave => slave.entry_port !== null).map(slave => slave.position));
  for (const slave of slaves) {
    if (slave.entry_port === null) continue;
    const entry = { position: slave.position, port: slave.entry_port };
    if (slave.position === 1) {
      connections.set(portKey(entry.position, entry.port), "master");
    } else if (slave.parent !== null && slave.parent_port !== null && knownEntries.has(slave.parent)) {
      const parent = { position: slave.parent, port: slave.parent_port };
      connections.set(portKey(entry.position, entry.port), parent);
      connections.set(portKey(parent.position, parent.port), entry);
    }
  }
  return connections;
}

export function connectedPort(connections: ReturnType<typeof busPortConnections>, position: number, port: number) {
  return connections.get(portKey(position, port));
}

export type CounterIncrement = { ports: BusPortCounters[]; processing_unit: number; pdi: number };
type CounterIncrements = ReadonlyMap<number, CounterIncrement>;
export const BUS_COUNTER_MAX = 0xff;
type PortErrors = {
  port: SlavePort; receive: number; totalReceive: number; lostLink: number;
  receiveSaturated: boolean; lostLinkSaturated: boolean;
};

export function findSuspiciousLinks(
  topology: ReadonlyMap<number, BusTopologySlave>,
  connections: ReturnType<typeof busPortConnections>,
  counters: Iterable<BusCounterSlave>,
  increments: CounterIncrements,
) {
  const links = new Map<string, { from: SlavePort; to: LinkEnd | undefined; errors: PortErrors[] }>();
  for (const slave of counters) {
    if ("error" in slave) continue;
    const node = topology.get(slave.position);
    const stationIncrements = increments.get(slave.position);
    slave.ports.forEach((current, port) => {
      const type = node?.ports[port]?.type;
      if (!type || type === "none" || type === "unconfigured") return;
      const delta = stationIncrements?.ports[port];
      const receive = delta ? delta.invalid_frame + delta.rx_error : 0;
      const lostLink = delta?.lost_link ?? 0;
      const receiveSaturated = current.invalid_frame === BUS_COUNTER_MAX || current.rx_error === BUS_COUNTER_MAX;
      const lostLinkSaturated = current.lost_link === BUS_COUNTER_MAX;
      if (!receive && !lostLink && !receiveSaturated && !lostLinkSaturated) return;
      const from = { position: slave.position, port };
      const to = connectedPort(connections, slave.position, port);
      const fromKey = portKey(slave.position, port);
      const toKey = typeof to === "object" ? portKey(to.position, to.port) : to ?? "";
      const key = [fromKey, toKey].sort().join("/");
      const errors = links.get(key)?.errors ?? [];
      errors.push({ port: from, receive, totalReceive: current.invalid_frame + current.rx_error, lostLink, receiveSaturated, lostLinkSaturated });
      if (!links.has(key)) links.set(key, { from, to, errors });
    });
  }
  const saturated = (errors: PortErrors[]) => errors.some(error => error.receiveSaturated || error.lostLinkSaturated);
  return [...links.values()].sort((a, b) => Number(saturated(b.errors)) - Number(saturated(a.errors)));
}

type CounterReading = Exclude<BusCounterSlave, { error: string }>;
type CounterSample = { time: number; slaves: ReadonlyMap<number, BusCounterSlave> };
const counterFields = ["invalid_frame", "rx_error", "forwarded", "lost_link"] as const;

export function appendBusCounterSample(samples: readonly CounterSample[], sample: CounterSample) {
  return [...samples.filter(item => sample.time - item.time <= 10_000).slice(-10), sample];
}

export function counterIncrements(samples: readonly CounterSample[]) {
  const increments = new Map<number, CounterIncrement>();
  const latest = samples.at(-1);
  if (!latest) return increments;
  for (const now of latest.slaves.values()) {
    if ("error" in now) continue;
    const readings = samples.map(sample => sample.slaves.get(now.position))
      .filter((slave): slave is CounterReading => Boolean(slave && !("error" in slave)));
    if (readings.length < 2) continue;
    const delta: CounterIncrement = {
      ports: now.ports.map(() => ({ invalid_frame: 0, rx_error: 0, forwarded: 0, lost_link: 0 })),
      processing_unit: 0,
      pdi: 0,
    };
    for (let i = 1; i < readings.length; i++) {
      const current = readings[i];
      const previous = readings[i - 1];
      delta.ports.forEach((port, index) => {
        for (const field of counterFields) {
          const change = current.ports[index][field] - previous.ports[index][field];
          port[field] = change < 0 ? 0 : port[field] + change;
        }
      });
      for (const field of ["processing_unit", "pdi"] as const) {
        const change = current[field] - previous[field];
        delta[field] = change < 0 ? 0 : delta[field] + change;
      }
    }
    increments.set(now.position, delta);
  }
  return increments;
}

type CounterView = { readings?: ReadonlyMap<number, BusCounterSlave>; increments: CounterIncrements; ready: boolean; key: string };

function counterView(samples: readonly CounterSample[]): CounterView {
  const readings = samples.at(-1)?.slaves;
  const increments = counterIncrements(samples);
  const ready = samples.length >= 2;
  return { readings, increments, ready, key: JSON.stringify([ready, [...readings?.values() ?? []], [...increments]]) };
}

export function useBusCounters(position: number | "all", enabled: boolean) {
  // Samples live in a ref; the page only re-renders when the readings or the 10 s increments actually change.
  const samples = useRef<CounterSample[]>([]);
  const [view, setView] = useState(() => counterView([]));
  const [error, setError] = useState<string>();
  const reading = useRef(false);
  const revision = useRef(0);
  const update = (next: CounterSample[]) => {
    samples.current = next;
    const nextView = counterView(next);
    setView(previous => previous.key === nextView.key ? previous : nextView);
  };
  const reset = (positions?: readonly number[]) => {
    revision.current++;
    update(positions ? samples.current.map(sample => {
      const slaves = new Map(sample.slaves);
      for (const position of positions) slaves.delete(position);
      return { time: sample.time, slaves };
    }) : []);
    setError(undefined);
  };

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const poll = async () => {
      if (document.hidden || reading.current) return;
      reading.current = true;
      const requestRevision = revision.current;
      try {
        const result = await bridgeRequest<{ slaves: BusCounterSlave[] }>("bus_counters", position === "all" ? {} : { positions: [position] }, { history: false });
        const time = performance.now();
        if (cancelled || requestRevision !== revision.current) return;
        const sample = { time, slaves: new Map(result.slaves.map(slave => [slave.position, slave])) };
        update(appendBusCounterSample(samples.current, sample));
        setError(undefined);
      } catch (error) {
        if (!cancelled && requestRevision === revision.current) setError(error instanceof Error ? error.message : String(error));
      } finally {
        reading.current = false;
      }
    };
    void poll();
    const timer = window.setInterval(poll, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled, position]);

  return { readings: view.readings, increments: view.increments, ready: view.ready, error, reset };
}

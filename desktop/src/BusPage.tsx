import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, Card, Typography } from "@mui/material";
import { ChevronRightIcon } from "./lineIcons";
import { alStatusInfo, type AlStatusLanguage } from "./alStatus";
import { cycleStore } from "./cycleStore";
import { layoutTopology } from "./layoutTopology";
import { slaveDisplayName } from "./pageShared";
import { busSlaveStatus } from "./busState";
import { slaveStateLabel } from "./slaveState";
import { BUS_COUNTER_MAX, connectedPort, findSuspiciousLinks, isBranchPort, isLinkSaturated, linkCounters, useBusCounters, type busPortConnections, type CounterIncrement } from "./useBusCounters";
import { useFrameStats } from "./useFrameStats";
import { hex, type BusCounterSlave, type BusPort, type BusPortCounters, type BusTopology, type BusTopologySlave, type FrameStats, type SlaveInfo } from "./types";

type Connections = ReturnType<typeof busPortConnections>;
type ClearCounters = (positions?: number[]) => Promise<{ cleared: number[] } | undefined>;
type SuspiciousLinks = ReturnType<typeof findSuspiciousLinks>;
const ports = [0, 1, 2, 3];
const portTypes = { mii: "MII", ebus: "EBUS", reserved: "保留", unconfigured: "未配置" };
const counterFields = ["invalid_frame", "rx_error", "forwarded", "lost_link"] as const;
const counterLabels = ["无效帧", "接收错误", "转发错误", "链路丢失"];
const entryHint = "进线应接端口 0，否则从站顺序和 DC 会出错";
const counterText = (value?: number) => value === BUS_COUNTER_MAX ? `${BUS_COUNTER_MAX}+` : value ?? "—";

function portLabel(end: ReturnType<typeof connectedPort>) {
  if (end === "master") return "主站";
  return end ? `从站 ${end.position} 端口 ${end.port}` : "—";
}

const existingPortIndexes = (node: BusTopologySlave) =>
  ports.filter(index => node.ports[index] && node.ports[index].type !== "none" && node.ports[index].type !== "unconfigured");

function portTone(port: BusPort, index: number, dlStatus?: number) {
  const link = dlStatus === undefined ? port.link : Boolean(dlStatus & (1 << (4 + index)));
  const loopClosed = dlStatus === undefined ? port.loop_closed : Boolean(dlStatus & (1 << (8 + 2 * index)));
  const communication = dlStatus === undefined ? port.communication : Boolean(dlStatus & (1 << (9 + 2 * index)));
  return link ? !loopClosed && communication ? "ok" : "warn" : undefined;
}

/** The first slave whose upstream port answers but reports no link. Behind a break the bus
 * renumbers its slaves, so later readings no longer belong to this topology. */
const brokenLink = (topology: BusTopology | undefined, readings: ReturnType<typeof useBusCounters>["readings"]) =>
  topology?.slaves.find(({ parent, parent_port }) => {
    const reading = parent && parent_port !== null ? readings?.get(parent) : undefined;
    return Boolean(reading && !("error" in reading) && !(reading.dl_status & (1 << (4 + parent_port!))));
  });

function PortLed({ tone }: { tone?: "ok" | "warn" | "err" }) {
  return <span className="led bus-led" data-tone={tone} aria-hidden="true" />;
}

function BusCounterCell({ value, title, increased, saturated }: {
  value: number | string; title: string; increased: boolean; saturated: boolean;
}) {
  const tone = increased ? "err" : saturated ? "warn" : value === 0 ? "muted" : undefined;
  return <td className="mono data-number bus-counter" data-tone={tone} title={saturated ? `${title} · 计数已满，请清零` : title}>{value}</td>;
}

function BusCounterCells({ node, counts, delta, error }: {
  node?: BusTopologySlave; counts?: Exclude<BusCounterSlave, { error: string }>; delta?: CounterIncrement; error?: string;
}) {
  if (error !== undefined) return <td colSpan={6} title={error}><span className="failed-text">读取失败</span></td>;
  if (!counts) return <>{Array.from({ length: 6 }, (_, index) => <td key={index} className="mono data-number bus-muted">—</td>)}</>;
  const existingPorts = node ? existingPortIndexes(node) : [];
  return <>
    {counterFields.map(field => {
      if (!existingPorts.length) return <td key={field} className="mono data-number bus-muted">—</td>;
      // Show the worst port, not a sum: one bad frame passes a slave twice (out and back), so a sum counts it twice.
      let worst = 0;
      let saturated = false;
      let increased = false;
      const details = existingPorts.map(index => {
        const current = counts.ports[index];
        worst = Math.max(worst, current[field]);
        saturated ||= current[field] === BUS_COUNTER_MAX;
        increased ||= Boolean(delta?.ports[index]?.[field]);
        return `端口 ${index}：${counterText(current[field])}`;
      });
      return <BusCounterCell key={field} value={saturated ? `${worst}+` : worst} title={details.join(" · ")} increased={increased} saturated={saturated} />;
    })}
    <BusCounterCell value={counterText(counts.processing_unit)} title={`处理单元错误 ${counterText(counts.processing_unit)}`}
      increased={Boolean(delta?.processing_unit)} saturated={counts.processing_unit === BUS_COUNTER_MAX} />
    <BusCounterCell value={counterText(counts.pdi)} title={`PDI 错误 ${counterText(counts.pdi)} · 最近错误码 0x030E：${hex(counts.pdi_error_code)}`}
      increased={Boolean(delta?.pdi)} saturated={counts.pdi === BUS_COUNTER_MAX} />
  </>;
}

function PortCounterCells({ counts, delta }: { counts?: BusPortCounters; delta?: BusPortCounters }) {
  return <>{counterFields.map((field, index) => {
    if (!counts) return <td key={field} className="mono data-number bus-muted">—</td>;
    const value = counterText(counts[field]);
    return <BusCounterCell key={field} value={value} title={`${counterLabels[index]} ${value}`}
      increased={Boolean(delta?.[field])} saturated={counts[field] === BUS_COUNTER_MAX} />;
  })}</>;
}

// Same colour rule as the bus table: rising in the last 10 s is red, saturated is amber, 0 or unread is grey.
const chipTone = (value?: number, increase?: number) =>
  value === undefined || value === 0 ? "muted" : increase ? "err" : value === BUS_COUNTER_MAX ? "warn" : undefined;

function linkErrorSummary(errors: SuspiciousLinks[number]["errors"]) {
  return errors.map(({ port, increase, total }) => {
    const changes = linkCounters.map(field => {
      const label = counterLabels[counterFields.indexOf(field)];
      return total[field] === BUS_COUNTER_MAX ? `${label}已满 255，请清零`
        : increase?.[field] ? `${label} +${increase[field]}（累计 ${total[field]}）` : "";
    }).filter(Boolean).join(" · ");
    return errors.length > 1 ? `${portLabel(port)} ${changes}` : changes;
  }).join(" · ");
}

function BusLinkStatus({ topology, topologyError, counters, links, broken, slaveCount, linkDown }: {
  topology?: BusTopology; topologyError?: string; counters: ReturnType<typeof useBusCounters>;
  links: SuspiciousLinks; broken?: BusTopologySlave; slaveCount: number; linkDown: boolean;
}) {
  const { readings, increments, ready, error } = counters;
  const status = (text: string, tone?: "ok" | "warn" | "err", title = text) => <span className="status-text" data-tone={tone} title={title}>
    {tone && <PortLed tone={tone} />}<span>{text}</span>
  </span>;
  if (topology?.warning) return status(`无法确定完整拓扑：${topology.warning}`, "warn");
  if (linkDown || topologyError !== undefined) return null;
  if (error !== undefined) return status(error, "err");
  if (broken) return status(`链路断开：从站 ${broken.parent}–${broken.position}`, "err");
  if (links.length) {
    const segments = links.slice(0, 3).map(({ from, to }, index) => {
      if (to === "master") return `主站–${from.position}`;
      if (!to) return portLabel(from);
      const first = Math.min(from.position, to.position);
      const last = Math.max(from.position, to.position);
      return `${index && typeof links[index - 1].to === "object" ? "" : "从站 "}${first}–${last}`;
    });
    const details = links.map(({ from, to, errors }) =>
      `${portLabel(from)}${to === undefined ? "" : ` ↔ ${portLabel(to)}`} · ${linkErrorSummary(errors)}`);
    return status(`链路异常：${segments.join("、")}${links.length > 3 ? ` 等 ${links.length} 处` : ""}`, "err", details.join("\n"));
  }
  if (!ready || !topology) return status("正在检查链路…");
  const inactive = topology.slaves.flatMap(slave => {
    const reading = readings?.get(slave.position);
    if (!reading || "error" in reading) return [];
    return existingPortIndexes(slave)
      .filter(port => portTone(slave.ports[port], port, reading.dl_status) === "warn")
      .map(port => portLabel({ position: slave.position, port }));
  });
  if (inactive.length) return status(`有链路，未通信：${inactive[0]}${inactive.length > 1 ? ` 等 ${inactive.length} 处` : ""}`, "warn", inactive.join("\n"));
  const failed = [...(readings?.values() ?? [])].flatMap(slave => "error" in slave ? [slave] : []);
  if (failed.length) return status(failed.length === 1 ? `从站 ${failed[0].position} ${failed[0].error}`
    : `从站 ${failed.map(slave => slave.position).join("、")} 错误计数读取失败，请检查连接`, "warn",
    failed.map(slave => `从站 ${slave.position} ${slave.error}`).join("\n"));
  if (increments.size < slaveCount) return status("正在检查链路…");
  // Totals from earlier errors stay in the table for the user to judge.
  const clean = topology.slaves.every(slave => {
    const reading = readings?.get(slave.position);
    return reading && !("error" in reading)
      && existingPortIndexes(slave).every(port => linkCounters.every(field => !reading.ports[port][field]));
  });
  return clean ? status("链路正常", "ok") : null;
}

const nodeWidth = 146;
const nodeHeight = 56;
const gap = 40;
const columnWidth = nodeWidth + gap;
const rowHeight = nodeHeight + 32;

function TopologyCycleStatus({ running, stations }: { running: boolean; stations?: string }) {
  const periodUs = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.snapshot()?.period_us);
  return <span>{running ? stations ? `周期通信 · ${stations}` : periodUs ? `周期通信 · ${periodUs / 1000} ms` : "周期通信运行中" : "周期通信未运行"}</span>;
}

type SlaveMenuHandler = (event: MouseEvent, position: number) => void;

function TopologyGraph({ topology, slaves, connections, links, brokenPosition, readings, adapterName, running, stations, selectedPosition, menuPosition, onSelect, onOpenOverview, onSlaveMenu }: {
  topology: BusTopology; slaves: SlaveInfo[]; connections: Connections; links: SuspiciousLinks; brokenPosition?: number;
  readings: ReturnType<typeof useBusCounters>["readings"]; adapterName: string; running: boolean; stations?: string;
  selectedPosition?: number; menuPosition?: number; onSelect: (position: number) => void; onOpenOverview: (position: number) => void; onSlaveMenu: SlaveMenuHandler;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Infinity);
  useLayoutEffect(() => {
    const element = container.current!;
    const resize = () => setWidth(element.clientWidth || Infinity);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const columns = Math.max(2, Math.floor((width + gap) / columnWidth));
  const nodes = useMemo(() => layoutTopology(topology.slaves, columns), [topology, columns]);
  const height = nodes[nodes.length - 1].row * rowHeight + nodeHeight;
  const placements = new Map(nodes.map(node => [node.position, node]));
  const topologyByPosition = new Map(topology.slaves.map(slave => [slave.position, slave]));
  const slavesByPosition = new Map(slaves.map(slave => [slave.position, slave]));
  const suspiciousPorts = new Map(links.filter(link => link.to !== undefined).flatMap(({ errors }) =>
    errors.map(error => [`${error.port.position}:${error.port.port}`, errors] as const)));
  const branchX = ({ position, column, reversed }: (typeof nodes)[number], port: number) => {
    // When both branches are present, port 3 turns first and must be on the side the row runs to.
    const both = connectedPort(connections, position, 2) && connectedPort(connections, position, 3);
    const offset = both ? (port === 3 ? 3 : 1) / 4 : (port === 3 ? 1 : 2) / 3;
    return column * columnWidth + nodeWidth * (reversed ? 1 - offset : offset);
  };
  const toneAt = (position: number, port: number | null) => {
    if (port === null) return undefined;
    const info = topologyByPosition.get(position)?.ports[port];
    const reading = readings?.get(position);
    return info && portTone(info, port, reading && !("error" in reading) ? reading.dl_status : undefined);
  };

  return <div className="bus-topology-scroll">
    <div ref={container} className="bus-topology-graph" style={{ height }}>
      <svg className="bus-topology-lines" width="100%" height={height} aria-hidden="true">
        {nodes.slice(1).map(node => {
          // Reversed rows run right to left, so everything beside a node is mirrored.
          const side = node.reversed ? -1 : 1;
          const anchor = (toRight: boolean) => toRight ? "start" : "end";
          const x = node.column * columnWidth + (node.reversed ? nodeWidth : 0);
          const y = node.row * rowHeight + nodeHeight / 2;
          const station = topologyByPosition.get(node.position)!;
          const entryPort = station.entry_port;
          const parent = node.parent === null ? undefined : placements.get(node.parent);
          if (!parent) return <g key={node.position}>
            <title>无法确定该从站接在哪个端口上</title>
            <text className="bus-topology-unknown" x={x - 28} y={y} textAnchor="end" dominantBaseline="middle">连接不确定</text>
            <path className="bus-topology-line" data-unknown="true" d={`M ${x - 24} ${y} H ${x}`} />
            {entryPort !== null && <text className="bus-topology-port" x={x - 3} y={y - 4} textAnchor="end">{entryPort}</text>}
          </g>;

          const parentPort = parent.position === 0 ? null : station.parent_port;
          const branch = isBranchPort(parentPort);
          const below = !node.detached && node.row !== parent.row && node.column === parent.column;
          const startX = branch ? branchX(parent, parentPort)
            : parent.column * columnWidth + (below ? nodeWidth / 2 : parent.reversed ? 0 : nodeWidth);
          const startY = parent.row * rowHeight + (branch || below ? nodeHeight : nodeHeight / 2);
          const errors = (entryPort === null ? undefined : suspiciousPorts.get(`${node.position}:${entryPort}`))
            ?? (parentPort === null ? undefined : suspiciousPorts.get(`${parent.position}:${parentPort}`));
          const broken = node.position === brokenPosition;
          const tone = errors || broken ? "err" : toneAt(node.position, entryPort) === "warn" || toneAt(parent.position, parentPort) === "warn" ? "warn" : undefined;
          const label = errors && (isLinkSaturated(errors)
            ? "255+" : `+${errors.reduce((sum, { increase }) => sum + linkCounters.reduce((total, field) => total + (increase?.[field] ?? 0), 0), 0)}`);
          const labelX = below ? startX : x - side * gap / 2;
          const labelY = below ? startY + (rowHeight - nodeHeight) / 2 : y;
          const portLabelOffset = label ? 13 : 4;
          const portLabelX = startX + (below && label ? 6 + label.length * 3.5 : 3);
          const source = parentPort === null ? "主站" : portLabel({ position: parent.position, port: parentPort });
          const target = entryPort === null ? `从站 ${node.position}` : portLabel({ position: node.position, port: entryPort });
          const detail = broken ? " · 链路断开" : errors ? ` · 链路异常 · ${linkErrorSummary(errors)}` : tone === "warn" ? " · 有链路，未通信" : "";
          const title = `${source} → ${target}${detail}`;
          let path = `M ${startX} ${startY}`;
          if (below) {
            path += ` V ${node.row * rowHeight}`;
          } else if (node.detached) {
            path += ` v 12 m -4 -4 l 4 4 4 -4 M ${x - gap - 10} ${y} H ${x}`;
          } else {
            path += ` V ${y} H ${x}`;
          }

          return <g key={node.position}>
            <title>{title}</title>
            {broken && !node.detached && !branch && !below
              ? <path className="bus-topology-line" data-tone="err" d={`M ${startX} ${y} H ${x - side * (gap / 2 + 5)} M ${x - side * (gap / 2 - 5)} ${y} H ${x} M ${x - side * gap / 2 - 3} ${y - 6} v 12 M ${x - side * gap / 2 + 3} ${y - 6} v 12`} />
              : <path className="bus-topology-line" data-tone={tone} data-unknown={broken || undefined} d={path} />}
            {node.detached && <text className="bus-topology-unknown" x={x - gap - 15} y={y} textAnchor="end" dominantBaseline="middle">从站 {parent.position} · 端口 {parentPort}</text>}
            {parentPort !== null && (branch || below
              ? <text className="bus-topology-port" x={node.detached ? startX + 5 : portLabelX} y={startY + (below ? 12 : 13)}>{parentPort}</text>
              : <text className="bus-topology-port" x={startX + side * 3} y={startY - portLabelOffset} textAnchor={anchor(!node.reversed)}>{parentPort}</text>)}
            {entryPort !== null && (below
              ? <text className="bus-topology-port" x={portLabelX} y={node.row * rowHeight - 4}>{entryPort}</text>
              : <text className="bus-topology-port" x={x - side * 3} y={y - portLabelOffset} textAnchor={anchor(node.reversed)}>{entryPort}</text>)}
            {label && <foreignObject className="bus-topology-error" x={labelX - gap / 2} y={labelY - 9} width={gap} height={18}>
              <div title={title}><span className="mono" data-long={label.length > 4}>{label}</span></div>
            </foreignObject>}
          </g>;
        })}
        {nodes.slice(1).flatMap(node => {
          const station = topologyByPosition.get(node.position)!;
          return station.ports.map((port, index) => {
            if (port.type === "none" || port.type === "unconfigured" || port.loop_closed || station.entry_port === index
              || connectedPort(connections, node.position, index)) return null;
            const branch = isBranchPort(index);
            const side = node.reversed ? -1 : 1;
            const x = branch ? branchX(node, index) : node.column * columnWidth + (node.reversed ? 0 : nodeWidth);
            const y = node.row * rowHeight + (branch ? nodeHeight : nodeHeight / 2);
            return <g key={`${node.position}:${index}`}>
              <path className="bus-topology-line" d={branch ? `M ${x} ${y} v 15 m -3 0 h 6` : `M ${x} ${y} h ${side * 10} m 0 -3 v 6`} />
              <text className="bus-topology-port" x={x + (branch ? 3 : side * 3)} y={y + (branch ? 13 : -4)}
                textAnchor={branch || !node.reversed ? "start" : "end"}>{index}</text>
            </g>;
          });
        })}
      </svg>
      <div className="bus-topology-node bus-topology-master" style={{ width: nodeWidth, height: nodeHeight }} title={adapterName}>
        <span>主站</span>
        <TopologyCycleStatus running={running} stations={stations} />
      </div>
      {nodes.slice(1).map(({ position, column, row }) => {
        const slave = slavesByPosition.get(position);
        if (!slave) return null;
        const name = slaveDisplayName(slave);
        const { shortState, stateTone, alCode } = busSlaveStatus(slave);
        return <button key={position} type="button" className="bus-topology-node" aria-pressed={selectedPosition === position} data-menu-target={menuPosition === position || undefined}
          style={{ left: column * columnWidth, top: row * rowHeight, width: nodeWidth, height: nodeHeight }} title={name}
          onClick={event => {
            onSelect(position);
            event.currentTarget.closest("main")?.querySelector(`.bus-slave-row[data-position="${position}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
          }} onDoubleClick={() => onOpenOverview(position)} onContextMenu={event => onSlaveMenu(event, position)}
          onKeyDown={event => {
            if (event.key === "Enter") { event.preventDefault(); onOpenOverview(position); }
          }}>
          <span className="bus-topology-name"><span className="mono">{position}</span> <span>{name}</span></span>
          <span className="bus-topology-state">
            <span className={shortState === "未知" ? "slave-item-state" : "mono slave-item-state"} data-tone={stateTone}>{shortState}</span>
            {!!alCode && <span className="bus-al"> · <span className="mono">{hex(alCode)}</span></span>}
          </span>
        </button>;
      })}
    </div>
  </div>;
}

interface MasterRow { label: string; value?: number | string; error?: boolean; title?: string }

function MasterStatsCard({ enabled, busy, running, stations, onClear }: {
  enabled: boolean; busy: boolean; running: boolean; stations?: string;
  onClear: () => Promise<FrameStats | undefined>;
}) {
  const { stats, rates, error, reset } = useFrameStats(enabled);
  const clear = async () => {
    const result = await onClear();
    if (result) reset(result);
  };
  const cycle = useSyncExternalStore(cycleStore.subscribe, () => running ? cycleStore.snapshot() : undefined);
  const frameRows = (sent?: number, rate?: number, lost?: number, wkcErrors?: number): MasterRow[] => [
    { label: "已发送", value: sent },
    { label: "每秒", value: rate },
    // Lost counts only frames whose reply never came back; late replies are not counted.
    { label: "丢帧", value: lost, error: true },
    { label: "WKC 错误", value: wkcErrors, error: true },
  ];
  const groups: { title: string; state?: ReactNode; rows: MasterRow[] }[] = [
    { title: "周期帧", rows: frameRows(stats?.cyclic_sent, rates?.cyclic, stats?.cyclic_lost, cycle?.wkc_error_count) },
    { title: "非周期帧", rows: frameRows(stats?.acyclic_sent, rates?.acyclic, stats?.acyclic_lost, stats?.acyclic_wkc_errors) },
    {
      title: "周期通信",
      state: running ? <span className="bus-cycle-status"><PortLed tone="ok" />
        <span>运行中{stations && ` · ${stations}`}{cycle?.period_us ? <> · <span className="mono">{cycle.period_us / 1000} ms</span></> : null}</span>
      </span> : <span data-tone="muted">未运行</span>,
      rows: [
        { label: "周期计数", value: cycle?.cycle_count },
        { label: "WKC", value: cycle && `${cycle.actual_wkc} / ${cycle.expected_wkc}` },
        { label: "抖动", value: cycle?.max_jitter_us != null ? `${cycle.max_jitter_us} µs` : undefined, title: "最近 5 秒内发送间隔与周期的最大偏差" },
        { label: "漏发", value: cycle?.missed_ticks, error: true },
      ],
    },
  ];
  // Abnormal counters stay grey at 0 and turn red when non-zero.
  const tone = (value: MasterRow["value"], error?: boolean) => value === undefined || (error && !value) ? "muted" : error ? "err" : undefined;
  const adapterErrors = stats && stats.tx_errors + stats.rx_errors;
  return <Card className="bus-card bus-master-card">
    <div className="panel-head"><Typography className="panel-head-title">主站</Typography>
      <div className="bus-slave-actions">
        {!stats && error ? <span className="failed-text" title={error}>读取失败</span>
          : <span title={stats && `网卡发送帧失败 ${stats.tx_errors} 次 · 网卡接收帧失败 ${stats.rx_errors} 次`}>网卡收发错误 <span className="mono" data-tone={tone(adapterErrors, true)}>{adapterErrors ?? "—"}</span></span>}
        <Button size="small" variant="outlined" disabled={!enabled || busy} onClick={clear}>清零统计</Button>
      </div>
    </div>
    <div className="bus-master-grid">{groups.map(({ title, state, rows }) => <table key={title} className="data-table bus-master-table" aria-label={title}>
      <thead><tr><th>{title}</th><th className="data-number">{state}</th></tr></thead>
      <tbody>{rows.map(row => <tr className="data-row" key={row.label} title={row.title}>
        <td>{row.label}</td>
        <td className="mono data-number" data-tone={tone(row.value, row.error)}>{row.value ?? "—"}</td>
      </tr>)}</tbody>
    </table>)}</div>
  </Card>;
}

/** Opened rows and scroll position, kept while another page is shown. */
export interface BusView { session?: string; expanded: Set<number>; scrollTop: number }

export function BusPage({ view, session, slaves, topology, topologyError, connections, levels, enabled, adapterName, running, stations, selectedPosition, menuPosition, alLanguage,
  onSelect, onOpenOverview, onSlaveMenu, onBatchFlash, onClear, onClearFrameStats, onRefresh, actionsHost, busy, linkDown }: {
  linkDown: boolean; view: BusView; session?: string;
  slaves: SlaveInfo[]; topology?: BusTopology; topologyError?: string; connections: Connections; levels: ReadonlyMap<number, number>;
  enabled: boolean; adapterName: string; running: boolean; stations?: string; selectedPosition?: number; menuPosition?: number; alLanguage: AlStatusLanguage;
  onSelect: (position: number) => void; onOpenOverview: (position: number) => void; onSlaveMenu: SlaveMenuHandler; onClear: ClearCounters;
  onClearFrameStats: () => Promise<FrameStats | undefined>;
  onBatchFlash: () => void;
  onRefresh: () => void; actionsHost: HTMLElement | null; busy: boolean;
}) {
  const counters = useBusCounters("all", enabled);
  if (view.session !== session) Object.assign(view, { session, expanded: new Set(), scrollTop: 0 });
  const [expanded, setExpanded] = useState(view.expanded);
  useEffect(() => { view.expanded = expanded; }, [expanded]);
  useLayoutEffect(() => {
    const page = document.querySelector("main")!;
    const remember = () => { view.scrollTop = page.scrollTop; };
    // Restore after the topology has measured its width and wrapped onto its final rows.
    const frame = requestAnimationFrame(() => {
      page.scrollTop = view.scrollTop;
      page.addEventListener("scroll", remember);
    });
    return () => {
      cancelAnimationFrame(frame);
      page.removeEventListener("scroll", remember);
      page.scrollTop = 0;
    };
  }, []);
  const topologyByPosition = useMemo(() => new Map(topology?.slaves.map(slave => [slave.position, slave])), [topology]);
  const expandablePositions = slaves.filter(slave => topologyByPosition.has(slave.position)).map(slave => slave.position);
  const allExpanded = expandablePositions.length > 0 && expandablePositions.every(position => expanded.has(position));
  const toggleExpanded = (position: number) => setExpanded(previous => {
    const next = new Set(previous);
    if (next.has(position)) next.delete(position);
    else next.add(position);
    return next;
  });
  const { readings, increments } = counters;
  const links = useMemo(() => findSuspiciousLinks(topologyByPosition, connections, readings?.values() ?? [], increments), [topologyByPosition, connections, readings, increments]);
  const broken = counters.error === undefined ? brokenLink(topology, readings) : undefined;
  const actionsDisabled = !enabled || busy;
  // A saturated (255) counter stops counting new errors until it is cleared.
  const anySaturated = [...(readings?.values() ?? [])].some(slave => !("error" in slave) && (
    slave.processing_unit === BUS_COUNTER_MAX || slave.pdi === BUS_COUNTER_MAX
    || slave.ports.some(port => counterFields.some(field => port[field] === BUS_COUNTER_MAX))));
  const clear = async () => {
    const result = await onClear();
    if (result?.cleared.length) counters.reset();
  };

  return <>
    {actionsHost && createPortal(<Button size="small" variant="outlined" disabled={actionsDisabled} onClick={() => { counters.reset(); onRefresh(); }}>刷新拓扑</Button>, actionsHost)}
    {slaves.length > 0 && <>
      <Card className="bus-card bus-topology-card">
        <div className="panel-head"><Typography className="panel-head-title">拓扑</Typography>
          <BusLinkStatus topology={topology} topologyError={topologyError} counters={counters} links={links} broken={broken} slaveCount={slaves.length} linkDown={linkDown} />
        </div>
        {topologyError !== undefined || !topology
          ? <div className="bus-topology-empty">{topologyError ?? "正在读取拓扑…"}</div>
          : <TopologyGraph topology={topology} slaves={slaves} connections={connections} links={links} brokenPosition={broken?.position} readings={readings}
            adapterName={adapterName} running={running} stations={stations} selectedPosition={selectedPosition} menuPosition={menuPosition}
            onSelect={onSelect} onOpenOverview={onOpenOverview} onSlaveMenu={onSlaveMenu} />}
      </Card>
      <Card className="bus-card bus-slaves-card">
        <div className="panel-head"><Typography className="panel-head-title">从站</Typography>
          <div className="bus-slave-actions">
            {anySaturated && <span className="bus-saturated-hint">部分计数已满，请清零</span>}
            {slaves.length >= 2 && <Button size="small" variant="outlined" disabled={actionsDisabled} onClick={onBatchFlash}>批量烧录</Button>}
            <Button size="small" variant="outlined" disabled={actionsDisabled} onClick={clear}>全部清零</Button>
          </div>
        </div>
        <table className="data-table bus-table" aria-label="从站在线状态">
          {/* Columns size to their content; the name takes the spare width, so the last count ends at the card inset. */}
          <colgroup><col style={{ width: 40 }} />{Array.from({ length: 11 }, (_, index) => <col key={index} style={index === 2 ? { width: "100%" } : undefined} />)}</colgroup>
          <thead><tr>
            {/* The header arrow expands or collapses every slave, like a tree table. */}
            <th>{expandablePositions.length > 0 && <button className="coe-chevron bus-chevron" type="button" title={allExpanded ? "收起全部" : "展开全部"}
              aria-label={allExpanded ? "收起全部端口" : "展开全部端口"} aria-expanded={allExpanded}
              onClick={() => setExpanded(allExpanded ? new Set() : new Set(expandablePositions))}><ChevronRightIcon /></button>}</th>
            <th className="data-number">位置</th><th className="data-number">站地址</th><th>名称</th><th>状态</th><th>端口 0–3</th>
            {[...counterLabels, "处理单元错误", "PDI 错误"].map(label => <th key={label} className="data-number">{label}</th>)}
          </tr></thead>
          <tbody>
            {slaves.map(slave => {
              const node = topologyByPosition.get(slave.position);
              const reading = counters.readings?.get(slave.position);
              const counts = reading && !("error" in reading) ? reading : undefined;
              const error = counters.error ?? (reading && "error" in reading ? reading.error : undefined);
              const delta = counters.increments.get(slave.position);
              const name = slaveDisplayName(slave);
              const { shortState, stateTone, alCode } = busSlaveStatus(slave);
              const alName = alCode ? alStatusInfo(alCode, alLanguage).name : undefined;
              const nameIndent = Math.min(levels.get(slave.position) ?? 0, 3) * 16;
              const isExpanded = expanded.has(slave.position);
              return <Fragment key={slave.position}>
                <tr className="data-row bus-slave-row" data-position={slave.position} data-selected={selectedPosition === slave.position} data-open={Boolean(node && isExpanded)}
                tabIndex={0} onClick={() => onSelect(slave.position)} onDoubleClick={() => onOpenOverview(slave.position)} onContextMenu={event => onSlaveMenu(event, slave.position)}
                onKeyDown={event => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter") onOpenOverview(slave.position);
                  if (event.key === " ") { event.preventDefault(); onSelect(slave.position); }
                }}>
                <td>{node && <button className="coe-chevron bus-chevron" type="button" aria-label={`${isExpanded ? "收起" : "展开"}从站 ${slave.position} 端口`}
                  aria-expanded={isExpanded} onDoubleClick={event => event.stopPropagation()}
                  onClick={event => { event.stopPropagation(); toggleExpanded(slave.position); }}><ChevronRightIcon /></button>}</td>
                <td className="mono data-number">{slave.position}</td>
                <td className="mono data-number">{slave.configured_address == null ? "—" : hex(slave.configured_address)}</td>
                <td className="bus-name">
                  <span className="bus-name-content" style={{ paddingLeft: nameIndent }}>
                    {node && isBranchPort(node.parent_port) && <span className="mono bus-branch">端口 {node.parent_port} → </span>}
                    <span className="bus-name-text" title={name}>{name}</span>
                    {node && node.entry_port !== 0 && <span className="bus-entry" title={node.entry_port === null ? "无通信中端口，无法判断接入端口" : entryHint}>
                      {node.entry_port === null ? "接入端口不明" : `从端口 ${node.entry_port} 接入`}
                    </span>}
                  </span>
                </td>
                <td title={`${slaveStateLabel(slave)}${alCode ? ` · ${hex(alCode)} ${alName}` : ""}`}>
                  <span className="bus-state-content">
                    <span className={shortState === "未知" ? "slave-item-state" : "mono slave-item-state"} data-tone={stateTone}>{shortState}</span>
                    {/* Code only, as in the topology card; the cell title carries the error name. */}
                    {!!alCode && <span className="bus-al"> · <span className="mono">{hex(alCode)}</span></span>}
                  </span>
                </td>
                <td>{ports.map(index => {
                  const port = node?.ports[index];
                  if (!port || port.type === "none" || port.type === "unconfigured") return <span key={index} className="bus-port-slot bus-muted" title={`端口 ${index}：${port ? "不存在" : "没有读到"}`}>–</span>;
                  const tone = error === undefined ? portTone(port, index, counts?.dl_status) : undefined;
                  const peer = connectedPort(connections, slave.position, index);
                  const label = error !== undefined ? "没有读到" : tone === "ok" ? "通信中" : tone === "warn" ? "有链路，未通信" : "无链路";
                  return <span key={index} className="bus-port-slot" title={`端口 ${index}：${label}${peer === undefined ? "" : ` · 连接到${portLabel(peer)}`}`}>
                    <PortLed tone={tone} />
                  </span>;
                })}</td>
                <BusCounterCells node={node} counts={counts} delta={delta} error={shortState === "未知" ? undefined : error} />
                </tr>
                {node && isExpanded && existingPortIndexes(node).map((index, row, shown) => {
                  const tone = error === undefined ? portTone(node.ports[index], index, counts?.dl_status) : undefined;
                  const state = error !== undefined ? "没有读到" : tone === "ok" ? "通信中" : tone === "warn" ? "有链路，未通信" : "无链路";
                  const peer = connectedPort(connections, slave.position, index);
                  const label = `端口 ${index} ${peer !== undefined ? `→ ${portLabel(peer)}` : tone || error !== undefined ? "对端未知" : "未连接"}`;
                  // Only the last port row draws a line, so a slave and its ports read as one group.
                  return <tr className="data-row bus-port-row" key={index} data-open={row < shown.length - 1}>
                    <td /><td /><td />
                    <td><span className="bus-port-name" style={{ paddingLeft: nameIndent + 16 }} title={label}>{label}</span></td>
                    <td title={state}>{state}</td>
                    <td>{ports.map(slot => <span key={slot} className="bus-port-slot">{slot === index && <PortLed tone={tone} />}</span>)}</td>
                    <PortCounterCells counts={error === undefined ? counts?.ports[index] : undefined} delta={delta?.ports[index]} />
                    <td /><td />
                  </tr>;
                })}
              </Fragment>;
            })}
          </tbody>
        </table>
      </Card>
      <MasterStatsCard enabled={enabled} busy={busy} running={running} stations={stations} onClear={onClearFrameStats} />
    </>}
  </>;
}

export function SlavePortsCard({ position, node, topologyError, connections, enabled, onClear, busy }: {
  position: number; node?: BusTopologySlave; topologyError?: string; connections: Connections; enabled: boolean; onClear: ClearCounters; busy: boolean;
}) {
  const { readings, increments, error, reset } = useBusCounters(position, enabled);
  const reading = readings?.get(position);
  const failure = error ?? (reading && "error" in reading ? reading.error : undefined);
  const counts = reading && !("error" in reading) ? reading : undefined;
  const emptyText = topologyError ?? (!node ? "正在读取拓扑…" : failure);
  const processingUnit = failure === undefined ? counts?.processing_unit : undefined;
  const pdi = failure === undefined ? counts?.pdi : undefined;
  const delta = increments.get(position);
  const clear = async () => {
    const result = await onClear([position]);
    if (result?.cleared.includes(position)) reset();
  };

  return <Card className="bus-card slave-ports-card">
    {/* Chip-wide counters belong to no port, so they sit in the header beside the clear button, as on the bus page. */}
    <div className="panel-head"><Typography className="panel-head-title">端口与链路</Typography>
      <div className="bus-slave-actions">
        <span>处理单元错误 <span className="mono" data-tone={chipTone(processingUnit, delta?.processing_unit)}>{counterText(processingUnit)}</span>
          {" · "}<span title={pdi === undefined ? undefined : `最近错误码 0x030E：${hex(counts?.pdi_error_code ?? 0)}`}>PDI 错误 <span className="mono" data-tone={chipTone(pdi, delta?.pdi)}>{counterText(pdi)}</span></span>
        </span>
        <Button size="small" variant="outlined" disabled={!enabled || busy} onClick={clear}>清零错误计数</Button>
      </div>
    </div>
    <table className="data-table slave-ports-table">
      <colgroup>{[56, 88, 150, undefined, 96, 96, 96, 96].map((width, index) => <col key={index} style={{ width }} />)}</colgroup>
      <thead><tr><th>端口</th><th>类型</th><th>链路</th><th>连接到</th>
        {counterLabels.map(label => <th className="data-number" key={label}>{label}</th>)}
      </tr></thead>
      <tbody>{emptyText !== undefined ? <tr><td className="pdo-empty" colSpan={8}>{emptyText}</td></tr>
        : node?.ports.map((port, index) => {
          if (port.type === "none") return null;
          const tone = portTone(port, index, counts?.dl_status);
          return <tr key={index} className="data-row">
            <td className="mono">{index}</td><td>{portTypes[port.type]}</td>
            <td><span className="bus-port"><PortLed tone={tone} />{tone === "ok" ? "通信中" : tone === "warn" ? "有链路，未通信" : "无链路"}</span></td>
            <td>{portLabel(connectedPort(connections, position, index))}</td>
            {counterFields.map(field => {
              const value = counts?.ports[index]?.[field];
              return <td key={field} className="mono data-number bus-counter" data-tone={chipTone(value, delta?.ports[index]?.[field])}>{counterText(value)}</td>;
            })}
          </tr>;
        })}
      </tbody>
    </table>
  </Card>;
}

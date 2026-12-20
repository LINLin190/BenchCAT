import { Fragment, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Button, Card, Typography } from "@mui/material";
import ChevronRightRounded from "@mui/icons-material/ChevronRightRounded";
import { alStatusInfo, type AlStatusLanguage } from "./alStatus";
import { cycleStore } from "./cycleStore";
import { layoutTopology } from "./layoutTopology";
import { EmptyState, slaveDisplayName } from "./pageShared";
import { currentAlCode, slaveListStateLabel, slaveStateLabel } from "./slaveState";
import { BUS_COUNTER_MAX, connectedPort, findSuspiciousLinks, isBranchPort, useBusCounters, type busPortConnections, type CounterIncrement } from "./useBusCounters";
import { useFrameStats } from "./useFrameStats";
import { hex, type BusCounterSlave, type BusPort, type BusPortCounters, type BusTopology, type BusTopologySlave, type FrameStats, type SlaveInfo } from "./types";

type Connections = ReturnType<typeof busPortConnections>;
type ClearCounters = (positions?: number[]) => Promise<{ cleared: number[] } | undefined>;
type SuspiciousLinks = ReturnType<typeof findSuspiciousLinks>;
const ports = [0, 1, 2, 3];
const portTypes = { mii: "MII", ebus: "EBUS", reserved: "保留", unconfigured: "未配置" };
const counterFields = ["invalid_frame", "rx_error", "forwarded", "lost_link"] as const;
const portCounterGroups = [
  { label: "接收错误", fields: ["invalid_frame", "rx_error"] },
  { label: "转发错误", fields: ["forwarded"] },
  { label: "链路丢失", fields: ["lost_link"] },
] as const;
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

function PortLed({ tone }: { tone?: "ok" | "warn" }) {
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
  if (error !== undefined) return <td className="bus-error" colSpan={5} title={error}>读取失败</td>;
  if (!counts) return <>{Array.from({ length: 5 }, (_, index) => <td key={index} className="mono data-number bus-muted">—</td>)}</>;
  const existingPorts = node ? existingPortIndexes(node) : [];
  return <>
    {portCounterGroups.map(({ fields }) => {
      if (!node) return <td key={fields[0]} className="mono data-number bus-muted">—</td>;
      // Show the worst port, not a sum: one bad frame passes a slave twice (out and back), so a sum counts it twice.
      let worst = 0;
      let saturated = false;
      let increased = false;
      const details = existingPorts.map(index => {
        const current = counts.ports[index];
        worst = Math.max(worst, fields.reduce((sum, field) => sum + current[field], 0));
        for (const field of fields) {
          saturated ||= current[field] === BUS_COUNTER_MAX;
          increased ||= Boolean(delta?.ports[index]?.[field]);
        }
        return fields.length === 2
          ? `端口 ${index}：无效帧 ${counterText(current.invalid_frame)}、接收错误 ${counterText(current.rx_error)}`
          : `端口 ${index}：${counterText(current[fields[0]])}`;
      });
      return <BusCounterCell key={fields[0]} value={saturated ? `${worst}+` : worst} title={details.join(" · ")} increased={increased} saturated={saturated} />;
    })}
    <BusCounterCell value={counterText(counts.processing_unit)} title={`处理单元错误 ${counterText(counts.processing_unit)}`}
      increased={Boolean(delta?.processing_unit)} saturated={counts.processing_unit === BUS_COUNTER_MAX} />
    <BusCounterCell value={counterText(counts.pdi)} title={`PDI 错误 ${counterText(counts.pdi)} · 最近错误码 0x030E：${hex(counts.pdi_error_code)}`}
      increased={Boolean(delta?.pdi)} saturated={counts.pdi === BUS_COUNTER_MAX} />
  </>;
}

function PortCounterCells({ counts, delta }: { counts?: BusPortCounters; delta?: BusPortCounters }) {
  return <>{portCounterGroups.map(({ label, fields }) => {
    if (!counts) return <td key={label} className="mono data-number bus-muted">—</td>;
    const total = fields.reduce((sum, field) => sum + counts[field], 0);
    const saturated = fields.some(field => counts[field] === BUS_COUNTER_MAX);
    const title = fields.length === 2
      ? `无效帧 ${counterText(counts.invalid_frame)}、接收错误 ${counterText(counts.rx_error)}`
      : `${label} ${counterText(counts[fields[0]])}`;
    return <BusCounterCell key={label} value={saturated ? `${total}+` : total} title={title}
      increased={fields.some(field => Boolean(delta?.[field]))} saturated={saturated} />;
  })}</>;
}

// Same colour rule as the bus table: rising in the last 10 s is red, saturated is amber, 0 or unread is grey.
const chipTone = (value?: number, increase?: number) =>
  value === undefined || value === 0 ? "muted" : increase ? "err" : value === BUS_COUNTER_MAX ? "warn" : undefined;

function linkErrorSummary(errors: SuspiciousLinks[number]["errors"]) {
  return errors.map(({ port, receive, totalReceive, lostLink, receiveSaturated, lostLinkSaturated }) => {
    const receiveText = receiveSaturated ? "接收错误已满 255，请清零" : receive ? `接收错误 +${receive}（累计 ${totalReceive}）` : "";
    const lostLinkText = lostLinkSaturated ? "链路丢失已满 255，请清零" : lostLink ? `链路丢失 +${lostLink}` : "";
    const changes = [receiveText, lostLinkText].filter(Boolean).join(" · ");
    return errors.length > 1 ? `${portLabel(port)} ${changes}` : changes;
  }).join(" · ");
}

function BusLinkStatus({ warning, topologyError, topologyReady, counters, links, slaveCount }: {
  warning?: string; topologyError?: string; topologyReady: boolean; counters: ReturnType<typeof useBusCounters>;
  links: SuspiciousLinks; slaveCount: number;
}) {
  const { readings, increments, sampleCount, error } = counters;
  const status = (text: string, tone?: "ok" | "warn" | "err") => <span className="bus-link-status" data-tone={tone} title={text}>
    {tone === "ok" && <PortLed tone="ok" />}<span>{text}</span>
  </span>;
  if (warning) return status(`无法确定完整拓扑：${warning}`, "warn");
  if (topologyError !== undefined) return null;
  if (error !== undefined) return status(`读取错误计数失败：${error}`, "err");
  if (links.length) {
    const details = links.slice(0, 3).map(({ from, to, errors }) =>
      `${portLabel(from)}${to === undefined ? "" : ` ↔ ${portLabel(to)}`} 链路异常 · ${linkErrorSummary(errors)}`);
    return status(`${details.join("；")}${links.length > 3 ? ` 等 ${links.length} 处` : ""}`, "err");
  }
  if (sampleCount < 2 || !topologyReady) return status("正在检查链路…");
  if ([...(readings?.values() ?? [])].some(slave => "error" in slave)) return status("部分从站读取失败", "warn");
  if (increments.size < slaveCount) return status("正在检查链路…");
  return status("链路正常", "ok");
}

const nodeWidth = 156;
const nodeHeight = 56;
const columnWidth = nodeWidth + 40;
const rowHeight = nodeHeight + 28;

function stateTone(slave: SlaveInfo, shortState: string) {
  return ((slave.raw_state ?? slave.state) & 0x10) || slave.al_status ? "err" : shortState === "未知" ? "warn" : undefined;
}

function TopologyCycleStatus({ running }: { running: boolean }) {
  const periodUs = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.snapshot()?.period_us);
  return <span>{running ? periodUs ? `周期通信 · ${periodUs / 1000} ms` : "周期通信运行中" : "周期通信未运行"}</span>;
}

function TopologyGraph({ topology, slaves, connections, links, readings, adapterName, running, selectedPosition, onSelect, onOpenOverview }: {
  topology: BusTopology; slaves: SlaveInfo[]; connections: Connections; links: SuspiciousLinks;
  readings: ReturnType<typeof useBusCounters>["readings"]; adapterName: string; running: boolean;
  selectedPosition?: number; onSelect: (position: number) => void; onOpenOverview: (position: number) => void;
}) {
  const graph = useMemo(() => {
    const nodes = layoutTopology(topology.slaves);
    return {
      nodes, placements: new Map(nodes.map(node => [node.position, node])),
      width: Math.max(...nodes.map(node => node.column)) * columnWidth + nodeWidth,
      height: Math.max(...nodes.map(node => node.row)) * rowHeight + nodeHeight,
    };
  }, [topology]);
  const topologyByPosition = new Map(topology.slaves.map(slave => [slave.position, slave]));
  const slavesByPosition = new Map(slaves.map(slave => [slave.position, slave]));
  const suspiciousPorts = new Map(links.filter(link => link.to !== undefined).flatMap(({ errors }) =>
    errors.map(error => [`${error.port.position}:${error.port.port}`, errors] as const)));
  const matchedPorts = new Set(graph.nodes.flatMap(node => {
    const parentPort = topologyByPosition.get(node.position)?.parent_port;
    return node.parent && parentPort != null ? [`${node.parent}:${parentPort}`] : [];
  }));
  const toneAt = (position: number, port: number | null) => {
    if (port === null) return undefined;
    const info = topologyByPosition.get(position)?.ports[port];
    const reading = readings?.get(position);
    return info && portTone(info, port, reading && !("error" in reading) ? reading.dl_status : undefined);
  };

  return <div className="bus-topology-scroll">
    <div className="bus-topology-graph" style={{ width: graph.width, height: graph.height }}>
      <svg className="bus-topology-lines" width={graph.width} height={graph.height} aria-hidden="true">
        {graph.nodes.slice(1).map(node => {
          const x = node.column * columnWidth;
          const y = node.row * rowHeight + nodeHeight / 2;
          const station = topologyByPosition.get(node.position)!;
          const entryPort = station.entry_port;
          const parent = node.parent === null ? undefined : graph.placements.get(node.parent);
          if (!parent) return <g key={node.position}>
            <title>无法确定该从站接在哪个端口上</title>
            <text className="bus-topology-unknown" x={x - 28} y={y} textAnchor="end" dominantBaseline="middle">连接不确定</text>
            <path className="bus-topology-line" data-unknown="true" d={`M ${x - 24} ${y} H ${x}`} />
            {entryPort !== null && <text className="bus-topology-port" x={x - 3} y={y - 4} textAnchor="end">{entryPort}</text>}
          </g>;

          const branch = node.row !== parent.row;
          const parentPort = parent.position === 0 ? null : station.parent_port;
          const startX = parent.column * columnWidth + (branch ? nodeWidth * (parentPort === 3 ? 1 : 2) / 3 : nodeWidth);
          const startY = branch ? parent.row * rowHeight + nodeHeight : y;
          const errors = (entryPort === null ? undefined : suspiciousPorts.get(`${node.position}:${entryPort}`))
            ?? (parentPort === null ? undefined : suspiciousPorts.get(`${parent.position}:${parentPort}`));
          const tone = errors ? "err" : toneAt(node.position, entryPort) === "warn" || toneAt(parent.position, parentPort) === "warn" ? "warn" : undefined;
          const label = errors && (errors.some(error => error.receiveSaturated || error.lostLinkSaturated)
            ? "255+" : `+${errors.reduce((sum, error) => sum + error.receive + error.lostLink, 0)}`);
          const vertical = y - startY;
          const midpoint = (vertical + x - startX) / 2;
          const labelX = startX + Math.max(0, midpoint - vertical);
          const labelY = startY + Math.min(midpoint, vertical);
          const portLabelOffset = label && !branch ? 10 : 4;

          return <g key={node.position}>
            {errors ? <title>{`链路异常 · ${linkErrorSummary(errors)}`}</title> : tone === "warn" ? <title>有链路，未通信</title> : null}
            <path className="bus-topology-line" data-tone={tone} d={`M ${startX} ${startY} V ${y} H ${x}`} />
            {parentPort !== null && <text className="bus-topology-port" x={startX + 3} y={startY + (branch ? 13 : -portLabelOffset)}>{parentPort}</text>}
            {entryPort !== null && <text className="bus-topology-port" x={x - 3} y={y - portLabelOffset} textAnchor="end">{entryPort}</text>}
            {label && <foreignObject className="bus-topology-error" x={labelX - 32} y={labelY - 9} width={64} height={18}>
              <div><span className="mono">{label}</span></div>
            </foreignObject>}
          </g>;
        })}
        {graph.nodes.slice(1).flatMap(node => {
          const station = topologyByPosition.get(node.position)!;
          return station.ports.map((port, index) => {
            if (port.type === "none" || port.type === "unconfigured" || port.loop_closed || station.entry_port === index
              || matchedPorts.has(`${node.position}:${index}`)) return null;
            const branch = isBranchPort(index);
            const x = node.column * columnWidth + (branch ? nodeWidth * (index === 3 ? 1 : 2) / 3 : nodeWidth);
            const y = node.row * rowHeight + (branch ? nodeHeight : nodeHeight / 2);
            return <g key={`${node.position}:${index}`}>
              <path className="bus-topology-line" d={branch ? `M ${x} ${y} v 16 m -3 0 h 6` : `M ${x} ${y} h 16 m 0 -3 v 6`} />
              <text className="bus-topology-port" x={x + 3} y={y + (branch ? 13 : -4)}>{index}</text>
            </g>;
          });
        })}
      </svg>
      <div className="bus-topology-node bus-topology-master" style={{ width: nodeWidth, height: nodeHeight }} title={adapterName}>
        <span>主站</span>
        <TopologyCycleStatus running={running} />
      </div>
      {graph.nodes.slice(1).map(({ position, column, row }) => {
        const slave = slavesByPosition.get(position);
        if (!slave) return null;
        const name = slaveDisplayName(slave);
        const shortState = slaveListStateLabel(slave);
        const alCode = currentAlCode(slave);
        return <button key={position} type="button" className="bus-topology-node" aria-pressed={selectedPosition === position}
          data-error={Boolean((slave.raw_state ?? slave.state) & 0x10)}
          style={{ left: column * columnWidth, top: row * rowHeight, width: nodeWidth, height: nodeHeight }} title={name}
          onClick={() => onSelect(position)} onDoubleClick={() => onOpenOverview(position)}
          onKeyDown={event => {
            if (event.key === "Enter") { event.preventDefault(); onOpenOverview(position); }
          }}>
          <span className="bus-topology-name"><span className="mono">{position}</span> <span>{name}</span></span>
          <span className="mono bus-topology-state">
            <span className="slave-item-state" data-tone={stateTone(slave, shortState)}>{shortState}</span>
            {!!alCode && <span className="bus-topology-al"> · {hex(alCode)}</span>}
          </span>
        </button>;
      })}
    </div>
  </div>;
}

function MasterStatsCard({ enabled, busy, running, onClear }: {
  enabled: boolean; busy: boolean; running: boolean;
  onClear: () => Promise<FrameStats | undefined>;
}) {
  const { stats, rates, error, reset } = useFrameStats(enabled);
  const clear = async () => {
    const result = await onClear();
    if (result) reset(result);
  };
  // Abnormal counters stay grey at 0 and take a colour only when non-zero.
  const tone = (value: number | undefined, kind?: "warn" | "err") =>
    value === undefined || (kind && value === 0) ? "muted" : value > 0 ? kind : undefined;
  const lateTitle = (late?: number) => late ? `其中 ${late} 帧在超时后才返回` : undefined;
  const frameRows: { label: string; cyclic?: number; acyclic?: number; kind?: "warn" | "err"; titles?: (string | undefined)[] }[] = [
    { label: "已发送", cyclic: stats?.cyclic_sent, acyclic: stats?.acyclic_sent },
    { label: "每秒", cyclic: rates?.cyclic, acyclic: rates?.acyclic },
    // Late replies are frames already counted as lost that came back after the timeout; shown on hover only.
    { label: "丢失", cyclic: stats?.cyclic_lost, acyclic: stats?.acyclic_lost, kind: "err", titles: [lateTitle(stats?.cyclic_late), lateTitle(stats?.acyclic_late)] },
  ];
  const cycle = useSyncExternalStore(cycleStore.subscribe, () => running ? cycleStore.snapshot() : undefined);
  const cycleRows: { label: string; value?: number | string; kind?: "err"; title?: string }[] = [
    { label: "周期计数", value: cycle?.cycle_count },
    { label: "WKC", value: cycle && `${cycle.actual_wkc} / ${cycle.expected_wkc}` },
    { label: "WKC 错误", value: cycle?.wkc_error_count, kind: "err" },
    // Missed ticks appear only when there are some, same as the status bar.
    ...(cycle?.missed_ticks ? [{ label: "漏发", value: cycle.missed_ticks, kind: "err" as const }] : []),
    { label: "抖动", value: cycle?.max_jitter_us != null ? `${cycle.max_jitter_us} µs` : undefined, title: "最近 5 秒内发送间隔与周期的最大偏差" },
  ];
  return <Card className="bus-card bus-master-card">
    <div className="panel-head"><Typography className="panel-head-title">主站</Typography>
      <Button size="small" variant="outlined" disabled={!enabled || busy} onClick={clear}>清零统计</Button>
    </div>
    <div className="bus-master-grid">
      <table className="data-table bus-master-table" aria-label="主站帧统计">
        {/* Like TwinCAT: a narrow middle column holds the "/" between the transmit and receive error counts. */}
        <colgroup><col style={{ width: 120 }} /><col style={{ width: 80 }} /><col style={{ width: 24 }} /><col style={{ width: 80 }} /></colgroup>
        <thead><tr><th>帧统计</th><th className="data-number">周期帧</th><th /><th className="data-number">非周期帧</th></tr></thead>
        <tbody>
          {frameRows.map(row => <tr className="data-row" key={row.label}>
            <td>{row.label}</td>
            <td className="mono data-number" data-tone={tone(row.cyclic, row.kind)} title={row.titles?.[0]}>{row.cyclic ?? "—"}</td>
            <td />
            <td className="mono data-number" data-tone={tone(row.acyclic, row.kind)} title={row.titles?.[1]}>{row.acyclic ?? "—"}</td>
          </tr>)}
          <tr className="data-row" title={stats ? `网卡发送帧失败 ${stats.tx_errors} 次 · 网卡接收帧失败 ${stats.rx_errors} 次` : error}>
            <td>发送 / 接收错误</td>
            {!stats && error ? <td colSpan={3} className="data-number" data-tone="err">读取失败</td> : <>
              <td className="mono data-number" data-tone={tone(stats?.tx_errors, "err")}>{stats?.tx_errors ?? "—"}</td>
              <td className="bus-master-slash" data-tone="muted">/</td>
              <td className="mono data-number" data-tone={tone(stats?.rx_errors, "err")}>{stats?.rx_errors ?? "—"}</td>
            </>}
          </tr>
        </tbody>
      </table>
      <table className="data-table bus-master-table" aria-label="周期通信">
        <colgroup><col style={{ width: 120 }} /><col style={{ width: 120 }} /></colgroup>
        <thead><tr><th>周期通信</th><th className="data-number bus-cycle-state">
          {running ? <span className="bus-cycle-status"><PortLed tone="ok" />
            <span>运行中{cycle?.period_us ? <> · <span className="mono">{cycle.period_us / 1000} ms</span></> : null}</span>
          </span> : <span data-tone="muted">未运行</span>}
        </th></tr></thead>
        <tbody>{cycleRows.map(({ label, value, kind, title }) => <tr className="data-row" key={label} title={title}>
          <td>{label}</td>
          <td className="mono data-number" data-tone={typeof value === "string" ? undefined : tone(value, kind)}>{value ?? "—"}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </Card>;
}

export function BusPage({ slaves, topology, topologyError, connections, levels, enabled, adapterName, running, selectedPosition, alLanguage,
  onSelect, onOpenOverview, onClear, onClearFrameStats, onRefresh, actionsHost, busy }: {
  slaves: SlaveInfo[]; topology?: BusTopology; topologyError?: string; connections: Connections; levels: ReadonlyMap<number, number>;
  enabled: boolean; adapterName: string; running: boolean; selectedPosition?: number; alLanguage: AlStatusLanguage;
  onSelect: (position: number) => void; onOpenOverview: (position: number) => void; onClear: ClearCounters;
  onClearFrameStats: () => Promise<FrameStats | undefined>;
  onRefresh: () => void; actionsHost: HTMLElement | null; busy: boolean;
}) {
  const counters = useBusCounters("all", enabled);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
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
    {actionsHost && createPortal(<Button size="small" variant="outlined" disabled={actionsDisabled} onClick={onRefresh}>刷新拓扑</Button>, actionsHost)}
    {!slaves.length ? <EmptyState text="连接网卡并扫描后显示总线拓扑" /> : <>
      <Card className="bus-card bus-topology-card">
        <div className="panel-head"><Typography className="panel-head-title">拓扑</Typography>
          <BusLinkStatus warning={topology?.warning} topologyError={topologyError} topologyReady={Boolean(topology)} counters={counters} links={links} slaveCount={slaves.length} />
        </div>
        {topologyError !== undefined || !topology
          ? <div className="bus-topology-empty">{topologyError !== undefined ? `读取拓扑失败：${topologyError}` : "正在读取拓扑…"}</div>
          : <TopologyGraph topology={topology} slaves={slaves} connections={connections} links={links} readings={readings}
            adapterName={adapterName} running={running} selectedPosition={selectedPosition}
            onSelect={onSelect} onOpenOverview={onOpenOverview} />}
      </Card>
      <MasterStatsCard enabled={enabled} busy={busy} running={running} onClear={onClearFrameStats} />
      <Card className="bus-card">
        <div className="panel-head"><Typography className="panel-head-title">从站</Typography>
          <div className="bus-slave-actions">
            {anySaturated && <span className="bus-saturated-hint">部分计数已满，请清零</span>}
            <Button size="small" variant="outlined" disabled={actionsDisabled} onClick={clear}>清零错误计数</Button>
          </div>
        </div>
        <table className="data-table bus-table" aria-label="从站在线状态">
          {/* Columns size to their content; the last column takes the spare width, so nothing is clipped at narrow windows. */}
          <colgroup><col style={{ width: 24 }} />{Array.from({ length: 10 }, (_, index) => <col key={index} />)}<col style={{ width: "100%" }} /></colgroup>
          <thead><tr>
            {/* The header arrow expands or collapses every slave, like a tree table. */}
            <th>{expandablePositions.length > 0 && <button className="coe-chevron bus-chevron" type="button" title={allExpanded ? "收起全部" : "展开全部"}
              aria-label={allExpanded ? "收起全部端口" : "展开全部端口"} aria-expanded={allExpanded}
              onClick={() => setExpanded(allExpanded ? new Set() : new Set(expandablePositions))}><ChevronRightRounded /></button>}</th>
            <th className="data-number">位置</th><th className="data-number">站地址</th><th>名称</th><th>状态</th><th>端口 0–3</th>
            {[...portCounterGroups.map(group => group.label), "处理单元错误", "PDI 错误"].map(label => <th key={label} className="data-number">{label}</th>)}<th />
          </tr></thead>
          <tbody>
            {slaves.map(slave => {
              const node = topologyByPosition.get(slave.position);
              const reading = counters.readings?.get(slave.position);
              const counts = reading && !("error" in reading) ? reading : undefined;
              const error = counters.error ?? (reading && "error" in reading ? reading.error : undefined);
              const delta = counters.increments.get(slave.position);
              const name = slaveDisplayName(slave);
              const shortState = slaveListStateLabel(slave);
              const alCode = currentAlCode(slave);
              const alName = alCode ? alStatusInfo(alCode, alLanguage).name : undefined;
              const nameIndent = Math.min(levels.get(slave.position) ?? 0, 3) * 16;
              const isExpanded = expanded.has(slave.position);
              return <Fragment key={slave.position}>
                <tr className="data-row bus-slave-row" data-selected={selectedPosition === slave.position} data-open={Boolean(node && isExpanded)}
                tabIndex={0} onClick={() => onSelect(slave.position)} onDoubleClick={() => onOpenOverview(slave.position)}
                onKeyDown={event => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter") onOpenOverview(slave.position);
                  if (event.key === " ") { event.preventDefault(); onSelect(slave.position); }
                }}>
                <td>{node && <button className="coe-chevron bus-chevron" type="button" aria-label={`${isExpanded ? "收起" : "展开"}从站 ${slave.position} 端口`}
                  aria-expanded={isExpanded} onDoubleClick={event => event.stopPropagation()}
                  onClick={event => { event.stopPropagation(); toggleExpanded(slave.position); }}><ChevronRightRounded /></button>}</td>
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
                    <span className={shortState === "未知" ? "slave-item-state" : "mono slave-item-state"} data-tone={stateTone(slave, shortState)}>{shortState}</span>
                    {/* Code only, as in the topology card; the cell title carries the error name. */}
                    {!!alCode && <span className="bus-al"> · <span className="mono">{hex(alCode)}</span></span>}
                  </span>
                </td>
                <td>{ports.map(index => {
                  const port = node?.ports[index];
                  if (!port || port.type === "none" || port.type === "unconfigured") return <span key={index} className="bus-port-slot bus-muted" title={`端口 ${index}：不存在`}>–</span>;
                  const tone = portTone(port, index, counts?.dl_status);
                  const peer = connectedPort(connections, slave.position, index);
                  const label = tone === "ok" ? "通信中" : tone === "warn" ? "有链路，未通信" : "无链路";
                  return <span key={index} className="bus-port-slot" title={`端口 ${index}：${label}${peer === undefined ? "" : ` · 连接到${portLabel(peer)}`}`}>
                    <PortLed tone={tone} />
                  </span>;
                })}</td>
                <BusCounterCells node={node} counts={counts} delta={delta} error={error} /><td />
                </tr>
                {node && isExpanded && existingPortIndexes(node).map((index, row, shown) => {
                  const tone = portTone(node.ports[index], index, counts?.dl_status);
                  const peer = connectedPort(connections, slave.position, index);
                  const label = `端口 ${index} ${peer === undefined ? "未连接" : `→ ${portLabel(peer)}`}`;
                  // Only the last port row draws a line, so a slave and its ports read as one group.
                  return <tr className="data-row bus-port-row" key={index} data-open={row < shown.length - 1}>
                    <td /><td /><td />
                    <td><span className="bus-port-name" style={{ paddingLeft: nameIndent + 16 }} title={label}>{label}</span></td>
                    <td title={tone === "ok" ? "通信中" : tone === "warn" ? "有链路，未通信" : "无链路"}>
                      {tone === "ok" ? "通信中" : tone === "warn" ? "有链路，未通信" : "无链路"}</td>
                    <td>{ports.map(slot => <span key={slot} className="bus-port-slot">{slot === index && <PortLed tone={tone} />}</span>)}</td>
                    <PortCounterCells counts={error === undefined ? counts?.ports[index] : undefined} delta={delta?.ports[index]} />
                    <td /><td /><td />
                  </tr>;
                })}
              </Fragment>;
            })}
          </tbody>
        </table>
      </Card>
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
      <colgroup>{[56, 80, 112, 144, 96, 96, 96, 96].map((width, index) => <col key={index} style={{ width }} />)}<col /></colgroup>
      <thead><tr><th>端口</th><th>类型</th><th>链路</th><th>连接到</th>
        {["无效帧", "接收错误", "转发错误", "链路丢失"].map(label => <th className="data-number" key={label}>{label}</th>)}<th />
      </tr></thead>
      <tbody>{emptyText !== undefined ? <tr><td className="pdo-empty" colSpan={9}>{emptyText}</td></tr>
        : node?.ports.map((port, index) => {
          if (port.type === "none") return null;
          const tone = portTone(port, index, counts?.dl_status);
          return <tr key={index} className="data-row">
            <td className="mono">{index}</td><td>{portTypes[port.type]}</td>
            <td><span className="bus-port"><PortLed tone={tone} />{tone === "ok" ? "通信中" : tone === "warn" ? "有链路，未通信" : "无链路"}</span></td>
            <td>{portLabel(connectedPort(connections, position, index))}</td>
            {counterFields.map(field => {
              const value = counts?.ports[index]?.[field];
              return <td key={field} className="mono data-number" data-tone={value === 0 ? "muted" : undefined}
                data-increased={Boolean(delta?.ports[index]?.[field])} data-saturated={value === BUS_COUNTER_MAX}>{counterText(value)}</td>;
            })}<td />
          </tr>;
        })}
      </tbody>
    </table>
  </Card>;
}

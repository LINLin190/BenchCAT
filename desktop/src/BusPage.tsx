import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Card, Checkbox, Typography } from "@mui/material";
import { alStatusInfo, type AlStatusLanguage } from "./alStatus";
import { layoutTopology } from "./layoutTopology";
import { EmptyState, slaveDisplayName } from "./pageShared";
import { currentAlCode, slaveListStateLabel, slaveStateLabel } from "./slaveState";
import { BUS_COUNTER_MAX, connectedPort, findSuspiciousLinks, isBranchPort, useBusCounters, type busPortConnections } from "./useBusCounters";
import { hex, stateLabel, type BusPort, type BusPortCounters, type BusTopology, type BusTopologySlave, type CycleSnapshot, type SlaveInfo } from "./types";

type Connections = ReturnType<typeof busPortConnections>;
type ClearCounters = (positions?: number[]) => Promise<{ cleared: number[] } | undefined>;
type SuspiciousLinks = ReturnType<typeof findSuspiciousLinks>;
const ports = [0, 1, 2, 3];
const portTypes = { mii: "MII", ebus: "EBUS", reserved: "保留", unconfigured: "未配置" };
const counterFields = ["invalid_frame", "rx_error", "forwarded", "lost_link"] as const;
const entryHint = "线缆应接入端口 0；接在其他端口时从站顺序和 DC 计算会出错";
const counterText = (value?: number) => value === BUS_COUNTER_MAX ? `${BUS_COUNTER_MAX}+` : value ?? "—";

function portLabel(end: ReturnType<typeof connectedPort>, separator = " ") {
  if (end === "master") return "主站";
  return end ? `从站 ${end.position}${separator}端口 ${end.port}` : "—";
}

function portTone(port: BusPort, index: number, dlStatus?: number) {
  const link = dlStatus === undefined ? port.link : Boolean(dlStatus & (1 << (4 + index)));
  const loopClosed = dlStatus === undefined ? port.loop_closed : Boolean(dlStatus & (1 << (8 + 2 * index)));
  const communication = dlStatus === undefined ? port.communication : Boolean(dlStatus & (1 << (9 + 2 * index)));
  return link ? !loopClosed && communication ? "ok" : "warn" : undefined;
}

function PortLed({ tone }: { tone?: "ok" | "warn" }) {
  return <span className="led bus-led" data-tone={tone} aria-hidden="true" />;
}

function BusPortCell({ port, index, dlStatus, counts, delta, peer, error }: {
  port?: BusPort; index: number; dlStatus?: number; counts?: BusPortCounters; delta?: BusPortCounters;
  peer?: ReturnType<typeof connectedPort>; error?: string;
}) {
  if (error !== undefined) return <td className="bus-error" title={error}>读取失败</td>;
  if (!port || port.type === "none" || port.type === "unconfigured") return <td className="bus-muted">—</td>;
  const receive = counts ? counts.invalid_frame + counts.rx_error : 0;
  const increased = delta && delta.invalid_frame + delta.rx_error > 0;
  const receiveSaturated = counts?.invalid_frame === BUS_COUNTER_MAX || counts?.rx_error === BUS_COUNTER_MAX;
  const countDetails = counts
    ? `无效帧 ${counterText(counts.invalid_frame)} · 接收错误 ${counterText(counts.rx_error)} · 转发错误 ${counterText(counts.forwarded)} · 丢链 ${counterText(counts.lost_link)} · `
    : "";
  return <td title={`${countDetails}连接：${portLabel(peer)}`}>
    <span className="bus-port mono">
      <PortLed tone={portTone(port, index, dlStatus)} />
      {counts && (receive > 0 || counts.lost_link > 0) && <span>
        {receive > 0 && <span data-increased={increased} data-saturated={receiveSaturated}>{receiveSaturated ? counterText(BUS_COUNTER_MAX) : receive}</span>}
        {counts.lost_link > 0 && <span className="bus-lost-link" data-saturated={counts.lost_link === BUS_COUNTER_MAX}>{receive > 0 ? " " : ""}↯{counterText(counts.lost_link)}</span>}
      </span>}
    </span>
  </td>;
}

function BusNotice({ warning, topologyError, topologyReady, counters, links, slaveCount }: {
  warning?: string; topologyError?: string; topologyReady: boolean; counters: ReturnType<typeof useBusCounters>;
  links: SuspiciousLinks; slaveCount: number;
}) {
  const { readings, increments, sampleCount, error } = counters;
  const notice = (text: string, warn = false, ok = false) => <div className="process-notice bus-notice" data-warn={warn}>
    {ok && <PortLed tone="ok" />}<span>{text}</span>
  </div>;
  if (warning) return notice(`拓扑推算不完整：${warning}`, true);
  if (topologyError) return notice(`拓扑读取失败：${topologyError}`, true);
  if (error) return notice(`错误计数读取失败：${error}`, true);
  if (links.length) {
    const details = links.slice(0, 3).map(({ from, to, errors }) => {
      const summary = errors.map(({ port, receive, totalReceive, lostLink, receiveSaturated, lostLinkSaturated }) => {
        const receiveText = receiveSaturated ? "接收错误计数已满（255），清零后才能继续统计" : receive ? `接收错误 +${receive}（累计 ${totalReceive}）` : "";
        const lostLinkText = lostLinkSaturated ? "丢链计数已满（255）" : lostLink ? `丢链 +${lostLink}` : "";
        const changes = [receiveText, lostLinkText].filter(Boolean).join(" · ");
        return errors.length > 1 ? `${portLabel(port)} ${changes}` : changes;
      }).join(" · ");
      return `${portLabel(from)} ↔ ${portLabel(to)} · ${summary}`;
    });
    if (links.length > 3) details.push(`等 ${links.length} 处`);
    return notice(`疑似故障链路：${details.join("；")}`, true);
  }
  if (sampleCount < 2 || !topologyReady) return notice("正在统计错误计数…");
  if ([...(readings?.values() ?? [])].some(slave => "error" in slave)) return notice("从站错误计数读取失败，请查看表格中的原因", true);
  if (increments.size < slaveCount) return notice("正在统计错误计数…");
  return notice("链路正常：最近 10 秒没有新增错误", false, true);
}

const nodeWidth = 156;
const nodeHeight = 56;
const columnWidth = nodeWidth + 40;
const rowHeight = nodeHeight + 28;

function stateTone(slave: SlaveInfo, shortState: string) {
  return ((slave.raw_state ?? slave.state) & 0x10) || slave.al_status ? "err" : shortState === "未知" ? "warn" : undefined;
}

function TopologyGraph({ topology, slaves, connections, links, readings, adapterName, running, periodUs, selectedPosition, onSelect, onOpenOverview }: {
  topology: BusTopology; slaves: SlaveInfo[]; connections: Connections; links: SuspiciousLinks;
  readings: ReturnType<typeof useBusCounters>["readings"]; adapterName: string; running: boolean; periodUs?: number;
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
            <path className="bus-topology-line" data-tone={tone} d={`M ${startX} ${startY} V ${y} H ${x}`} />
            {parentPort !== null && <text className="bus-topology-port" x={startX + 3} y={startY + (branch ? 11 : -portLabelOffset)}>{parentPort}</text>}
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
              <text className="bus-topology-port" x={x + 3} y={y + (branch ? 11 : -4)}>{index}</text>
            </g>;
          });
        })}
      </svg>
      <div className="bus-topology-node bus-topology-master" style={{ width: nodeWidth, height: nodeHeight }} title={adapterName}>
        <span>主站</span>
        <span>{running ? periodUs ? `周期 ${periodUs / 1000} ms · 运行中` : "运行中" : "周期通信未运行"}</span>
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

export function BusPage({ slaves, topology, topologyError, connections, levels, enabled, adapterName, running, snapshot, selectedPosition, alLanguage,
  onSelect, onOpenOverview, onClear, onRefresh, onRequestState, actionsHost, busy }: {
  slaves: SlaveInfo[]; topology?: BusTopology; topologyError?: string; connections: Connections; levels: ReadonlyMap<number, number>;
  enabled: boolean; adapterName: string; running: boolean; snapshot?: CycleSnapshot; selectedPosition?: number; alLanguage: AlStatusLanguage;
  onSelect: (position: number) => void; onOpenOverview: (position: number) => void; onClear: ClearCounters;
  onRefresh: () => void; onRequestState: (targets: SlaveInfo[], state: number) => Promise<unknown>; actionsHost: HTMLElement | null; busy: boolean;
}) {
  const counters = useBusCounters("all", enabled);
  const topologyByPosition = useMemo(() => new Map(topology?.slaves.map(slave => [slave.position, slave])), [topology]);
  const { readings, increments } = counters;
  const links = useMemo(() => findSuspiciousLinks(topologyByPosition, connections, readings?.values() ?? [], increments), [topologyByPosition, connections, readings, increments]);
  const [checked, setChecked] = useState<Set<number>>(() => new Set());
  const targets = slaves.filter(slave => checked.has(slave.position));
  const actionsDisabled = !enabled || busy;
  const toggle = (position: number) => setChecked(previous => {
    const next = new Set(previous);
    if (next.has(position)) next.delete(position);
    else next.add(position);
    return next;
  });
  const clear = async () => {
    const positions = targets.length ? targets.map(slave => slave.position) : undefined;
    const result = await onClear(positions);
    if (result?.cleared.length) counters.reset(positions && result.cleared);
  };

  return <>
    {actionsHost && createPortal(<Button size="small" variant="outlined" disabled={actionsDisabled} onClick={onRefresh}>刷新拓扑</Button>, actionsHost)}
    {!slaves.length ? <EmptyState text="连接网卡并扫描后显示总线拓扑" /> : <>
      <BusNotice warning={topology?.warning} topologyError={topologyError} topologyReady={Boolean(topology)} counters={counters} links={links} slaveCount={slaves.length} />
      <Card className="bus-card bus-topology-card">
        <div className="panel-head"><Typography className="panel-head-title">拓扑</Typography>
          <div className="bus-topology-legend">
            <span><i aria-hidden="true" />正常</span>
            <span data-tone="warn"><i aria-hidden="true" />有链路未通信</span>
            <span data-tone="err"><i aria-hidden="true" />疑似故障</span>
            <span data-unknown="true"><i aria-hidden="true" />未知连接</span>
          </div>
        </div>
        {topologyError !== undefined || !topology
          ? <div className="bus-topology-empty">{topologyError ?? "正在读取拓扑…"}</div>
          : <TopologyGraph topology={topology} slaves={slaves} connections={connections} links={links} readings={readings}
            adapterName={adapterName} running={running} periodUs={snapshot?.period_us} selectedPosition={selectedPosition}
            onSelect={onSelect} onOpenOverview={onOpenOverview} />}
      </Card>
      <Card className="bus-card">
        <div className="panel-head"><Typography className="panel-head-title">从站</Typography>
          <div className="bus-slave-actions">
            <span>{targets.length ? `已选 ${targets.length} 个从站` : "勾选从站后可批量切换状态"}</span>
            {targets.length > 0 && <>
              <Button size="small" variant="text" disabled={busy} onClick={() => setChecked(new Set())}>取消选择</Button>
              <div className="state-selector bus-state-selector" role="group" aria-label="所选从站状态请求">
                {[1, 2, 4, 8].map(state => <Button key={state} size="small" disabled={actionsDisabled}
                  onClick={() => void onRequestState(targets, state)}>{stateLabel(state)}</Button>)}
              </div>
            </>}
            <Button size="small" variant="outlined" disabled={actionsDisabled} onClick={clear}>清零错误计数</Button>
          </div>
        </div>
        <table className="data-table bus-table" aria-label="从站在线状态">
          <colgroup><col style={{ width: 44 }} /><col style={{ width: 48 }} /><col style={{ width: 200 }} />
            <col style={{ width: 80 }} /><col style={{ width: 220 }} /><col style={{ width: 72 }} />
            {ports.map(port => <col key={port} style={{ width: 104 }} />)}<col className="bus-filler-column" />
          </colgroup>
          <thead><tr>
            <th className="bus-check-cell"><Checkbox size="small" checked={targets.length === slaves.length} indeterminate={targets.length > 0 && targets.length < slaves.length}
              disabled={busy} slotProps={{ input: { "aria-label": "勾选全部从站", "aria-checked": targets.length > 0 && targets.length < slaves.length ? "mixed" : targets.length === slaves.length } }}
              onChange={(_, selected) => setChecked(new Set(selected ? slaves.map(slave => slave.position) : []))} /></th>
            <th>位置</th><th>名称</th><th>状态</th><th>AL 状态码</th><th>地址</th>{ports.map(port => <th key={port}>端口 {port}</th>)}<th />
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
              return <tr key={slave.position} className="data-row bus-slave-row" data-selected={selectedPosition === slave.position}
                tabIndex={0} onClick={() => onSelect(slave.position)} onDoubleClick={() => onOpenOverview(slave.position)}
                onKeyDown={event => {
                  if (event.key === "Enter") onOpenOverview(slave.position);
                  if (event.key === " ") { event.preventDefault(); onSelect(slave.position); }
                }}>
                <td className="bus-check-cell" onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
                  onKeyDown={event => event.stopPropagation()}>
                  <Checkbox size="small" checked={checked.has(slave.position)} disabled={busy} onChange={() => toggle(slave.position)}
                    slotProps={{ input: { "aria-label": `勾选从站 ${slave.position}` } }} />
                </td>
                <td className="mono">{slave.position}</td>
                <td className="bus-name" style={{ paddingLeft: 12 + 16 * (levels.get(slave.position) ?? 0) }}>
                  <span className="bus-name-content">
                    {node && isBranchPort(node.parent_port) && <span className="mono bus-branch">端口{node.parent_port} → </span>}
                    <span className="bus-name-text" title={name}>{name}</span>
                    {node && node.entry_port !== 0 && <span className="bus-entry" title={node.entry_port === null ? "该从站没有处于通信状态的端口，无法判断入口" : entryHint}>
                      {node.entry_port === null ? "入口未知" : `入口：端口 ${node.entry_port}`}
                    </span>}
                  </span>
                </td>
                <td><span className={shortState === "未知" ? "slave-item-state" : "mono slave-item-state"} data-tone={stateTone(slave, shortState)} title={slaveStateLabel(slave)}>{shortState}</span></td>
                {alCode ? <td className="bus-error" title={`${hex(alCode)} ${alName}`}><span className="mono">{hex(alCode)}</span> {alName}</td>
                  : <td className="bus-muted">—</td>}
                <td className="mono">{slave.configured_address == null ? "—" : hex(slave.configured_address)}</td>
                {ports.map(port => <BusPortCell key={port} port={node?.ports[port]} index={port} counts={counts?.ports[port]} delta={delta?.[port]}
                  dlStatus={counts?.dl_status} peer={connectedPort(connections, slave.position, port)} error={error} />)}<td />
              </tr>;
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
    <div className="panel-head"><Typography className="panel-head-title">端口与链路</Typography>
      <Button size="small" variant="text" disabled={!enabled || busy} onClick={clear}>清零</Button>
    </div>
    <table className="data-table slave-ports-table">
      <colgroup>{[56, 80, 112, 144, 96, 96, 96, 96].map((width, index) => <col key={index} style={{ width }} />)}<col /></colgroup>
      <thead><tr><th>端口</th><th>类型</th><th>链路</th><th>连接到</th>
        {["无效帧", "接收错误", "转发错误", "丢链"].map(label => <th className="data-number" key={label}>{label}</th>)}<th />
      </tr></thead>
      <tbody>{emptyText !== undefined ? <tr><td className="pdo-empty" colSpan={9}>{emptyText}</td></tr>
        : node?.ports.map((port, index) => {
          if (port.type === "none") return null;
          const tone = portTone(port, index, counts?.dl_status);
          return <tr key={index} className="data-row">
            <td className="mono">{index}</td><td>{portTypes[port.type]}</td>
            <td><span className="bus-port"><PortLed tone={tone} />{tone === "ok" ? "通信中" : tone === "warn" ? "有链路，未通信" : "无链路"}</span></td>
            <td>{portLabel(connectedPort(connections, position, index), " · ")}</td>
            {counterFields.map(field => {
              const value = counts?.ports[index]?.[field];
              return <td key={field} className="mono data-number" data-increased={Boolean(delta?.[index]?.[field])} data-saturated={value === BUS_COUNTER_MAX}>{counterText(value)}</td>;
            })}<td />
          </tr>;
        })}
      </tbody>
    </table>
    <div className="bus-card-foot">
      <div>处理单元错误 <b className="mono" data-saturated={processingUnit === BUS_COUNTER_MAX}>{counterText(processingUnit)}</b> · PDI 错误 <b className="mono" data-saturated={pdi === BUS_COUNTER_MAX}>{counterText(pdi)}</b></div>
    </div>
  </Card>;
}

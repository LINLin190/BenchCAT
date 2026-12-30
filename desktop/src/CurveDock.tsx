import { useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { Button, Card, IconButton, ListSubheader, Menu, MenuItem, Tab, Tabs, Tooltip } from "@mui/material";
import { bridgeRequest, pickDirectory } from "./api";
import { cia402Description } from "./cia402";
import { address, clockTime, curveStore as store, eligible, readPoint, traceFor } from "./curveStore";
import { drawPlot, plot } from "./curvePlot";
import { CheckIcon, CloseIcon } from "./lineIcons";
import type { PdoMapping } from "./types";

interface Props {
  mapping?: PdoMapping;
  position: number;
  cia: boolean;
  running: boolean;
  onExported: (title: string, path: string) => void;
  run: <T>(operation: () => Promise<T>, success?: string) => Promise<T | undefined>;
}

function CurveMenu({ mapping, position, cia }: Pick<Props, "mapping" | "position" | "cia">) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const full = store.traces.length === 4;
  const groups = (["tx", "rx"] as const).map(direction => ({
    label: direction === "tx" ? "输入" : "输出",
    entries: mapping?.[direction].filter(eligible).map(entry => traceFor(position, entry, cia)) ?? [],
  })).filter(group => group.entries.length);
  return <>
    <Tooltip title={full ? "最多 4 个变量" : !groups.length ? "没有可添加的变量" : ""}>
      <span><Button variant="outlined" size="small" disabled={full || !groups.length} aria-haspopup="menu"
        onClick={event => setAnchor(event.currentTarget)}>添加变量</Button></span>
    </Tooltip>
    <Menu open={!!anchor} anchorEl={anchor} onClose={() => setAnchor(null)}
      anchorOrigin={{ horizontal: "right", vertical: "top" }} transformOrigin={{ horizontal: "right", vertical: "bottom" }}
      slotProps={{ paper: { className: "curve-menu" } }}>
      {groups.flatMap(({ label, entries }) => [
        <ListSubheader key={label} disableSticky>{store.traces.some(t => t.position !== position) ? `从站 ${position} · ${label}` : label}</ListSubheader>,
        ...entries.map(t => {
          const checked = store.traces.some(item => item.key === t.key);
          return <MenuItem key={t.key + t.bit_offset} role="menuitemcheckbox" aria-checked={checked} disabled={full && !checked}
            onClick={() => {
              if (checked) store.remove(t);
              else store.show(t);
              if (store.traces.length === 4) setAnchor(null);
            }}>
            <span>{checked && <CheckIcon />}</span><span title={t.name}>{t.name || "—"}</span><span className="mono">{address(t)}</span>
          </MenuItem>;
        }),
      ])}
    </Menu>
  </>;
}

function Cursor({ start, span, names }: { start: number; span: number; names: string[] }) {
  const [at, setAt] = useState<number>();
  const requested = start + (at ?? 0) * span;
  const point = at === undefined ? undefined : store.nearest(requested);
  const time = point ? point.block.times[point.index] : requested;
  return <div className="curve-cursor" onMouseLeave={() => setAt(undefined)} onMouseMove={event => {
    const rect = event.currentTarget.getBoundingClientRect();
    setAt((event.clientX - rect.left) / rect.width);
  }}>
    {at !== undefined && store.last !== undefined && <div className="curve-hair" style={{ left: `${at * 100}%` }}>
      <div className="curve-tip" data-left={at > .55}>
        <div className="mono">{clockTime(time)}</div>
        {store.traces.map((t, i) => <div key={t.key}><span>{names[i]}</span>
          <b className="mono">{point ? readPoint(point.block, point.index, t)?.text ?? "—" : "—"}</b></div>)}
      </div>
    </div>}
  </div>;
}

function Lanes({ running, version }: { running: boolean; version: number }) {
  const area = useRef<HTMLDivElement>(null);
  const traces = store.traces;
  const multi = traces.some(t => t.position !== traces[0].position);
  const names = traces.map(t => (multi ? `从站 ${t.position} · ` : "") + (t.name || address(t)));
  const end = store.fault ? store.faultTime : store.last;
  const span = store.seconds * 1e6;
  const start = (end ?? 0) - span * (store.fault ? .76 : 1);
  const blocks = store.blocks;
  const wide = traces.some(t => t.bit_length > 32 || /REAL/i.test(t.data_type ?? ""));
  const right = wide ? 176 : 76;
  useLayoutEffect(() => {
    const root = area.current!;
    const canvases = root.querySelectorAll("canvas");
    const ranges = root.querySelectorAll<HTMLElement>(".curve-range");
    const color = getComputedStyle(root).getPropertyValue("--bc-action");
    let width = 0, height = 0;
    const paint = () => {
      width = canvases[0].clientWidth;
      height = canvases[0].clientHeight;
      if (!width) return;
      let digits = 0;
      traces.forEach((trace, i) => {
        const series = plot(blocks, trace, start, span, width);
        drawPlot(canvases[i], series, trace, color, width, height);
        digits = Math.max(digits, series.low?.length ?? 0, series.high?.length ?? 0);
        ranges[i].firstElementChild!.textContent = series.high ?? "—";
        ranges[i].lastElementChild!.textContent = series.min === series.max ? "" : series.low ?? "";
      });
      root.style.setProperty("--curve-right", Math.max(right, digits * 7 + 22) + "px");
    };
    paint();
    const observer = new ResizeObserver(() => {
      if (width !== canvases[0].clientWidth || height !== canvases[0].clientHeight) paint();
    });
    observer.observe(canvases[0]);
    return () => observer.disconnect();
  }, [traces, start, span, version]);
  return <div ref={area} className="curve-area" style={{ "--curve-right": right + "px", "--curve-left": multi ? "262px" : "214px" } as CSSProperties}>
    <div className="curve-rows">
      {traces.map((t, i) => {
        const current = store.current(t);
        return <div className="curve-row" key={t.key}>
          <div className="curve-label">
            <div title={names[i]}>{names[i]}</div>
            <div><b className="mono" title={current?.text}>{current?.text ?? "—"}</b>
              {current && <span>{cia402Description(t.cia, current.raw)}</span>}</div>
            <IconButton size="small" aria-label={`移出曲线 · ${names[i]}`} onClick={() => store.remove(t)}><CloseIcon /></IconButton>
          </div>
          <canvas aria-label={names[i]} />
          <div className="curve-range mono"><span /><span /></div>
        </div>;
      })}
      {store.fault && <div className="curve-fault" />}
      <Cursor start={start} span={span} names={names} />
    </div>
    <div className="curve-axis mono">{Array.from({ length: 6 }, (_, i) => {
      const time = clockTime(start + i * span / 5);
      const label = running ? (i === 5 ? "现在" : `-${(5 - i) * store.seconds / 5} s`)
        : end === undefined ? "—" : time.slice(i === 0 || i === 5 ? 0 : 6, 10);
      return <span key={i} style={{ left: `${i * 20}%` }}>{label}</span>;
    })}</div>
  </div>;
}

function CurveCard({ version, ...props }: Props & { version: number }) {
  const { paused, fault, traces, seconds } = store;
  const recording = !paused && props.running;
  const exportCsv = async () => {
    const directory = await pickDirectory();
    if (!directory || !store.blocks.length) return;
    const result = await props.run(() => bridgeRequest<{ path: string }>("export_curve", { directory, csv: store.csv() }));
    if (result) props.onExported("CSV 文件导出完成", result.path);
  };
  return <Card variant="outlined" className="curve-card">
    <div className="curve-head">
      <span className="panel-head-title">曲线{traces.length > 0 && traces.every(t => t.position === traces[0].position) && ` · 从站 ${traces[0].position}`}</span>
      <Tabs value={seconds} aria-label="显示时长" onChange={(_, value) => { store.seconds = value; store.publish(); }}>
        {[10, 30, 60].map(s => <Tab key={s} value={s} label={s === 60 ? "1 分钟" : s + " 秒"} />)}
      </Tabs>
      <span className="status-text" data-tone={fault ? "err" : undefined}>
        {fault ? <><i className="led" data-tone="err" />{store.faultTime !== undefined && clockTime(store.faultTime) + " "}从站 {fault} 退出周期通信，已停在这一刻</>
          : paused ? "已暂停" : recording ? "" : "周期通信未运行"}
      </span>
      <CurveMenu {...props} />
      <Button variant="outlined" size="small" onClick={() => store.pause()} disabled={!traces.length && !paused}>{paused ? "继续记录" : "暂停"}</Button>
      <Button variant="outlined" size="small" onClick={exportCsv} disabled={!store.blocks.length}>导出 CSV</Button>
      <IconButton size="small" aria-label="关闭曲线" onClick={() => store.close()}><CloseIcon /></IconButton>
    </div>
    {traces.length ? <Lanes running={recording} version={version} /> : <div className="curve-empty">点“添加变量”，最多选 4 个</div>}
  </Card>;
}

export function CurveDock(props: Props) {
  const version = useSyncExternalStore(store.subscribe, store.snapshot);
  const [, setExited] = useState(0);
  const content = useRef<ReactNode>(null);
  // Keep the last rendered card until the closing animation finishes.
  if (store.open) content.current = <CurveCard {...props} version={version} />;
  return <section className="curve-dock" aria-label="过程数据曲线" data-open={store.open} inert={!store.open}
    onTransitionEnd={event => {
      if (!store.open && event.propertyName === "opacity" && content.current) {
        content.current = null;
        setExited(value => value + 1);
      }
    }}>{content.current}</section>;
}

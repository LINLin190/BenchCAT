import { Fragment, memo, useEffect, useState } from "react";
import { Button, Card, IconButton } from "@mui/material";
import { CloseIcon } from "./lineIcons";
import { BridgeRequestError, bridgeRequest } from "./api";
import { assignmentFailure } from "./bridgeHistory";
import { cia402Description, cia402Index } from "./cia402";
import { hex, type PdoEntry } from "./types";

type Entry = { index: number; subindex: number; name: string; bit_length: number };
type Pdo = { index: number; name: string; bit_length: number; mandatory: boolean; excludes: number[]; entries: Entry[] };
type Direction = { assignment: number; editable: boolean; max_count: number | null; assigned: number[]; pdos: Pdo[] };
type Selection = { rx: number[]; tx: number[] };
type Options = { rx: Direction; tx: Direction; presets: (Selection & { name: string })[]; exclusions_known: boolean };
type Draft = Selection & { custom: boolean };
type Failure = { title: string; reason: string; unknown: boolean };
export type Assign = (changes: Partial<Selection> & { expected_rx: number[]; expected_tx: number[] }) => Promise<void>;
const directions = ["rx", "tx"] as const;
const labels = { rx: "输出", tx: "输入" };
const same = (a: number[], b: number[]) => a.length === b.length && a.every(value => b.includes(value));
const matches = (a: Selection, b: Selection) => same(a.rx, b.rx) && same(a.tx, b.tx);

// A mapped status word can exist without a mapped control word on the same axis.
export function blockedDrive(inputs: PdoEntry[], read: (entry: PdoEntry) => bigint | undefined) {
  for (const entry of inputs) {
    if (entry.bit_length !== 16 || cia402Index(entry.index, entry.subindex, true) !== 0x6041) continue;
    const raw = read(entry);
    const state = raw !== undefined && cia402Description(0x6041, raw);
    if (state === "运行使能" || state === "快速停止" || state === "故障响应") {
      return { driveState: state === "故障响应" ? "故障反应中" : state, controlIndex: entry.index - 1 };
    }
  }
}

export function assignmentOrder(direction: Direction, selected: number[]) {
  return same(direction.assigned, selected) ? direction.assigned : [...selected].sort((a, b) => a - b);
}

export function selectionError(direction: Direction, selected: number[]) {
  if (same(direction.assigned, selected)) return;
  if (!direction.editable) return "该方向的分配固定";
  if (direction.max_count !== null && selected.length > direction.max_count) return `最多可选 ${direction.max_count} 个 PDO`;
  for (const pdo of direction.pdos) {
    if (pdo.mandatory && direction.assigned.includes(pdo.index) && !selected.includes(pdo.index)) return `${hex(pdo.index)} 必须保留`;
    if (selected.includes(pdo.index) && pdo.excludes.some(index => selected.includes(index))) return "所选 PDO 不能同时使用";
  }
  if (selected.some(index => !direction.pdos.some(pdo => pdo.index === index))) return "可选的 PDO 已变化，请还原后重新选择";
}

export function togglePdo(selected: number[], pdo: Pdo) {
  return selected.includes(pdo.index) ? selected.filter(index => index !== pdo.index)
    : [...selected.filter(index => !pdo.excludes.includes(index)), pdo.index];
}

function entryNames(entries: Entry[]) {
  const names: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const match = entry.bit_length === 1 && entry.name?.match(/^(.*?)(\d+)$/);
    let end = i;
    if (match) {
      while (end + 1 < entries.length && entries[end + 1].index === entry.index && entries[end + 1].bit_length === 1
        && entries[end + 1].name === match[1] + (Number(match[2]) + end + 1 - i)) end++;
    }
    if (match && end - i >= 3) {
      names.push(`${entry.name}–${Number(match[2]) + end - i}`);
      i = end;
    } else names.push(entry.name || `${hex(entry.index)}:${hex(entry.subindex, 2).slice(2)}`);
  }
  return names;
}

export function assignmentDiff(direction: Direction, selected: number[]) {
  const entries = (ids: number[]) => ids.flatMap(index => direction.pdos.find(pdo => pdo.index === index)?.entries ?? []);
  const next = assignmentOrder(direction, selected);
  const previous = entries(direction.assigned);
  const added = entries(next);
  let reordered = false;
  const removed = previous.filter(entry => {
    const i = added.findIndex(item => item.index === entry.index && item.subindex === entry.subindex && item.bit_length === entry.bit_length);
    if (i < 0) return true;
    if (i > 0) reordered = true;
    added.splice(i, 1);
    return false;
  });
  if (!removed.length && !added.length && !same(direction.assigned, next)) {
    const indexes = (ids: number[]) => ids.map(index => hex(index)).join("、") || "—";
    const summary = `${indexes(direction.assigned)} → ${indexes(next)}，${reordered ? "变量顺序改变" : "变量相同"}`;
    return { removed: [], added: [], summary };
  }
  return { removed: entryNames(removed), added: entryNames(added) };
}

export function usePdoAssignment(position: number | undefined, version: number, canRead: boolean, onAssign: Assign) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<Options>();
  const [draft, setDraft] = useState<Draft>();
  const [readingError, setReadingError] = useState("");
  const [failure, setFailure] = useState<Failure>();
  const [applying, setApplying] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!open || !canRead || applying || position === undefined) return;
    let active = true;
    setOptions(undefined);
    setReadingError("");
    void bridgeRequest<Options>("pdo_options", { position }).then(result => {
      if (active) setOptions(result);
    }, error => {
      if (active) setReadingError(error instanceof BridgeRequestError ? error.message : "未能读取 PDO 分配");
    });
    return () => { active = false; };
  }, [position, version, open, canRead, applying, refresh]);

  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setOpen(false);
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open]);

  async function apply(selected: Selection) {
    if (!options) return;
    const changes: Partial<Selection> = {};
    for (const key of directions) {
      if (!same(options[key].assigned, selected[key])) changes[key] = assignmentOrder(options[key], selected[key]);
    }
    setApplying(true);
    setFailure(undefined);
    try {
      await onAssign({ ...changes, expected_rx: options.rx.assigned, expected_tx: options.tx.assigned });
      setDraft(undefined);
    } catch (error) {
      const request = error instanceof BridgeRequestError ? error : undefined;
      setFailure({ ...assignmentFailure(request?.failure), reason: request?.message ?? "操作未完成，请检查连接后重试" });
    } finally {
      setApplying(false);
    }
  }
  function choose(value?: Draft) {
    setDraft(value);
    if (!failure?.unknown) setFailure(undefined);
  }
  function reload() {
    setFailure(undefined);
    setRefresh(value => value + 1);
  }
  return { open, setOpen, options, draft, choose, apply, applying, failure, readingError, reload };
}

function Names({ items }: { items: string[] }) {
  return <>{items.map((item, i) => <Fragment key={i}><span className="assignment-name">{item}{i < items.length - 1 && "、"}</span><wbr /></Fragment>)}</>;
}

function Difference({ direction, selected }: { direction: Direction; selected: number[] }) {
  const { removed, added, summary } = assignmentDiff(direction, selected);
  if (!removed.length && !added.length) return <>{summary ?? "不变"}</>;
  return <>{removed.length > 0 && <>去掉 <Names items={removed} /></>}
    {removed.length > 0 && added.length > 0 && <br />}
    {added.length > 0 && <>新增 <Names items={added} /></>}</>;
}

const inUse = <span className="assignment-used">使用中</span>;
const size = (bits: number) => bits % 8 ? `${bits} 位` : `${bits / 8} B`;

export const PdoAssignment = memo(function PdoAssignment({ assignment, state, busy, alError, driveState, controlIndex, onControl }: {
  assignment: ReturnType<typeof usePdoAssignment>; state?: number; busy: boolean; alError: boolean;
  driveState?: string; controlIndex?: number; onControl: (index: number) => void;
}) {
  const { options, draft, choose, apply, applying, failure, readingError, reload, setOpen } = assignment;
  const fixed = options && !options.rx.editable && !options.tx.editable;
  const current = options && { rx: options.rx.assigned, tx: options.tx.assigned };
  const selected = draft ?? current;
  const changed = current && selected && !matches(current, selected);
  const presets = fixed ? [] : options?.presets ?? [];
  const active = presets.findIndex(preset => current && matches(preset, current));
  const custom = draft?.custom || !presets.some(preset => selected && matches(preset, selected));
  const error = (choice: Selection) => options && (selectionError(options.rx, choice.rx) || selectionError(options.tx, choice.tx));
  const invalid = selected && error(selected);
  const locked = applying || !!failure?.unknown;
  const message = failure && <div className="assignment-message" role="alert">
    <strong><i className="led" data-tone="err" />{failure.title}</strong>{failure.reason}
    {failure.unknown && <Button size="small" onClick={reload} disabled={busy}>重新读取</Button>}
  </div>;

  return <Card variant="outlined" className="data-details assignment">
    <div className="assignment-head">
      <IconButton className="details-close" size="small" aria-label="关闭 PDO 分配" onClick={() => setOpen(false)}><CloseIcon /></IconButton>
      <h3>PDO 分配</h3>{fixed && <div className="data-meta">该从站的分配固定，不能修改</div>}
    </div>
    {!options || !selected ? <div className="assignment-info" role="status">
      {message}<span>{readingError || "正在读取 PDO 分配…"}</span>
      {readingError && <Button size="small" onClick={reload}>重试</Button>}
    </div> : <>
      <div className="assignment-body">
        {!options.exclusions_known && <div className="assignment-info">没有匹配的 ESI，含有相同变量的 PDO 只能选一个</div>}
        {presets.map((preset, i) => {
          const checked = !custom && matches(preset, selected);
          const reason = error(preset);
          return <label className="assignment-preset" key={i} data-on={checked} title={reason}>
            <input type="radio" name="preset" checked={checked} disabled={locked || !!reason}
              onChange={() => choose({ ...preset, custom: false })} />
            <span>
              <span className="assignment-title">{preset.name}{i === active && inUse}</span>
              {!custom && directions.map(key => options[key].editable && preset[key].map(index => {
                const pdo = options[key].pdos.find(item => item.index === index)!;
                return <span className="assignment-summary" key={index}>
                  <span>{labels[key]}</span><span className="mono">{hex(index)}</span>
                  <span className="mono">{size(pdo.bit_length)}</span>
                  <span><Names items={entryNames(pdo.entries)} /></span>
                </span>;
              }))}
            </span>
          </label>;
        })}
        {presets.length > 0 && <label className="assignment-preset">
          <input type="radio" name="preset" checked={custom} disabled={locked} onChange={() => choose({ ...selected, custom: true })} />
          <span className="assignment-title">自定义</span>
        </label>}
        {directions.map(key => {
          const direction = options[key];
          const { pdos, editable, assigned } = direction;
          if (!custom && editable) return null;
          const radio = pdos.length > 1 && pdos.every(pdo => pdos.every(item => item === pdo || pdo.excludes.includes(item.index)));
          return <Fragment key={key}>
            <div className="assignment-section">{labels[key]} · {key === "rx" ? "RxPDO" : "TxPDO"}<span className="mono">{hex(direction.assignment)}</span></div>
            {pdos.map(pdo => {
              const used = assigned.includes(pdo.index);
              if (!editable && !used) return null;
              const checked = selected[key].includes(pdo.index);
              const next = togglePdo(selected[key], pdo);
              const reason = selectionError(direction, next);
              return <label key={pdo.index} className="assignment-item" data-fixed={!editable} data-on={editable && checked} title={editable ? reason : undefined}>
                {editable && <input type={radio ? "radio" : "checkbox"} name={key} checked={checked} disabled={locked || !!reason}
                  onChange={() => choose({ ...selected, [key]: next, custom: true })} />}
                <span className="mono">{hex(pdo.index)}</span><span>{pdo.name}</span>
                <span className="assignment-size">{editable && used && inUse}<span className="mono">{size(pdo.bit_length)}</span></span>
                <span className="assignment-entries"><Names items={entryNames(pdo.entries)} /></span>
              </label>;
            })}
          </Fragment>;
        })}
      </div>
      {!fixed && <div className="assignment-foot">
        {message}
        {driveState && controlIndex !== undefined && !applying && <div className="assignment-message" role="status">
          <strong><i className="led" data-tone="warn" />驱动处于{driveState}，不能应用</strong>先停用驱动，再应用。<button className="data-link" onClick={() => onControl(controlIndex)}>打开 Control Word</button>
        </div>}
        {invalid && <div role="alert">{invalid}</div>}
        {changed && <div className="assignment-diff">{directions.map(key => <Fragment key={key}>
          <span>{labels[key]}</span><span><Difference direction={options[key]} selected={selected[key]} /></span>
        </Fragment>)}</div>}
        <div className="assignment-actions">
          <span>{alError ? "有 AL 错误，不能应用" : state === 8 ? "会短暂退出 OP，输出清零" : state === 4 ? "应用时先退到 PREOP" : ""}</span>
          <Button size="small" variant="outlined" disabled={locked || !changed} onClick={() => choose()}>还原</Button>
          <Button size="small" variant="contained" disabled={busy || alError || locked || !changed || !!invalid || !!driveState}
            onClick={() => void apply(selected)}>{applying ? "应用中…" : "应用"}</Button>
        </div>
      </div>}
    </>}
  </Card>;
});

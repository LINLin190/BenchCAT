import { memo, useEffect, useState, type KeyboardEvent } from "react";
import { Button, MenuItem, Select, Typography } from "@mui/material";
import { BridgeRequestError, bridgeRequest } from "./api";
import { assignmentFailure } from "./bridgeHistory";
import { cia402Description, cia402Index } from "./cia402";
import { matchesEntry, type useDataView } from "./dataView";
import type { SyncMapping } from "./OverviewSync";
import { hex, type PdoEntry } from "./types";

type Entry = { index: number; subindex: number; name: string; data_type?: string | null; bit_length: number };
type Pdo = { index: number; name: string; bit_length: number; mandatory: boolean; excludes: number[]; entries: Entry[] };
type Direction = { assignment: number; editable: boolean; max_count: number | null; assigned: number[]; pdos: Pdo[] };
export type PdoSelection = { rx: number[]; tx: number[] };
type Options = { rx: Direction; tx: Direction; presets: (PdoSelection & { name: string })[]; exclusions_known: boolean };
type Failure = { title: string; reason: string; unknown: boolean };
export type Assign = (changes: Partial<PdoSelection> & { expected_rx: number[]; expected_tx: number[] }) => Promise<void>;
type SyncManager = SyncMapping["sms"][number];
type Assignment = ReturnType<typeof usePdoAssignment>;
const directions = ["tx", "rx"] as const;
const labels = { rx: "输出", tx: "输入" };
const same = (a: number[], b: number[]) => a.length === b.length && a.every(value => b.includes(value));
const matches = (a: PdoSelection, b: PdoSelection) => same(a.rx, b.rx) && same(a.tx, b.tx);
const assignedOf = (options: Options): PdoSelection => ({ rx: options.rx.assigned, tx: options.tx.assigned });
/** Keeps only the directions that differ from the slave, so applying never writes back one the user left alone. */
const pending = (value: Partial<PdoSelection>, { rx, tx }: Options): Partial<PdoSelection> | undefined => {
  const draft = { ...(value.rx && !same(value.rx, rx.assigned) && { rx: value.rx }), ...(value.tx && !same(value.tx, tx.assigned) && { tx: value.tx }) };
  return draft.rx || draft.tx ? draft : undefined;
};
const indexes = (ids: number[]) => ids.map(index => hex(index)).join("、");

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

export function assignmentOrder({ assigned, pdos }: Direction, selected: number[]) {
  if (same(assigned, selected)) return assigned;
  const sorted = [...selected].sort((a, b) => a - b);
  if (assigned.every((index, i) => !i || assigned[i - 1] < index)) return sorted;
  // The slave uses its own order: keep it, and put a replacement where the PDO it excludes was.
  const added = sorted.filter(index => !assigned.includes(index));
  const order: number[] = [];
  for (const index of assigned) {
    if (selected.includes(index)) order.push(index);
    else order.push(...added.filter(id => !order.includes(id) && pdos.find(pdo => pdo.index === id)?.excludes.includes(index)));
  }
  return [...order, ...added.filter(index => !order.includes(index))];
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

/** Variables that leave or join the process image, listed under the PDO they belong to. */
export function assignmentDiff(direction: Direction, selected: number[]) {
  const { assigned, pdos } = direction;
  const next = assignmentOrder(direction, selected);
  const variables = (ids: number[]) => ids.flatMap(id => (pdos.find(pdo => pdo.index === id)?.entries ?? [])
    .filter(entry => entry.index).map(entry => ({ id, entry, key: [entry.index, entry.subindex, entry.bit_length].join(":") })));
  const list = (items: ReturnType<typeof variables>) => [...new Set(items.map(item => item.id))]
    .map(id => `${hex(id)} ${entryNames(items.filter(item => item.id === id).map(item => item.entry)).join("、")}`);
  const added = variables(next.filter(index => !assigned.includes(index)));
  const removed = variables(assigned.filter(index => !next.includes(index))).filter(item => {
    const i = added.findIndex(other => other.key === item.key);
    if (i >= 0) added.splice(i, 1);
    return i < 0;
  });
  if (!removed.length && !added.length && !same(assigned, next)) {
    const keys = (ids: number[]) => variables(ids).map(item => item.key).join();
    const summary = `${indexes(assigned) || "—"} → ${indexes(next) || "—"}，${keys(assigned) === keys(next) ? "变量相同" : "变量顺序改变"}`;
    return { removed: [], added: [], summary };
  }
  return { removed: list(removed), added: list(added) };
}

/** A direction the slave does not let us change lists only the PDOs in use. */
export function listedPdos(direction: Direction, query: string) {
  return direction.pdos.filter(pdo => (direction.editable || direction.assigned.includes(pdo.index))
    && (matchesEntry(pdo.index, 0, pdo.name, "", query)
      || pdo.entries.some(entry => entry.index && matchesEntry(entry.index, entry.subindex, entry.name, entry.data_type ?? "", query))));
}

/** One row per sync manager. The two that hold PDOs are always there, because their rows pick which PDOs are listed. */
export function smRows(options: { rx: Pick<Direction, "assignment">; tx: Pick<Direction, "assignment"> }, sms: SyncManager[]) {
  const holders = new Map(directions.map(dir => [options[dir].assignment - 0x1C10, dir]));
  return [...new Set([...sms.map(sm => sm.index), ...holders.keys()])].sort((a, b) => a - b)
    .map(index => ({ index, dir: holders.get(index), sm: sms.find(sm => sm.index === index) }));
}

/** The unapplied selection lives in the page's view, so it survives going to another page and back. */
export function usePdoAssignment(position: number | undefined, version: number, state: number | undefined, canRead: boolean, onAssign: Assign,
  { view: { assignment: draft }, setView }: ReturnType<typeof useDataView>) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ key: string; options?: Options; error?: string }>();
  const [sync, setSync] = useState<{ sms: SyncManager[]; error?: string }>();
  const [shown, setShown] = useState<{ dir: "rx" | "tx"; index?: number }>();
  const [failure, setFailure] = useState<Failure>();
  const [applying, setApplying] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const key = `${version}:${refresh}`;
  const wanted = open || Boolean(draft);
  const reading = wanted && canRead && !applying && position !== undefined && loaded?.key !== key;
  useEffect(() => {
    // A slave may fall back to its default assignment in INIT.
    if (canRead || applying) return;
    setLoaded(undefined);
    setSync(undefined);
  }, [canRead, applying]);
  useEffect(() => {
    if (!reading) return;
    let active = true;
    void bridgeRequest<Options>("pdo_options", { position }).then(options => {
      if (!active) return;
      setLoaded({ key, options });
      setView(view => view.assignment ? { ...view, assignment: pending(view.assignment, options) } : view);
    }, error => {
      if (active) setLoaded({ key, error: error instanceof BridgeRequestError ? error.message : "未能读取 PDO 分配" });
    });
    return () => { active = false; };
  }, [reading, key, position, setView]);
  // The master sets up SM2 and SM3 on a state change, so the assignment alone does not tell when to read them again.
  useEffect(() => {
    if (!open || !canRead || applying) return;
    let active = true;
    void bridgeRequest<SyncMapping>("sync_mapping", { position }, { history: false }).then(({ sms }) => {
      if (active) setSync({ sms });
    }, error => {
      if (active) setSync({ sms: [], error: error instanceof BridgeRequestError ? error.message : "未能读取 SM" });
    });
    return () => { active = false; };
  }, [open, canRead, applying, key, state, position]);

  useEffect(() => {
    if (!open) return;
    const escape = (event: globalThis.KeyboardEvent) => {
      const searching = event.target instanceof HTMLInputElement && event.target.type !== "checkbox";
      if (event.key === "Escape" && !event.defaultPrevented && !searching) setOpen(false);
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open]);

  const options = loaded?.options;
  const selected = options && { ...assignedOf(options), ...draft };
  const changed = Boolean(options && draft);
  const invalid = options && selected && (selectionError(options.rx, selected.rx) || selectionError(options.tx, selected.tx));

  async function apply() {
    if (!options || !draft) return;
    const changes: Partial<PdoSelection> = {};
    for (const dir of directions) {
      const ids = draft[dir];
      if (ids) changes[dir] = assignmentOrder(options[dir], ids);
    }
    setApplying(true);
    setFailure(undefined);
    try {
      await onAssign({ ...changes, expected_rx: options.rx.assigned, expected_tx: options.tx.assigned });
      // Show the applied assignment right away; the new version reads it back in the background.
      setLoaded({ key, options: { ...options, rx: { ...options.rx, assigned: changes.rx ?? options.rx.assigned },
        tx: { ...options.tx, assigned: changes.tx ?? options.tx.assigned } } });
      setView(view => ({ ...view, assignment: undefined }));
    } catch (error) {
      const request = error instanceof BridgeRequestError ? error : undefined;
      setFailure({ ...assignmentFailure(request?.failure), reason: request?.message ?? "操作未完成，请检查连接后重试" });
    } finally {
      setApplying(false);
    }
  }
  function choose(value?: PdoSelection) {
    setView(view => ({ ...view, assignment: value && options && pending(value, options) }));
    if (!failure?.unknown) setFailure(undefined);
  }
  function reload() {
    setFailure(undefined);
    setRefresh(value => value + 1);
  }
  return {
    open, setOpen, ready: Boolean(options && sync), sync, shown, setShown, options, selected, changed, invalid, choose, apply, applying, reading, reload, failure,
    readingError: wanted && !reading ? loaded?.error : undefined, locked: applying || reading || Boolean(failure?.unknown),
    fixed: Boolean(options && !options.rx.editable && !options.tx.editable),
  };
}

const size = (bits: number) => bits % 8 ? `${bits} 位` : `${bits / 8} B`;
const place = (bits: number) => `${Math.floor(bits / 8)}.${bits % 8}`;

function layout(direction: Direction, ids: number[]) {
  const starts = new Map<number, number>();
  let bits = 0;
  for (const id of ids) {
    starts.set(id, bits);
    bits += direction.pdos.find(pdo => pdo.index === id)?.bit_length ?? 0;
  }
  return { starts, bytes: Math.ceil(bits / 8) };
}

export function PdoPresets({ assignment }: { assignment: Assignment }) {
  const { options, selected, fixed, locked, choose, shown, setShown } = assignment;
  if (fixed) return <span className="assignment-fixed">分配固定，不能修改</span>;
  if (!options?.presets.length || !selected) return null;
  const { presets } = options;
  return <label className="assignment-preset"><span>预设</span>
    <Select size="small" value={presets.findIndex(preset => matches(preset, selected))} disabled={locked}
      renderValue={value => value < 0 ? "自定义" : presets[value].name}
      onChange={event => { setShown(shown && { dir: shown.dir }); choose(presets[Number(event.target.value)]); }}>
      <MenuItem value={-1} disabled sx={{ display: "none" }}>自定义</MenuItem>
      {presets.map((preset, i) => <MenuItem key={i} value={i} disabled={!!(selectionError(options.rx, preset.rx) || selectionError(options.tx, preset.tx))}>
        {preset.name}{matches(preset, assignedOf(options)) && <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: "auto", pl: 3 }}>使用中</Typography>}
      </MenuItem>)}
    </Select></label>;
}

function moveRow(event: KeyboardEvent<HTMLTableRowElement>, toggle?: () => void) {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (step) {
    const rows = Array.from(event.currentTarget.closest("table")?.querySelectorAll<HTMLElement>("tbody tr[tabindex]") ?? []);
    rows[rows.indexOf(event.currentTarget) + step]?.focus();
  } else if (event.key !== " " || event.target !== event.currentTarget) return;
  else if (!event.repeat) toggle?.();
  event.preventDefault();
}

const smPurposes = ["—", "邮箱输出", "邮箱输入", "输出", "输入"];

function SmTable({ assignment, rows, side }: { assignment: Assignment; rows: ReturnType<typeof smRows>; side?: "rx" | "tx" }) {
  const { selected, sync, setShown } = assignment;
  const options = assignment.options!;
  return <table className="data-table sm-table">
    <colgroup><col style={{ width: 104 }} /><col /><col style={{ width: 64 }} /><col style={{ width: 140 }} /></colgroup>
    <thead><tr><th scope="col">SM</th><th scope="col">用途</th><th scope="col">起始地址</th><th scope="col" className="data-number">长度</th></tr></thead>
    <tbody>{rows.map(({ index, dir, sm }) => {
      const active = sm?.active && sm.start ? sm : undefined;
      const wrong = active && active.expected !== null && active.length !== active.expected;
      const before = dir && layout(options[dir], options[dir].assigned).bytes;
      const after = dir && layout(options[dir], selected![dir]).bytes;
      const pick = dir && (() => { if (dir !== side) setShown({ dir }); });
      return <tr key={index} className={dir ? "data-row value-row sm-row" : "data-row sm-row"} data-selected={dir && dir === side}
        tabIndex={dir && 0} onClick={pick} onFocus={pick} onKeyDown={dir && (event => moveRow(event))}>
        <td>SM{index}</td>
        <td>{dir ? <><span className="sm-use">{dir === "rx" ? "输出 · RxPDO" : "输入 · TxPDO"}</span><span className="mono process-size">{hex(options[dir].assignment)}</span></> : smPurposes[sm?.kind ?? 0]}</td>
        <td className="mono">{active ? hex(active.start) : "—"}</td>
        <td className="mono data-number" title={wrong ? `当前 ${active.length} B，应为 ${active.expected} B` : undefined}>
          {wrong && <i className="led" data-tone="err" />}
          {before !== after ? <><span className="assignment-was">{before} B → </span>{after} B</>
            : wrong ? <>{active.length}<span className="process-size">，应为 {active.expected} B</span></>
            : dir ? `${after} B` : active ? `${active.length} B` : "—"}</td>
      </tr>;
    })}
    {sync!.error && <tr className="data-row sm-row"><td colSpan={4} title={sync!.error}><i className="led" data-tone="err" />{sync!.error}</td></tr>}</tbody></table>;
}

function PdoRows({ assignment, dir, pdos, shown, titled }: { assignment: Assignment; dir: "rx" | "tx"; pdos: Pdo[]; shown?: number; titled: boolean }) {
  const { options, selected, locked, choose, setShown } = assignment;
  const direction = options![dir];
  const chosen = selected![dir];
  const before = layout(direction, direction.assigned);
  const after = layout(direction, assignmentOrder(direction, chosen));
  return <tbody>
    {titled && <tr className="pdo-section"><td colSpan={5}><div className="pdo-section-head">
      <strong>{dir === "rx" ? "输出 · RxPDO" : "输入 · TxPDO"}</strong></div></td></tr>}
    {!pdos.length && <tr><td colSpan={5} className="pdo-empty">没有 PDO</td></tr>}
    {pdos.map(pdo => {
      const { index } = pdo;
      const used = direction.assigned.includes(index);
      const checked = chosen.includes(index);
      const next = togglePdo(chosen, pdo);
      const reason = selectionError(direction, next);
      const toggle = locked || reason ? undefined : () => choose({ ...selected!, [dir]: next });
      const start = after.starts.get(index);
      const was = before.starts.get(index);
      return <tr key={index} className="data-row value-row assignment-row" data-on={checked} data-selected={index === shown} tabIndex={0}
        onClick={() => setShown({ dir, index })} onFocus={() => setShown({ dir, index })} onKeyDown={event => moveRow(event, toggle)}>
        <td className="mono"><div className="assignment-index">
          {direction.editable && <label title={reason}><input type="checkbox" tabIndex={-1} aria-label={`分配 ${hex(index)}`}
            checked={checked} disabled={!toggle} onChange={toggle} /></label>}
          <span>{hex(index)}</span></div></td>
        <td className="data-name" title={pdo.name}>{pdo.name || "—"}</td>
        <td>{used !== checked ? <span className="assignment-change">{checked ? "新增" : "去掉"}</span> : direction.editable && used && pdo.mandatory && "必选"}</td>
        <td className="mono data-number" data-moved={was !== undefined && start !== undefined && was !== start}>
          {was !== undefined && start !== undefined && was !== start && <span className="assignment-was">{place(was)} → </span>}{start === undefined ? "—" : place(start)}</td>
        <td className="data-number">{size(pdo.bit_length)}</td>
      </tr>;
    })}
  </tbody>;
}

function PdoContent({ assignment, index }: { assignment: Assignment; index: number }) {
  const options = assignment.options!;
  const dir = options.rx.pdos.some(pdo => pdo.index === index) ? "rx" : "tx";
  const direction = options[dir];
  const chosen = assignment.selected![dir];
  const pdo = direction.pdos.find(item => item.index === index)!;
  const start = layout(direction, assignmentOrder(direction, chosen)).starts.get(index);
  const blocked = chosen.includes(index) ? undefined : selectionError(direction, togglePdo(chosen, pdo));
  const rivals = pdo.excludes.length ? `与 ${indexes(pdo.excludes)} 互斥` : undefined;
  let bits = 0;
  return <div className="data-scroll assignment-content"><table className="data-table">
    <colgroup><col style={{ width: 92 }} /><col /><col style={{ width: 66 }} /><col style={{ width: 48 }} /><col style={{ width: 60 }} /></colgroup>
    <thead><tr><th scope="col">索引</th><th scope="col">名称</th><th scope="col">类型</th><th scope="col" className="data-number">偏移</th><th scope="col" className="data-number">大小</th></tr></thead>
    <tbody>
      <tr className="pdo-section"><td className="mono">{hex(index)}</td><td colSpan={4}><div className="pdo-section-head">
        <strong title={pdo.name}>{pdo.name || "—"}</strong>
        <span className="assignment-rivals" title={blocked ?? rivals}>{blocked ?? (pdo.excludes.length > 2 ? `与 ${hex(pdo.excludes[0])} 等 ${pdo.excludes.length} 项互斥` : rivals)}</span>
        <span className="mono assignment-total">{size(pdo.bit_length)}</span></div></td></tr>
      {pdo.entries.map((entry, i) => {
        const at = bits;
        bits += entry.bit_length;
        return <tr key={i} className={entry.index ? "data-row" : "data-row pdo-padding"}>
          <td className="mono pdo-index">{entry.index > 0 && `${hex(entry.index)}:${hex(entry.subindex, 2).slice(2)}`}</td>
          <td className="data-name" title={entry.name}>{entry.index ? entry.name || "—" : "填充"}</td>
          <td title={entry.data_type ?? undefined}>{entry.index > 0 && (entry.data_type || "—")}</td>
          <td className="mono data-number">{start === undefined ? "—" : place(start + at)}</td>
          <td className="data-number">{entry.bit_length} 位</td></tr>;
      })}
    </tbody></table></div>;
}

/** Top left: the sync managers. Below: the PDOs of the picked one with their checkboxes. Right: the variables of the picked PDO. */
export const PdoAssignmentView = memo(function PdoAssignmentView({ assignment, query }: { assignment: Assignment; query: string }) {
  const { options, selected, sync, fixed, shown } = assignment;
  if (!options || !selected || !sync) return null;
  const rows = smRows(options, sync.sms);
  const groups = rows.flatMap(({ dir }) => dir ? { dir, pdos: listedPdos(options[dir], query) } : []);
  const listed = groups.flatMap(({ dir, pdos }) => pdos.map(pdo => ({ dir, index: pdo.index, on: selected[dir].includes(pdo.index) })));
  if (query && !listed.length) return <div className="data-scroll"><div className="pdo-empty">没有匹配的条目</div></div>;
  const wanted = shown?.dir ?? listed[0]?.dir;
  const own = listed.filter(item => item.dir === wanted);
  // A search lists the matches of both sync managers.
  const current = own.find(item => item.index === shown?.index) ?? own.find(item => item.on) ?? own[0] ?? (query ? listed[0] : undefined);
  const side = current?.dir ?? wanted;
  return <div className="assignment-view">
    <div className="assignment-left">
      <div className="data-scroll sm-scroll"><SmTable assignment={assignment} rows={rows} side={side} /></div>
      <div className="data-scroll"><table className="data-table" data-fixed={fixed}>
        <colgroup><col style={{ width: 104 }} /><col /><col style={{ width: 44 }} /><col style={{ width: 98 }} /><col style={{ width: 62 }} /></colgroup>
        <thead><tr><th scope="col">PDO</th><th scope="col">名称</th><th scope="col" /><th scope="col" className="data-number">偏移</th><th scope="col" className="data-number">大小</th></tr></thead>
        {groups.filter(({ dir, pdos }) => query ? pdos.length : dir === side).map(({ dir, pdos }) =>
          <PdoRows key={dir} assignment={assignment} dir={dir} pdos={pdos} shown={current?.index} titled={Boolean(query)} />)}
      </table></div>
    </div>
    {current ? <PdoContent assignment={assignment} index={current.index} /> : <div className="assignment-content" />}
  </div>;
});

/** Stays below the variable list too, so a drive can be disabled there before applying. */
export const PdoAssignmentBar = memo(function PdoAssignmentBar({ assignment, viewing, state, busy, alError, driveState, controlIndex, controlShown, onControl }: {
  assignment: Assignment; viewing: boolean; state?: number; busy: boolean; alError: boolean;
  driveState?: string; controlIndex?: number; controlShown: boolean; onControl: (index: number) => void;
}) {
  const { options, selected, changed, invalid, choose, apply, applying, reading, failure, readingError, reload } = assignment;
  const problem = failure ?? (readingError ? { title: "未能读取 PDO 分配", reason: readingError, unknown: true } : undefined);
  const diffs = options && selected ? directions.map(dir => ({
    label: labels[dir], ...assignmentDiff(options[dir], selected[dir]),
    before: layout(options[dir], options[dir].assigned).bytes, after: layout(options[dir], selected[dir]).bytes,
  })) : [];
  const effect = alError ? "有 AL 错误，不能应用" : state === 8 ? "应用时会短暂退出 OP，输出清零" : state === 4 && "应用时先退到 PREOP";
  const line = (label: string, text: string) => text && <div key={label}><span>{label}</span><span title={text}>{text}</span></div>;
  return <div className="assignment-bar">
    <div className="assignment-bar-text">
      {problem ? <div role="alert"><strong><i className="led" data-tone="err" />{problem.title}</strong><p>{problem.reason}</p></div>
        : invalid ? <strong role="alert"><i className="led" data-tone="warn" />{invalid}</strong>
        : !viewing ? <p><strong>PDO 分配还没应用</strong>{diffs.filter(diff => diff.before !== diff.after).map(diff => `${diff.label} ${diff.before} → ${diff.after} B`).join(" · ")}</p>
        : <>{line("去掉", diffs.flatMap(diff => diff.removed).join("；"))}{line("新增", diffs.flatMap(diff => diff.added).join("；"))}
          {diffs.map(diff => diff.summary && line(diff.label, diff.summary))}</>}
      {!problem && (driveState && controlIndex !== undefined && !applying ? <p><i className="led" data-tone="warn" />驱动处于{driveState}，停用后才能应用{!controlShown && <button className="data-link" onClick={() => onControl(controlIndex)}>打开 Control Word</button>}</p>
        : effect && <p>{effect}</p>)}
    </div>
    {problem?.unknown ? <Button size="small" variant="outlined" disabled={busy || reading} onClick={reload}>重新读取</Button> : <>
      <Button size="small" variant="outlined" disabled={applying} onClick={() => choose()}>还原</Button>
      <Button size="small" variant="contained" disabled={busy || alError || applying || reading || !changed || !!invalid || !!driveState}
        onClick={() => void apply()}>{applying ? "应用中…" : "应用"}</Button></>}
  </div>;
});

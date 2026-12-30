import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type Dispatch, type KeyboardEvent, type ReactNode, type RefObject, type SetStateAction } from "react";
import { Button, Card, CircularProgress, Collapse, IconButton, Paper, Popper } from "@mui/material";
import { CheckIcon, ChevronDownIcon, CloseIcon, CopyIcon, RefreshIcon } from "./lineIcons";
import { tokens } from "./theme";
import { cia402BitNames, cia402Description, cia402Modes } from "./cia402";
import { entryHex, formatEntryValue, integerKind, parseDraft, parseSdoString, type StringMode, type ValueSpec } from "./valueCodec";

export type EditorValue = { raw: bigint; data?: string } | { data: string };
export type CellEdit = {
  id: string; draft: string; error?: string; writing?: boolean; select?: boolean; inline?: boolean;
  original?: { draft: string; value: EditorValue };
};

export function booleanWriteValue(current: boolean | undefined, key: string) {
  if (key === "0" || key === "1") return key;
  if (current === undefined || (key !== " " && key !== "click")) return undefined;
  return current ? "0" : "1";
}

export function bitDraft(current: bigint, bit: number, spec: ValueSpec, draft: string) {
  const next = current ^ (1n << BigInt(bit));
  if (/^0x/i.test(draft.trim())) return entryHex(next, spec.bit_length);
  return (integerKind(spec) === "signed" ? BigInt.asIntN(spec.bit_length, next) : next).toString();
}

export type ValueEditorProps = {
  id: string;
  edit: CellEdit | undefined;
  setEdit: Dispatch<SetStateAction<CellEdit | undefined>>;
  spec?: ValueSpec;
  mode?: StringMode;
  raw?: bigint;
  data?: string;
  text?: string;
  readError?: string;
  readReason?: string;
  hint?: string;
  label: string;
  ciaIndex?: number;
  currentMode?: number;
  description?: string;
  encoded?: boolean;
  toggle?: boolean;
  changed?: boolean;
  writeDisabled?: boolean;
  write?: (value: EditorValue) => Promise<string | undefined>;
  before?: ReactNode;
  after?: ReactNode;
  tile?: string;
  selected?: boolean;
  onSelect?: () => void;
  /** With the details open, a switch also shows its own entry there. */
  followToggle?: boolean;
  details?: {
    name: string; address: string; meta: string; close: () => void;
    refresh?: () => void; refreshDisabled?: boolean; watch?: ReactNode; children?: ReactNode;
  };
};

export function ValueEditor({ id, edit, setEdit, spec, mode, raw, data, text, readError, readReason, hint, label, ciaIndex, currentMode,
  toggle, changed, write, writeDisabled, before, after, tile, selected, onSelect, followToggle, details, description, encoded }: ValueEditorProps) {
  const row = useRef<HTMLTableRowElement>(null);
  const [channel, setChannel] = useState<HTMLDivElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [success, setSuccess] = useState(false);
  const [copy, setCopy] = useState("");
  const [bitsOpen, setBitsOpen] = useState(false);
  useEffect(() => {
    if (!success) return;
    const timer = setTimeout(() => setSuccess(false), 1500);
    return () => clearTimeout(timer);
  }, [success]);
  useEffect(() => {
    if (!copy) return;
    const timer = setTimeout(() => setCopy(""), 1500);
    return () => clearTimeout(timer);
  }, [copy]);

  const pending = edit?.id === id ? edit : undefined;
  const formatted = raw !== undefined && spec ? formatEntryValue(raw, spec) : undefined;
  const value = text ?? formatted?.decimal ?? formatted?.hex;
  const boolean = spec?.bit_length === 1 || spec?.data_type === "BOOL";
  // Using a switch alone does not open the details, which would move every other switch.
  const quiet = boolean && toggle && !followToggle;
  const bits = spec?.bit_length ?? 0;
  const blocked = !write || Boolean(edit?.writing);
  const displayed = raw !== undefined && boolean && !readError ? raw !== 0n : undefined;
  const action = !write || !boolean ? undefined : (displayed === undefined
    ? "当前值未知，点击开关或按空格选择写 0 或写 1" : `点击开关或按空格写入 ${displayed ? 0 : 1}`)
    + (tile ? "，Enter 查看详情，F2 选择，按 0 / 1 直接写入" : "，F2 / Enter 选择，按 0 / 1 直接写入");
  const meaning = description ?? (raw !== undefined ? cia402Description(ciaIndex, raw) : undefined);
  const failure = readError && `读取失败：${readReason ?? readError}`;
  const title = [pending?.error, readError || value, formatted?.decimal !== undefined && formatted.hex, meaning, hint, action].filter(Boolean).join(" · ");
  const focusRow = () => (channel ?? row.current)?.focus({ preventScroll: true });
  // Splitting four channels into two per row can remount the selected channel.
  useLayoutEffect(() => {
    if (!selected || !channel) return;
    if (document.activeElement === document.body) channel.focus({ preventScroll: true });
    channel.scrollIntoView({ block: "nearest" });
  }, [channel, selected]);

  function start(): CellEdit {
    const draft = raw !== undefined && spec ? formatEntryValue(raw, spec, true).decimal ?? value ?? "" : value ?? "";
    const source = raw !== undefined ? { raw, data } : data !== undefined ? { data } : undefined;
    return { id, draft, original: source && value !== undefined ? { draft, value: source } : undefined };
  }

  function change(draft: string, inline = false) {
    setEdit({ ...(pending ?? start()), draft, inline, select: false, error: undefined });
  }

  function cancel() {
    if (pending?.writing) return;
    setEdit(undefined);
    focusRow();
  }

  async function submit(draft: string) {
    if (!write || writeDisabled || edit?.writing || !spec) return;
    const current = pending ?? (boolean ? { id, draft } : start());
    const original = current.original;
    const result = original?.draft === draft ? original.value : mode ? parseSdoString(draft, mode) : parseDraft(draft, spec);
    if ("error" in result) {
      setEdit({ ...current, draft, error: result.error });
      return;
    }
    setSuccess(false);
    const writing = { ...current, draft, writing: true, error: undefined };
    setEdit(writing);
    const error = await write(result);
    setEdit(active => active !== writing ? active : error ? { ...writing, writing: false, error } : undefined);
    if (!error) {
      setSuccess(true);
      focusRow();
    }
  }

  function open(initial?: string) {
    if (blocked) return;
    if (boolean) {
      const next = booleanWriteValue(displayed, initial ?? "click");
      if (next === undefined) setEdit({ id, draft: "" });
      else void submit(next);
      return;
    }
    const current = pending ?? start();
    setEdit({ ...current, inline: true, draft: initial ?? current.draft, select: initial === undefined });
  }

  function rowKey(event: KeyboardEvent<HTMLElement>) {
    if (event.target !== event.currentTarget && !(event.target as HTMLElement).matches(".value-switch")) return;
    if (event.repeat && (boolean || event.key === "Enter" || event.key === "F2")) {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape" && pending) {
      event.preventDefault();
      cancel();
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown" || (tile && ["ArrowLeft", "ArrowRight"].includes(event.key))) {
      const el = event.currentTarget;
      const line = el.closest("tr");
      if (edit?.writing || !line) return;
      event.preventDefault();
      const rows = Array.from(el.closest("table")?.querySelectorAll<HTMLElement>("tr[data-value-row]") ?? []);
      const cells = Array.from(line.querySelectorAll<HTMLElement>(".pdo-channel"));
      const column = cells.indexOf(el);
      const step = event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 1;
      const nextRow = rows[rows.indexOf(line) + step];
      const targets = nextRow?.querySelectorAll<HTMLElement>(".pdo-channel");
      const target = event.key === "ArrowLeft" || event.key === "ArrowRight" ? cells[column + step]
        : targets?.length ? targets[Math.min(Math.max(column, 0), targets.length - 1)] : nextRow;
      if (target) {
        target.click();
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "nearest" });
      }
    } else if (event.key === "Enter" || event.key === "F2" || (boolean && event.key === " ")) {
      event.preventDefault();
      if (event.key !== " " || !quiet) onSelect?.();
      if (!boolean) open();
      else if (!tile || event.key !== "Enter") open(event.key);
    } else if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1 && !blocked) {
      if (boolean && event.key !== "0" && event.key !== "1") return;
      event.preventDefault();
      if (!quiet) onSelect?.();
      open(event.key);
    }
  }

  function editorKey(event: KeyboardEvent<HTMLElement>) {
    if (event.repeat && (boolean || event.key === "Enter")) {
      event.preventDefault();
    } else if (boolean && !event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "0" || event.key === "1")) {
      event.preventDefault();
      void submit(event.key);
    } else if (event.key === "Escape" && pending) {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    } else if (event.key === "Enter" && event.target === input.current && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      void submit(input.current.value);
    }
  }

  const switchControl = toggle ? <button type="button" className="value-switch" role={displayed === undefined ? undefined : "switch"}
    aria-label={[label, action ?? hint].filter(Boolean).join("，")} aria-checked={displayed} disabled={blocked || writeDisabled}
    data-on={displayed === true} data-missing={displayed === undefined}
    onKeyDown={details ? rowKey : undefined}
    onClick={event => { event.stopPropagation(); if (!quiet) onSelect?.(); focusRow(); open("click"); }}><span /></button>
    : <span className="value-lamp" data-on={displayed === true} data-missing={displayed === undefined} />;
  // Only the main value is marked, so the row stays calm and its editable background stays visible.
  const mark = changed ? " value-different" : "";
  const bitValue = <span className={`mono${mark}`}>{displayed === undefined ? "—" : displayed ? "1" : "0"}</span>;
  const feedback = <span className="value-feedback" aria-live="polite">
    {pending?.writing ? <CircularProgress size={13} aria-label="写入中…" /> : pending?.error
      ? <span className="coe-read-failed" title={pending.error}>!</span> : success && !pending ? <CheckIcon aria-label="已写入" /> : null}
  </span>;
  const anchor = boolean && pending && !pending.writing && (channel ?? row.current?.querySelector(".cell-value"));
  const boundary = anchor ? anchor.closest(".data-scroll") : undefined;
  const chooser = anchor && <Popper open anchorEl={anchor} placement="bottom-start"
    modifiers={[{ name: "offset", options: { offset: [0, 3] } },
      { name: "flip", options: { boundary, padding: 4 } },
      { name: "preventOverflow", options: { boundary, padding: 4, altAxis: true, tether: false } }]} className="value-popper">
    <Paper className="value-popup" sx={{ boxShadow: tokens.shadowPop }} onClick={event => event.stopPropagation()} onKeyDown={editorKey}>
      {pending.error && <div className="value-editor-hint" data-error role="alert">{pending.error}</div>}
      <div className="value-popup-actions">
        <Button size="small" autoFocus disabled={blocked || writeDisabled} onClick={() => void submit("0")}>写 0</Button>
        <Button size="small" disabled={blocked || writeDisabled} onClick={() => void submit("1")}>写 1</Button>
      </div>
    </Paper>
  </Popper>;

  if (details) {
    const draft = pending?.draft ?? start().draft;
    const parsed = spec && !mode && !boolean ? parseDraft(draft, spec) : undefined;
    const draftRaw = parsed && "raw" in parsed ? parsed.raw : undefined;
    const bitNames = spec && integerKind(spec) && [8, 16, 32].includes(bits) ? cia402BitNames(ciaIndex, currentMode) : undefined;
    const bitGrid = write && spec && !bitNames && !encoded && ciaIndex !== 0x6060 && integerKind(spec) && [8, 16, 32].includes(bits);
    // Strings and raw bytes wrap once they outgrow the line, so all of it stays visible while editing.
    const Field = mode ? "textarea" : "input";
    const long = Boolean(mode) && draft.length > 26;
    const current = encoded ? formatted?.hex : value;
    const binary = raw?.toString(2).padStart(bits, "0").replace(/(.)(?=(.{4})+$)/g, "$1 ");
    return <Card className="data-details" variant="outlined">
      <IconButton className="details-close" size="small" aria-label="关闭详情" disabled={edit?.writing} onClick={details.close}><CloseIcon /></IconButton>
      <h3>{details.name}</h3>
      <div className="data-meta"><b className="mono">{details.address}</b>{details.meta && ` · ${details.meta}`}</div>
      <div className="register-value-well">
        <div className="data-value-actions">当前值{!pending?.error && feedback}
          {details.watch}
          {details.refresh && <IconButton size="small" title="刷新此项" aria-label="刷新此项" disabled={details.refreshDisabled} onClick={details.refresh}><RefreshIcon /></IconButton>}
          <IconButton size="small" title="复制" aria-label="复制" disabled={current === undefined || Boolean(readError)}
            onClick={async () => {
              try { await navigator.clipboard.writeText(current!); setCopy("已复制"); }
              catch { setCopy("复制失败"); }
            }}>{copy === "已复制" ? <CheckIcon color="success" /> : <CopyIcon />}</IconButton>
        </div>
        {copy === "复制失败" && <span className="coe-read-failed">{copy}</span>}
        {failure ? <div className="failed-text" title={readError}>{failure}</div> : <div className="data-current" data-text={Boolean(mode)}>
          <span className="mono">{current ?? "—"}</span>
          {!encoded && meaning && <span className="value-description">{meaning}</span>}
          {boolean && toggle && switchControl}
        </div>}
        {!failure && !boolean && !mode && <div className="data-meta-grid">
          {encoded && formatted?.decimal && <><span>DEC</span><div className="mono">{formatted.decimal}</div></>}
          {!encoded && formatted?.hex && formatted.decimal !== undefined && <><span>HEX</span><div className="mono">{formatted.hex}</div></>}
          {encoded && data !== undefined ? <><span>字节</span><div className="mono">{data.match(/[^\s]{2}/g)?.join(" ").toUpperCase()}</div></>
            : binary && <><span>BIN</span><div className="mono value-binary">{binary}</div></>}
        </div>}
        {failure && boolean && toggle && switchControl}
      </div>
      {write && !boolean && <div className="data-write" data-long={long}>
        <label>
          <Field ref={input as RefObject<never>} className="mono" aria-label={`详情${label}`} value={draft} readOnly={blocked}
            rows={mode ? Math.max(1, Math.min(4, Math.ceil(draft.length / 33))) : undefined}
            onFocus={() => { if (!blocked) setEdit({ ...(pending ?? start()), inline: false }); }}
            onChange={(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(event.target.value.replace(/[\r\n]/g, ""))} onKeyDown={editorKey} />
          {draftRaw !== undefined && bits <= 32 && <span className="mono">{entryHex(draftRaw, bits)}</span>}
        </label>
        <Button size="small" variant="contained" disabled={blocked || writeDisabled} onClick={() => void submit(draft)}>{pending?.writing ? "写入中…" : "写入"}</Button>
      </div>}
      {pending?.error && <div className="coe-read-failed" role="alert">{pending.error}</div>}
      {hint && <div className="data-meta">{hint}</div>}
      {bitNames && spec && <>
        <h4>位{write && <small>勾选后点写入</small>}</h4>
        <table className="data-bits"><tbody>{bitNames.slice(0, bits).map((name, bit) => {
          const source = write ? draftRaw : raw;
          const on = source === undefined ? undefined : Boolean(source & (1n << BigInt(bit)));
          return <tr key={bit} data-on={on}><td className="mono">{bit}</td><td>{name}</td><td>{write
            ? <input type="checkbox" checked={Boolean(on)} aria-label={`第 ${bit} 位 ${name}`} disabled={blocked || draftRaw === undefined}
                onChange={() => change(bitDraft(draftRaw!, bit, spec, draft))} />
            : on === undefined ? "—" : Number(on)}</td></tr>;
        })}</tbody></table>
      </>}
      {bitGrid && <Button size="small" className="value-bits-toggle" aria-expanded={bitsOpen} endIcon={<ChevronDownIcon />} onClick={() => setBitsOpen(!bitsOpen)}>按位修改</Button>}
      {bitGrid && <Collapse in={bitsOpen} unmountOnExit>
        <div className="image-bits value-bit-grid mono">{Array.from({ length: bits }, (_, i) => bits - 1 - i).map(bit => {
          const on = draftRaw === undefined ? undefined : Boolean(draftRaw & (1n << BigInt(bit)));
          return <button type="button" key={bit} data-on={on} aria-pressed={on} aria-label={`第 ${bit} 位`} disabled={blocked || on === undefined}
            onClick={() => change(bitDraft(draftRaw!, bit, spec, draft))}><small>{bit}</small>{on === undefined ? "—" : Number(on)}</button>;
        })}</div>
      </Collapse>}
      {(ciaIndex === 0x6060 || ciaIndex === 0x6061) && <>
        <h4>运行模式{write && <small>选择后点写入</small>}</h4><div className="value-mode-list">{cia402Modes.map(item => <button type="button" key={item.value}
          aria-pressed={(write ? draftRaw : raw) === BigInt(item.value)} disabled={blocked}
          onClick={() => change(String(item.value))}>{item.value} · {item.name}</button>)}</div>
      </>}
      {details.children}
    </Card>;
  }

  function selectRow() {
    if (edit?.writing) return;
    onSelect?.();
    focusRow();
  }

  if (tile) return <div ref={setChannel} className="pdo-channel" tabIndex={0} data-selected={selected} data-entry={id}
    data-error={Boolean(pending?.error)} title={[tile, title].join(" · ")} onKeyDown={rowKey} onClick={selectRow}>
    {switchControl}{!toggle && bitValue}<span className="channel-name">{tile}</span>{feedback}{chooser}
  </div>;

  // A long byte string ends on a whole byte; half a byte would read as a value of its own.
  const listValue = mode !== "ascii" && value && /^([\dA-F]{2} ){11}/i.test(value) ? `${value.slice(0, 29)} …` : value;
  return <tr ref={row} className="data-row value-row" data-value-row="" data-selected={selected} data-entry={id}
    tabIndex={0} onKeyDown={rowKey} onClick={selectRow} onDoubleClick={event => {
      if (!boolean && !pending?.inline && !(event.target as HTMLElement).closest("input")) open();
    }}>
    {before}
    <td className="value-cell" data-editable={Boolean(write)}
      data-error={Boolean(pending?.error)} title={title || undefined} onClick={event => {
        if ((event.target as HTMLElement).closest("input")) { event.stopPropagation(); return; }
        if (!boolean && write) { event.stopPropagation(); selectRow(); open(); }
      }}>
      <div className="cell-value" data-format={pending?.inline || boolean || failure || formatted?.decimal === undefined ? "full" : encoded ? "encoded" : "number"}>
        {pending?.inline && !boolean ? <input ref={input} autoFocus className={`value-input ${mode === "ascii" ? "" : "mono"}`}
          aria-label={label} aria-invalid={Boolean(pending.error)} value={pending.draft} readOnly={blocked} onKeyDown={editorKey}
          onFocus={event => { if (pending.select) event.target.select(); }}
          onChange={event => change(event.target.value, true)} />
          : boolean ? <>{switchControl}{bitValue}{failure && <span className="failed-text">{failure}</span>}</>
          : failure ? <span className="failed-text">{failure}</span> : <>
            {!encoded && <span className={`${mode === "ascii" ? "" : "mono value-decimal"}${mark}`} data-missing={value === undefined}>{listValue ?? "—"}</span>}
            {(encoded || formatted?.decimal !== undefined) && formatted?.hex && <span className={`mono value-hex${encoded ? mark : ""}`}>{formatted.hex}</span>}
            {meaning && <span className="value-description">{meaning}</span>}
          </>}
        {feedback}
      </div>
      {chooser}
    </td>
    {after}
  </tr>;
}

import { useEffect, useRef, useState, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";
import { Button, CircularProgress, Paper, Popper } from "@mui/material";
import { Check, ExpandMore } from "@mui/icons-material";
import { cia402BitNames, cia402Description, cia402Modes } from "./cia402";
import { entryHex, formatEntryValue, integerKind, parseDraft, parseSdoString, type StringMode, type ValueSpec } from "./valueCodec";

export type EditorValue = { raw: bigint; data?: string } | { data: string };
export type CellEdit = {
  id: string; draft: string; error?: string; writing?: boolean; select?: boolean; height?: number;
  original?: { draft: string; value: EditorValue };
};
type EditState = {
  edit: CellEdit | undefined;
  setEdit: Dispatch<SetStateAction<CellEdit | undefined>>;
};

export function booleanWriteValue(current: boolean | undefined, key: string) {
  if (key === "0" || key === "1") return key;
  if (current === undefined || (key !== " " && key !== "click")) return undefined;
  return current ? "0" : "1";
}

export function ValueEditor({ id, edit, setEdit, spec, mode, raw, data, text, readError, readReason, hint, label, ciaIndex, currentMode,
  toggle, changed, write, before, after, className = "" }: EditState & {
    id: string;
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
    toggle?: boolean;
    changed?: boolean;
    write?: (value: EditorValue) => Promise<string | undefined>;
    before: ReactNode;
    after?: ReactNode;
    className?: string;
  }) {
  const row = useRef<HTMLTableRowElement>(null);
  const cell = useRef<HTMLTableCellElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [success, setSuccess] = useState(false);
  const successTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(successTimer.current), []);

  const pending = edit?.id === id ? edit : undefined;
  const formatted = raw !== undefined && spec ? formatEntryValue(raw, spec) : undefined;
  const value = text ?? formatted?.decimal ?? formatted?.hex;
  const boolean = spec?.bit_length === 1 || spec?.data_type === "BOOL";
  const modeList = ciaIndex === 0x6060 || ciaIndex === 0x6061;
  const bitNames = cia402BitNames(ciaIndex, currentMode);
  const bits = spec?.bit_length ?? 0;
  const kind = spec && integerKind(spec);
  const writable = Boolean(write);
  const blocked = !writable || Boolean(edit?.writing);
  const parsed = pending && spec && !mode ? parseDraft(pending.draft, spec) : undefined;
  const draftRaw = parsed && "raw" in parsed ? parsed.raw : undefined;
  const showBits = !boolean && !modeList && (kind || bitNames) && [8, 16, 32].includes(bits);
  const displayed = raw !== undefined && boolean && !readError ? raw !== 0n : undefined;
  const chooseBit = boolean && pending && !pending.writing;
  const action = !writable || !boolean ? undefined : (displayed === undefined
    ? "当前值未知，点击开关或按空格选择写 0 或写 1" : `点击开关或按空格写入 ${displayed ? 0 : 1}`)
    + "，F2 / Enter 选择，按 0 / 1 直接写入";
  const focusRow = () => row.current?.focus({ preventScroll: true });

  function change(draft: string) {
    setEdit({ id, draft, height: pending?.height, original: pending?.original });
  }

  function cancel() {
    if (pending?.writing) return;
    setEdit(undefined);
    focusRow();
  }

  async function submit(draft: string) {
    if (!write || edit?.writing || !spec) return;
    const original = pending?.original;
    const result = original?.draft === draft ? original.value : mode ? parseSdoString(draft, mode) : parseDraft(draft, spec);
    if ("error" in result) {
      setEdit({ id, draft, error: result.error, height: pending?.height, original });
      return;
    }
    setSuccess(false);
    clearTimeout(successTimer.current);
    const writing = { id, draft, writing: true, height: pending?.height, original };
    setEdit(writing);
    const error = await write(result);
    if (!row.current) return;
    setEdit(current => current !== writing ? current : error ? { ...writing, writing: false, error } : undefined);
    if (!error) {
      setSuccess(true);
      successTimer.current = setTimeout(() => setSuccess(false), 1500);
      focusRow();
    }
  }

  function open(initial?: string) {
    if (blocked || pending) return;
    if (boolean) {
      const next = booleanWriteValue(displayed, initial ?? "click");
      if (next === undefined) setEdit({ id, draft: "" });
      else void submit(next);
      return;
    }
    const draft = raw !== undefined && spec ? formatEntryValue(raw, spec, true).decimal ?? value ?? "" : value ?? "";
    const source = raw !== undefined ? { raw, data } : data !== undefined ? { data } : undefined;
    setEdit({ id, draft: initial ?? draft, select: initial === undefined,
      original: source && value !== undefined ? { draft, value: source } : undefined,
      height: cell.current?.firstElementChild?.getBoundingClientRect().height });
  }

  function rowKey(event: KeyboardEvent<HTMLTableRowElement>) {
    if (event.target !== event.currentTarget && !(event.target as HTMLElement).matches(".value-switch")) return;
    if (event.repeat && (boolean || event.key === "Enter" || event.key === "F2")) {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape" && pending) {
      event.preventDefault();
      cancel();
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      if (edit?.writing) return;
      event.preventDefault();
      const rows = Array.from(row.current?.closest("table")?.querySelectorAll<HTMLTableRowElement>("tr[data-value-row]") ?? []);
      const target = rows[rows.indexOf(event.currentTarget) + (event.key === "ArrowUp" ? -1 : 1)];
      if (target) {
        setEdit(undefined);
        target.focus();
      }
    } else if (event.key === "Enter" || event.key === "F2" || (boolean && event.key === " ")) {
      if (blocked) return;
      event.preventDefault();
      if (pending) input.current?.focus();
      else if (boolean) open(event.key);
      else open();
    } else if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1 && !blocked) {
      if (boolean && event.key !== "0" && event.key !== "1") return;
      event.preventDefault();
      if (boolean && pending) void submit(event.key);
      else open(event.key);
    }
  }

  function editorKey(event: KeyboardEvent<HTMLElement>) {
    if (event.repeat && (boolean || event.key === "Enter")) {
      event.preventDefault();
    } else if (boolean && !event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "0" || event.key === "1")) {
      event.preventDefault();
      void submit(event.key);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    } else if (event.key === "Enter" && event.target === input.current && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      if (pending) void submit(pending.draft);
    }
  }

  const description = raw !== undefined ? cia402Description(ciaIndex, raw) : undefined;
  const draftDescription = draftRaw !== undefined ? cia402Description(ciaIndex, draftRaw) : undefined;
  const showSuccess = success && !pending;
  const failure = readError && `读取失败：${readReason ?? readError}`;
  return <tr ref={row} className={`data-row value-row ${className}`} data-value-row="" data-active={Boolean(pending) || undefined}
    tabIndex={0} onKeyDown={rowKey} onClick={event => {
      if (!(event.target as HTMLElement).closest("button, input")) {
        if (!edit?.writing && edit?.id !== id) setEdit(undefined);
        focusRow();
      }
    }}>
    {before}
    <td ref={cell} className="value-cell" data-editable={writable || undefined} data-changed={changed || undefined}
      data-feedback={Boolean(pending?.writing || showSuccess) || undefined}
      data-error={Boolean(pending?.error) || undefined}
      title={[readError, hint, action].filter(Boolean).join(" · ") || undefined} onClick={event => {
        event.stopPropagation();
        if (pending) return;
        focusRow();
        if (writable && !boolean) open();
        else if (!edit?.writing) setEdit(undefined);
      }}>
      <div className="cell-value" style={{ minHeight: pending?.height }}>
        {pending && !boolean ? <>
          <input ref={input} autoFocus className={`value-input ${mode === "ascii" ? "" : "mono"}`}
            aria-label={label} aria-invalid={Boolean(pending.error)} value={pending.draft}
            readOnly={pending.writing || !writable} onKeyDown={editorKey}
            onFocus={event => { if (pending.select) event.target.select(); }}
            onChange={event => change(event.target.value)} />
          {modeList && <ExpandMore className="value-mode-arrow" />}
        </> : boolean ? <>
          {toggle ? <button type="button" className="value-switch" role={displayed === undefined ? undefined : "switch"}
            aria-label={[label, action ?? hint].filter(Boolean).join("，")} aria-checked={displayed} disabled={blocked || Boolean(pending)}
            data-on={displayed === true} data-missing={displayed === undefined}
            onClick={event => { event.stopPropagation(); focusRow(); open("click"); }}><span /></button>
            : <span className="value-lamp" data-on={displayed === true} data-missing={displayed === undefined} />}
          <span className="mono">{displayed === undefined ? "—" : displayed ? "1" : "0"}</span>
          {failure && <span className="coe-read-failed">{failure}</span>}
        </> : <>
          <span className={readError ? "coe-read-failed" : mode === "ascii" ? "" : "mono"}
            data-missing={value === undefined && !readError || undefined}>{failure ?? value ?? "—"}</span>
          {formatted?.decimal !== undefined && formatted.hex && <span className="mono value-hex">{formatted.hex}</span>}
          {description && <span className="value-description">{description}</span>}
        </>}
        <span className="value-feedback" aria-live="polite">
          {pending?.writing ? <CircularProgress size={13} aria-label="写入中…" /> : showSuccess ? <Check aria-label="已写入" /> : null}
        </span>
      </div>
      {pending && (!boolean || chooseBit || pending.error) && <Popper open anchorEl={cell.current} placement="bottom-start"
        modifiers={[{ name: "offset", options: { offset: [0, 3] } }]} className="value-popper">
        <Paper className="value-popup" elevation={4} onClick={event => event.stopPropagation()} onKeyDown={editorKey}>
          {chooseBit ? <>
            {pending.error && <div className="value-editor-hint" data-error role="alert">{pending.error}</div>}
            <div className="value-popup-actions">
              <Button size="small" autoFocus disabled={blocked} onClick={() => void submit("0")}>写 0</Button>
              <Button size="small" disabled={blocked} onClick={() => void submit("1")}>写 1</Button>
            </div>
          </> : <>
          {modeList && <div className="value-mode-list">
            {cia402Modes.map(item => <button key={item.value} type="button" disabled={blocked}
              aria-pressed={draftRaw === BigInt(item.value)} onClick={() => { change(String(item.value)); input.current?.focus(); }}>
              {item.value} · {item.name}
            </button>)}
          </div>}
          {draftRaw !== undefined && (kind || bitNames) && <div className="value-draft-preview">
            <span className="mono">{boolean ? `写入 ${pending.draft}` : entryHex(draftRaw, bits)}</span>{draftDescription && <span>{draftDescription}</span>}
          </div>}
          {showBits && <div className="value-bit-groups">
            <span className="mono value-bit-label">{bits - 1}</span>
            {Array.from({ length: bits / 4 }, (_, group) => {
              const highest = bits - 1 - group * 4;
              return <div className="value-bits" key={highest}>{Array.from({ length: 4 }, (_, offset) => {
                const bit = highest - offset;
                const mask = 1n << BigInt(bit);
                const on = draftRaw !== undefined && Boolean(draftRaw & mask);
                const name = `第 ${bit} 位${bitNames?.[bit] ? ` · ${bitNames[bit]}` : ""}`;
                return <button className="mono value-bit" type="button" key={bit} title={name} aria-label={name} aria-pressed={on}
                  disabled={draftRaw === undefined || blocked} onClick={() => {
                    if (draftRaw === undefined) return;
                    const next = draftRaw ^ mask;
                    change(/^0x/i.test(pending.draft.trim()) ? entryHex(next, bits)
                      : (kind === "signed" ? BigInt.asIntN(bits, next) : next).toString());
                  }}>{draftRaw === undefined ? "—" : on ? "1" : "0"}</button>;
              })}</div>;
            })}
            <span className="mono value-bit-label">0</span>
          </div>}
          {bitNames && draftRaw !== undefined && <div className="value-set-bits">
            已置位：{bitNames.flatMap((name, bit) => draftRaw & (1n << BigInt(bit)) ? [`${bit} ${name}`] : []).join(" · ") || "—"}
          </div>}
          <div className="value-editor-hint" data-error={Boolean(pending.error)} role={pending.error ? "alert" : undefined}>
            {pending.error ?? `${mode === "octets" ? "十六进制字节" : mode === "ascii" ? "ASCII 文本"
              : "十进制或 0x 十六进制"} · Enter 写入 · Esc 取消`}
          </div>
          <div className="value-popup-actions">
            <Button size="small" variant="text" disabled={pending.writing} onClick={cancel}>取消</Button>
            <Button size="small" variant="contained" disabled={blocked}
              onClick={() => void submit(pending.draft)}>{pending.writing ? "写入中…" : "写入"}</Button>
          </div>
          </>}
        </Paper>
      </Popper>}
    </td>
    {after}
  </tr>;
}

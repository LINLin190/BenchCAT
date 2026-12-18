import { Fragment, useCallback, useEffect, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Box, Button, Card, TextField, Typography } from "@mui/material";
import { ExpandMore } from "@mui/icons-material";
import { bridgeRequest } from "./api";
import { EmptyState } from "./pageShared";
import { isSlaveStateUnknown } from "./slaveState";
import { hex, slaveInCycle, type CycleSnapshot, type PdoEntry, type SlaveInfo, type WorkbenchStatus } from "./types";
import { entryHex, formatEntryValue, parseDraft } from "./valueCodec";
import { ValueEditor } from "./ValueEditor";

type Run = <T>(operation: () => Promise<T>, success?: string) => Promise<T | undefined>;
type PdoMapping = { rx: PdoEntry[]; tx: PdoEntry[] };
export type PdoMappingState = PdoMapping | "loading" | "failed";

const byteBits = (bits: number) => `${Math.floor(bits / 8)}.${bits % 8}`;
const byteSize = (value?: number | null) => value == null ? "—" : `${value} B`;
const entryIndex = (entry: PdoEntry) => `${hex(entry.index)}:${entry.subindex.toString(16).toUpperCase().padStart(2, "0")}`;

function imageBytes(text?: string) {
  return text ? Uint8Array.from(text.match(/[0-9a-f]{2}/gi) ?? [], (pair) => parseInt(pair, 16)) : undefined;
}

// Decode little-endian bytes with bit offsets counted from bit 0 of byte 0.
function entryValue(image: Uint8Array, entry: PdoEntry) {
  const end = entry.bit_offset + entry.bit_length;
  if (end > image.length * 8) return undefined;
  let raw = 0n;
  for (let byte = Math.floor((end - 1) / 8); byte >= Math.floor(entry.bit_offset / 8); byte--) raw = (raw << 8n) | BigInt(image[byte]);
  raw = (raw >> BigInt(entry.bit_offset % 8)) & ((1n << BigInt(entry.bit_length)) - 1n);
  return formatEntryValue(raw, entry);
}

type Edit = { row: number; draft: string; error?: string; writing?: boolean };
type WriteEntry = (entry: PdoEntry, raw: bigint) => Promise<unknown>;

function PdoTable({ entries, image, writeEntry }: { entries: PdoEntry[]; image?: Uint8Array; writeEntry?: WriteEntry }) {
  const described = entries.some((entry) => entry.name || entry.data_type);
  const [edit, setEdit] = useState<Edit>();
  const widths = described ? [280, 128, 120, 88, 112, 64, 64] : [112, 128, 120, 64, 64];
  const columns = widths.length + 1;

  const submit = async (event: FormEvent, entry: PdoEntry, pending: Edit) => {
    event.preventDefault();
    if (!writeEntry || pending.writing) return;
    const parsed = parseDraft(pending.draft, entry);
    if ("error" in parsed) {
      setEdit({ ...pending, error: parsed.error });
      return;
    }
    const writing = { ...pending, writing: true, error: undefined };
    setEdit(writing);
    const result = await writeEntry(entry, parsed.raw);
    setEdit((current) => current !== writing ? current : result === undefined ? pending : undefined);
  };

  return <table className="data-table">
    <colgroup>{widths.map((width, i) => <col key={i} style={{ width }} />)}<col /></colgroup>
    <thead><tr>
      <th scope="col">{described ? "名称" : "索引"}</th>
      <th scope="col" className="data-number">在线值</th><th scope="col" />
      {described && <><th scope="col">类型</th><th scope="col">索引</th></>}
      <th scope="col" className="data-number">偏移</th><th scope="col" className="data-number">大小</th><th scope="col" />
    </tr></thead>
    <tbody>{entries.map((entry, i) => {
      const gap = entry.index === 0;
      const index = entryIndex(entry);
      const value = !gap && image ? entryValue(image, entry) : undefined;
      const pending = edit?.row === i ? edit : undefined;
      const editable = Boolean(writeEntry) && !gap;
      const open = () => {
        if (!pending && !edit?.writing) setEdit({ row: i, draft: value?.decimal ?? value?.hex ?? "" });
      };
      const decimal = gap ? "" : pending ? pending.draft : value ? value.decimal ?? "" : "—";
      const name = entry.name || "—";
      return <Fragment key={i}>
        {(i === 0 || entries[i - 1].pdo_index !== entry.pdo_index) && <tr className="pdo-group">
          <td colSpan={columns}><span className="mono">{hex(entry.pdo_index)}</span>{entry.pdo_name && <span className="pdo-group-name">{entry.pdo_name}</span>}</td>
        </tr>}
        <tr className={gap ? "data-row pdo-gap" : "data-row"} tabIndex={editable ? 0 : undefined}
          onKeyDown={editable ? (event) => { if (event.key === "Enter") { event.preventDefault(); open(); } } : undefined}>
          {described ? <td className="data-name" title={gap ? undefined : entry.name}>{gap ? "(填充)" : name}</td>
            : <td className={gap ? "pdo-index" : "mono pdo-index"}>{gap ? "(填充)" : index}</td>}
          <td className="mono data-number data-decimal" data-editable={editable || undefined} data-editing={Boolean(pending) || undefined}
            data-missing={!gap && !value && !pending || undefined} onClick={editable ? open : undefined} title={decimal}>{decimal}</td>
          <td className="mono data-hex" title={value?.hex}>{value?.hex}</td>
          {described && <><td>{gap ? "" : entry.data_type || "—"}</td><td className="mono pdo-index">{gap ? "" : index}</td></>}
          <td className="mono data-number">{byteBits(entry.bit_offset)}</td>
          <td className="mono data-number">{byteBits(entry.bit_length)}</td><td />
        </tr>
        {pending && <tr className="data-editor"><td colSpan={columns}>
          <ValueEditor spec={entry} draft={pending.draft} error={pending.error} writing={pending.writing}
            label={`写入 ${entry.name || index}`} onChange={(draft) => setEdit({ row: i, draft })}
            onWrite={(event) => void submit(event, entry, pending)} onCancel={() => setEdit(undefined)} />
        </td></tr>}
      </Fragment>;
    })}</tbody>
  </table>;
}

function ProcessImage({ raw, image, children }: { raw?: string; image?: Uint8Array; children?: ReactNode }) {
  const text = image && Array.from(image, (byte, i) => {
    const separator = i === 0 ? "" : i % 4 === 0 ? "  " : " ";
    return separator + byte.toString(16).toUpperCase().padStart(2, "0");
  }).join("");
  return <div className="process-image">
    <span className="process-image-label">过程映像</span>
    <span className={text ? "mono process-image-bytes" : "process-image-empty"}>{text || (raw ? "数据已失效" : "尚无周期数据")}</span>
    {children}
  </div>;
}

export function ProcessDataPage({ slave, status, snapshot, run, actionsHost, mappingKey, mappingState, readAttempts, onMapping }: {
  slave?: SlaveInfo;
  status: WorkbenchStatus;
  snapshot?: CycleSnapshot;
  run: Run;
  actionsHost: HTMLElement | null;
  mappingKey: string;
  mappingState?: PdoMappingState;
  readAttempts: RefObject<Set<string>>;
  onMapping: (key: string, state: PdoMappingState) => void;
}) {
  const [output, setOutput] = useState("");
  const [bytesExpanded, setBytesExpanded] = useState(false);
  const position = slave?.position;
  const knownState = slave && !isSlaveStateUnknown(slave) ? slave.state : undefined;
  const canRead = knownState === 2 || knownState === 4 || knownState === 8;
  const load = useCallback(async () => {
    if (position === undefined || !canRead || mappingState === "loading") return;
    readAttempts.current.add(mappingKey);
    onMapping(mappingKey, "loading");
    const mapping = await run(() => bridgeRequest<PdoMapping>("pdo_mapping", { position }));
    onMapping(mappingKey, mapping ?? "failed");
  }, [position, canRead, mappingState, mappingKey, onMapping, readAttempts, run]);

  useEffect(() => {
    if (canRead && mappingState === undefined && !readAttempts.current.has(mappingKey)) void load();
  }, [canRead, mappingState, mappingKey, readAttempts, load]);

  const actions = actionsHost && createPortal(
    <Button size="small" variant="outlined" disabled={!canRead || mappingState === "loading"} onClick={load}>重新读取映射</Button>, actionsHost);
  if (!slave) return <>{actions}<EmptyState text="选择从站后查看其过程数据" /></>;

  const inCycle = slaveInCycle(status, slave.position);
  const index = slave.position - 1;
  const inputInvalid = snapshot?.input_valid?.[index] === false;
  const rawInput = snapshot?.inputs?.[index];
  const rawOutput = snapshot?.outputs?.[index];
  const inputImage = inCycle && !inputInvalid ? imageBytes(rawInput) : undefined;
  const outputImage = inCycle ? imageBytes(rawOutput) : undefined;
  const notice = !inCycle ? "从站未在周期通信中，没有在线值。在“概览”页将从站切换到 SAFEOP 或 OP 后显示。"
    : inputInvalid ? "总线报告该从站的输入数据无效，在线值暂不显示。"
    : knownState === 4 ? "从站处于 SAFEOP：输入值有效；输出可以写入，但从站在 OP 之前不会执行输出。" : undefined;

  const outputDigits = output.replace(/\s+/g, "");
  const outputBytes = /^([0-9a-fA-F]{2})+$/.test(outputDigits) ? outputDigits.length / 2 : undefined;
  const lengthMismatch = slave.output_size != null && outputBytes !== undefined && outputBytes !== slave.output_size;

  const writeEntry: WriteEntry = (entry, raw) => {
    const decimal = formatEntryValue(raw, entry).decimal ?? raw.toString();
    const hexText = entryHex(raw, entry.bit_length);
    return run(() => bridgeRequest("set_output_entry", {
      position: slave.position, bit_offset: entry.bit_offset, bit_length: entry.bit_length, value: hexText.slice(2),
    }), `从站 ${slave.position} · ${entry.name || entryIndex(entry)} 已写入 ${decimal} (${hexText})`);
  };

  const mapping = typeof mappingState === "object" ? mappingState : undefined;
  const mappingMessage = mappingState === "loading" ? "正在读取映射…"
    : knownState === 1 ? "从站处于 INIT，无法读取映射。切换到 PREOP 后自动读取。"
    : mappingState === "failed" ? "未能读取映射" : !mapping ? "尚未读取映射" : undefined;
  const body = (entries?: PdoEntry[], image?: Uint8Array, write?: WriteEntry) => mappingMessage || !entries?.length
    ? <Typography className="pdo-empty">{mappingMessage ?? "没有映射条目"}</Typography>
    : <PdoTable key={write ? "writable" : "read-only"} entries={entries} image={image} writeEntry={write} />;

  return <>
    {actions}
    <div className="process-panels">
      {notice && <div className="process-notice" data-warn={inCycle && inputInvalid}>{notice}</div>}
      <Card className="process-card">
        <Box className="panel-head"><Typography className="panel-head-title">输入 · TxPDO</Typography><span className="mono process-size">{byteSize(slave.input_size)}</span></Box>
        {body(mapping?.tx, inputImage)}
        <ProcessImage raw={rawInput} image={inputImage} />
      </Card>
      <Card className="process-card">
        <Box className="panel-head"><Typography className="panel-head-title">输出 · RxPDO</Typography><span className="mono process-size">{byteSize(slave.output_size)}</span></Box>
        {body(mapping?.rx, outputImage, inCycle ? writeEntry : undefined)}
        <ProcessImage raw={rawOutput} image={outputImage}>
          <Button size="small" variant="text" className="process-byte-toggle" aria-expanded={bytesExpanded} endIcon={<ExpandMore />} onClick={() => setBytesExpanded(!bytesExpanded)}>按字节写入</Button>
        </ProcessImage>
        {bytesExpanded && <div className="process-byte-editor">
          <TextField fullWidth size="small" placeholder="例如 0F 00 00 00 …" value={output} onChange={(e) => setOutput(e.target.value)}
            error={lengthMismatch} helperText={lengthMismatch ? `长度不符：需要 ${slave.output_size} 字节，当前 ${outputBytes} 字节` : undefined}
            inputProps={{ className: "mono", "aria-label": "按字节写入输出" }} />
          <Button size="small" variant="contained" disabled={!inCycle || !slave.output_size || !output.trim() || lengthMismatch}
            onClick={() => run(() => bridgeRequest("set_output", { position: slave.position, data: output }), `从站 ${slave.position} 的输出已发送`)}>写入</Button>
        </div>}
      </Card>
    </div>
  </>;
}

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type Dispatch, type RefObject, type ReactNode, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { Button, Card, TextField } from "@mui/material";
import { ExpandMore } from "@mui/icons-material";
import { BridgeRequestError, bridgeRequest } from "./api";
import { cia402Index, isCia402 } from "./cia402";
import { cycleStore } from "./cycleStore";
import { EmptyState } from "./pageShared";
import { isSlaveStateUnknown } from "./slaveState";
import { hex, slaveInCycle, stateLabel, type PdoEntry, type PdoMapping, type SlaveInfo, type WorkbenchStatus } from "./types";
import { entryHex, formatEntryValue, formatSdoString, littleEndianHex, littleEndianValue, parseSdoString, type StringMode } from "./valueCodec";
import { ValueEditor, type CellEdit, type EditorValue } from "./ValueEditor";

type Run = <T>(operation: () => Promise<T>, success?: string) => Promise<T | undefined>;
export type PdoMappingState = PdoMapping | "loading" | "failed" | "writing";

const byteBits = (bits: number) => `${Math.floor(bits / 8)}.${bits % 8}`;
const byteSize = (value?: number | null) => value == null ? "—" : `${value} B`;
const entryIndex = (entry: PdoEntry) => `${hex(entry.index)}:${entry.subindex.toString(16).toUpperCase().padStart(2, "0")}`;

function imageBytes(text?: string) {
  return text ? Uint8Array.from(text.match(/[0-9a-f]{2}/gi) ?? [], (pair) => parseInt(pair, 16)) : undefined;
}

// Decode little-endian bytes with bit offsets counted from bit 0 of byte 0.
function entryRaw(image: Uint8Array | undefined, entry: PdoEntry) {
  const end = entry.bit_offset + entry.bit_length;
  if (!image || entry.bit_length < 1 || end > image.length * 8) return undefined;
  let raw = 0n;
  for (let byte = Math.floor((end - 1) / 8); byte >= Math.floor(entry.bit_offset / 8); byte--) raw = (raw << 8n) | BigInt(image[byte]);
  return (raw >> BigInt(entry.bit_offset % 8)) & ((1n << BigInt(entry.bit_length)) - 1n);
}

function stringMode(entry: PdoEntry): StringMode | undefined {
  return entry.data_type === "STRING" ? "ascii" : entry.data_type === "OCTET_STRING" || entry.data_type === "WSTRING" ? "octets" : undefined;
}

function ProcessImage({ raw, image }: { raw?: string; image?: Uint8Array }) {
  const text = image && Array.from(image, (byte, i) => {
    const separator = i === 0 ? "" : i % 4 === 0 ? "  " : " ";
    return separator + byte.toString(16).toUpperCase().padStart(2, "0");
  }).join("");
  return <div className="process-image">
    <span className="process-image-label">过程映像</span>
    <span className={text ? "mono process-image-bytes" : "process-image-empty"}>{text || (raw ? "数据已失效" : "尚无周期数据")}</span>
  </div>;
}

export function ProcessDataPage({ slave, status, run, actionsHost, mappingKey, version, mappingState, readAttempts, onMapping }: {
  slave?: SlaveInfo;
  status: WorkbenchStatus;
  run: Run;
  actionsHost: HTMLElement | null;
  mappingKey: string;
  version: number;
  mappingState?: PdoMappingState;
  readAttempts: RefObject<Set<string>>;
  onMapping: (key: string, version: number, state?: PdoMappingState) => void;
}) {
  const [bytesWriting, setBytesWriting] = useState(false);
  const [edit, setEdit] = useState<CellEdit>();
  const position = slave?.position;
  const knownState = slave && !isSlaveStateUnknown(slave) ? slave.state : undefined;
  const canRead = knownState === 2 || knownState === 4 || knownState === 8;
  const mappingBusy = mappingState === "loading" || mappingState === "writing";
  const load = useCallback(async () => {
    if (position === undefined || !canRead || mappingBusy) return;
    readAttempts.current.add(mappingKey);
    onMapping(mappingKey, version, "loading");
    const mapping = await run(async () => {
      try {
        return await bridgeRequest<PdoMapping>("pdo_mapping", { position });
      } catch (error) {
        if (error instanceof BridgeRequestError && error.code === "PAGE_CHANGED") return "cancelled" as const;
        throw error;
      }
    });
    if (mapping === "cancelled") {
      readAttempts.current.delete(mappingKey);
      onMapping(mappingKey, version, undefined);
    } else onMapping(mappingKey, version, mapping ?? "failed");
  }, [position, canRead, mappingBusy, mappingKey, version, onMapping, readAttempts, run]);

  useEffect(() => {
    if (canRead && mappingState === undefined && !readAttempts.current.has(mappingKey)) void load();
  }, [canRead, mappingState, mappingKey, readAttempts, load]);

  const blockedState = knownState === 1 ? "INIT" : knownState === 3 ? "BOOT" : undefined;
  const actions = actionsHost && createPortal(
    <span title={blockedState && `当前为 ${blockedState}，切换到 PREOP 后才能读取映射`}>
      <Button size="small" variant="outlined" disabled={!canRead || mappingBusy || Boolean(edit?.writing) || bytesWriting} onClick={() => {
        setEdit(undefined);
        void load();
      }}>刷新映射</Button>
    </span>, actionsHost);
  if (!slave) return <>{actions}<EmptyState text="在左侧选择从站后查看过程数据" /></>;

  if (blockedState && typeof mappingState !== "object") return <>
    {actions}
    <div className="process-notice">当前为 {blockedState}，切换到 PREOP 后自动读取映射，切换到 OP 后显示在线值</div>
  </>;

  return <>
    {actions}
    <ProcessDataPanels slave={slave} inCycle={slaveInCycle(status, slave.position)} knownState={knownState}
      mappingState={mappingState} run={run} edit={edit} setEdit={setEdit} bytesWriting={bytesWriting} setBytesWriting={setBytesWriting} />
  </>;
}

function ProcessDataPanels({ slave, inCycle, knownState, mappingState, run, edit, setEdit, bytesWriting, setBytesWriting }: {
  slave: SlaveInfo; inCycle: boolean; knownState?: number; mappingState?: PdoMappingState; run: Run;
  edit?: CellEdit; setEdit: Dispatch<SetStateAction<CellEdit | undefined>>;
  bytesWriting: boolean; setBytesWriting: (writing: boolean) => void;
}) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [output, setOutput] = useState("");
  const [bytesExpanded, setBytesExpanded] = useState(false);
  const index = slave.position - 1;
  const inputInvalid = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.snapshot()?.input_valid?.[index] === false);
  const rawInput = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.snapshot()?.inputs?.[index]);
  const rawOutput = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.snapshot()?.outputs?.[index]);
  const inputImage = inCycle && !inputInvalid ? imageBytes(rawInput) : undefined;
  const outputImage = inCycle ? imageBytes(rawOutput) : undefined;
  const mapping = typeof mappingState === "object" ? mappingState : undefined;
  const notice = !inCycle && (knownState === 2 || knownState === 4) ? (mapping && "切换到 OP 后显示在线值")
    : !inCycle ? (knownState === 1 || knownState === 3 ? `当前为 ${stateLabel(knownState)}，切换到 OP 后显示在线值` : "从站未在周期通信中")
    : inputInvalid ? "该从站输入数据无效，未显示在线值"
    : knownState === 4 && inputImage ? "当前为 SAFEOP，输入有效，输出可写入并在 OP 后生效"
    : knownState === 4 && !outputImage ? "切换到 OP 后显示在线值" : undefined;

  const outputBytes = output.match(/[\da-f]{2}/gi)?.length ?? 0;
  const parsedOutput = parseSdoString(output, "octets");
  const outputError = "error" in parsedOutput ? parsedOutput.error : outputBytes !== slave.output_size ? "长度不符" : "";

  const writeEntry = async (entry: PdoEntry, value: EditorValue) => {
    let raw: bigint;
    let display: string;
    if (!("raw" in value)) {
      if (value.data.length * 4 > entry.bit_length) return `超出 ${entry.bit_length} 位范围`;
      raw = littleEndianValue(value.data.padEnd(Math.ceil(entry.bit_length / 8) * 2, "0"), entry.bit_length) ?? 0n;
      display = formatSdoString(value.data, stringMode(entry)!);
    } else {
      raw = value.raw;
      display = formatEntryValue(raw, entry).decimal ?? entryHex(raw, entry.bit_length);
    }
    const hexText = entryHex(raw, entry.bit_length);
    let reason = "未能写入输出变量";
    const result = await run(async () => {
      try {
        return await bridgeRequest("set_output_entry", {
          position: slave.position, bit_offset: entry.bit_offset, bit_length: entry.bit_length, value: hexText.slice(2),
        }, { successText: `${entry.name || entryIndex(entry)} 已写入 ${display}` });
      } catch (error) {
        if (error instanceof BridgeRequestError) reason = error.message;
        throw error;
      }
    });
    return result === undefined ? reason : undefined;
  };

  const cia402 = isCia402(mapping?.device_type, mapping ? [...mapping.rx, ...mapping.tx] : []);
  const modes = new Map<number, number>();
  if (cia402) {
    for (const [entries, image] of [[mapping?.rx, outputImage], [mapping?.tx, inputImage]] as const) {
      for (const entry of entries ?? []) {
        if (cia402Index(entry.index, entry.subindex, cia402) !== 0x6061) continue;
        const raw = entryRaw(image, entry);
        if (raw !== undefined) modes.set(entry.index - 0x6061, Number(BigInt.asIntN(entry.bit_length, raw)));
      }
    }
  }
  const mappingMessage = mappingState === "writing" ? "正在写入 PDO 映射…"
    : mappingState === "loading" ? "正在读取映射…"
    : mappingState === "failed" ? "未能读取映射" : !mapping ? "尚未读取映射" : undefined;

  function rows(entries: PdoEntry[] | undefined, image: Uint8Array | undefined, outputSection: boolean) {
    if (mappingMessage || !entries?.length) return <tr><td colSpan={6} className="pdo-empty">{mappingMessage ?? "没有映射条目"}</td></tr>;
    return entries.map((entry, i) => {
      const gap = entry.index === 0;
      const raw = gap ? undefined : entryRaw(image, entry);
      const ciaIndex = cia402Index(entry.index, entry.subindex, cia402);
      const mode = stringMode(entry);
      const data = raw !== undefined && mode ? littleEndianHex(raw, entry.bit_length) : undefined;
      const text = data !== undefined && mode ? formatSdoString(data, mode) : undefined;
      const name = entry.name || "—";
      const address = entryIndex(entry);
      const writable = outputSection && inCycle && !bytesWriting && entry.bit_length >= 1 && entry.bit_length <= 64;
      const after = <>
        <td>{gap ? "" : entry.data_type || "—"}</td><td className="mono pdo-index">{gap ? "" : address}</td>
        <td className="mono data-number">{byteBits(entry.bit_offset)}</td><td className="mono data-number">{byteBits(entry.bit_length)}</td>
      </>;
      const id = `${outputSection ? "rx" : "tx"}:${i}`;
      return <Fragment key={id}>
        {(i === 0 || entries[i - 1].pdo_index !== entry.pdo_index) && <tr className="pdo-group">
          <td colSpan={6}><span className="mono">{hex(entry.pdo_index)}</span>{entry.pdo_name && <span className="pdo-group-name">{entry.pdo_name}</span>}</td>
        </tr>}
        {gap ? <tr className="data-row pdo-gap"><td>（填充）</td><td />{after}</tr>
          : <ValueEditor id={id} edit={edit} setEdit={setEdit} spec={entry} mode={mode} raw={mode ? undefined : raw} data={data} text={text}
            label={`写入 ${entry.name || address}`} ciaIndex={ciaIndex}
            currentMode={ciaIndex === undefined ? undefined : modes.get(entry.index - ciaIndex)}
            toggle={outputSection} hint={outputSection && !inCycle ? "周期通信中可写入" : undefined}
            write={writable ? value => writeEntry(entry, value) : undefined}
            before={<td className="data-name" title={entry.name}>{name}</td>} after={after} />}
      </Fragment>;
    });
  }

  const section = (title: string, size: number | null | undefined, entries: PdoEntry[] | undefined,
    image: Uint8Array | undefined, raw: string | undefined, extra?: ReactNode, outputSection = false) =>
    <tbody>
      <tr className="pdo-section"><td colSpan={6}><div className="pdo-section-head">
        <strong>{title}</strong><span className="mono process-size">{byteSize(mapping && slave.pdo_size_source !== "unknown" ? size : undefined)}</span>{extra}
      </div></td></tr>
      {rows(entries, image, outputSection)}
      {outputSection && inCycle && Boolean(slave.output_size) && bytesExpanded && <tr><td className="process-byte-cell" colSpan={6}>
        <div className="process-byte-editor">
          <TextField fullWidth size="small" placeholder="例如 0F 00 00 00 …" value={output} onChange={event => setOutput(event.target.value)}
            disabled={bytesWriting} error={Boolean(outputError)}
            helperText={`已输入 ${outputBytes} / ${slave.output_size} B${outputError ? ` · ${outputError}` : ""}`}
            inputProps={{ className: "mono", "aria-label": "按字节写入输出" }} />
          <Button size="small" variant="contained" disabled={Boolean(outputError || edit?.writing || bytesWriting)}
            onClick={async () => {
              setEdit(undefined);
              setBytesWriting(true);
              try {
                const successText = `从站 ${slave.position} 输出已写入`;
                await run(() => bridgeRequest("set_output", { position: slave.position, data: output.replace(/\s+/g, "") }, { successText }), successText);
              } finally {
                if (mounted.current) setBytesWriting(false);
              }
            }}>{bytesWriting ? "写入中…" : "写入"}</Button>
        </div>
      </td></tr>}
      <tr><td className="process-image-cell" colSpan={6}><ProcessImage raw={raw} image={image} /></td></tr>
    </tbody>;

  return (
    <div className="process-panels">
      {notice && <div className="process-notice" data-warn={inCycle && inputInvalid}>{notice}</div>}
      <Card className="process-card">
        <table className="data-table pdo-table">
          <colgroup><col /><col style={{ width: "38%" }} /><col style={{ width: 84 }} /><col style={{ width: 106 }} /><col style={{ width: 60 }} /><col style={{ width: 60 }} /></colgroup>
          <thead><tr>
            <th scope="col">名称</th><th scope="col">在线值</th><th scope="col">类型</th><th scope="col">索引</th>
            <th scope="col" className="data-number">偏移</th><th scope="col" className="data-number">大小</th>
          </tr></thead>
          {section("输入 · TxPDO", slave.input_size, mapping?.tx, inputImage, rawInput)}
          {section("输出 · RxPDO", slave.output_size, mapping?.rx, outputImage, rawOutput,
            inCycle && Boolean(slave.output_size) && <Button size="small" variant="text" className="process-byte-toggle" aria-expanded={bytesExpanded} endIcon={<ExpandMore />}
              onClick={() => {
                if (!bytesExpanded) setOutput(formatSdoString(rawOutput ?? "", "octets"));
                setBytesExpanded(!bytesExpanded);
              }}>按字节写入</Button>, true)}
        </table>
      </Card>
    </div>
  );
}

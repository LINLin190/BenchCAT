import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Button, Card, Collapse, Tab, Tabs, TextField } from "@mui/material";
import { ChevronDownIcon, ErrorIcon, WarningIcon } from "./lineIcons";
import { BridgeRequestError, bridgeRequest } from "./api";
import { cia402Index, isCia402 } from "./cia402";
import { cycleStore } from "./cycleStore";
import { CurveDock } from "./CurveDock";
import { curveStore, eligible, traceFor } from "./curveStore";
import { EmptyState, RegisterDetailsPanel, searchIcon } from "./pageShared";
import { jumpView, matchesEntry, pdoId, submitOnEnter, useDataView, type DataNavigation } from "./dataView";
import { blockedDrive, PdoAssignmentBar, PdoAssignmentView, PdoPresets, usePdoAssignment, type Assign } from "./PdoAssignment";
import { isSlaveStateUnknown } from "./slaveState";
import type { RequestSlaveState } from "./QuickEepromFlashDialog";
import { alStatusInfo } from "./alStatus";
import { hex, slaveInCycle, stateLabel, type CoeDictionary, type PdoEntry, type PdoMapping, type SlaveInfo, type WorkbenchStatus } from "./types";
import { entryHex, followImage, formatEntryValue, formatSdoString, littleEndianHex, littleEndianValue, parseSdoString, type StringMode } from "./valueCodec";
import { ValueEditor, type EditorValue, type ValueEditorProps } from "./ValueEditor";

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

/** Padding (index 0) keeps its place in the full list; a search leaves it out. */
export function pdoRows(entries: PdoEntry[], query: string, details = false) {
  const rows: { entries: PdoEntry[]; channels: boolean }[] = [];
  for (let i = 0; i < entries.length;) {
    const first = entries[i++];
    if (!first.index) {
      if (!query) rows.push({ entries: [first], channels: false });
      continue;
    }
    const run = [first];
    if (first.bit_length === 1) {
      while (i < entries.length) {
        const next = entries[i];
        if (next.pdo_index !== first.pdo_index || next.index !== first.index || next.bit_length !== 1
          || next.bit_offset !== first.bit_offset + run.length) break;
        run.push(next);
        i++;
      }
    }
    // Group before filtering so a search hit keeps its channel controls.
    const visible = run.filter(entry => matchesEntry(entry.index, entry.subindex, entry.name ?? "", entry.data_type ?? "", query));
    const channels = run.length >= 4;
    const width = channels ? (details ? 2 : 4) : 1;
    for (let j = 0; j < visible.length; j += width) rows.push({ entries: visible.slice(j, j + width), channels });
  }
  return rows;
}

function ImagePosition({ entry, image }: { entry: PdoEntry; image?: Uint8Array }) {
  const first = Math.floor(entry.bit_offset / 8);
  const last = Math.floor((entry.bit_offset + entry.bit_length - 1) / 8);
  const start = Math.max(0, Math.min(first, Math.floor((first + last - 15) / 2), (image?.length ?? 0) - 16));
  const place = `字节 ${first}${first === last ? "" : `–${last}`}${entry.bit_length === 1 ? ` · 位 ${entry.bit_offset % 8}` : ""}`;
  return <>
    {image && <h4>在过程映像中的位置<small>{place}</small></h4>}
    {image && <div className="image-window mono">{Array.from(image.slice(start, start + 16), (byte, i) =>
      <span key={i} title={`字节 ${start + i}`} data-on={start + i >= first && start + i <= last}>{hex(byte, 2).slice(2)}</span>)}</div>}
    {image && entry.bit_length === 1 && <div className="image-bits mono">{Array.from({ length: 8 }, (_, i) => 7 - i).map(bit =>
      <div key={bit} data-on={bit === entry.bit_offset % 8}><small>{bit}</small>{image[first] === undefined ? "—" : (image[first] >> bit) & 1}</div>)}</div>}
    <h4>所属 PDO</h4>
    <div className="data-meta-grid"><span>PDO</span><div>{hex(entry.pdo_index)} {entry.pdo_name}</div>
      <span>方向</span><div>{entry.direction === "rx" ? "主站 → 从站" : "从站 → 主站"}</div>
      {!image && <><span>过程映像</span><div>{place}</div></>}</div>
  </>;
}

export function ProcessDataPage({ slave, status, run, actionsHost, mappingKey, version, mappingState, readAttempts, onMapping, memory, onJump, dictionary, busy, requestState, onOpenOverview, onAssign, onExported }: DataNavigation & {
  onExported: (title: string, path: string) => void;
  busy: boolean;
  requestState: RequestSlaveState;
  onOpenOverview: () => void;
  onAssign: Assign;
  dictionary?: CoeDictionary;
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
  const navigation = useDataView(memory, `process:${mappingKey}`, typeof mappingState === "object");
  const { edit, setEdit } = navigation;
  const position = slave?.position;
  const inCycle = slaveInCycle(status, position);
  const knownState = slave && !isSlaveStateUnknown(slave) ? slave.state : undefined;
  const canRead = knownState === 2 || knownState === 4 || knownState === 8;
  // After leaving the page mid-write, wait for the write to end instead of reading a half-written assignment.
  const assignment = usePdoAssignment(position, version, knownState, canRead && mappingState !== "writing", onAssign, navigation);
  const mappingBusy = mappingState === "loading" || mappingState === "writing" || assignment.applying;
  useLayoutEffect(() => {
    setEdit(undefined);
    setBytesWriting(false);
  }, [version, inCycle, setEdit]);
  const onControl = (index: number) => {
    const entry = typeof mappingState === "object" && mappingState.rx.find(item => item.index === index && !item.subindex);
    if (!entry) return onJump(`${index}:0`, index);
    assignment.setOpen(false);
    navigation.setView(jumpView(navigation.view, pdoId(entry)));
  };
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
      <Button size="small" variant="outlined" disabled={!canRead || mappingBusy || assignment.reading || Boolean(edit?.writing) || bytesWriting} onClick={() => {
        setEdit(undefined);
        assignment.reload();
        void load();
      }}>{assignment.open && assignment.options ? assignment.reading ? "读取中…" : "重新读取" : "刷新映射"}</Button>
    </span>, actionsHost);
  if (!slave) return <>{actions}<EmptyState text="在左侧选择从站后查看过程数据" /></>;

  return <>
    {actions}
    <ProcessDataPanels key={`${version}:${inCycle}`} slave={slave} inCycle={inCycle} knownState={knownState}
      assignment={assignment} onControl={onControl} busy={busy} canRead={canRead} requestState={requestState} onOpenOverview={onOpenOverview}
      mappingState={mappingState} run={run} navigation={navigation} dictionary={dictionary} onJump={onJump}
      status={status} onExported={onExported} bytesWriting={bytesWriting} setBytesWriting={setBytesWriting} />
  </>;
}

function ProcessDataPanels({ slave, inCycle, knownState, mappingState, run, navigation, dictionary, onJump, status, onExported, bytesWriting, setBytesWriting, assignment, onControl, busy, canRead, requestState, onOpenOverview }: {
  requestState: RequestSlaveState;
  onOpenOverview: () => void;
  assignment: ReturnType<typeof usePdoAssignment>; onControl: (index: number) => void; busy: boolean; canRead: boolean;
  slave: SlaveInfo; inCycle: boolean; knownState?: number; mappingState?: PdoMappingState; run: Run;
  navigation: ReturnType<typeof useDataView>; dictionary?: CoeDictionary; onJump: DataNavigation["onJump"]; status: WorkbenchStatus;
  bytesWriting: boolean; setBytesWriting: (writing: boolean) => void; onExported: (title: string, path: string) => void;
}) {
  const { view, setView, edit, setEdit, select, list, animate } = navigation;
  const running = status.cycle_running;
  const period = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.snapshot()?.period_us);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [output, setOutput] = useState("");
  const [outputBase, setOutputBase] = useState("");
  const [pendingOutput, setPendingOutput] = useState<string>();
  const [bytesExpanded, setBytesExpanded] = useState(false);
  const [stateError, setStateError] = useState("");
  useEffect(() => { if (canRead) setStateError(""); }, [canRead]);
  const index = slave.position - 1;
  const inputInvalid = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.snapshot()?.input_valid?.[index] === false);
  const rawInput = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.snapshot()?.inputs?.[index]);
  const rawOutput = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.snapshot()?.outputs?.[index]);
  const inputImage = inCycle && !inputInvalid ? imageBytes(rawInput) : undefined;
  const outputImage = inCycle ? imageBytes(rawOutput) : undefined;
  const mapping = typeof mappingState === "object" ? mappingState : undefined;
  const mappingMessage = mappingState === "writing" ? "正在写入 PDO 映射…"
    : mappingState === "loading" ? "正在读取映射…"
    : mappingState === "failed" ? "映射读取失败，请点“刷新映射”" : !mapping ? "尚未读取映射" : undefined;
  const assigning = assignment.open && (canRead || assignment.applying) && assignment.ready;
  const assignmentHint = !canRead ? `${knownState ? "当前为 " + stateLabel(knownState) : "从站状态未确认"}，切换到 PREOP 后才能读取 PDO 分配`
    : mappingMessage;
  // Some slaves keep the last AL status code after the error is cleared, so only the ERROR flag counts.
  const alError = !inCycle && knownState !== undefined && Boolean((slave.raw_state ?? slave.state) & 0x10);
  const canSwitch = knownState === 1 && !mapping && !alError;
  const notice = stateError || (alError ? slave.al_status ? `${alStatusInfo(slave.al_status).name}（${hex(slave.al_status)}）` : "AL 状态错误，从站未说明原因"
    : knownState === 1 || knownState === 3 ? `当前为 ${stateLabel(knownState)}，切换到 ${mapping ? "OP 后显示在线值" : "PREOP 后才能读取映射"}`
    : !inCycle && (knownState === 2 || knownState === 4) ? (mapping && "切换到 OP 后显示在线值")
    : !inCycle ? "从站未在周期通信中"
    : inputInvalid ? "该从站输入数据无效，未显示在线值"
    : knownState === 4 && inputImage ? "当前为 SAFEOP，输入有效，输出可写入并在 OP 后生效"
    : knownState === 4 && !outputImage ? "切换到 OP 后显示在线值" : undefined);

  // Without a mapping there is nothing to list, so the reason and the button take the place of the table.
  const blank = !mapping && mappingState !== "writing";
  const outputBytes = output.match(/[\da-f]{2}/gi)?.length ?? 0;
  const parsedOutput = parseSdoString(output, "octets");
  const outputError = "error" in parsedOutput ? parsedOutput.error : outputBytes !== slave.output_size ? "长度不符" : "";
  const byteCount = `已输入 ${outputBytes} / ${slave.output_size} B`;
  const writeBlocked = Boolean(outputError || edit?.writing || bytesWriting || assignment.applying || pendingOutput !== undefined);
  const writeBytes = async () => {
    if (writeBlocked) return;
    setEdit(undefined);
    setBytesWriting(true);
    try {
      const successText = `从站 ${slave.position} 输出已写入`;
      await run(() => bridgeRequest("set_output", { position: slave.position, data: output.replace(/\s+/g, "") }, { successText }), successText);
    } finally {
      if (mounted.current) setBytesWriting(false);
    }
  };
  // Wait for the acknowledged image so an older cyclic snapshot cannot undo the entry write.
  useLayoutEffect(() => {
    if (pendingOutput !== undefined) {
      if (rawOutput !== pendingOutput) return;
      setPendingOutput(undefined);
    }
    if (!bytesExpanded || !rawOutput || rawOutput === outputBase || outputError || !("data" in parsedOutput)) return;
    setOutput(formatSdoString(followImage(parsedOutput.data, outputBase, rawOutput, mapping?.rx ?? []), "octets"));
    setOutputBase(rawOutput);
  }, [bytesExpanded, rawOutput, pendingOutput, outputBase, output, outputError, mapping]);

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
    const name = entry.name || entryIndex(entry);
    const unconfirmedText = `从站 ${slave.position} · ${name} 写入 ${display} 没有确认`;
    let reason = "未能写入输出变量";
    const result = await run(async () => {
      try {
        return await bridgeRequest<{ data: string }>("set_output_entry", {
          position: slave.position, bit_offset: entry.bit_offset, bit_length: entry.bit_length, value: hexText.slice(2),
        }, { successText: `${name} 已写入 ${display}`, unconfirmedText });
      } catch (error) {
        if (error instanceof BridgeRequestError && error.failure.operation_result === "unknown") {
          // The history entry already supplies the warning toast.
          reason = `${unconfirmedText}，请核对在线值`;
          return undefined;
        }
        if (error instanceof BridgeRequestError) reason = error.message;
        throw error;
      }
    });
    if (result === undefined) return reason;
    setPendingOutput(result.data);
  };

  const cia402 = isCia402(mapping?.device_type, mapping ? [...mapping.rx, ...mapping.tx] : []);
  // Pass only the derived status to the memoized bar, never the cyclic image.
  const drive = assignment.changed && inputImage && mapping ? blockedDrive(mapping.tx, entry => entryRaw(inputImage, entry)) : undefined;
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

  const query = view.search.trim().toLowerCase();
  const details = Boolean(view.selected);
  const inputs = view.category === 2 ? [] : pdoRows(mapping?.tx ?? [], query, details);
  const outputs = view.category === 1 ? [] : pdoRows(mapping?.rx ?? [], query, details);
  const visible = [...inputs, ...outputs].flatMap(row => row.entries).filter(entry => entry.index);
  const selected = visible.find(entry => pdoId(entry) === view.selected);
  const trace = selected && eligible(selected) ? traceFor(slave.position, selected, cia402) : undefined;
  const curveOpen = useSyncExternalStore(curveStore.subscribe, () => curveStore.open);
  const traces = useSyncExternalStore(curveStore.subscribe, () => curveStore.traces);
  const inCurve = trace && traces.some(t => t.key === trace.key);
  const full = !inCurve && traces.length === 4;
  useLayoutEffect(() => {
    if (mapping) curveStore.remap(slave.position, mapping);
  }, [mapping, slave.position]);
  const columns = details ? 3 : 6;
  useEffect(() => {
    if (mapping && view.selected && !selected) select();
  }, [mapping, selected, view.selected]);

  function editor(entry: PdoEntry): ValueEditorProps {
    const outputSection = entry.direction === "rx";
    const raw = entryRaw(outputSection ? outputImage : inputImage, entry);
    const ciaIndex = cia402Index(entry.index, entry.subindex, cia402);
    const mode = stringMode(entry);
    const data = raw !== undefined && mode ? littleEndianHex(raw, entry.bit_length) : undefined;
    const name = entry.name || entryIndex(entry);
    const writable = outputSection && inCycle && !bytesWriting && entry.bit_length >= 1 && entry.bit_length <= 64;
    const id = pdoId(entry);
    return {
      id, edit, setEdit, spec: entry, mode, raw: mode ? undefined : raw, data,
      text: data !== undefined && mode ? formatSdoString(data, mode) : undefined,
      selected: entry === selected, onSelect: () => { assignment.setOpen(false); select(id); }, label: `写入 ${name}`, ciaIndex,
      currentMode: ciaIndex === undefined ? undefined : modes.get(entry.index - ciaIndex),
      toggle: outputSection, followToggle: details,
      write: writable ? value => writeEntry(entry, value) : undefined,
    };
  }

  function section(outputSection: boolean, rows: ReturnType<typeof pdoRows>) {
    if (view.category === (outputSection ? 1 : 2) || (query && !rows.length)) return null;
    const size = outputSection ? slave.output_size : slave.input_size;
    const sm = (outputSection ? mapping?.rx : mapping?.tx)?.[0]?.sm;
    const image = outputSection ? outputImage : inputImage;
    const imageText = image ? Array.from(image, byte => hex(byte, 2).slice(2)).join(" ")
      : !inCycle || knownState !== 8 ? "—" : !outputSection && inputInvalid ? "数据已失效" : "尚无周期数据";
    return <tbody>
      <tr className="pdo-section"><td colSpan={columns}><div className="pdo-section-head">
        <strong>{outputSection ? "输出 · RxPDO" : "输入 · TxPDO"}</strong>
        <span className="mono process-size">{sm != null && `SM${sm} · `}{byteSize(mapping && slave.pdo_size_source !== "unknown" ? size : undefined)}</span>
        <span className="mono process-image-bytes" title={imageText}>{imageText}</span>
        {outputSection && inCycle && Boolean(slave.output_size) && <Button size="small" variant="text" className="process-byte-toggle" disabled={assignment.applying}
          aria-expanded={bytesExpanded} endIcon={<ChevronDownIcon />} onClick={() => {
            if (!bytesExpanded) {
              setOutput(formatSdoString(rawOutput ?? "", "octets"));
              setOutputBase(rawOutput ?? "");
            }
            setBytesExpanded(!bytesExpanded);
          }}>按字节写入</Button>}
      </div></td></tr>
      {outputSection && inCycle && Boolean(slave.output_size) && <tr><td className="process-byte-cell" colSpan={columns}><Collapse in={bytesExpanded} unmountOnExit>
        <div className="process-byte-editor" inert={!bytesExpanded}>
          <TextField fullWidth size="small" placeholder="例如 0F 00 00 00 …" value={output} onChange={event => setOutput(event.target.value)}
            disabled={bytesWriting} error={Boolean(outputError)}
            onKeyDown={event => submitOnEnter(event, writeBytes)}
            InputProps={{ endAdornment: <span className={outputError ? "field-error" : "process-size"} title={outputError || undefined}>
              {byteCount}{outputError && ` · ${outputError}`}
            </span> }}
            inputProps={{ className: "mono", "aria-label": "按字节写入输出" }} />
          <Button size="small" variant="outlined" disabled={writeBlocked} onClick={writeBytes}>{bytesWriting ? "写入中…" : `写入 ${slave.output_size} B`}</Button>
        </div>
      </Collapse></td></tr>}

      {!mappingMessage && !rows.length ? <tr><td colSpan={columns} className="pdo-empty">没有映射条目</td></tr>
        : rows.map(({ entries, channels }, i) => {
          const entry = entries[0];
          const last = entries[entries.length - 1];
          return <Fragment key={pdoId(entry)}>
            {(i === 0 || rows[i - 1].entries[0].pdo_index !== entry.pdo_index) && <tr className="pdo-group">
              <td colSpan={columns}><span className="mono">{hex(entry.pdo_index)}</span><span className="pdo-group-name">{entry.pdo_name}</span></td>
            </tr>}
            {channels ? <tr className="data-row channel-row" data-value-row="">
              <td className="mono pdo-index">{entryIndex(entry)}{last !== entry && `–${hex(last.subindex, 2).slice(2)}`}</td>
              <td colSpan={columns - 1}><div className="pdo-channels">{entries.map(item =>
                <ValueEditor key={pdoId(item)} {...editor(item)} tile={item.name || entryIndex(item)} />)}</div></td>
            </tr> : !entry.index ? <tr className="data-row pdo-padding">
              <td /><td>填充</td><td />
              {!details && <><td /><td className="mono data-number">{byteBits(entry.bit_offset)}</td>
                <td className="data-number">{entry.bit_length} 位</td></>}
            </tr> : <ValueEditor {...editor(entry)}
              before={<><td className="mono pdo-index">{entryIndex(entry)}</td>
                <td className="data-name" title={entry.name}>{entry.name || "—"}</td></>}
              after={!details && <><td title={entry.data_type}>{entry.data_type || "—"}</td>
                <td className="mono data-number">{byteBits(entry.bit_offset)}</td>
                <td className="data-number">{entry.bit_length} 位</td></>} />}
          </Fragment>;
        })}
    </tbody>;
  }

  // Before the dictionary is loaded the CoE page resolves the target itself.
  const coeTarget = selected && (!dictionary || dictionary.objects.find(object => object.index === selected.index)
    ?.entries.some(entry => entry.subindex === selected.subindex));
  const filter = (category: number, search: string) => {
    if (edit?.writing) return;
    setEdit(undefined);
    setView({ ...view, category, search });
  };
  return <>
    <div className="coe-toolbar pdo-toolbar">
      <TextField className="register-search" size="small" value={view.search} disabled={edit?.writing}
        onChange={event => filter(view.category, event.target.value)} placeholder="搜索名称或索引，例如 6041"
        inputProps={{ "aria-label": "搜索名称或索引" }}
        InputProps={{ startAdornment: searchIcon }} />
      {assigning ? <PdoPresets assignment={assignment} />
        : <Tabs className="register-view-tabs" value={view.category} onChange={(_, category) => filter(category, view.search)} aria-label="过程数据方向">
          {["全部", "输入", "输出"].map(label => <Tab key={label} label={label} />)}
        </Tabs>}
      <Button className="curve-toggle" size="small" variant="outlined" aria-pressed={curveOpen}
        onClick={() => curveOpen ? curveStore.close() : curveStore.show(trace)}>曲线</Button>
      <span className="assignment-open" title={assignmentHint}>
        <Button size="small" variant="outlined" aria-pressed={assigning} disabled={!!assignmentHint || edit?.writing || bytesWriting}
          onClick={() => { select(); assignment.setOpen(!assignment.open); }}>{assignment.open && canRead && !assignment.ready && !assignment.readingError ? "读取中…" : "PDO 分配"}</Button>
      </span>
    </div>
    {notice && !blank && (!assigning || alError) && <div className="process-notice coe-notice" data-warn={alError || (inCycle && inputInvalid)} data-preop={canSwitch || alError}>
      {alError ? <ErrorIcon color="error" /> : inCycle && inputInvalid && <WarningIcon color="warning" />}{notice}
      {alError && <Button size="small" variant="outlined" sx={{ ml: "auto", height: 28, fontSize: 12, flexShrink: 0 }} onClick={onOpenOverview}>打开概览</Button>}
      {canSwitch && <Button size="small" variant="outlined" disabled={busy} sx={{ ml: "auto", height: 28, fontSize: 12, flexShrink: 0 }}
        onClick={() => { setStateError(""); void requestState(2, setStateError, slave); }}>切换到 PREOP</Button>}
    </div>}
    <div className="data-workspace">
      <Card className="data-list" variant="outlined">
        {assigning && <PdoAssignmentView assignment={assignment} query={query} />}
        <div ref={list} className="data-scroll" hidden={assigning}>
          {blank ? <div className="pdo-empty">{notice || mappingMessage}
            {alError && <Button size="small" variant="outlined" sx={{ display: "flex", mx: "auto", height: 28, fontSize: 12 }} onClick={onOpenOverview}>打开概览</Button>}
            {canSwitch && <Button size="small" variant="outlined" disabled={busy} sx={{ display: "flex", mx: "auto", height: 28, fontSize: 12 }}
              onClick={() => { setStateError(""); void requestState(2, setStateError, slave); }}>切换到 PREOP</Button>}
          </div> : <table className="data-table pdo-table" data-details={details}>
            <colgroup><col style={{ width: 106 }} /><col /><col style={{ width: 276 }} />
              {!details && <><col style={{ width: 126 }} /><col style={{ width: 86 }} /><col style={{ width: 84 }} /></>}</colgroup>
            <thead><tr><th scope="col">索引</th><th scope="col">名称</th><th scope="col">在线值</th>
              {!details && <><th scope="col">类型</th><th scope="col" className="data-number">偏移</th><th scope="col" className="data-number">大小</th></>}
            </tr></thead>
            {section(false, inputs)}{section(true, outputs)}
            {(mappingMessage || (query && !visible.length)) && <tbody><tr><td colSpan={columns} className="pdo-empty">{mappingMessage ?? "没有匹配的条目"}</td></tr></tbody>}
          </table>}
        </div>
        {assignment.changed || assignment.failure || assignment.readingError
          ? <PdoAssignmentBar assignment={assignment} viewing={assigning} state={knownState} alError={alError} busy={busy || !mapping} {...drive}
            controlShown={selected !== undefined && selected.index === drive?.controlIndex} onControl={onControl} />
          : assigning ? !assignment.fixed && !assignment.options?.exclusions_known
            && <footer className="data-footer">没有匹配的 ESI，含有相同变量的只能选一个</footer>
          : <footer className="data-footer"><span>{!blank && `${visible.length} 项`}</span>
            <span>{inCycle ? `通信周期 ${period ? `${period / 1000} ms` : "—"}` : !running && "周期通信未运行"}</span></footer>}
      </Card>
      <RegisterDetailsPanel open={!!selected} animate={animate}>{selected && <ValueEditor key={pdoId(selected)} {...editor(selected)} details={{
        name: selected.name || "—", address: entryIndex(selected), close: () => select(),
        meta: `${selected.data_type || "—"} · ${selected.bit_length} 位 · ${selected.direction === "rx" ? "输出" : "输入"}`,
        watch: trace && <button className="value-action" disabled={full} title={full ? "最多 4 个变量" : undefined}
          onClick={() => inCurve ? curveStore.remove(trace) : curveStore.show(trace)}>{inCurve ? "移出曲线" : "加入曲线"}</button>,
        children: <>
          <ImagePosition entry={selected} image={selected.direction === "rx" ? outputImage : inputImage} />
          {coeTarget && <div className="data-links">
            {coeTarget && <button disabled={edit?.writing}
              onClick={() => onJump(`${selected.index}:${selected.subindex}`, selected.index)}>在 CoE 中查看</button>}
          </div>}
        </>,
      }} />}</RegisterDetailsPanel>
    </div>
    <CurveDock mapping={mapping} position={slave.position} cia={cia402} run={run} onExported={onExported}
      running={traces.length ? traces.some(t => slaveInCycle(status, t.position)) : running} />
  </>;
}

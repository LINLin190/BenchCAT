import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Card, CircularProgress, InputAdornment, Tab, Tabs, TextField } from "@mui/material";
import { ChevronRight, SearchRounded } from "@mui/icons-material";
import { BridgeRequestError, bridgeRequest } from "./api";
import { cia402Index, isCia402 } from "./cia402";
import { isSlaveStateUnknown } from "./slaveState";
import { EmptyState } from "./pageShared";
import { hex, type CoeDictionary, type CoeEntry, type CoeObject, type SlaveInfo } from "./types";
import { ValueEditor, type CellEdit, type EditorValue } from "./ValueEditor";
import {
  entryHex, formatEntryValue, formatSdoString, integerKind, littleEndianHex, littleEndianValue,
  type StringMode, type ValueSpec,
} from "./valueCodec";

type SdoValue = { data: string } | { error: string; reason?: string };
type SdoWrite = { verified: boolean; readback: string } | { verified: null; readback: null; read_error: string };
type Run = <T>(operation: () => Promise<T>, success?: string | ((result: T) => string | undefined)) => Promise<T | undefined>;
type Address = { index: number; subindex: number };

export interface CoeCache {
  dictionary?: CoeDictionary;
  dictionaryError?: string;
  values?: Record<string, SdoValue>;
  round?: Record<string, SdoValue>;
  readAt?: number;
  changedValues?: string[];
  readError?: string;
}

const states = ["PREOP", "SAFEOP", "OP"];
const readingBit: Partial<Record<number, number>> = { 2: 0, 4: 1, 8: 2 };
const typeNames: Partial<Record<number, string>> = {
  1: "BOOL", 2: "SINT", 3: "INT", 4: "DINT", 5: "USINT", 6: "UINT", 7: "UDINT", 8: "REAL",
  // TwinCAT-style short names keep string types inside the type column.
  9: "STRING", 0x0A: "OCTET_STRING", 0x0B: "WSTRING", 0x0F: "DOMAIN", 0x10: "INT24",
  0x11: "LREAL", 0x15: "LINT", 0x16: "UINT24", 0x1B: "ULINT",
};
const categories = [
  { label: "全部", from: 0, to: 0xFFFF },
  { label: "通信", from: 0x1000, to: 0x1FFF },
  { label: "厂商", from: 0x2000, to: 0x5FFF },
  { label: "设备", from: 0x6000, to: 0x9FFF },
];
const addressKey = ({ index, subindex }: Address) => `${index}:${subindex}`;

export function planCoeRead(dictionary: CoeDictionary, bit: number, round: Record<string, SdoValue>) {
  const completed: Record<string, SdoValue> = {};
  const batch: Address[] = [];
  let total = 0;
  for (const object of dictionary.objects) {
    for (const entry of object.entries) {
      if (entry.data_type === 0x0F || !(entry.access & (1 << bit))) continue;
      total++;
      const address = { index: object.index, subindex: entry.subindex };
      const key = addressKey(address);
      if (round[key]) completed[key] = round[key];
      else if (batch.length < 32) batch.push(address);
    }
  }
  return { completed, batch, total, done: Object.keys(completed).length };
}

export function changedCoeValues(before: Record<string, SdoValue>, after: Record<string, SdoValue>) {
  return Object.keys(after).filter(key => {
    const old = before[key], current = after[key];
    return old && "data" in old && "data" in current
      && old.data.replace(/\s+/g, "").toUpperCase() !== current.data.replace(/\s+/g, "").toUpperCase();
  });
}

const errorText = (error: unknown) => error instanceof BridgeRequestError ? error.message : "操作未完成，请检查连接后重试";
const typeName = (entry: CoeEntry) => entry.data_type >= 0x30 && entry.data_type <= 0x37 ? `BIT${entry.data_type - 0x2F}`
  : typeNames[entry.data_type] || entry.type_name || hex(entry.data_type);
const stringMode = (entry: CoeEntry): StringMode | undefined => entry.data_type === 0x0A || entry.data_type === 0x0B ? "octets"
  : entry.data_type === 9 ? "ascii" : undefined;

function valueSpec(entry: CoeEntry): ValueSpec {
  return {
    bit_length: entry.bit_length,
    data_type: typeName(entry),
    integer: entry.data_type === 0x10 ? "signed" : entry.data_type === 0x16 ? "unsigned" : undefined,
  };
}

function accessInfo(access: number) {
  const read = states.filter((_, bit) => access & (1 << bit)).join(" · ");
  const write = states.filter((_, bit) => access & (1 << (bit + 3))).join(" · ");
  const flag = read && write ? "RW" : read ? "RO" : write ? "WO" : "—";
  return { flag: flag + (access & 0xC0 ? " P" : ""), title: `读：${read || "—"} · 写：${write || "—"}${access & 0xC0 ? " · P：可映射到 PDO" : ""}`, write };
}

function matchesIndex(index: number, query: string) {
  const prefix = query.replace(/^0x/, "");
  return /^[0-9a-f]+$/.test(prefix) && index.toString(16).padStart(4, "0").startsWith(prefix);
}

function matchesChild(object: CoeObject, entry: CoeEntry, query: string) {
  if (entry.name.toLowerCase().includes(query)) return true;
  const [index, subindex, ...rest] = query.split(":");
  if (!subindex || rest.length || !matchesIndex(object.index, index)) return false;
  const sub = entry.subindex.toString(16);
  const prefix = subindex.replace(/^0x/, "");
  return prefix !== "" && (sub.startsWith(prefix) || sub.padStart(2, "0").startsWith(prefix));
}

export function isPdoMappingIndex(index: number) {
  return (index >= 0x1600 && index <= 0x17FF) || (index >= 0x1A00 && index <= 0x1BFF)
    || index === 0x1C12 || index === 0x1C13;
}

export function parseCoeAddress(index: string, subindex: string) {
  return {
    index: /^[\da-f]{1,4}$/i.test(index) ? parseInt(index, 16) : undefined,
    subindex: /^[\da-f]{1,2}$/i.test(subindex) ? parseInt(subindex, 16) : undefined,
  };
}

export function validCoeData(data: string) {
  return /^(?:[\da-f]{2}\s*)+$/i.test(data.trim());
}

function AddressAccess({ position, run, blocked, write, storeValue }: {
  position: number;
  run: Run;
  blocked: boolean;
  storeValue: (address: Address, value: SdoValue) => void;
  write: (address: Address, data: string, name: string, displayed: string, showReadback: (value: string) => void) => Promise<string | undefined>;
}) {
  const [index, setIndex] = useState("6060");
  const [subindex, setSubindex] = useState("00");
  const [data, setData] = useState("");
  const [busy, setBusy] = useState(false);
  const indexInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    indexInput.current?.closest("main")?.scrollTo({ top: 0 });
    indexInput.current?.focus({ preventScroll: true });
  }, []);
  const { index: idx, subindex: sub } = parseCoeAddress(index, subindex);
  const disabled = blocked || busy || idx === undefined || sub === undefined;
  const valid = validCoeData(data);

  const request = async (writing: boolean) => {
    if (disabled || (writing && !valid)) return;
    const address = { index: idx, subindex: sub };
    setBusy(true);
    try {
      if (!writing) {
        setData("");
        const result = await run(async () => {
          try {
            const value = await bridgeRequest<{ data: string }>("sdo_read", { position, ...address });
            storeValue(address, value);
            return value;
          } catch (error) {
            storeValue(address, { error: errorText(error) });
            throw error;
          }
        });
        if (indexInput.current && result) setData(result.data);
        return;
      }
      const objectLabel = `${hex(idx)}:${hex(sub, 2).slice(2)}`;
      const written = data.replace(/\s+/g, "").toUpperCase().match(/../g)!.join(" ");
      await write(address, written, objectLabel, written, setData);
    } finally {
      if (indexInput.current) setBusy(false);
    }
  };

  const prefix = <InputAdornment position="start">0x</InputAdornment>;
  return <div className="process-byte-editor coe-address-bar">
    <TextField label="索引" size="small" sx={{ width: 106, flexShrink: 0 }} value={index} inputRef={indexInput}
      disabled={busy} error={idx === undefined} InputProps={{ startAdornment: prefix }}
      onChange={event => { setIndex(event.target.value.trim().replace(/^0x/i, "")); setData(""); }} inputProps={{ className: "mono" }} />
    <TextField label="子索引" size="small" sx={{ width: 88, flexShrink: 0 }} value={subindex}
      disabled={busy} error={sub === undefined} InputProps={{ startAdornment: prefix }}
      onChange={event => { setSubindex(event.target.value.trim().replace(/^0x/i, "")); setData(""); }} inputProps={{ className: "mono" }} />
    <TextField label="数据（十六进制）" size="small" fullWidth value={data} disabled={busy}
      error={Boolean(data) && !valid} helperText={data && !valid ? "每个字节输入两位十六进制数" : undefined}
      onChange={event => setData(event.target.value)} inputProps={{ className: "mono" }} />
    <Button size="small" variant="outlined" disabled={disabled} onClick={() => request(false)}>读取</Button>
    <Button size="small" variant="contained" disabled={disabled || !valid} onClick={() => request(true)}>写入</Button>
  </div>;
}

export function CoePage({ slave, busy, run, actionsHost, cacheKey, cache, readAttempts, onCache, onMappingChange }: {
  slave?: SlaveInfo;
  busy: boolean;
  run: Run;
  actionsHost: HTMLElement | null;
  cacheKey: string;
  cache?: CoeCache;
  readAttempts: Set<string>;
  onMappingChange: (key: string, phase: "pending" | "changed" | "failed") => void;
  onCache: (key: string, change: (previous: CoeCache) => CoeCache) => void;
}) {
  const [category, setCategory] = useState(0);
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [addressOpen, setAddressOpen] = useState(false);
  const [edit, setEdit] = useState<CellEdit>();
  const [collapsedSearch, setCollapsedSearch] = useState<Set<number>>(() => new Set());
  const position = slave?.position;
  const bit = slave && !isSlaveStateUnknown(slave) ? readingBit[slave.state] : undefined;
  const dictionary = cache?.dictionary;
  const round = cache?.round;
  const progress = useMemo(() => dictionary && round && bit !== undefined
    ? planCoeRead(dictionary, bit, round) : undefined, [dictionary, bit, round]);
  const update = useCallback((change: (previous: CoeCache) => CoeCache) => onCache(cacheKey, change), [cacheKey, onCache]);

  const loadDictionary = useCallback(async () => {
    if (position === undefined || bit === undefined || readAttempts.has(cacheKey)) return;
    readAttempts.add(cacheKey);
    update(previous => ({ ...previous, dictionaryError: undefined }));
    let reason = "未能读取对象字典";
    const result = await run(async () => {
      try {
        return await bridgeRequest<CoeDictionary>("coe_dictionary", { position });
      } catch (error) {
        if (error instanceof BridgeRequestError && error.code === "PAGE_CHANGED") return "cancelled" as const;
        reason = errorText(error);
        throw error;
      }
    });
    readAttempts.delete(cacheKey);
    if (result === "cancelled") update(previous => ({ ...previous, dictionaryError: undefined }));
    else update(previous => ({ ...previous, dictionary: result, dictionaryError: result ? undefined : reason,
      round: result ? {} : undefined }));
  }, [position, bit, readAttempts, cacheKey, run, update]);

  // Each mounted page starts only the next batch. The session cache owns the unfinished round.
  useEffect(() => {
    if (position === undefined || bit === undefined || readAttempts.has(cacheKey)) return;
    if (!dictionary && !cache?.dictionaryError) {
      void loadDictionary();
      return;
    }
    if (!progress || !round) return;
    const { batch, completed } = progress;
    if (!batch.length) {
      const readAt = Date.now();
      update(previous => previous.round !== round ? previous : ({ ...previous, values: completed, round: undefined, readAt,
        changedValues: changedCoeValues(previous.values ?? {}, completed) }));
      return;
    }
    // Keep what this round already read, so one unresponsive object does not blank the page.
    const fail = (readError: string) => update(previous => ({
      ...previous, values: { ...previous.values, ...completed }, round: undefined, readError,
    }));
    readAttempts.add(cacheKey);
    void bridgeRequest<{ values: SdoValue[] }>("sdo_read_batch", { position, items: batch }, { history: false }).then(
      ({ values }) => {
        readAttempts.delete(cacheKey);
        if (values.length !== batch.length) {
          fail("返回的对象数量不符");
          return;
        }
        const returned = Object.fromEntries(batch.map((item, i) => [addressKey(item), values[i]]));
        update(previous => ({ ...previous, round: { ...round, ...returned } }));
      },
      error => {
        readAttempts.delete(cacheKey);
        if (error instanceof BridgeRequestError && error.code === "PAGE_CHANGED") {
          // A quick return may have mounted a new page before this request settled.
          update(previous => ({ ...previous, round: { ...round } }));
        } else fail(errorText(error));
      },
    );
  }, [position, bit, readAttempts, cacheKey, dictionary, cache, loadDictionary, progress, round, update]);

  const displayedValues = progress ? { ...cache?.values, ...progress.completed } : cache?.values;
  const values = Object.values(cache?.values ?? {});
  const failed = values.filter(value => "error" in value).length;
  const query = search.trim().toLowerCase();
  const range = categories[category];

  const actions = actionsHost && createPortal(<>
    <Button size="small" variant="outlined" disabled={busy || bit === undefined || !dictionary || Boolean(progress) || Boolean(edit?.writing)}
      onClick={() => {
        setEdit(undefined);
        update(previous => ({ ...previous, round: {}, readError: undefined }));
      }}>刷新值</Button>
    <Button size="small" variant="text" disabled={!slave || bit === undefined} aria-expanded={addressOpen}
      onClick={() => setAddressOpen(!addressOpen)}>按索引访问</Button>
  </>, actionsHost);
  if (!slave) return <>{actions}<EmptyState text="在左侧选择从站后查看 CoE 对象" /></>;
  const empty = bit === undefined ? (isSlaveStateUnknown(slave) || (slave.state !== 1 && slave.state !== 3) ? "从站状态未知，请刷新状态" : `当前为 ${slave.state === 1 ? "INIT" : "BOOT"}，切换到 PREOP 后自动读取`)
    : cache?.dictionaryError ?? (!dictionary ? "正在读取对象字典…" : undefined);

  const storeValue = (address: Address, value: SdoValue) => {
    const entry = dictionary?.objects.find(object => object.index === address.index)?.entries
      .find(item => item.subindex === address.subindex);
    if (!entry) return;
    const id = addressKey(address);
    update(previous => {
      const values = { ...previous.values };
      if ("error" in value && bit !== undefined && !(entry.access & (1 << bit))) delete values[id];
      else values[id] = value;
      return { ...previous, values, changedValues: previous.changedValues?.filter(key => key !== id) };
    });
  };

  const write = async (address: Address, data: string, name: string, displayed: string, showReadback?: (value: string) => void) => {
    const successText = `${name} 已写入 ${displayed}`;
    const noReadbackText = `${name} 已写入，无法回读`;
    let reason = "未能写入对象";
    const affectsMapping = isPdoMappingIndex(address.index);
    let mappingChanged = true;
    if (affectsMapping) onMappingChange(cacheKey, "pending");
    const result = await run(async () => {
      try {
        const response = await bridgeRequest<SdoWrite>("sdo_write", { position, ...address, data }, { successText, noReadbackText });
        showReadback?.(response.readback ?? "");
        if (response.verified === null) {
          storeValue(address, { error: response.read_error });
          return response;
        }
        storeValue(address, { data: response.readback });
        if (!response.verified) {
          const error = new BridgeRequestError({
            code: "SDO_WRITE_MISMATCH", message: "SDO readback mismatch",
            user_message: `从站 ${position} 写入后回读不一致（回读值 ${response.readback.toUpperCase()}）`,
          });
          error.historyRecorded = true;
          throw error;
        }
        return response;
      } catch (error) {
        mappingChanged = !(error instanceof BridgeRequestError && error.failure.operation_result === "failed");
        reason = errorText(error);
        throw error;
      } finally {
        if (affectsMapping) onMappingChange(cacheKey, mappingChanged ? "changed" : "failed");
      }
    }, response => response.verified === null ? noReadbackText : successText);
    return result ? undefined : reason;
  };

  const submit = async (address: Address, entry: CoeEntry, name: string, parsed: EditorValue) => {
    if (position === undefined || bit === undefined || !(entry.access & (1 << (bit + 3)))) return "当前状态不可写";
    const mode = stringMode(entry);
    const spec = valueSpec(entry);
    const data = "raw" in parsed ? parsed.data ?? littleEndianHex(parsed.raw, spec.bit_length) : parsed.data;
    const displayed = "raw" in parsed
      ? `${formatEntryValue(parsed.raw, spec).decimal ?? parsed.raw}（${entryHex(parsed.raw, spec.bit_length)}）`
      : formatSdoString(data, mode!);
    return write(address, data, name, displayed);
  };

  const cachedRaw = (index: number, bits: number) => {
    const value = displayedValues?.[addressKey({ index, subindex: 0 })];
    return value && "data" in value ? littleEndianValue(value.data, bits) : undefined;
  };
  const deviceType = cachedRaw(0x1000, 32);
  const cia402 = isCia402(deviceType === undefined ? null : Number(deviceType),
    dictionary?.objects.flatMap(object => object.entries.map(entry => ({
      index: object.index, subindex: entry.subindex, bit_length: entry.bit_length,
    }))));
  const changed = new Set(cache?.changedValues);

  const entryRow = (object: CoeObject, entry: CoeEntry | undefined, child: boolean) => {
    const name = (child ? entry?.name || object.name : object.name || entry?.name) || "—";
    const address = { index: object.index, subindex: entry?.subindex ?? 0 };
    const id = addressKey(address);
    const value = displayedValues?.[id];
    const mode = entry && stringMode(entry);
    const spec = entry && valueSpec(entry);
    const domain = entry?.data_type === 0x0F;
    const access = accessInfo(entry?.access ?? 0);
    const writableNow = Boolean(entry && bit !== undefined && (entry.access & (1 << (bit + 3))));
    const editable = Boolean(writableNow && entry && spec && !domain && (mode || spec.bit_length === 1 || integerKind(spec) || entry.data_type === 8 || entry.data_type === 0x11));
    const blocked = !writableNow && access.write ? `当前状态不可写（可在 ${access.write} 写入）` : undefined;
    const data = value && "data" in value ? value.data : undefined;
    const readError = value && "error" in value ? value.error : undefined;
    const unreadableBit = entry && (spec?.bit_length === 1 || spec?.data_type === "BOOL") && (bit === undefined || !(entry.access & (1 << bit)));
    const raw = !unreadableBit && data !== undefined && spec && !mode && !domain ? littleEndianValue(data, spec.bit_length) : undefined;
    const text = domain ? "域对象" : mode && data !== undefined ? formatSdoString(data, mode) : undefined;
    const ciaIndex = cia402Index(address.index, address.subindex, cia402);
    const actualMode = ciaIndex === undefined ? undefined : cachedRaw(address.index - ciaIndex + 0x6061, 8);

    return <ValueEditor key={id} id={id} edit={edit} setEdit={setEdit} spec={domain ? undefined : spec}
      mode={mode} raw={raw} data={data} text={text} label={`写入 ${name}`} readError={readError}
      readReason={value && "error" in value ? value.reason : undefined} hint={blocked}
      ciaIndex={ciaIndex} currentMode={actualMode === undefined ? undefined : Number(BigInt.asIntN(8, actualMode))}
      toggle={Boolean(access.write)} changed={changed.has(id)}
      write={editable && entry && !progress && !busy ? parsed => submit(address, entry, name, parsed) : undefined}
      before={<>
        <td className="mono coe-index">{child ? <><span>{hex(object.index)}</span>:{hex(address.subindex, 2).slice(2)}</> : hex(object.index)}</td>
        <td className="data-name" title={name}><span className="coe-name" data-child={child}>{name}</span></td>
        <td className="mono coe-access" title={access.title}>{entry ? access.flag : "—"}</td>
        <td title={spec?.data_type}>{spec?.data_type ?? "—"}</td>
      </>} />;
  };

  const visibleObjects = dictionary?.objects.filter(object => object.index >= range.from && object.index <= range.to).flatMap(object => {
    const parentMatches = !query || object.name.toLowerCase().includes(query) || matchesIndex(object.index, query);
    const hits = query ? object.entries.filter(entry => matchesChild(object, entry, query)) : [];
    if (!parentMatches && !hits.length) return [];
    const group = object.entries.length > 0 && (object.object_code === 8 || object.object_code === 9 || object.entries.length > 1);
    return [{ object, parentMatches, hits, group, open: expanded.has(object.index) || (hits.length > 0 && !collapsedSearch.has(object.index)) }];
  }) ?? [];
  const groups = visibleObjects.filter(item => item.group);
  const groupIndexes = groups.map(item => item.object.index);
  const allExpanded = groups.length > 0 && groups.every(item => item.open);
  const toggleAll = () => {
    setEdit(undefined);
    setExpanded(allExpanded ? new Set() : new Set(groupIndexes));
    setCollapsedSearch(allExpanded ? new Set(groupIndexes) : new Set());
  };

  const rows = visibleObjects.flatMap(({ object, parentMatches, hits, group, open }) => {
    if (!group) return [entryRow(object, object.entries[0], false)];

    const toggle = () => {
      setEdit(undefined);
      setExpanded(previous => {
        const next = new Set(previous);
        if (open) next.delete(object.index);
        else next.add(object.index);
        return next;
      });
      setCollapsedSearch(previous => {
        const next = new Set(previous);
        if (open) next.add(object.index);
        else next.delete(object.index);
        return next;
      });
    };
    return [<tr key={object.index} className="data-row">
      <td className="mono coe-index">{hex(object.index)}</td>
      <td className="data-name"><button type="button" className="coe-expand" aria-expanded={open} onClick={toggle} title={object.name} disabled={edit?.writing}>
        <span className="coe-chevron"><ChevronRight /></span><span>{object.name || "—"}</span>
      </button></td>
      <td /><td />
      <td className="coe-muted value-cell"><div className="cell-value">{object.max_subindex} 项</div></td>
    </tr>, ...(open ? (parentMatches ? object.entries : hits).map(entry => entryRow(object, entry, true)) : [])];
  });

  return <>
    {actions}
    <div className="coe-toolbar">
      <Tabs className="register-view-tabs" value={category} onChange={(_, value: number) => { if (!edit?.writing) { setEdit(undefined); setCategory(value); } }} aria-label="CoE 对象分类">
        {categories.map((item, i) => <Tab key={item.label} value={i} label={item.label} title={`${hex(item.from)}–${hex(item.to)}`} />)}
      </Tabs>
      <TextField className="register-search" size="small" value={search} onChange={event => { setEdit(undefined); setSearch(event.target.value); setCollapsedSearch(new Set()); }} disabled={edit?.writing}
        placeholder="搜索名称或索引，例如 6041" inputProps={{ "aria-label": "搜索名称或索引" }}
        InputProps={{ startAdornment: <SearchRounded sx={{ fontSize: 18, color: "text.secondary", mr: 0.75 }} /> }} />
      <div className="coe-status" aria-live="polite">
        {progress ? <><CircularProgress size={12} color="inherit" />正在读取值 {progress.done} / {progress.total}</>
          : dictionary && <>
            {dictionary.source === "esi" ? <>目录来自 ESI<span className="coe-source-warning">（值从从站读取）</span></>
              : "来源：从站 SDO 信息"}
            <span>· {values.length - failed} 项{failed > 0 && <span className="coe-read-failed"> · {failed} 项读取失败</span>}
              {cache?.readAt ? ` · 读取于 ${new Date(cache.readAt).toLocaleTimeString("zh-CN", { hour12: false })}` : ""}</span>
          </>}
      </div>
    </div>
    {cache?.readError && <div className="process-notice coe-notice" data-warn role="alert">读取值失败 · {cache.readError}</div>}
    {addressOpen && position !== undefined && bit !== undefined && <AddressAccess position={position} run={run} blocked={busy || Boolean(progress || edit?.writing)} write={write} storeValue={storeValue} />}
    <Card className="coe-card">
      {empty ? <div className="pdo-empty">{empty}
        {bit !== undefined && cache?.dictionaryError && <div><Button size="small" variant="text" onClick={loadDictionary}>重试</Button></div>}
      </div> : <table className="data-table coe-table">
        <colgroup><col style={{ width: 106 }} /><col /><col style={{ width: 68 }} /><col style={{ width: 116 }} />
          <col style={{ width: "40%" }} /></colgroup>
        <thead><tr>
          <th scope="col">索引</th><th scope="col"><div className="coe-name-head">
            <button type="button" className="coe-chevron bus-chevron" title={allExpanded ? "收起全部" : "展开全部"}
              aria-label={allExpanded ? "收起全部" : "展开全部"} aria-expanded={allExpanded} disabled={!groups.length || edit?.writing}
              onClick={toggleAll}><ChevronRight /></button>名称
          </div></th><th scope="col">标志</th><th scope="col">类型</th><th scope="col">值</th>
        </tr></thead>
        <tbody>{rows.length ? rows : <tr><td className="pdo-empty" colSpan={5}>没有匹配的对象</td></tr>}</tbody>
      </table>}
    </Card>
  </>;
}

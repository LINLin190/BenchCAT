import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Button, Card, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControl,
  IconButton, InputAdornment, Menu, MenuItem, Select, Tab, Tabs, TextField, Typography,
} from "@mui/material";
import { ChevronRightIcon, MoreIcon, ListAddIcon, ListRemoveIcon } from "./lineIcons";
import { BridgeRequestError, bridgeRequest } from "./api";
import { cia402Description, cia402Index, isCia402 } from "./cia402";
import { isSlaveStateUnknown } from "./slaveState";
import { EmptyState, RegisterDetailsPanel, searchIcon } from "./pageShared";
import { jumpView, matchesEntry, matchesIndex, pdoId, submitOnEnter, useDataView, type DataNavigation } from "./dataView";
import { hex, type CoeDictionary, type CoeEntry, type CoeObject, type PdoMapping, type SlaveInfo } from "./types";
import { ValueEditor, type ValueEditorProps, type EditorValue } from "./ValueEditor";
import {
  entryHex, formatEntryValue, formatSdoString, integerKind, littleEndianHex, littleEndianValue,
  type StringMode, type ValueSpec,
} from "./valueCodec";

type SdoValue = { data: string; readAt?: number } | { error: string; reason?: string };
type SdoWrite = { verified: boolean; readback: string } | { verified: null; readback: null; read_error: string };
type Run = <T>(operation: () => Promise<T>, success?: string | ((result: T) => string | undefined)) => Promise<T | undefined>;
type Address = { index: number; subindex: number };
type Baseline = { savedAt: number; values: Record<string, string> };

export interface CoeCache {
  dictionary?: CoeDictionary;
  dictionaryError?: string;
  values?: Record<string, SdoValue>;
  round?: Record<string, SdoValue>;
  readAt?: number;
  watchedAt?: number;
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
const watchIntervals = [500, 1000, 2000, 5000];
const batchSize = 32;

function stored<T>(key: string): T | undefined {
  try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? undefined; }
  catch { return undefined; }
}

export function coeWatchItems(dictionary: CoeDictionary | undefined, ids: string[]) {
  const available = new Map<string, CoeEntry>();
  for (const object of dictionary?.objects ?? []) {
    for (const entry of object.entries) {
      if (entry.data_type !== 0x0F && (entry.access & 7)) available.set(`${object.index}:${entry.subindex}`, entry);
    }
  }
  return ids.filter(id => available.has(id)).slice(0, batchSize).map(id => {
    const [index, subindex] = id.split(":").map(Number);
    return { id, address: { index, subindex }, access: available.get(id)!.access };
  });
}

function fullName(object: CoeObject, entry: CoeEntry | undefined, child: boolean) {
  return (child && entry?.name && object.name ? `${object.name} · ${entry.name}` : object.name || entry?.name) || "—";
}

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
      else if (batch.length < batchSize) batch.push(address);
    }
  }
  return { completed, batch, total, done: Object.keys(completed).length };
}

const normalized = (data: string) => data.replace(/\s+/g, "").toUpperCase();

export function coeDifferences(before: Baseline["values"], current: Record<string, SdoValue>) {
  return new Set(Object.keys(current).filter(id => {
    const value = current[id];
    return before[id] !== undefined && "data" in value && normalized(before[id]) !== normalized(value.data);
  }));
}

export function changedCoeValues(before: Record<string, SdoValue>, after: Record<string, SdoValue>) {
  return Object.keys(after).filter(key => {
    const old = before[key], current = after[key];
    return old && "data" in old && "data" in current
      && normalized(old.data) !== normalized(current.data);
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
  return { flag: flag + (access & 0xC0 ? " P" : ""), title: `读：${read || "—"} · 写：${write || "—"}${access & 0xC0 ? " · P：可映射到 PDO" : ""}`, read, write };
}

const addressText = ({ index, subindex }: Address) => `${hex(index)}:${hex(subindex, 2).slice(2)}`;
const readTime = (time?: number) => time ? new Date(time).toLocaleTimeString("zh-CN", { hour12: false }) : "—";

function comparisonResult(ids: string[], values: Record<string, SdoValue> | undefined) {
  let first = Infinity, last = 0, unread = 0;
  for (const id of ids) {
    const value = values?.[id];
    if (!value || !("data" in value)) { unread++; continue; }
    if (value.readAt) {
      first = Math.min(first, value.readAt);
      last = Math.max(last, value.readAt);
    }
  }
  if (unread === ids.length) return "还没读到基准里的对象";
  if (unread) return `已读到的值没有差异，另有 ${unread} 项没读到`;
  if (!last) return "上次读取时与基准一致";
  const time = readTime(first) === readTime(last) ? readTime(last) : `${readTime(first)}–${readTime(last)}`;
  return `${time} 读取时与基准一致`;
}

export function decodeMapping(raw: bigint) {
  const value = Number(raw);
  return { index: value >>> 16, subindex: (value >>> 8) & 255, bits: value & 255 };
}

function interpretation({ index, subindex }: Address, raw: bigint) {
  const value = Number(raw);
  if (index === 0x1001 && subindex === 0) {
    if (!value) return "无错误";
    return "置位：" + Array.from({ length: 8 }, (_, bit) => bit).filter(bit => value & (1 << bit)).join("、");
  }
  if (index !== 0x1C32 && index !== 0x1C33) return;
  if (subindex === 1) {
    if (index === 0x1C33 && value === 0x22) return "SM2 同步";
    return ["自由运行", "SM 同步", "DC SYNC0", "DC SYNC1"][value];
  }
  if (subindex === 2) return `${value / 1_000_000} ms`;
}

export function isPdoMappingIndex(index: number) {
  return (index >= 0x1600 && index <= 0x17FF) || (index >= 0x1A00 && index <= 0x1BFF)
    || index === 0x1C12 || index === 0x1C13;
}

function describeCoe(address: Address, spec: ValueSpec | undefined, raw: bigint | undefined, objects: Map<number, CoeObject>) {
  const encoded = Boolean(address.subindex && isPdoMappingIndex(address.index) && address.index < 0x1C00 && spec?.bit_length === 32);
  const assigned = address.subindex && (address.index === 0x1C12 || address.index === 0x1C13);
  const decoded = encoded && raw !== undefined ? decodeMapping(raw) : undefined;
  const target = decoded ?? (assigned && raw !== undefined ? { index: Number(raw), subindex: 0 } : undefined);
  const destination = target?.index ? objects.get(target.index) : undefined;
  const targetEntry = destination?.entries.find(item => item.subindex === target?.subindex);
  const targetName = targetEntry && (target!.subindex ? targetEntry.name : destination?.name || targetEntry.name);
  const mapped = decoded && (!decoded.index && raw !== 0n ? `填充 · ${decoded.bits} 位`
    : `${addressText(decoded)}${targetName ? ` ${targetName}` : ""}`);
  const description = mapped ? (targetName ? `→ ${mapped}` : mapped)
    : assigned ? destination?.name : raw !== undefined ? interpretation(address, raw) : undefined;
  return { encoded, decoded, target, destination, targetEntry, mapped, description };
}

function coeDisplay(entry: CoeEntry, data: string) {
  const mode = stringMode(entry);
  const raw = mode ? undefined : littleEndianValue(data, entry.bit_length);
  if (raw === undefined) return { value: formatSdoString(data, mode ?? "octets"), hex: formatSdoString(data, "octets") };
  const value = formatEntryValue(raw, valueSpec(entry)).decimal ?? raw.toString();
  return { value, hex: entryHex(raw, entry.bit_length), raw };
}

export function coeTable(groups: { object: CoeObject; entries: CoeEntry[]; group: boolean }[],
  values: Record<string, SdoValue>, objects: Map<number, CoeObject>, cia402: boolean, baseline?: Baseline["values"]) {
  const header = ["索引", "名称", "类型", "权限", "值", "HEX", "说明"];
  if (baseline) header.push("基准");
  const rows = [header];
  for (const { object, entries, group } of groups) {
    for (const entry of entries) {
      const address = { index: object.index, subindex: entry.subindex };
      const id = addressKey(address);
      const result = values[id];
      const display = result && "data" in result ? coeDisplay(entry, result.data) : undefined;
      const value = result && "error" in result ? `读取失败：${result.reason ?? result.error}` : display?.value ?? "—";
      const raw = display?.raw;
      const description = raw === undefined ? undefined : describeCoe(address, valueSpec(entry), raw, objects).description
        ?? cia402Description(cia402Index(object.index, entry.subindex, cia402), raw);
      const row = [addressText(address), fullName(object, entry, group), typeName(entry), accessInfo(entry.access).flag,
        value, display?.hex ?? "", description ?? ""];
      if (baseline) row.push(baseline[id] === undefined ? "" : coeDisplay(entry, baseline[id]).value);
      rows.push(row);
    }
  }
  return { count: rows.length - 1, text: rows.map(row => row.map(cell => cell.replace(/\r\n|[\t\r\n]/g, " ")).join("\t")).join("\r\n") };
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

function AddressAccess({ blocked, write, read }: {
  blocked: boolean;
  read: (address: Address) => Promise<{ data: string } | undefined>;
  write: (address: Address, data: string, name: string, format: undefined, showReadback: (value: string) => void) => Promise<string | undefined>;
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
        const result = await read(address);
        if (indexInput.current && result) setData(result.data);
        return;
      }
      const objectLabel = `${hex(idx)}:${hex(sub, 2).slice(2)}`;
      const written = data.replace(/\s+/g, "").toUpperCase().match(/../g)!.join(" ");
      await write(address, written, objectLabel, undefined, setData);
    } finally {
      if (indexInput.current) setBusy(false);
    }
  };

  const prefix = <InputAdornment position="start">0x</InputAdornment>;
  const dataError = data && !valid ? "每个字节输入两位十六进制数" : "";
  return <div className="process-byte-editor coe-address-bar">
    <TextField className="label-left" label="索引" size="small" sx={{ width: 164, flexShrink: 0 }} value={index} inputRef={indexInput}
      disabled={busy} error={idx === undefined} onKeyDown={event => submitOnEnter(event, () => request(false))}
      InputProps={{ startAdornment: prefix, endAdornment: idx === undefined && <span className="field-error" title="输入 1–4 位十六进制数">1–4 位</span> }}
      onChange={event => { setIndex(event.target.value.trim().replace(/^0x/i, "")); setData(""); }} inputProps={{ className: "mono" }} />
    <TextField className="label-left" label="子索引" size="small" sx={{ width: 162, flexShrink: 0 }} value={subindex}
      disabled={busy} error={sub === undefined} onKeyDown={event => submitOnEnter(event, () => request(false))}
      InputProps={{ startAdornment: prefix, endAdornment: sub === undefined && <span className="field-error" title="输入 1–2 位十六进制数">1–2 位</span> }}
      onChange={event => { setSubindex(event.target.value.trim().replace(/^0x/i, "")); setData(""); }} inputProps={{ className: "mono" }} />
    <TextField className="label-left" label="数据（十六进制）" size="small" fullWidth value={data} disabled={busy}
      error={Boolean(dataError)} onKeyDown={event => submitOnEnter(event, () => request(true))}
      InputProps={{ endAdornment: dataError && <span className="field-error" title={dataError}>{dataError}</span> }}
      onChange={event => setData(event.target.value)} inputProps={{ className: "mono" }} />
    <Button size="small" variant="outlined" disabled={disabled} onClick={() => request(false)}>读取</Button>
    <Button size="small" variant="contained" disabled={disabled || !valid} onClick={() => request(true)}>写入</Button>
  </div>;
}

export function CoePage({ slave, busy, scanning, notify, run, actionsHost, cacheKey, cache, readAttempts, onCache, onMappingChange, memory, mapping, onJump }: DataNavigation & {
  mapping?: PdoMapping;
  slave?: SlaveInfo;
  busy: boolean;
  scanning: boolean;
  notify: (message: { text: string; severity: "success" | "error"; record: false }) => void;
  run: Run;
  actionsHost: HTMLElement | null;
  cacheKey: string;
  cache?: CoeCache;
  readAttempts: Set<string>;
  onMappingChange: (key: string, phase: "pending" | "changed" | "failed") => void;
  onCache: (key: string, change: (previous: CoeCache) => CoeCache) => void;
}) {
  const [addressOpen, setAddressOpen] = useState(false);
  const { view, setView, select, list, edit, setEdit, animate } = useDataView(memory, `coe:${cacheKey}`, Boolean(cache?.dictionary));
  const { category, expanded, collapsed } = view;
  const position = slave?.position;
  const bit = slave && !isSlaveStateUnknown(slave) ? readingBit[slave.state] : undefined;
  const dictionary = cache?.dictionary;
  const round = cache?.round;
  const progress = useMemo(() => dictionary && round && bit !== undefined
    ? planCoeRead(dictionary, bit, round) : undefined, [dictionary, bit, round]);
  const update = useCallback((change: (previous: CoeCache) => CoeCache) => onCache(cacheKey, change), [cacheKey, onCache]);
  const [more, setMore] = useState<HTMLElement | null>(null);
  const monitor = category === categories.length;
  const search = monitor ? view.watchSearch ?? "" : view.search;
  const identity = slave?.identity;
  const model = `${identity?.vendor_id}:${identity?.product_code}`;
  const baselineKey = `benchcat-coe-baseline:${model}:${identity?.revision}:${identity?.serial_number}:${position}`;
  const [baseline, setBaseline] = useState(() => stored<Baseline>(baselineKey));
  const [confirm, setConfirm] = useState<"更新基准" | "清除基准">();
  const baselineTime = baseline && new Date(baseline.savedAt).toLocaleString("sv-SE").slice(0, 16);
  const comparing = Boolean(baseline && view.differencesOnly && !monitor);
  const watchKey = `benchcat-coe-watch:${model}`;
  const [watch, setWatch] = useState(() => {
    const saved = stored<{ ids: string[]; intervalMs: number }>(watchKey);
    return { ids: Array.isArray(saved?.ids) ? saved.ids : [],
      intervalMs: saved && watchIntervals.includes(saved.intervalMs) ? saved.intervalMs : 1000 };
  });
  const [watching, setWatching] = useState(false);
  const [watchError, setWatchError] = useState("");
  const watched = useMemo(() => coeWatchItems(dictionary, watch.ids), [dictionary, watch.ids]);
  const watchIds = new Set(watched.map(item => item.id));
  const watchBatch = bit === undefined ? [] : watched.filter(item => item.access & (1 << bit)).map(item => item.address);
  const saveWatch = (next: typeof watch) => {
    setWatch(next);
    try { localStorage.setItem(watchKey, JSON.stringify(next)); }
    catch { notify({ text: "监视设置保存失败", severity: "error", record: false }); }
  };

  // Read the latest controls without restarting the timer on every cache or busy update.
  const pollItems = useEffectEvent(() => busy || round || edit?.writing ? [] : watchBatch);
  const pollDelay = useEffectEvent(() => watch.intervalMs);
  const canWatch = monitor && !scanning && bit !== undefined && watched.length > 0;
  useEffect(() => {
    if (!watching) return;
    if (!canWatch) { setWatching(false); return; }
    let active = true;
    let timer: number | undefined;
    const attempt = `watch:${cacheKey}`;
    const poll = async () => {
      const items = pollItems();
      if (items.length && !readAttempts.has(attempt)) {
        readAttempts.add(attempt);
        try {
          const { values } = await bridgeRequest<{ values: SdoValue[] }>("sdo_read_batch", { position, items }, { history: false, watch: true });
          if (!active) return;
          if (values.length !== items.length) {
            setWatchError("返回的对象数量不符");
            setWatching(false);
            return;
          }
          const readAt = Date.now();
          const returned = Object.fromEntries(items.map((item, i) => [addressKey(item), { ...values[i], readAt }]));
          update(previous => ({ ...previous, watchedAt: readAt, values: { ...previous.values, ...returned },
            changedValues: previous.changedValues?.filter(id => !(id in returned)) }));
        } catch (error) {
          if (!active) return;
          if (!(error instanceof BridgeRequestError && error.code === "PAGE_CHANGED")) {
            setWatchError(errorText(error));
            setWatching(false);
            return;
          }
        } finally {
          readAttempts.delete(attempt);
        }
      }
      if (active) timer = window.setTimeout(poll, pollDelay());
    };
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [watching, canWatch, position, cacheKey, readAttempts, update]);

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
    const fail = (readError: string) => update(previous => previous.round !== round ? { ...previous } : ({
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
        const readAt = Date.now();
        const returned = Object.fromEntries(batch.map((item, i) => [addressKey(item), { ...values[i], readAt }]));
        update(previous => previous.round !== round ? { ...previous } : ({ ...previous, round: { ...round, ...returned } }));
      },
      error => {
        readAttempts.delete(cacheKey);
        if (error instanceof BridgeRequestError && error.code === "PAGE_CHANGED") {
          // A quick return may have mounted a new page before this request settled.
          update(previous => ({ ...previous }));
        } else fail(errorText(error));
      },
    );
  }, [position, bit, readAttempts, cacheKey, dictionary, cache, loadDictionary, progress, round, update]);

  const displayedValues = bit === undefined ? undefined : progress ? { ...cache?.values, ...progress.completed } : cache?.values;
  const differences = coeDifferences(baseline?.values ?? {}, displayedValues ?? {});
  const baselineIds = Object.keys(baseline?.values ?? {});
  const failed = new Set(baselineIds.filter(id => {
    const value = displayedValues?.[id];
    return value && "error" in value;
  }));
  const compareRow = (id: string) => differences.has(id) || failed.has(id);
  const filteredOut = view.selected && (comparing && !compareRow(view.selected) || monitor && !watchIds.has(view.selected));
  // A jump can name an object that the dictionary turns out not to contain.
  useEffect(() => {
    if (!dictionary || !view.selected) return;
    const [index, subindex] = view.selected.split(":").map(Number);
    const object = dictionary.objects.find(item => item.index === index);
    if (filteredOut || !object || (object.entries.length > 0 && !object.entries.some(entry => entry.subindex === subindex))) select();
  }, [dictionary, view.selected, filteredOut, edit?.writing]);

  const saveDisabled = Boolean(round) || !Object.values(displayedValues ?? {}).some(value => "data" in value);
  const changeBaseline = (clear: boolean) => {
    setConfirm(undefined);
    try {
      if (clear) {
        localStorage.removeItem(baselineKey);
        setBaseline(undefined);
        setView({ ...view, differencesOnly: false });
      } else {
        const values = Object.fromEntries(Object.entries(cache?.values ?? {}).flatMap(([id, result]) =>
          "data" in result ? [[id, result.data]] : []));
        const next = { savedAt: Date.now(), values };
        localStorage.setItem(baselineKey, JSON.stringify(next));
        setBaseline(next);
      }
    } catch {
      notify({ text: clear ? "基准清除失败" : "基准保存失败", severity: "error", record: false });
    }
  };
  const query = search.trim().toLowerCase();
  const range = categories[category] ?? categories[0];

  const actions = actionsHost && createPortal(<>
    <Button size="small" variant="outlined" disabled={busy || bit === undefined || !dictionary || Boolean(progress) || Boolean(edit?.writing)}
      onClick={() => {
        setEdit(undefined);
        update(previous => ({ ...previous, round: {}, readError: undefined }));
      }}>刷新值</Button>
    <Button size="small" variant="outlined" disabled={!slave || bit === undefined} aria-pressed={addressOpen && bit !== undefined} aria-expanded={addressOpen && bit !== undefined}
      onClick={() => setAddressOpen(!addressOpen)}>按索引访问</Button>
  </>, actionsHost);
  const storeValue = (address: Address, value: SdoValue) => {
    const entry = dictionary?.objects.find(object => object.index === address.index)?.entries
      .find(item => item.subindex === address.subindex);
    if (!entry) return;
    const id = addressKey(address);
    const readAt = Date.now();
    update(previous => {
      const values = { ...previous.values };
      if ("error" in value && bit !== undefined && !(entry.access & (1 << bit))) delete values[id];
      else values[id] = "data" in value ? { ...value, readAt } : value;
      return { ...previous, values, changedValues: previous.changedValues?.filter(key => key !== id) };
    });
  };

  const read = (address: Address) => run(async () => {
    try {
      const value = await bridgeRequest<{ data: string }>("sdo_read", { position, ...address });
      storeValue(address, value);
      return value;
    } catch (error) {
      storeValue(address, { error: errorText(error) });
      throw error;
    }
  });

  // On a first visit the dictionary load already reads every accessible entry.
  const jumpTarget = useRef(view.reveal && dictionary ? view.selected : undefined);
  const readTarget = useEffectEvent(read);
  useEffect(() => {
    const id = jumpTarget.current;
    if (!id) return;
    if (id !== view.selected || bit === undefined) { jumpTarget.current = undefined; return; }
    if (round || busy || scanning) return;
    jumpTarget.current = undefined;
    const [index, subindex] = id.split(":").map(Number);
    const entry = dictionary?.objects.find(object => object.index === index)?.entries.find(item => item.subindex === subindex);
    if (entry && entry.data_type !== 0x0F && (entry.access & (1 << bit))) void readTarget({ index, subindex });
  }, [view.selected, dictionary, round, busy, scanning, bit]);

  if (!slave) return <>{actions}<EmptyState text="在左侧选择从站后查看 CoE 对象" /></>;
  const empty = bit === undefined ? (isSlaveStateUnknown(slave) || (slave.state !== 1 && slave.state !== 3) ? "从站状态未知，请刷新状态" : `当前为 ${slave.state === 1 ? "INIT" : "BOOT"}，切换到 PREOP 后自动读取`)
    : cache?.dictionaryError ?? (!dictionary ? "正在读取对象字典…" : undefined);

  const write = async (address: Address, data: string, name: string, format = (value: string) => value.toUpperCase(), showReadback?: (value: string) => void) => {
    const displayed = format(data);
    const mismatchText = (readback: string) => `${name} 写入 ${displayed}，回读 ${format(readback)}，不一致`;
    const successText = `${name} 已写入 ${displayed}`;
    const noReadbackText = `${name} 已写入，无法回读`;
    let reason = "未能写入对象";
    const affectsMapping = isPdoMappingIndex(address.index);
    let mappingChanged = true;
    if (affectsMapping) onMappingChange(cacheKey, "pending");
    const result = await run(async () => {
      try {
        const response = await bridgeRequest<SdoWrite>("sdo_write", { position, ...address, data }, { successText, noReadbackText, mismatchText });
        showReadback?.(response.readback ?? "");
        if (response.verified === null) {
          storeValue(address, { error: response.read_error });
          return response;
        }
        storeValue(address, { data: response.readback });
        if (!response.verified) {
          const error = new BridgeRequestError({
            code: "SDO_WRITE_MISMATCH", message: "SDO readback mismatch",
            user_message: mismatchText(response.readback),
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
    return write(address, data, name, value => {
      if (mode) return formatSdoString(value, mode);
      const raw = littleEndianValue(value, spec.bit_length);
      return raw === undefined ? value.toUpperCase() : `${formatEntryValue(raw, spec).decimal ?? raw}（${entryHex(raw, spec.bit_length)}）`;
    });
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
  const objects = new Map(dictionary?.objects.map(object => [object.index, object]));
  let details: ReactNode;

  const entryRow = (object: CoeObject, entry: CoeEntry | undefined, child: boolean) => {
    const name = monitor ? fullName(object, entry, child) : (child ? entry?.name || object.name : object.name || entry?.name) || "—";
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

    const { encoded, decoded, target, destination, targetEntry, mapped, description } = describeCoe(address, spec, raw, objects);
    const base = entry && baseline && compareRow(id) ? coeDisplay(entry, baseline.values[id]) : undefined;
    // Mapping entries compare as encoded objects, not as decimal numbers.
    const baseMeaning = base?.raw !== undefined && encoded ? describeCoe(address, spec, base.raw, objects).description : undefined;
    const baseText = base && (baseMeaning ? `${base.hex} ${baseMeaning}` : base.value);
    const props: ValueEditorProps = {
      id, edit, setEdit, spec: domain ? undefined : spec, mode, raw, data, text, label: `写入 ${name}`, readError,
      readReason: value && "error" in value ? value.reason : undefined, hint: blocked, description, encoded,
      ciaIndex, currentMode: actualMode === undefined ? undefined : Number(BigInt.asIntN(8, actualMode)),
      toggle: Boolean(access.write), changed: changed.has(id), selected: view.selected === id, onSelect: () => select(id),
      write: editable && entry ? parsed => submit(address, entry, name, parsed) : undefined,
      writeDisabled: busy || Boolean(progress),
    };
    if (view.selected === id) {
      const pdoEntry = mapping && [...mapping.tx, ...mapping.rx].find(item => item.index && addressKey(item) === id);
      const readable = entry && bit !== undefined && !domain && Boolean(entry.access & (1 << bit));
      const pinned = watchIds.has(id);
      const full = !pinned && watched.length >= batchSize;
      const watchLabel = pinned ? "移出监视" : full ? "最多监视 32 项" : "加入监视";
      details = <ValueEditor key={id} {...props} details={{
        name, address: addressText(address), close: () => select(),
        meta: [spec?.data_type, spec?.bit_length && `${spec.bit_length} 位`, access.flag !== "—" && access.flag].filter(Boolean).join(" · "),
        refresh: () => void read(address),
        refreshDisabled: !readable || busy || Boolean(progress || edit?.writing),
        baseline: base && { value: baseText!, hex: base.hex },
        watch: <IconButton className="coe-watch" size="small" title={watchLabel} aria-label={watchLabel}
          disabled={!access.read || domain || full || edit?.writing} onClick={() => {
            saveWatch({ ...watch, ids: pinned ? watch.ids.filter(key => key !== id) : [...watch.ids, id] });
            if (monitor) select();
          }}>{pinned ? <ListRemoveIcon /> : <ListAddIcon />}</IconButton>,
        children: <>
          {target && <>
            <h4>{encoded ? "映射到" : "指定 PDO"}</h4>
            <div className="data-meta-grid">
              {decoded ? <><span>对象</span><div>{mapped}</div><span>长度</span><div>{decoded.bits} 位</div>
                <span>所在 PDO</span><div>{hex(object.index)} {object.name}</div></>
                : <><span>PDO</span><div>{hex(target.index)} {destination?.name}</div></>}
            </div>
            {targetEntry && <button className="data-link" disabled={edit?.writing} onClick={() => {
              setEdit(undefined);
              setView(jumpView(view, addressKey(target), target.index));
            }}>打开 {encoded ? addressText(target) : hex(target.index)}</button>}
          </>}
          {(access.read || access.write) && <><h4>权限</h4><div className="data-meta-grid">
            <span>读</span><div>{access.read || "—"}</div><span>写</span><div>{access.write || "—"}</div>
          </div></>}
          <div className="data-links">
            <div className="data-meta">读取时间：{readTime(value && "data" in value ? value.readAt : undefined)}</div>
            {pdoEntry && <button disabled={edit?.writing} onClick={() => onJump(pdoId(pdoEntry))}>在过程数据中查看</button>}
          </div>
        </>,
      }} />;
    }
    return <ValueEditor key={id} {...props} before={<>
      <td className="mono coe-index">{monitor ? addressText(address) : child ? <><span>{hex(object.index)}</span>:{hex(address.subindex, 2).slice(2)}</> : hex(object.index)}</td>
      <td className="data-name" title={name}><span className={monitor ? undefined : "coe-name"} data-child={child}>{name}</span></td>
    </>} after={!view.selected && (comparing ? <td title={baseMeaning ? baseText : base?.hex}><span className="mono">{baseMeaning ? base?.hex : baseText}</span>{baseMeaning && <> <span className="value-description">{baseMeaning}</span></>}</td>
      : <><td title={access.title}>{entry ? access.flag : "—"}</td>
        <td title={spec?.data_type}>{spec?.data_type ?? "—"}</td></>)} />;
  };

  const visibleObjects = (empty ? [] : dictionary?.objects ?? []).filter(object => object.index >= range.from && object.index <= range.to).flatMap(object => {
    const parentMatches = !query || object.name.toLowerCase().includes(query) || matchesIndex(object.index, query);
    const group = object.entries.length > 0 && (object.object_code === 8 || object.object_code === 9 || object.entries.length > 1);
    const entries = object.entries.filter(entry => (!monitor || watchIds.has(`${object.index}:${entry.subindex}`))
      && (!comparing || compareRow(`${object.index}:${entry.subindex}`))
      && (parentMatches || matchesEntry(object.index, entry.subindex, entry.name, typeName(entry), query)));
    if (!entries.length && (monitor || comparing || object.entries.length || !parentMatches)) return [];
    const hits = Boolean(query) && entries.some(entry => matchesEntry(object.index, entry.subindex, entry.name, typeName(entry), query));
    return [{ object, entries, group, open: expanded.has(object.index) || ((comparing || hits) && !collapsed.has(object.index)) }];
  });
  let count = 0, failedCount = 0;
  for (const { object, entries } of visibleObjects) {
    count += entries.length || 1;
    for (const entry of entries) {
      const value = displayedValues?.[`${object.index}:${entry.subindex}`];
      if (value && "error" in value) failedCount++;
    }
  }
  const copyTable = async () => {
    setMore(null);
    try {
      const table = coeTable(visibleObjects, displayedValues ?? {}, objects, cia402, baseline?.values);
      await navigator.clipboard.writeText(table.text);
      notify({ text: `已复制 ${table.count} 项`, severity: "success", record: false });
    } catch {
      notify({ text: "复制失败", severity: "error", record: false });
    }
  };
  const groupIndexes = visibleObjects.filter(item => item.group).map(item => item.object.index);
  const allExpanded = groupIndexes.length > 0 && visibleObjects.every(item => !item.group || item.open);
  const toggleAll = () => {
    setEdit(undefined);
    setView({ ...view, selected: allExpanded ? undefined : view.selected,
      expanded: allExpanded ? new Set() : new Set(groupIndexes), collapsed: allExpanded ? new Set(groupIndexes) : new Set() });
  };

  const rows = visibleObjects.flatMap(({ object, entries, group, open }) => {
    if (monitor) return entries.map(entry => entryRow(object, entry, group));
    if (!group) return [entryRow(object, entries[0], false)];
    const toggle = () => {
      setEdit(undefined);
      const next = new Set(expanded), hidden = new Set(collapsed);
      if (open) { next.delete(object.index); hidden.add(object.index); }
      else { next.add(object.index); hidden.delete(object.index); }
      setView({ ...view, expanded: next, collapsed: hidden,
        selected: open && view.selected?.startsWith(`${object.index}:`) ? undefined : view.selected });
    };
    return [<tr key={object.index} className="data-row">
      <td className="mono coe-index">{hex(object.index)}</td>
      <td className="data-name"><button type="button" className="coe-expand" aria-expanded={open} onClick={toggle} title={object.name} disabled={edit?.writing}>
        <span className="coe-chevron"><ChevronRightIcon /></span><span>{object.name || "—"}</span>
      </button></td>
      <td className="coe-muted value-cell"><div className="cell-value">{comparing ? entries.length : object.max_subindex} 项</div></td>
      {!view.selected && (comparing ? <td /> : <><td /><td /></>)}
    </tr>, ...(open ? entries.map(entry => entryRow(object, entry, true)) : [])];
  });
  return <>
    {actions}
    <div className="coe-toolbar">
      <Tabs className="register-view-tabs" value={category} onChange={(_, category: number) => {
        if (!edit?.writing) { setEdit(undefined); setView({ ...view, category, selected: undefined }); }
      }} aria-label="CoE 对象分类">
        {categories.map((item, i) => <Tab key={item.label} value={i} label={item.label} title={`${hex(item.from)}–${hex(item.to)}`} />)}
        <Tab label={watched.length ? `监视 ${watched.length}` : "监视"} />
      </Tabs>
      <TextField className="register-search" size="small" value={search} onChange={event => {
        setEdit(undefined);
        setView({ ...view, [monitor ? "watchSearch" : "search"]: event.target.value, collapsed: new Set(), selected: undefined });
      }} disabled={edit?.writing} placeholder="搜索名称、索引或类型" inputProps={{ "aria-label": "搜索名称或索引" }}
        InputProps={{ startAdornment: searchIcon }} />
      <div className="coe-tools">
        {monitor && <>
          <Button size="small" variant={watching ? "outlined" : "contained"} disabled={!watching && (!canWatch || !watchBatch.length)}
            onClick={() => { setWatchError(""); setWatching(!watching); }}>{watching ? "暂停监视" : "开始监视"}</Button>
          <FormControl size="small" sx={{ width: 102 }}><Select inputProps={{ "aria-label": "刷新周期" }}
            value={watch.intervalMs} onChange={event => saveWatch({ ...watch, intervalMs: Number(event.target.value) })} sx={{ fontSize: 12 }}>
            {watchIntervals.map(ms => <MenuItem key={ms} value={ms}>{ms / 1000} 秒</MenuItem>)}
          </Select></FormControl>
        </>}
        {!monitor && baseline && <Button size="small" variant="outlined" aria-pressed={comparing} title={`基准：${baselineTime}`}
          disabled={edit?.writing || !!empty} onClick={() => {
            setEdit(undefined);
            setView({ ...view, differencesOnly: !comparing, selected: undefined, collapsed: new Set() });
          }}>只看差异 {differences.size}</Button>}
        <IconButton size="small" aria-label="更多操作" onClick={event => setMore(event.currentTarget)}>
          <MoreIcon sx={{ fontSize: 21 }} />
        </IconButton>
      </div>
    </div>
    <Menu anchorEl={more} open={Boolean(more)} onClose={() => setMore(null)}
      anchorOrigin={{ vertical: "bottom", horizontal: "right" }} transformOrigin={{ vertical: "top", horizontal: "right" }}
      slotProps={{ paper: { sx: { minWidth: 156 } } }}>
      <MenuItem disabled={saveDisabled} onClick={() => {
        setMore(null);
        if (baseline) setConfirm("更新基准");
        else changeBaseline(false);
      }}>{baseline ? "更新基准" : "设为基准"}</MenuItem>
      {baseline && <MenuItem onClick={() => { setMore(null); setConfirm("清除基准"); }}>清除基准</MenuItem>}
      <MenuItem disabled={!visibleObjects.length} onClick={copyTable}>复制表格</MenuItem>
      {monitor && watched.length > 0 && <MenuItem disabled={edit?.writing} onClick={() => {
        setMore(null); setWatching(false); setWatchError(""); select();
        saveWatch({ ...watch, ids: watch.ids.filter(id => !watchIds.has(id)) });
      }}>清空监视</MenuItem>}
    </Menu>
    <Dialog open={Boolean(confirm)} onClose={() => setConfirm(undefined)} fullWidth maxWidth="xs">
      <DialogTitle>{confirm}</DialogTitle>
      <DialogContent><Typography fontSize={13}>{baselineTime} 保存的基准将被{confirm === "更新基准" ? "当前已读到的值替换" : "清除"}，无法恢复</Typography></DialogContent>
      <DialogActions>
        <Button onClick={() => setConfirm(undefined)}>取消</Button>
        <Button variant="contained" disabled={confirm === "更新基准" && saveDisabled}
          onClick={() => changeBaseline(confirm === "清除基准")}>{confirm}</Button>
      </DialogActions>
    </Dialog>
    {monitor && watchError && <div className="process-notice coe-notice" data-warn role="alert" title={watchError}>
      <span>监视已暂停：{watchError}</span>，请点“开始监视”
    </div>}
    {cache?.readError && <div className="process-notice coe-notice" data-warn role="alert" title={cache.readError}>
      <span>读取未完成：{cache.readError}</span>，请点“刷新值”
    </div>}
    {addressOpen && position !== undefined && bit !== undefined && <AddressAccess read={read} blocked={busy || Boolean(progress || edit?.writing)} write={write} />}
    <div className="data-workspace">
      <Card className="data-list" variant="outlined">
        <div className="data-scroll" ref={list}>
          {empty ? <div className="pdo-empty">{empty}
            {bit !== undefined && cache?.dictionaryError && <div><Button size="small" variant="outlined" sx={{ mt: 1.5 }} onClick={loadDictionary}>重试</Button></div>}
          </div> : <table className="data-table coe-table" data-details={Boolean(view.selected)}>
            <colgroup><col style={{ width: monitor || view.selected ? 98 : 106 }} /><col /><col style={{ width: monitor && view.selected ? 248 : 276 }} />
              {!view.selected && (comparing ? <col style={{ width: 316 }} /> : <><col style={{ width: 80 }} /><col style={{ width: 116 }} /></>)}</colgroup>
            <thead><tr>
              <th scope="col">索引</th><th scope="col"><div className="coe-name-head">
                {!monitor && <button type="button" className="coe-chevron bus-chevron" title={allExpanded ? "收起全部" : "展开全部"}
                  aria-label={allExpanded ? "收起全部" : "展开全部"} aria-expanded={allExpanded} disabled={!groupIndexes.length || edit?.writing}
                  onClick={toggleAll}><ChevronRightIcon /></button>}名称
              </div></th><th scope="col">值</th>
              {!view.selected && (comparing ? <th scope="col">基准</th> : <><th scope="col">权限</th><th scope="col">类型</th></>)}
            </tr></thead>
            <tbody>{rows.length ? rows : <tr><td className="pdo-empty" colSpan={view.selected ? 3 : comparing ? 4 : 5}>
              {monitor && !watched.length ? "在对象详情中加入监视"
                : comparing && differences.size > 0 && (category !== 0 || query) ? <>
                  当前筛选下没有差异
                  <div><button type="button" className="data-link" onClick={() => setView({ ...view, category: 0, search: "", collapsed: new Set() })}>查看全部差异</button></div>
                </> : comparing && !differences.size && !failed.size && !query ? comparisonResult(baselineIds, displayedValues) : "没有匹配的对象"}
            </td></tr>}</tbody>
          </table>}
        </div>
        <footer className="data-footer" aria-live="polite">
          {progress ? <span><CircularProgress size={12} color="inherit" /> 正在读取值 {progress.done} / {progress.total}</span>
            : <span>{monitor && query && !empty ? `显示 ${count} / 监视 ${watched.length}` : `${count} 项`}
              {failedCount > 0 && <span className="coe-read-failed"> · {failedCount} 项读取失败</span>}
              {!monitor && !empty && dictionary && (dictionary.source === "esi" ? " · 目录来自 ESI，值从从站读取" : " · 来自从站 SDO 信息")}</span>}
          {!empty && <span>{monitor ? watching ? `监视中 · ${readTime(cache?.watchedAt)}`
            : cache?.watchedAt && `监视已暂停 · ${readTime(cache.watchedAt)}` : readTime(cache?.readAt)}</span>}
        </footer>
      </Card>
      <RegisterDetailsPanel open={!empty && Boolean(details)} animate={animate}>{details}</RegisterDetailsPanel>
    </div>
  </>;
}

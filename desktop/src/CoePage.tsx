import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Button, Card, CircularProgress, Tab, Tabs, TextField } from "@mui/material";
import { ChevronRight, SearchRounded } from "@mui/icons-material";
import { BridgeRequestError, bridgeRequest } from "./api";
import { isSlaveStateUnknown } from "./slaveState";
import { hex, type CoeDictionary, type CoeEntry, type CoeObject, type SlaveInfo } from "./types";
import { ValueEditor } from "./ValueEditor";
import {
  entryHex, formatEntryValue, formatSdoString, integerKind, littleEndianHex, littleEndianValue,
  parseDraft, parseSdoString, type StringMode, type ValueSpec,
} from "./valueCodec";

type SdoValue = { data: string } | { error: string };
type SdoWrite = { verified: boolean; readback: string };
type Run = <T>(operation: () => Promise<T>, success?: string | ((result: T) => string | undefined)) => Promise<T | undefined>;
type Address = { index: number; subindex: number };
type Edit = { key: string; draft: string; error?: string; writing?: boolean };

export interface CoeCache {
  dictionary?: CoeDictionary;
  dictionaryError?: string;
  values?: Record<string, SdoValue>;
  progress?: { done: number; total: number };
  readAt?: number;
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
const addressText = ({ index, subindex }: Address) => `${hex(index)}:${hex(subindex, 2).slice(2)}`;
const errorText = (error: unknown) => error instanceof BridgeRequestError ? error.message : "操作未完成，请检查连接后重试";
const typeName = (entry: CoeEntry) => entry.data_type >= 0x30 && entry.data_type <= 0x37 ? `BIT${entry.data_type - 0x2F}`
  : typeNames[entry.data_type] || entry.type_name || hex(entry.data_type);
const stringMode = (entry: CoeEntry): StringMode | undefined => entry.data_type === 0x0A ? "octets"
  : entry.data_type === 9 || entry.data_type === 0x0B ? "ascii" : undefined;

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
  return { flag: flag + (access & 0xC0 ? " P" : ""), title: `读：${read || "—"} · 写：${write || "—"}`, write };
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

function AddressAccess({ position, run }: { position: number; run: Run }) {
  const [index, setIndex] = useState("0x6060");
  const [subindex, setSubindex] = useState("0");
  const [data, setData] = useState("");
  const [busy, setBusy] = useState(false);
  const address = { position, index: Number(index), subindex: Number(subindex) };

  const request = async (write: boolean) => {
    setBusy(true);
    try {
      if (!write) {
        const result = await run(() => bridgeRequest<{ data: string }>("sdo_read", address));
        if (result) setData(result.data);
        return;
      }
      await run(async () => {
        const result = await bridgeRequest<SdoWrite>("sdo_write", { ...address, data });
        if (!result.verified) {
          const error = new BridgeRequestError({
            code: "SDO_WRITE_MISMATCH", message: "SDO readback mismatch",
            user_message: `从站 ${position}：SDO 写入后回读不一致`,
          });
          error.historyRecorded = true;
          throw error;
        }
        return result;
      }, "已写入，回读一致");
    } finally {
      setBusy(false);
    }
  };

  return <div className="process-byte-editor coe-address-bar">
    <TextField label="索引" size="small" sx={{ width: 96, flexShrink: 0 }} value={index}
      onChange={event => setIndex(event.target.value)} inputProps={{ className: "mono" }} />
    <TextField label="子索引" size="small" sx={{ width: 64, flexShrink: 0 }} value={subindex}
      onChange={event => setSubindex(event.target.value)} inputProps={{ className: "mono" }} />
    <TextField label="数据（十六进制）" size="small" fullWidth value={data}
      onChange={event => setData(event.target.value)} inputProps={{ className: "mono" }} />
    <Button size="small" variant="outlined" disabled={busy} onClick={() => request(false)}>读取</Button>
    <Button size="small" variant="contained" disabled={busy || !data.trim()} onClick={() => request(true)}>写入</Button>
  </div>;
}

export function CoePage({ slave, run, actionsHost, cacheKey, cache, readAttempts, onCache }: {
  slave?: SlaveInfo;
  run: Run;
  actionsHost: HTMLElement | null;
  cacheKey: string;
  cache?: CoeCache;
  readAttempts: Set<string>;
  onCache: (key: string, change: (previous: CoeCache) => CoeCache) => void;
}) {
  const [category, setCategory] = useState(0);
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [addressOpen, setAddressOpen] = useState(false);
  const [edit, setEdit] = useState<Edit>();
  const position = slave?.position;
  const bit = slave && !isSlaveStateUnknown(slave) ? readingBit[slave.state] : undefined;
  const activeBit = useRef<number>(undefined);

  useLayoutEffect(() => {
    activeBit.current = bit;
    return () => { activeBit.current = undefined; };
  }, [bit]);

  const update = useCallback((change: (previous: CoeCache) => CoeCache) => onCache(cacheKey, change), [cacheKey, onCache]);
  const readValues = useCallback(async (dictionary: CoeDictionary, target: number, readBit: number) => {
    if (activeBit.current !== readBit) return;
    const items = dictionary.objects.flatMap(object => object.entries
      .filter(entry => entry.data_type !== 0x0F && (entry.access & (1 << readBit)))
      .map(entry => ({ index: object.index, subindex: entry.subindex })));
    update(previous => ({ ...previous, readError: undefined, progress: { done: 0, total: items.length } }));
    try {
      for (let offset = 0; offset < items.length && activeBit.current === readBit; offset += 32) {
        const batch = items.slice(offset, offset + 32);
        const { values } = await bridgeRequest<{ values: SdoValue[] }>("sdo_read_batch", { position: target, items: batch }, { history: false });
        const returned = Object.fromEntries(batch.map((item, i) => [addressKey(item), values[i]]));
        const done = offset + batch.length;
        update(previous => ({
          ...previous, values: { ...previous.values, ...returned },
          progress: { done, total: items.length }, readAt: done === items.length ? Date.now() : previous.readAt,
        }));
      }
      if (!items.length) update(previous => ({ ...previous, readAt: Date.now() }));
    } catch (error) {
      if (!(error instanceof BridgeRequestError && error.code === "PAGE_CHANGED")) {
        const message = errorText(error);
        update(previous => ({ ...previous, readError: message }));
      }
    } finally {
      update(previous => ({ ...previous, progress: undefined }));
    }
  }, [update]);

  const loadDictionary = useCallback(async () => {
    if (position === undefined || bit === undefined) return;
    readAttempts.add(cacheKey);
    update(previous => ({ ...previous, dictionaryError: undefined }));
    let reason = "未能读取对象字典";
    const dictionary = await run(async () => {
      try {
        return await bridgeRequest<CoeDictionary>("coe_dictionary", { position });
      } catch (error) {
        reason = errorText(error);
        throw error;
      }
    });
    update(previous => ({ ...previous, dictionary, dictionaryError: dictionary ? undefined : reason }));
    if (dictionary && activeBit.current !== undefined) await readValues(dictionary, position, activeBit.current);
  }, [position, bit, readAttempts, cacheKey, run, update, readValues]);

  useEffect(() => {
    if (position !== undefined && bit !== undefined && !readAttempts.has(cacheKey) && !cache?.dictionary) {
      void loadDictionary();
    }
  }, [position, bit, readAttempts, cacheKey, cache?.dictionary, loadDictionary]);

  const dictionary = cache?.dictionary;
  const progress = cache?.progress;
  const query = search.trim().toLowerCase();
  const range = categories[category];
  const empty = !slave ? "在左侧选择从站后查看 CoE 对象"
    : bit === undefined ? (isSlaveStateUnknown(slave) || (slave.state !== 1 && slave.state !== 3) ? "从站状态未知，请刷新状态" : `当前为 ${slave.state === 1 ? "INIT" : "BOOT"}，切换到 PREOP 后自动读取`)
    : cache?.dictionaryError ?? (!dictionary ? "正在读取对象字典…" : undefined);

  const actions = actionsHost && createPortal(<>
    <Button size="small" variant="outlined" disabled={bit === undefined || !dictionary || Boolean(progress)}
      onClick={() => { if (dictionary && bit !== undefined && position !== undefined) void readValues(dictionary, position, bit); }}>刷新值</Button>
    <Button size="small" variant="text" disabled={!slave || bit === undefined} aria-expanded={addressOpen}
      onClick={() => setAddressOpen(!addressOpen)}>按索引访问</Button>
  </>, actionsHost);

  const submit = async (event: FormEvent, address: Address, entry: CoeEntry, name: string, pending: Edit) => {
    event.preventDefault();
    if (position === undefined || bit === undefined || pending.writing || !(entry.access & (1 << (bit + 3)))) return;
    const mode = stringMode(entry);
    const spec = valueSpec(entry);
    const parsed = mode ? parseSdoString(pending.draft, mode) : parseDraft(pending.draft, spec);
    if ("error" in parsed) {
      setEdit({ ...pending, error: parsed.error });
      return;
    }
    const data = "raw" in parsed ? littleEndianHex(parsed.raw, spec.bit_length) : parsed.data;
    const displayed = "raw" in parsed
      ? `${formatEntryValue(parsed.raw, spec).decimal ?? parsed.raw}（${entryHex(parsed.raw, spec.bit_length)}）`
      : formatSdoString(data, mode!);
    const writing = { ...pending, writing: true, error: undefined };
    setEdit(writing);
    let reason: string | undefined;
    const result = await run(async () => {
      try {
        return await bridgeRequest<SdoWrite>("sdo_write", { position, ...address, data });
      } catch (error) {
        reason = errorText(error);
        throw error;
      }
    }, response => response.verified ? `从站 ${position} · ${addressText(address)} ${name} 已写入 ${displayed}` : undefined);
    if (result?.verified) {
      update(previous => ({ ...previous, values: { ...previous.values, [pending.key]: { data: result.readback } } }));
    } else if (result) {
      reason = `写入后回读不一致（回读：${result.readback.toUpperCase()}）`;
    }
    setEdit(current => current !== writing ? current : result?.verified ? undefined : { ...pending, error: reason });
  };

  const entryRow = (object: CoeObject, entry: CoeEntry | undefined, child: boolean) => {
    const name = (child ? entry?.name || object.name : object.name || entry?.name) || "—";
    const address = { index: object.index, subindex: entry?.subindex ?? 0 };
    const id = addressKey(address);
    const value = cache?.values?.[id];
    const mode = entry && stringMode(entry);
    const spec = entry && valueSpec(entry);
    const domain = entry?.data_type === 0x0F;
    const access = accessInfo(entry?.access ?? 0);
    const writableNow = Boolean(entry && bit !== undefined && (entry.access & (1 << (bit + 3))));
    const editable = Boolean(writableNow && entry && spec && !domain && (mode || integerKind(spec) || entry.data_type === 8 || entry.data_type === 0x11));
    const blocked = !writableNow && access.write ? `当前状态不可写（可在 ${access.write} 写入）` : undefined;
    const data = value && "data" in value ? value.data : undefined;
    const readError = value && "error" in value ? value.error : undefined;
    const raw = data !== undefined && spec && !mode && !domain ? littleEndianValue(data, spec.bit_length) : undefined;
    const formatted = raw !== undefined && spec ? formatEntryValue(raw, spec) : undefined;
    const text = mode && data !== undefined ? formatSdoString(data, mode) : undefined;
    const pending = editable && edit?.key === id ? edit : undefined;
    const decimal = pending ? pending.draft : formatted ? formatted.decimal ?? "" : "—";
    const open = () => {
      if (!pending && !edit?.writing) setEdit({ key: id, draft: text ?? formatted?.decimal ?? formatted?.hex ?? "" });
    };

    return <Fragment key={id}>
      <tr className="data-row" tabIndex={editable ? 0 : undefined}
        onKeyDown={editable ? event => { if (event.key === "Enter") { event.preventDefault(); open(); } } : undefined}>
        <td className="mono coe-index">{child ? <><span>{hex(object.index)}</span>:{hex(address.subindex, 2).slice(2)}</> : hex(object.index)}</td>
        <td className="data-name" title={name}><span className="coe-name" data-child={child}>{name}</span></td>
        <td className="mono coe-access" title={access.title}>{entry ? access.flag : "—"}</td>
        <td title={spec?.data_type}>{spec?.data_type ?? "—"}</td>
        {domain ? <td className="coe-muted" colSpan={2}>域对象</td>
          : mode && (!readError || pending)
            ? <td colSpan={2} className={mode === "octets" ? "mono data-decimal" : "data-decimal"}
              data-editable={editable || undefined} data-editing={Boolean(pending) || undefined} onClick={editable ? open : undefined}
              data-missing={text === undefined && !pending || undefined} title={blocked ?? text}>{pending?.draft ?? text ?? "—"}</td>
            : <>
              <td className={readError && !pending ? "data-number data-decimal coe-read-failed" : "mono data-number data-decimal"}
                data-editable={editable || undefined} data-editing={Boolean(pending) || undefined}
                data-missing={!readError && !formatted && !pending || undefined} onClick={editable ? open : undefined}
                title={readError ?? blocked ?? decimal}>{readError && !pending ? "读取失败" : decimal}</td>
              <td className="mono data-hex" title={formatted?.hex}>{formatted?.hex}</td>
            </>}
        <td />
      </tr>
      {pending && entry && <tr className="data-editor"><td colSpan={7}>
        <ValueEditor spec={mode ? undefined : spec} draft={pending.draft} error={pending.error} writing={pending.writing}
          hint={mode === "octets" ? "十六进制字节 · Enter 写入 · Esc 取消"
            : mode === "ascii" ? "ASCII 文本 · Enter 写入 · Esc 取消" : undefined}
          label={`写入 ${name}`} onChange={draft => setEdit({ key: id, draft })}
          onWrite={event => void submit(event, address, entry, name, pending)} onCancel={() => setEdit(undefined)} />
      </td></tr>}
    </Fragment>;
  };

  const rows = dictionary?.objects.filter(object => object.index >= range.from && object.index <= range.to).flatMap(object => {
    const parentMatches = !query || object.name.toLowerCase().includes(query) || matchesIndex(object.index, query);
    const hits = query ? object.entries.filter(entry => matchesChild(object, entry, query)) : [];
    if (!parentMatches && !hits.length) return [];
    const group = object.entries.length > 0 && (object.object_code === 8 || object.object_code === 9 || object.entries.length > 1);
    if (!group) return [entryRow(object, object.entries[0], false)];

    const open = expanded.has(object.index) || hits.length > 0;
    const toggle = () => setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(object.index)) next.delete(object.index);
      else next.add(object.index);
      return next;
    });
    return [<tr key={object.index} className="data-row">
      <td className="mono coe-index">{hex(object.index)}</td>
      <td className="data-name"><button type="button" className="coe-expand" aria-expanded={open} onClick={toggle} title={object.name}>
        <span className="coe-chevron"><ChevronRight /></span><span>{object.name || "—"}</span>
      </button></td>
      <td /><td />
      <td className="data-number coe-muted" colSpan={2}>{object.max_subindex} 项</td>
      <td />
    </tr>, ...(open ? (parentMatches ? object.entries : hits).map(entry => entryRow(object, entry, true)) : [])];
  }) ?? [];

  return <>
    {actions}
    <div className="coe-toolbar">
      <Tabs className="register-view-tabs" value={category} onChange={(_, value: number) => setCategory(value)} aria-label="CoE 对象分类">
        {categories.map((item, i) => <Tab key={item.label} value={i} label={item.label} title={`${hex(item.from)}–${hex(item.to)}`} />)}
      </Tabs>
      <TextField className="register-search" size="small" value={search} onChange={event => setSearch(event.target.value)}
        placeholder="搜索名称或索引，例如 6041" inputProps={{ "aria-label": "搜索名称或索引" }}
        InputProps={{ startAdornment: <SearchRounded sx={{ fontSize: 18, color: "text.secondary", mr: 0.75 }} /> }} />
      <div className="coe-status" aria-live="polite">
        {progress ? <><CircularProgress size={12} color="inherit" />正在读取值 {progress.done} / {progress.total}</>
          : dictionary && <>
            {dictionary.source === "esi" ? <>目录来自 ESI<span className="coe-source-warning">（值从从站读取）</span></>
              : "来源：从站 SDO 信息"}
            <span>· {Object.keys(cache?.values ?? {}).length} 项{cache?.readAt ? ` · 读取于 ${new Date(cache.readAt).toLocaleTimeString("zh-CN", { hour12: false })}` : ""}</span>
          </>}
        {cache?.readError && <span className="coe-read-failed" title={cache.readError}>读取值失败 · {cache.readError}</span>}
      </div>
    </div>
    {addressOpen && position !== undefined && bit !== undefined && <AddressAccess position={position} run={run} />}
    <Card className="coe-card">
      {empty ? <div className="pdo-empty">{empty}
        {bit !== undefined && cache?.dictionaryError && <div><Button size="small" variant="text" onClick={loadDictionary}>重试</Button></div>}
      </div> : <table className="data-table coe-table">
        <colgroup><col style={{ width: 112 }} /><col /><col style={{ width: 64 }} /><col style={{ width: 116 }} />
          <col style={{ width: 184 }} /><col style={{ width: 160 }} /><col style={{ width: 24 }} /></colgroup>
        <thead><tr>
          <th scope="col">索引</th><th scope="col">名称</th><th scope="col">标志</th><th scope="col">类型</th>
          <th scope="col" className="data-number">值</th><th scope="col" /><th scope="col" />
        </tr></thead>
        <tbody>{rows.length ? rows : <tr><td className="pdo-empty" colSpan={7}>没有匹配的对象</td></tr>}</tbody>
      </table>}
    </Card>
  </>;
}

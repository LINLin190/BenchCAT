import packageInfo from "../package.json";
import { alStatusInfo } from "./alStatus";
import { diagnosticCache as cache } from "./diagnosticCache";
import { decodeEepromStatus, eepromDiagnostics } from "./eepromDiagnostics";
import { messageHistory, messageTime, resultLabels, type HistoryMessage } from "./messageHistory";
import type { PdoMappingState } from "./ProcessDataPage";
import { currentAlCode, isSlaveStateUnknown, slaveStateLabel } from "./slaveState";
import { hex, shortAdapterName, type AdapterInfo, type PdoEntry, type SlaveInfo, type WorkbenchStatus } from "./types";

export type MappingRead = { version: number; value?: PdoMappingState; writing?: boolean; readAt?: number };
const missing = "没有读取";
const iso = (ms: number) => new Date(ms).toISOString();
const time = (ms: number) => messageTime(ms, ms, true);
const unit = (value: number | null | undefined, suffix: string) => value == null ? missing : `${value} ${suffix}`;
const version = (value?: string | null) => value && /^\d+(\.\d+){1,3}$/.test(value) ? value : null;

function diagnosticMessage(entry: HistoryMessage, adapterNames: string[]) {
  // Drop only the affected field. Adjacent details can still explain the fault.
  const clean = (text?: string) => {
    if (!text || /\\|(?:^|[^a-z\d])[a-z]:|(?:^|\s)\/(?:[^/\s]+\/)+/i.test(text)) return undefined;
    if (/\.(?:xml|bin|log|txt|zip|jsonl?|csv|pcapng|pcap|dmp|exe|dll|py|pdf|ini|bak)\b/i.test(text)) return undefined;
    if (/NPF|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|(?:[\da-f]{2}[:-]){5}[\da-f]{2}/i.test(text)) return undefined;
    if (/\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[\da-f]{1,4}:){3,}|[\da-f]{1,4}::[\da-f]/i.test(text)) return undefined;
    if (/(?:用户名|主机名|连接名|序列号|站别名|user_?name|host_?name|serial(?:[ _]?number)?|station[ _]?alias)\s*[:：=]|(?:序列号|站别名)\s*\d/i.test(text)) return undefined;
    if (adapterNames.some(name => text.toLowerCase().includes(name))) return undefined;
    // SDO and register mismatches can include both values. EEPROM verification can include raw bytes.
    if (/(?:写入值|回读值|写入字节)[:：]|处不一致（期望 0x[\da-f]+，实际 0x/i.test(text)) return undefined;
    if (entry.operation === "寄存器写入" && /(?:写入|当前值) (?:0x|[\da-f]{2} )/i.test(text)) return undefined;
    return text;
  };
  const operation = clean(entry.operation) ?? "操作";
  const sdo = entry.operation === "SDO 读取" || entry.operation === "SDO 写入";
  const brief = entry.operation === "写入输出" || entry.operation === "写入输出变量" || (sdo && entry.result === "success");
  const context = brief ? (entry.context || entry.text).match(/^从站 \d+/)?.[0]
    : entry.context?.split(" · ").map(clean).filter(Boolean).join(" · ") || undefined;
  const details = brief ? undefined : entry.details?.map(clean).filter((text): text is string => Boolean(text));
  const wkc = brief ? undefined : entry.wkc?.filter(item => clean(item.label));
  return {
    time: iso(entry.time), firstTime: iso(entry.firstTime), count: entry.repeatCount, result: resultLabels[entry.result],
    operation, text: brief || sdo ? operation : clean(entry.text) ?? operation, context,
    reason: brief ? undefined : clean(entry.reason), details, wkc,
  };
}

function mappingEntry(entry: PdoEntry) {
  const { pdo_index, pdo_name, index, subindex, bit_offset, bit_length, name, data_type } = entry;
  return { pdo_index: hex(pdo_index), pdo_name, index: hex(index), subindex, bit_offset, bit_length,
    name: name || (index === 0 ? "填充" : null), type: data_type };
}

function eepromReport(slave: SlaveInfo) {
  const diag = eepromDiagnostics(slave);
  const status = isSlaveStateUnknown(slave) ? null : slave.eeprom_status;
  const issues: string[] = [];
  if (slave.eeprom_readback_mismatch) issues.push("回读不一致");
  if (slave.eeprom_status_error) issues.push("状态读取失败");
  if (diag.info.text === "—" && !slave.eeprom_written && !isSlaveStateUnknown(slave)) {
    if (slave.sii_status === "unreadable") issues.push("设备信息读取失败");
    if (slave.sii_status === "invalid") issues.push("设备信息无效");
    if (slave.sii_status === "blank" && diag.crc.text !== "空白") issues.push("设备信息空白");
  }
  for (const row of diag.rows) if (row.different) issues.push(`${row.name} 不一致`);
  const errors = decodeEepromStatus(status, diag.family)?.fields.filter(field => field.error) ?? [];
  for (const field of errors) {
    if (field.shift === 12 && diag.load.text === "未加载") continue;
    issues.push(({ 15: "忙", 14: "写使能错误", 13: "应答或命令错误", 12: "未加载", 11: "校验错误", 3: "未检测到 EEPROM" } as Record<number, string>)[field.shift]);
  }
  if (!issues.length && status == null && diag.read.text === "—") return null;
  return { status: status == null ? null : hex(status), read: diag.read.text, checksum: diag.crc.text, load: diag.load.text, info: diag.info.text, issues };
}

function stationReport(slave: SlaveInfo, mapping?: MappingRead) {
  const { position, configured_address, input_size, output_size, identity } = slave;
  const { vendor_id, product_code, revision } = identity;
  const code = isSlaveStateUnknown(slave) ? slave.observed_al_status : currentAlCode(slave);
  const counter = cache.counters.get(position), counts = counter?.value;
  const sync = cache.sync.get(position), sm = sync?.value;
  const wkc = cache.cycle?.value.slave_wkc[position - 1];
  const dc = cache.dc?.value.dc_state?.[position - 1];
  const rows = [...(cache.registers.get(position)?.values() ?? [])].sort((a, b) => a.address - b.address);
  return {
    position, snapshotAt: iso(cache.snapshotAt), name: slave.product_model || slave.name || null, address: configured_address == null ? null : hex(configured_address),
    state: slaveStateLabel(slave), alCode: code == null ? null : hex(code), alDescription: code == null ? null : alStatusInfo(code).name,
    identity: slave.identity_valid === false ? null : { vendor: hex(vendor_id, 8), product: hex(product_code, 8), revision: hex(revision, 8) },
    esc: slave.chip_model, input_size, output_size, dlStatus: slave.dl_status == null ? null : hex(slave.dl_status),
    eeprom: eepromReport(slave),
    wkc: wkc && cache.cycle ? { readAt: iso(cache.cycle.at), actual: wkc.actual, expected: wkc.expected, errors: wkc.errors } : null,
    dc: dc && cache.dc ? { readAt: iso(cache.dc.at), state: ["synced", "syncing", "lost"].includes(dc) ? dc : "inactive",
      diff_ns: cache.dc.value.dc_diff_ns?.[position - 1] ?? null } : null,
    counters: counts && counter ? { readAt: iso(counter.at), ...("error" in counts ? { failed: true } : {
      dlStatus: hex(counts.dl_status), processing_unit: counts.processing_unit, pdi: counts.pdi, pdi_error_code: hex(counts.pdi_error_code),
      ports: counts.ports.map(({ invalid_frame, rx_error, forwarded, lost_link }) => ({ invalid_frame, rx_error, forwarded, lost_link })),
    }) } : null,
    sync: sync && sm ? { readAt: iso(sync.at), watchdog_ns: sm.watchdog_ns, timeouts: sm.timeouts, dc_control: sm.dc_control, dc_activation: sm.dc_activation,
      sms: sm.sms.map(({ index, kind, start, expected, length, active, watchdog }) => ({ index, kind, start: hex(start), expected, length, active, watchdog })),
      fmmus: sm.fmmus.map(({ index, logical, physical, length, access }) => ({ index, logical: hex(logical, 8), physical: hex(physical), length, access })),
    } : null,
    pdo: !mapping?.writing && mapping?.readAt && typeof mapping.value === "object" ? {
      readAt: iso(mapping.readAt), rx: mapping.value.rx.map(mappingEntry), tx: mapping.value.tx.map(mappingEntry),
    } : null,
    registers: rows.map(({ address, name, data, at }) => ({ address: hex(address), name, value: data, readAt: iso(at) })),
  };
}

function stationLines(station: ReturnType<typeof stationReport>) {
  const { position, name, address, state, alCode, alDescription, identity, esc, input_size, output_size, counters, sync, eeprom } = station;
  const lines = [
    `从站 ${position} · ${name ?? missing} · 站地址 ${address ?? missing}`,
    `  ${state} · AL 状态码 ${alCode ? `${alCode}（${alDescription}）` : missing}`,
    `  Vendor ID ${identity?.vendor ?? missing} · Product Code ${identity?.product ?? missing} · Revision ${identity?.revision ?? missing}`,
    `  ESC ${esc ?? missing} · 输入 ${unit(input_size, "B")} · 输出 ${unit(output_size, "B")}`,
  ];
  if (!counters || "failed" in counters) lines.push(`  错误计数 ${counters ? "读取失败" : missing}`);
  else {
    const count = (value: number) => value === 255 ? "255+" : value;
    counters.ports.forEach((p, index) => {
      const faults = [p.invalid_frame && `无效帧 ${count(p.invalid_frame)}`, p.rx_error && `接收错误 ${count(p.rx_error)}`,
        p.forwarded && `转发错误 ${count(p.forwarded)}`, p.lost_link && `链路丢失 ${count(p.lost_link)}`].filter(Boolean);
      if (faults.length) lines.push(`  端口 ${index} · ${faults.join(" · ")}`);
    });
    if (counters.processing_unit) lines.push(`  处理单元错误 ${count(counters.processing_unit)}`);
    if (counters.pdi) lines.push(`  PDI 错误 ${count(counters.pdi)} · 最近错误码 ${counters.pdi_error_code}`);
  }
  if (!eeprom) lines.push(`  EEPROM · ${missing}`);
  else {
    const { read, load, checksum, info, issues } = eeprom;
    lines.push(["  EEPROM", read === "—" ? missing : read === "读取失败" ? read : `读取${read}`,
      load === "未确认" ? "加载未确认" : load, checksum !== "—" && `CRC ${checksum}`,
      info !== "—" && `XML 设备信息${info}`, ...issues].filter(Boolean).join(" · "));
  }
  if (sync?.timeouts) lines.push(`  SM 看门狗超时 ${sync.timeouts} 次 · 看门狗时间 ${sync.watchdog_ns / 1e6} ms`);
  if (!sync) lines.push(`  同步与映射 ${missing}`);
  else for (const sm of sync.sms) {
    if (sm.active && sm.start !== "0x0000" && sm.expected != null && sm.length !== sm.expected) {
      lines.push(`  SM${sm.index} 长度不一致 · 当前 ${sm.length} B · 预期 ${sm.expected} B`);
    }
  }
  return lines;
}

export function collectDiagnostics(status: WorkbenchStatus, adapters: AdapterInfo[], mappings: Record<string, MappingRead>) {
  const now = Date.now();
  const env = cache.environment;
  const environment = { software: packageInfo.version, windows: version(env?.value.windows), npcap: version(env?.value.npcap), readAt: env ? iso(env.at) : null };
  // Windows 11 still reports itself as 10.0; the build number tells them apart.
  const windows = environment.windows && `${Number(environment.windows.split(".")[2]) >= 22000 ? 11 : 10}（${environment.windows}）`;
  const lines = [`BenchCAT 诊断信息 · ${time(now)}（本地时间）`,
    `BenchCAT ${environment.software} · Windows ${windows ?? missing} · Npcap ${environment.npcap ?? missing}`, "", "总线"];
  const connected = status.connected && cache.session === `${status.host_generation}:${status.session_id}`;
  const slaves = connected ? status.slaves.map(s => stationReport(s, mappings[`${cache.session}:${s.position}`])) : [];
  const cycle = cache.cycle?.value, frames = cache.frames?.value;
  const adapter = adapters.find(a => a.name === status.adapter);
  const bus = connected ? {
    snapshotAt: iso(cache.snapshotAt), adapter: adapter?.description && adapter.description !== adapter.name ? shortAdapterName(adapter.description) : null,
    isolated: status.isolated ?? null,
    running: status.cycle_running, cyclePositions: status.cycle_positions?.slice() ?? null,
    cycle: cycle && cache.cycle ? { readAt: iso(cache.cycle.at), period_us: cycle.period_us, actual_wkc: cycle.actual_wkc, expected_wkc: cycle.expected_wkc,
      wkc_error_count: cycle.wkc_error_count, lost_frames: cycle.lost_frames, cycle_count: cycle.cycle_count, timeout_count: cycle.timeout_count,
      consecutive_errors: cycle.consecutive_errors, late_count: cycle.late_count, max_interval_us: cycle.max_interval_us, max_jitter_us: cycle.max_jitter_us,
      missed_ticks: cycle.missed_ticks } : null,
    frames: frames && cache.frames ? { readAt: iso(cache.frames.at), cyclic_sent: frames.cyclic_sent, cyclic_lost: frames.cyclic_lost,
      acyclic_sent: frames.acyclic_sent, acyclic_lost: frames.acyclic_lost, acyclic_wkc_errors: frames.acyclic_wkc_errors,
      tx_errors: frames.tx_errors, rx_errors: frames.rx_errors } : null,
    topology: cache.topology ? { readAt: iso(cache.topology.at), slaves: cache.topology.value.slaves.map(({ position, parent, parent_port, entry_port, ports }) => ({
      position, parent, parent_port, entry_port, ports: ports.map(({ type, link, loop_closed, communication }) => ({
        type: ["none", "unconfigured", "ebus", "mii", "reserved"].includes(type) ? type : null, link, loop_closed, communication,
      })),
    })) } : null,
  } : null;
  if (!bus) lines.push("未连接");
  else {
    const members = bus.running && bus.cyclePositions?.length ? ` · 参与通信的从站 ${bus.cyclePositions.join("、")}` : "";
    lines.push(`${slaves.length} 个从站 · 网卡 ${bus.adapter ?? missing} · 网卡隔离${bus.isolated == null ? missing : bus.isolated ? "已启用" : "未启用"}`,
      `周期通信${bus.running ? "运行中" : "已停止"}${members}${cycle && cache.cycle ? ` · 最近采样 ${time(cache.cycle.at)}` : ""}`,
      `周期 ${cycle?.period_us == null ? missing : `${cycle.period_us / 1000} ms`} · WKC（实际 / 期望）${cycle ? `${cycle.actual_wkc} / ${cycle.expected_wkc}` : missing} · WKC 错误 ${cycle?.wkc_error_count ?? missing}`,
      `周期丢帧 ${cycle?.lost_frames ?? frames?.cyclic_lost ?? missing} · 非周期丢帧 ${frames?.acyclic_lost ?? missing} · 最大抖动 ${unit(cycle?.max_jitter_us, "µs")}`);
    lines.push(bus.topology ? "拓扑" : `拓扑 ${missing}`);
    const port = (number: number | null) => number == null ? "" : ` 端口 ${number}`;
    for (const node of bus.topology?.slaves ?? []) {
      const parent = node.parent == null ? "上游未确认" : node.parent === 0 ? "主站" : `从站 ${node.parent}${port(node.parent_port)}`;
      lines.push(`  ${parent} → 从站 ${node.position}${port(node.entry_port)}`);
    }
    for (const station of slaves) lines.push("", ...stationLines(station));
  }
  const adapterNames = adapters.map(adapter => adapter.name.toLowerCase()).filter(Boolean);
  const messages = messageHistory.connectionEntries().map(entry => diagnosticMessage(entry, adapterNames));
  lines.push("", `本次连接的消息（${messages.length} 条，最新在前）`);
  for (const m of messages) {
    const wkc = m.wkc?.map(w => `${w.label} ${w.actual} / ${w.expected}`) ?? [];
    lines.push([time(Date.parse(m.time)), m.result, m.context && !m.text.includes(m.context) && m.context, m.text, m.reason,
      ...wkc, m.count > 1 && `重复 ${m.count} 次`].filter(Boolean).join(" · "));
    for (const detail of m.details ?? []) lines.push(`  ${detail}`);
  }
  return { summary: lines.join("\n") + "\n", detail: { exportedAt: iso(now), environment, connected, bus, slaves, messages } };
}

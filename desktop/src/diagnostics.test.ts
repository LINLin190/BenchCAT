import { beforeEach, expect, it } from "vitest";
import { createHistoryRequest } from "./bridgeHistory";
import { diagnosticCache as cache, observeDiagnosticSession, rememberRegister } from "./diagnosticCache";
import { collectDiagnostics } from "./diagnostics";
import { messageHistory } from "./messageHistory";
import type { RegisterValue } from "./registerValues";
import type { WorkbenchStatus } from "./types";

const privateText = String.raw`C:\Users\LOCAL_USER\SECRET_PROJECT\CUSTOM_FILE.bin`;
const adapter = { name: String.raw`\Device\NPF_{ABC2345}`, description: "Intel(R) Ethernet Connection I219-LM", physical_ethernet: true };
const status: WorkbenchStatus = {
  host_generation: 2, session_id: 3, revision: 5, connected: true, isolated: false, adapter: adapter.name, phase: "cyclic", cycle_running: true,
  cycle_run_id: 1, last_error: privateText, slaves: [{
    position: 2, configured_address: 4098, name: "ET1100_402", state: 4, raw_state: 20, al_status: 27, chip_model: "ET1100", register_family: "ET1100",
    identity: { vendor_id: 9, product_code: 1, revision: 2, serial_number: 123456789 }, output_size: 4, input_size: null,
    eeprom_prefix: "AB CD EF 12 34 56 78 90 12 34 56 78 90 12 34 56", eeprom_readback_mismatch: true, sii_error: privateText, scan_errors: [privateText],
  }],
};
const disconnected: WorkbenchStatus = { ...status, connected: false, phase: "disconnected", cycle_running: false, slaves: [] };
const at = Date.UTC(2026, 11, 30);
beforeEach(() => {
  messageHistory.clear();
  observeDiagnosticSession(status, disconnected);
  observeDiagnosticSession(disconnected, status);
  cache.environment = { at, value: { windows: "10.0.26100", npcap: "1.88" } };
});

it("summarizes the fault, counters, sync mismatch and missing values", () => {
  createHistoryRequest("read_states", {}, status)?.finish(status.slaves);
  cache.sync.set(2, { at, value: { sms: [{ index: 2, kind: 3, start: 4096, expected: 8, length: 4, active: true, watchdog: true }],
    fmmus: [], watchdog_ns: 10000, timeouts: 2, dc_control: 0, dc_activation: 1 } });
  cache.counters.set(2, { at, value: { position: 2, dl_status: 0, processing_unit: 0, pdi: 0, pdi_error_code: 0,
    ports: [{ invalid_frame: 9, rx_error: 7, forwarded: 0, lost_link: 2 }] } });
  cache.topology = { at, value: { warning: privateText, slaves: [{ position: 2, parent: 1, parent_port: 1, entry_port: 0, ports: [] }] } };
  const { summary, detail } = collectDiagnostics(status, [adapter], {});
  for (const text of ["Intel Ethernet I219-LM", "Windows 11（10.0.26100）", "Npcap 1.88", "从站 1 端口 1 → 从站 2 端口 0",
    "从站 2 · ET1100_402 · 站地址 0x1002", "SAFEOP + ERROR", "0x001B", "看门狗", "输入 没有读取", "回读不一致",
    "SM2 长度不一致 · 当前 4 B · 预期 8 B", "端口 0 · 无效帧 9 · 接收错误 7 · 链路丢失 2"]) expect(summary).toContain(text);
  expect(summary).not.toContain("转发错误 0");
  expect(summary).toContain("从站 2 状态异常 · SAFEOP + ERROR · 0x001B");
  expect(summary).toContain("Vendor ID 0x00000009 · Product Code 0x00000001 · Revision 0x00000002");
  expect(summary).not.toContain(" · 1 次");
  expect(detail.slaves[0].sync?.readAt).toBe(new Date(at).toISOString());
  expect(JSON.stringify(detail)).not.toContain("LOCAL_USER");
});

it("allows only diagnostic fields in both files, including overlapping register reads and write messages", () => {
  const register = (address: number, data: string) => rememberRegister("2:3", "AL 状态", { position: 2, address, wkc: 1, data, timestamp: at / 1000 } as RegisterValue);
  register(0x0130, "14 00");
  for (const address of [0x0011, 0x0012, 0x0507, 0x0508, 0x050c, 0x0510, 0x0f80, 0x1100]) register(address, "DE AD BE EF");
  cache.cycle = { at, value: { cycle_run_id: 1, period_us: 2000, inputs: ["PRIVATE_INPUT"], outputs: ["PRIVATE_OUTPUT"], actual_wkc: 3, expected_wkc: 6,
    cycle_count: 8, timeout_count: 0, lost_frames: 2, wkc_error_count: 1, consecutive_errors: 1, slave_wkc: [], max_jitter_us: 87 } };
  const options = { successText: "已写入 PRIVATE_VALUE", position: 2 };
  for (const method of ["set_output", "set_output_entry", "sdo_write", "sdo_read"]) {
    createHistoryRequest(method, { position: 2, data: "PRIVATE_VALUE", path: privateText }, status, options)?.finish({ verified: true });
  }
  messageHistory.append({ operation: "通信服务", text: "主机名：HOSTNAME_1", context: "00:11:22:33:44:55", reason: "192.168.1.1", result: "error", details: [privateText] });
  messageHistory.append({ operation: "网卡隔离", text: "PRIVATE_CONNECTION 失败", result: "warning", repeatKey: "PRIVATE_KEY",
    details: ["序列号：123456789", "站别名 0xBEEF", "网卡 NPF_1111", "网卡 {01112233-4455-6677-8899-AABBCCDDEEFF}", "PRIVATE_FILE.log", "PRIVATE_FILE.txt"] });
  createHistoryRequest("eeprom_flash", { position: 2 }, status, { file: privateText })?.finish({ success: false,
    result: { image_verification: "烧录失败：0x0004 处不一致（期望 0xD3，实际 0x7F）", comparison: { equal: false, differing_bytes: 1, first_difference: 4 } } });
  createHistoryRequest("register_raw_write", { position: 2, address: 0x0508, data: "DEADBEEF" }, status, { successText: "已写入 0xDEADBEEF" })
    ?.finish({ write_wkc: 1, readback: { wkc: 1, data: "AA BB CC DD" } });
  createHistoryRequest("sdo_write", { position: 2, data: "PRIVATE_VALUE" }, status, { ...options, mismatchText: () => "回读 PRIVATE_VALUE" })
    ?.finish({ verified: false, readback: "PRIVATE_READBACK" });
  const entry = { direction: "rx" as const, data_type: "UINT", index: 0x6040, subindex: 0, bit_offset: 0, bit_length: 16,
    name: "Control Word", pdo_index: 0x1600, pdo_name: "RxPDO", value: "PRIVATE_COE" };
  const slave = { ...status.slaves[0], alias: "PRIVATE_ALIAS", coe: { value: "PRIVATE_COE" } };
  const { summary, detail } = collectDiagnostics({ ...status, slaves: [slave] }, [adapter, { ...adapter, name: "PRIVATE_CONNECTION" }],
    { "2:3:2": { version: 0, readAt: at, value: { rx: [entry], tx: [] } } });
  expect(summary).toContain("成功 · 从站 2 · SDO 写入");
  expect(summary).toContain("周期 2 ms");
  expect(summary).toContain("最大抖动 87 µs");
  expect(summary).toContain("差异 1 B；首个差异地址 0x00004");
  expect(summary).toContain("WKC（实际 / 期望）3 / 6");
  expect(detail.slaves[0].registers).toEqual([{ address: "0x0130", name: "AL 状态", value: "14 00", readAt: new Date(at).toISOString() }]);
  expect(detail.slaves[0].pdo?.rx[0].name).toBe("Control Word");
  for (const file of [summary, JSON.stringify(detail)]) {
    expect(file).not.toMatch(/123456789|AB CD EF|DE AD BE EF|PRIVATE_|LOCAL_USER|CUSTOM_FILE|NPF_|HOSTNAME_1|192\.168|00:11:22|serial_number|eeprom_prefix|01112233|0xBEEF|0xD3|0x7F|DEADBEEF|AA BB CC DD|DDCCBBAA/);
  }
});

it("keeps original reasons, readable context segments, details and WKC", () => {
  const reason = "从站 2：SM3 配置回读不符";
  createHistoryRequest("request_state", { position: 2, state: 8 }, status)?.finish(undefined,
    { code: "STATE_REQUEST_FAILED", message: reason }, status);
  messageHistory.append({ operation: "SDO 读取", result: "error", text: "设备值 PRIVATE_VALUE",
    context: "从站 2 · 对象 0x604A:00", reason: "从站拒绝读取（0x06020000）", details: ["对象不存在", "写入值：PRIVATE_VALUE"] });
  messageHistory.append({ operation: "烧录 XML", text: "无法打开 PRIVATE_FILE.xml", result: "error", context: "从站 2 · PRIVATE_FILE.xml",
    details: ["文件路径：D:/PRIVATE_DIR", "目标长度 2048 B"], wkc: [{ label: "校验 WKC", actual: 0, expected: 1 }] });
  const { summary, detail } = collectDiagnostics(status, [adapter], {});
  expect(detail.messages[0]).toMatchObject({ text: "烧录 XML", context: "从站 2", details: ["目标长度 2048 B"] });
  expect(detail.messages[2].reason).toBe(reason);
  expect(summary).toContain("校验 WKC 0 / 1");
  for (const file of [summary, JSON.stringify(detail)]) {
    expect(file).not.toContain("PRIVATE_");
    for (const text of [reason, "对象 0x604A:00", "从站拒绝读取（0x06020000）", "对象不存在", "目标长度 2048 B"]) expect(file).toContain(text);
  }
});

it("preserves punctuation in device and PDO names, vendor types and the EEPROM facts", () => {
  const name = "EL2008 8Ch. Dig. Output 24V, 0.5A";
  const slave = { ...status.slaves[0], name, eeprom_readback_mismatch: false, eeprom_status: 192, dl_status: 1,
    eeprom_prefix: "8D 0E 03 44 88 13 00 00 00 00 00 00 00 00 E4 00", sii_status: "header_valid" as const };
  const entry = { direction: "rx" as const, data_type: "BITARR16[0..1]", index: 0x7000, subindex: 1, bit_offset: 0, bit_length: 1,
    name: "Ch.1, Output", pdo_index: 0x1600, pdo_name: "Outputs A/B" };
  const { summary, detail } = collectDiagnostics({ ...status, slaves: [slave] }, [{ ...adapter, description: "Example Corp. Ethernet Controller" }],
    { "2:3:2": { version: 0, readAt: at, value: { rx: [entry], tx: [] } } });
  expect(summary).toContain(name);
  expect(summary).toContain("EEPROM · 读取正常 · 已加载 · CRC 正确 · XML 设备信息正常");
  expect(summary).toContain("Example Corp. Ethernet");
  expect(detail.slaves[0].name).toBe(name);
  expect(detail.slaves[0].pdo?.rx[0]).toMatchObject({ name: entry.name, pdo_name: entry.pdo_name, type: entry.data_type });
  expect(collectDiagnostics(status, [{ ...adapter, description: adapter.name }], {}).summary).toContain("网卡 没有读取");
});

it("exports complete emergency messages, preserves disconnected history and drops stale station reads on rescan", () => {
  const emergency = { operation: "紧急报文", text: "紧急报文 0x4310 · 驱动过温", context: "从站 2", reason: "错误寄存器 0x09",
    result: "error" as const, details: ["附加数据：00 01 02 03 04", "错误码的含义来自 CiA402"], repeatKey: "emergency:2" };
  messageHistory.append(emergency);
  messageHistory.append(emergency);
  cache.counters.set(2, { at, value: { position: 2, error: privateText } });
  const next = { ...status, session_id: 4 };
  observeDiagnosticSession(status, next);
  expect(collectDiagnostics(next, [], {}).detail.slaves[0].counters).toBeNull();
  observeDiagnosticSession(next, disconnected);
  const { summary, detail } = collectDiagnostics(disconnected, [], {});
  expect(detail.bus).toBeNull();
  expect(detail.slaves).toEqual([]);
  expect(detail.messages[0]).toMatchObject({ count: 2, details: emergency.details });
  for (const text of ["未连接", "Windows 11（10.0.26100）", emergency.text, emergency.context, emergency.reason, ...emergency.details, "重复 2 次"]) expect(summary).toContain(text);
  observeDiagnosticSession(disconnected, status);
  expect(collectDiagnostics(status, [], {}).detail.messages).toEqual([]);
});

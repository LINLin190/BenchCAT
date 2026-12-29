import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHistoryRequest, cycleFaultHistory, isSuccessfulRetry } from "./bridgeHistory";
import { copyMessage, createMessageHistory, HISTORY_LIMIT, messageHistory } from "./messageHistory";
import type { SlaveInfo, WorkbenchStatus } from "./types";

const slave = (position: number, overrides: Partial<SlaveInfo> = {}) => ({ position, state: 1, raw_state: 1, al_status: 0, ...overrides } as SlaveInfo);
const status = (slaves: SlaveInfo[]) => ({ slaves, adapter: "Ethernet", host_generation: 1, session_id: 1 } as WorkbenchStatus);
beforeEach(() => { messageHistory.setViewing(false); messageHistory.clear(); });
afterEach(() => vi.useRealTimers());

describe("session message history", () => {
  it("stores only faults and labels an unconfirmed outcome as a warning", () => {
    const history = createMessageHistory();
    for (const result of ["started", "success", "info", "cancelled"] as const) history.append({ operation: "操作", result, text: result });
    expect(history.snapshot().entries).toEqual([]);
    history.append({ operation: "操作", result: "unknown", text: "结果未确认" });
    expect(history.snapshot()).toMatchObject({ unread: 1, unreadErrors: 0 });
    expect(history.snapshot().entries[0].result).toBe("warning");
  });
  it("keeps explicit failures separate and tracks unread severities", () => {
    const history = createMessageHistory();
    const input = { operation: "状态请求", result: "error" as const, text: "同一错误" };
    history.append(input); history.append(input);
    expect(history.snapshot()).toMatchObject({ unread: 2, unreadErrors: 2 });
    history.setViewing(true); history.append(input);
    expect(history.snapshot().unread).toBe(0);
    history.setViewing(false); history.append({ ...input, result: "warning" });
    expect(history.snapshot()).toMatchObject({ unread: 1, unreadErrors: 0 });
    history.append({ operation: "写入输出", result: "success", text: "从站 1 输出已写入" }, true);
    expect(history.snapshot()).toMatchObject({ unread: 1, unreadErrors: 0 });
    expect(history.snapshot().entries[0].result).toBe("success");
    expect(createMessageHistory().snapshot().entries).toEqual([]);
  });
  it("separates a monitoring fault headline from its cause", () => {
    const history = createMessageHistory();
    history.append({ operation: "寄存器监视", result: "error", text: "寄存器监视异常停止；部分寄存器读取失败", durationMs: 3000, operationId: "monitor-1" });
    expect(history.snapshot().entries[0]).toMatchObject({ text: "寄存器监视异常停止", reason: "部分寄存器读取失败" });
    expect(copyMessage(history.snapshot().entries[0])).not.toMatch(/操作编号|耗时/);
  });
  it("merges automatic repeats, updates their WKC, and marks a repeated fault unread", () => {
    vi.useFakeTimers();
    const history = createMessageHistory();
    const input = { operation: "监测", result: "error" as const, text: "通信异常", repeatKey: "slave-1", wkc: [{ label: "WKC", actual: 0, expected: 6 }] };
    history.append(input);
    const first = history.snapshot().entries[0];
    history.setViewing(true); history.setViewing(false);
    vi.advanceTimersByTime(1000);
    history.append({ ...input, wkc: [{ label: "WKC", actual: 3, expected: 6 }] });
    expect(history.snapshot().entries).toHaveLength(1);
    expect(history.snapshot().entries[0]).toMatchObject({ id: first.id, firstTime: first.time, time: first.time + 1000, repeatCount: 2, wkc: [{ actual: 3 }] });
    expect(history.snapshot()).toMatchObject({ unread: 1, unreadErrors: 1 });
    history.endRepeat("slave-1"); history.append(input);
    expect(history.snapshot().entries).toHaveLength(2);
    history.clear(); history.append(input);
    expect(history.snapshot().entries[0].repeatCount).toBe(1);
  });
  it("separates different automatic causes and bounds retained records", () => {
    const history = createMessageHistory();
    history.append({ operation: "监测", result: "error", text: "通信异常", reason: "原因 A", repeatKey: "monitor" });
    history.append({ operation: "监测", result: "error", text: "通信异常", reason: "原因 B", repeatKey: "monitor" });
    expect(history.snapshot().entries).toHaveLength(2);
    for (let index = 0; index <= HISTORY_LIMIT; index++) history.append({ operation: "读取", result: "error", text: `${index}` });
    expect(history.snapshot().entries).toHaveLength(300);
    expect(history.snapshot().unread).toBe(300);
    expect(history.snapshot().entries.at(-1)?.text).toBe("1");
  });
  it("copies the complete fault without routine operation metadata", () => {
    const history = createMessageHistory();
    const input = { operation: "读取", result: "error" as const, text: "读取失败", reason: "完整原因", details: ["原始错误"], wkc: [{ label: "读取 WKC", actual: 0, expected: 1 }] };
    history.append(input);
    input.wkc[0].actual = 9; input.details[0] = "changed";
    const copied = copyMessage(history.snapshot().entries[0]);
    expect(copied).toContain("读取 WKC：实际 0 / 期望 1");
    expect(copied).toContain("原始错误");
    expect(copied).toContain("完整原因");
    expect(copied).not.toMatch(/操作编号|耗时/);
  });
});

describe("operation faults", () => {
  it("keeps a retained AL code in details without turning a reached state into a failure", () => {
    const reached = slave(1, { state: 8, raw_state: 8, al_status: 0x1D });
    const code = "从站 1：AL 状态码 0x0134 = 0x001D";
    createHistoryRequest("scan", {})?.finish([reached]);
    createHistoryRequest("auto_scan", {})?.finish({ adapters: [{ name: "a" }], slaves: [reached] });
    expect(messageHistory.snapshot().entries).toHaveLength(0);
    for (const method of ["request_state", "clear_error"]) {
      createHistoryRequest(method, { position: 1, state: 8 }, status([slave(1)]), { successText: "已完成" })?.finish([reached]);
      expect(messageHistory.snapshot().entries[0].result).toBe("success");
      expect(messageHistory.snapshot().entries[0].details).toContain(code);
    }
    createHistoryRequest("request_state", { position: 0, state: 8 }, status([slave(1), slave(2)]))
      ?.finish([reached, slave(2, { state: 8, raw_state: 0x18 })]);
    const result = messageHistory.snapshot().entries[0];
    expect(result.reason).toBe("从站 2 未到 OP · 其余 1 个已到 OP");
    expect(result.details).toContain(code);
  });

  it("only replaces an output failure after the same variable succeeds in the same session", () => {
    const before = status([slave(1)]);
    const target = { position: 1, bit_offset: 0, bit_length: 16 };
    createHistoryRequest("set_output_entry", target, before)?.finish(undefined, { code: "VALIDATION", message: "写入失败" });
    const failed = messageHistory.snapshot().entries[0];
    const retry = (params = target, snapshot = before) => {
      createHistoryRequest("set_output_entry", params, snapshot, { successText: "已写入" })?.finish({ applied: true });
      return isSuccessfulRetry(failed, messageHistory.snapshot().entries[0]);
    };
    expect(retry({ ...target, bit_offset: 16 })).toBe(false);
    expect(retry({ ...target, bit_length: 8 })).toBe(false);
    expect(retry(target, { ...before, session_id: 2 })).toBe(false);
    expect(retry()).toBe(true);
  });

  it("keeps successful ESC changes with their consequences and BOOT notice", () => {
    const notice = "从站原为 BOOT，本次重新配置使用标准邮箱，已停在 PREOP";
    createHistoryRequest("reconfig", { position: 1 }, status([slave(1)]), { profileChange: { from: "ET1100", to: "LAN9252" } })
      ?.finish({ succeeded: true, notice }, undefined, status([slave(1, { state: 2, raw_state: 2 })]));
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "ESC 型号已切换为 LAN9252", context: "从站 1", reason: expect.stringContaining(notice) });
    expect(messageHistory.snapshot().entries).toHaveLength(1);
    createHistoryRequest("register_reset", { position: 2 })?.finish({});
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "ESC 已复位", context: "从站 2", reason: "从站程序的 ESC 设置已清除，进不了 OP 时请重启从站" });
    expect(messageHistory.snapshot().unread).toBe(0);
  });
  it("records only the restore failure and distinguishes stopping a cycle from an interruption", () => {
    createHistoryRequest("disconnect", {}, status([]), { successText: "已断开网卡" })?.finish({ restore_error: "恢复网卡协议失败" });
    expect(messageHistory.snapshot().entries).toMatchObject([{ result: "error", text: "网卡已断开，但 Windows 网络可能没有恢复", reason: "恢复网卡协议失败" }]);
    createHistoryRequest("stop_cycle", {})?.finish(undefined, { code: "COMMUNICATION", message: "通信服务无响应" });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ operation: "停止周期通信", text: "停止周期通信失败" });
    expect(cycleFaultHistory({}).operation).toBe("周期通信");
  });
  it("identifies the output and value when a write was not confirmed", () => {
    const unconfirmedText = "从站 2 · Target Position 写入 12347 没有确认";
    createHistoryRequest("set_output_entry", { position: 2 }, undefined, { unconfirmedText })?.finish(undefined,
      { code: "COMMUNICATION", message: "请先刷新状态", failure: { code: "COMMUNICATION", message: "timeout", operation_result: "unknown" } });
    expect(messageHistory.snapshot().entries).toMatchObject([{ result: "warning", text: unconfirmedText, reason: "请核对在线值" }]);
  });
  it("separates an empty scan from a scan without any available adapter", () => {
    createHistoryRequest("scan", {})?.finish([]);
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "warning", text: "未扫描到从站", historyOnly: true });
    createHistoryRequest("auto_scan", {})?.finish({ adapters: [], slaves: [], attempts: [] });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "error", text: "未发现可用网卡" });
  });
  it("keeps probe failures out of scan warnings and recognizes discoveries without a connection", () => {
    const adapters = [{ name: "a" }, { name: "b" }];
    const failed = { adapter: "a", probe_only: true, error: "failed", slave_count: 0 };
    const found = { adapter: "b", probe_only: true, slave_count: 2 };
    createHistoryRequest("auto_scan", {})?.finish({ adapters, slaves: [], attempts: [failed, found] });
    expect(messageHistory.snapshot().entries).toEqual([]);
    createHistoryRequest("auto_scan", {})?.finish({ adapters, slaves: [], attempts: [failed] });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ text: "未扫描到从站", historyOnly: true });
    createHistoryRequest("auto_scan", {})?.finish({ adapters, slaves: [], attempts: [{ ...failed, probe_only: false }, found] });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ text: "扫描发现异常" });
  });
  it("warns when the reset after programming did not load the new configuration", () => {
    createHistoryRequest("eeprom_flash", { position: 1, auto_reset: true }, undefined, { successText: "EEPROM 烧录完成" })
      ?.finish({ success: true, result: { sii_valid: true, rediscovered: true, reload_verified: false } });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "warning", text: "烧录完成，但复位后未确认生效，请重新读取" });
  });
  it("does not record normal scans, unchanged profiles, or confirmed EEPROM writes as warnings", () => {
    createHistoryRequest("scan", {})?.finish([slave(1)]);
    createHistoryRequest("reconfig", { position: 1 }, status([slave(1)]), { profileChange: { from: "LAN9252", to: "LAN9252" } })
      ?.finish({ succeeded: true }, undefined, status([slave(1)]));
    createHistoryRequest("eeprom_flash", { position: 1, auto_reset: true })?.finish({ success: true, result: { sii_valid: true, reload_verified: true } });
    expect(messageHistory.snapshot().entries).toEqual([]);
  });
  it("ignores successful operations, polling, and intentional cancellation", () => {
    expect(createHistoryRequest("status", {})).toBeUndefined();
    expect(createHistoryRequest("register_snapshot", { automatic: true })).toBeUndefined();
    expect(createHistoryRequest("esi_load", {}, undefined, { history: false })).toBeUndefined();
    createHistoryRequest("register_raw_read", { position: 1 })?.finish({ wkc: 1, data: "00 16" });
    createHistoryRequest("eeprom_flash", { position: 1 })?.finish({ success: true, result: {} });
    createHistoryRequest("eeprom_read", { position: 1 })?.finish(undefined, { code: "CANCELLED", message: "已取消" });
    createHistoryRequest("register_snapshot", { automatic: false })?.finish({ cancelled: true, errors: { status: "WKC=0" } });
    expect(messageHistory.snapshot().entries).toEqual([]);
  });
  it("records programming failures and keeps captured file and device details", () => {
    const before = status([slave(1, { name: "PDM" })]);
    const request = createHistoryRequest("eeprom_flash", { position: 1 }, before, { file: "D:\\device.xml", device: "PDM Device" });
    before.slaves[0].name = "Other";
    request?.finish({ success: false, result: { image_verification: "回读不一致" } });
    request?.finish({ success: false });
    expect(messageHistory.snapshot().entries).toHaveLength(1);
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "error", text: "烧录 XML 失败", context: "从站 1 · device.xml", reason: "回读不一致，请重新烧录" });
    expect(messageHistory.snapshot().entries[0].details).toContain("从站：PDM");
  });
  it("reports only failed batch members and preserves fresh invalid AL readings", () => {
    const failed = slave(2, { state: 2, raw_state: 0x1600, state_error: "invalid", observed_al_status: 0x1600, al_status: 0x1600 });
    createHistoryRequest("request_state", { state: 8, position: 0 }, status([slave(1), slave(2)]))?.finish(undefined,
      { code: "STATE_REQUEST_FAILED", message: "从站 2：状态请求失败" }, status([slave(1, { state: 8, raw_state: 8 }), failed]));
    failed.raw_state = 2; failed.observed_al_status = 0;
    const entry = messageHistory.snapshot().entries[0];
    expect(entry.reason).toBe("从站 2 未确认 · 其余 1 个已到 OP");
    expect(entry.details).toContain("从站 1 已到 OP");
    expect(entry.details?.join(" ")).toContain("未知状态（0x00）");
    expect(entry.details).toContain("从站 2：AL 状态 0x0130 = 0x1600");
  });
  it("names affected stations and keeps the concrete backend reason first", () => {
    const items = [1, 2, 3, 4, 5, 6].map(position => slave(position, position === 1 ? { state: 8, raw_state: 8 } :
      position === 3 ? { state_error: "lost" } : { state: 1, raw_state: 1 }));
    createHistoryRequest("request_state", { state: 8, position: 0 }, status(items))?.finish(items);
    expect(messageHistory.snapshot().entries[0].reason).toBe("从站 2、4、5 等 4 个 未到 OP · 从站 3 未确认 · 其余 1 个已到 OP");
    const message = "从站 2 的邮箱没有响应，读不到 PDO 分配（0x1C12）";
    createHistoryRequest("request_state", { state: 8, position: 0 }, status(items))?.finish(undefined,
      { code: "STATE_REQUEST_FAILED", message }, status(items));
    expect(messageHistory.snapshot().entries[0].reason).toBe(message);
  });
  it("does not claim cached OP confirms a failed batch", () => {
    createHistoryRequest("request_state", { state: 8, position: 0 }, status([slave(1, { state: 8, raw_state: 8 })]))?.finish(undefined,
      { code: "STATE_REQUEST_FAILED", message: "无法确认请求结果", failure: { code: "STATE_REQUEST_FAILED", message: "write not acknowledged", operation_result: "unknown" } });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "warning", text: "OP 状态请求未确认", reason: "从站 1 未确认" });
    expect(messageHistory.snapshot().entries[0].details?.join(" ")).not.toMatch(/已进入|AL 状态/);
  });
  it("keeps an invalid state with a zero AL code distinct from an unread state", () => {
    createHistoryRequest("request_state", { position: 1, state: 8 })?.finish([slave(1, { state_error: "invalid", raw_state: 0x1606, observed_al_status: 0 })]);
    expect(messageHistory.snapshot().entries[0].reason).toContain("未知状态（0x06）");
    expect(messageHistory.snapshot().entries[0].reason).not.toContain("无法读取");
  });
  it("retains real WKC values separately for reading, writing, and readback", () => {
    createHistoryRequest("register_raw_read", { position: 1, address: 0x130, size: 2 })?.finish({ wkc: 0, data: "" });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ context: "从站 1 · 地址 0x0130", wkc: [{ label: "读取 WKC", actual: 0, expected: 1 }] });
    createHistoryRequest("register_raw_write", { position: 1 })?.finish({ write_wkc: 0, readback: { wkc: 1, data: "01 00" } });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "warning", text: "写入没有应答", wkc: [{ label: "写入 WKC", actual: 0 }, { label: "回读 WKC", actual: 1 }] });
    createHistoryRequest("register_raw_write", { position: 1 })?.finish({ write_wkc: 1, readback: { wkc: 0, data: "" } });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ text: "已写入，但没有读回来，请点“读取”核对", wkc: [{ actual: 1 }, { actual: 0 }] });
    createHistoryRequest("register_raw_write", { position: 1 })?.finish({ write_wkc: null, readback: null, write_error: "timeout" });
    expect(messageHistory.snapshot().entries[0].wkc).toEqual([]);
  });
  it("records successful catalog and raw writes with the requested title and direct readback", () => {
    const successText = "AL 控制 已写入 0x0002";
    createHistoryRequest("register_execute_write", {}, undefined, { successText })?.finish({ fpwr_wkc: 1, verified: true });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: successText });
    createHistoryRequest("register_execute_write", {}, undefined, { successText, registerDirect: true, data: "0200" })?.finish({ fpwr_wkc: 1, verified: null, readback: "01 00" });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "写入 0x0002，回读 0x0001", details: ["回读值：01 00"] });
    createHistoryRequest("register_raw_write", { address: 0x0120, data: "0200" }, undefined, { successText: "0x0120 已写入 0x0002" })?.finish({ write_wkc: 1, readback: { wkc: 1, data: "01 00" } });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "写入 0x0002，回读 0x0001", details: ["回读值：01 00"] });
    createHistoryRequest("register_execute_write", {}, undefined, { successText, registerDirect: true, data: "0200" })?.finish({ fpwr_wkc: 1, verified: null, readback: "02 00" });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: successText, details: ["回读值：02 00"] });
    createHistoryRequest("register_execute_write", {}, undefined, { successText, registerDirect: true })?.finish({ fpwr_wkc: 1, verified: null, readback: null });
    expect(messageHistory.snapshot().entries[0].result).toBe("warning");
  });
  it("keeps only errors in a partially acquired register batch", () => {
    createHistoryRequest("register_snapshot", { position: 1, automatic: false })?.finish({ values: [{ address: 0x130, data: "00 16" }], errors: { status: "WKC=0" }, skipped: { reserved: "保留地址" } });
    const entry = messageHistory.snapshot().entries[0];
    expect(entry).toMatchObject({ result: "warning", text: "寄存器读取失败", reason: "1 项读取失败" });
    expect(entry.details).toEqual(["status：WKC=0"]);
  });
  it("reports SDO comparison faults without inventing a WKC", () => {
    createHistoryRequest("sdo_write", { position: 1, index: 0x2000, subindex: 1, data: "01 00" })?.finish({ data: "01 00", readback: "00 00", verified: false });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "error", reason: "写入值与回读值不一致", context: "从站 1 · 对象 0x2000:01" });
    expect(messageHistory.snapshot().entries[0].wkc).toBeUndefined();
  });
  it("does not report an interrupted dictionary request as a communication failure", () => {
    const before = messageHistory.snapshot().entries.length;
    createHistoryRequest("coe_dictionary", { position: 2 })?.finish(undefined, { code: "PAGE_CHANGED", message: "页面已切换" });
    expect(messageHistory.snapshot().entries).toHaveLength(before);
  });
  it("keeps the acknowledged SDO write and the readback failure together", () => {
    createHistoryRequest("sdo_write", { data: "08" }, undefined, { successText: "模式 已写入 8", noReadbackText: "模式 已写入，无法回读" })
      ?.finish({ verified: null, readback: null, read_error: "从站拒绝读取：对象只写", read_detail: "0x06010001" });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({
      result: "success", text: "模式 已写入，无法回读", details: ["写入值：08", "从站拒绝读取：对象只写", "0x06010001"],
    });
  });
  it("records write details for successful SDO, PDO entry, and raw output writes", () => {
    createHistoryRequest("sdo_write", { position: 1, index: 0x6060, subindex: 0, data: "08" }, status([slave(1, { name: "Drive" })]), { successText: "0x6060:00 已写入 08" })
      ?.finish({ data: "08", readback: "08", verified: true });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "0x6060:00 已写入 08", context: "从站 1 · 对象 0x6060:00" });
    expect(messageHistory.snapshot().entries[0].details).toEqual(["从站：Drive", "写入值：08", "回读值：08"]);

    createHistoryRequest("set_output_entry", { position: 1, bit_offset: 0, bit_length: 16, value: "000F" }, undefined, { successText: "Controlword 已写入 15" })
      ?.finish({ applied: true, data: "0F 00" });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "Controlword 已写入 15", context: "从站 1" });
    expect(messageHistory.snapshot().entries[0].details).toEqual(["位偏移：0 位", "位长度：16 位"]);

    createHistoryRequest("set_output", { position: 1, data: "0f00" }, undefined, { successText: "从站 1 输出已写入" })
      ?.finish({ applied: true, data: "0F 00" });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "从站 1 输出已写入", context: "从站 1" });
    expect(messageHistory.snapshot().entries[0].details).toEqual(["写入字节：0F 00"]);
  });
  it("names the state and AL code when one slave is abnormal and keeps several in the details", () => {
    const fault = (position: number) => slave(position, { state: 4, raw_state: 0x14, al_status: 0x1B });
    createHistoryRequest("read_states", {})?.finish([slave(1), fault(2)]);
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "warning", text: "从站 2 状态异常" });
    expect(messageHistory.snapshot().entries[0].reason).toMatch(/^SAFEOP \+ ERROR · 0x001B /);
    expect(messageHistory.snapshot().entries[0].details).toEqual(["从站 2：AL 状态 0x0130 = 0x0014", "从站 2：AL 状态码 0x0134 = 0x001B"]);
    createHistoryRequest("read_states", {})?.finish([fault(1), fault(2)]);
    expect(messageHistory.snapshot().entries[0].reason).toBeUndefined();
    expect(messageHistory.snapshot().entries[0].details).toHaveLength(6);
  });
  it("records cycle period and sync settings on successful SAFEOP and OP state requests", () => {
    createHistoryRequest("request_state", {
      position: 1, state: 8, cycle_period_ms: 4,
      sync: { 1: { mode: "dc", shift_us: 100, assign_activate: 0x0300 } },
    }, status([slave(1, { name: "Drive" })]), { successText: "从站 1 已切换到 OP" })
      ?.finish([slave(1, { state: 8, raw_state: 8 })]);
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "从站 1 已切换到 OP", context: "从站 1" });
    expect(messageHistory.snapshot().entries[0].details).toEqual(["从站：Drive", "通信周期：4 ms", "同步方式：DC 同步（移相 100 µs · AssignActivate 0x0300）"]);

    createHistoryRequest("request_state", {
      position: 0, state: 4, cycle_period_ms: 20,
      sync: { 2: { mode: "dc", shift_us: 0, assign_activate: 0x0300 }, 1: { mode: "sm", shift_us: 0, assign_activate: 0x0300 } },
    }, status([slave(1), slave(2)]), { successText: "全部从站已切换到 SAFEOP" })
      ?.finish([slave(1, { state: 4, raw_state: 4 }), slave(2, { state: 4, raw_state: 4 })]);
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "全部从站已切换到 SAFEOP" });
    expect(messageHistory.snapshot().entries[0].details).toEqual([
      "通信周期：20 ms",
      "从站 1 同步方式：SM 同步",
      "从站 2 同步方式：DC 同步（移相 0 µs · AssignActivate 0x0300）",
    ]);

    createHistoryRequest("request_state", { position: 1, state: 2 }, status([slave(1)]), { successText: "从站 1 已切换到 PREOP" })
      ?.finish([slave(1, { state: 2, raw_state: 2 })]);
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "从站 1 已切换到 PREOP", details: [] });
  });
  it("records EEPROM flashing as successful with or without a reset", () => {
    createHistoryRequest("eeprom_flash", { position: 1, auto_reset: true }, status([slave(1, { name: "PDM" })]), { file: "D:\\device.xml", device: "PDM", size: 256, successText: "EEPROM 烧录完成" })
      ?.finish({ success: true, result: { sii_valid: true, reload_verified: true } });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "EEPROM 烧录完成", context: "从站 1 · device.xml" });

    createHistoryRequest("eeprom_flash", { position: 1, auto_reset: false }, undefined, { successText: "EEPROM 烧录完成，重启从站后生效" })
      ?.finish({ success: true, result: { sii_valid: true, reload_verified: null } });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "success", text: "EEPROM 烧录完成，重启从站后生效" });
  });
  it("warns about unreadable EEPROM data but not about a difference from the target", () => {
    createHistoryRequest("eeprom_read", { position: 1 })?.finish({ sii_valid: true, comparison: { equal: false, differing_bytes: 2 } });
    expect(messageHistory.snapshot().entries.filter(entry => entry.result === "warning")).toHaveLength(0);
    createHistoryRequest("eeprom_read", { position: 1 })?.finish({ sii_valid: false, sii_error: "invalid categories", comparison: { equal: false, differing_bytes: 2 } });
    expect(messageHistory.snapshot().entries[0]).toMatchObject({ result: "warning", text: "EEPROM 数据异常" });
    expect(messageHistory.snapshot().entries[0].details).toContain("与目标镜像差异 2 B");
  });
  it("merges automatic generation faults until recovery while preserving explicit failures", () => {
    const options = { file: "device.xml", device: "Device", automatic: true };
    const failure = { code: "INVALID_ESI", message: "缺少 Device 信息" };
    createHistoryRequest("sii_generate", { ordinal: 0 }, undefined, options)?.finish(undefined, failure);
    createHistoryRequest("sii_generate", { ordinal: 0 }, undefined, options)?.finish(undefined, failure);
    expect(messageHistory.snapshot().entries[0].repeatCount).toBe(2);
    createHistoryRequest("sii_generate", { ordinal: 0 }, undefined, options)?.finish({ size: 1024 });
    createHistoryRequest("sii_generate", { ordinal: 0 }, undefined, options)?.finish(undefined, failure);
    createHistoryRequest("sii_generate", { ordinal: 0 }, undefined, { ...options, automatic: false })?.finish(undefined, failure);
    expect(messageHistory.snapshot().entries).toHaveLength(3);
  });
  it("takes cycle WKC from the fault event rather than an older I/O snapshot", () => {
    const message = cycleFaultHistory({ actual_wkc: 0, expected_wkc: 6, consecutive_errors: 10 });
    expect(message).toMatchObject({ text: "周期通信中断", reason: "连续异常 10 次", wkc: [{ label: "WKC", actual: 0, expected: 6 }] });
    expect(cycleFaultHistory("从站 1 已退出 OP")).toMatchObject({ text: "从站 1 已退出 OP", wkc: [] });
    expect(cycleFaultHistory({ actual_wkc: 0 }).wkc).toEqual([]);
  });
});

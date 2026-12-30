import { alStatusInfo } from "./alStatus";
import { flashProblem } from "./eepromConfig";
import { messageHistory, type MessageInput } from "./messageHistory";
import { rawWriteProblem, registerReadbackDifference } from "./registerValues";
import type { BridgeFailure } from "./operationStore";
import { currentAlCode, isSlaveStateHealthy, isSlaveStateUnknown, slaveStateLabel } from "./slaveState";
import { stateLabel, type SlaveInfo, type WorkbenchStatus } from "./types";

export interface HistoryOptions {
  history?: boolean;
  /** Repeated background read that must not mark the device busy. */
  watch?: boolean;
  successText?: string;
  unconfirmedText?: string;
  noReadbackText?: string;
  mismatchText?: (readback: string) => string;
  automatic?: boolean;
  file?: string;
  device?: string;
  position?: number;
  address?: number;
  size?: number;
  data?: string;
  registerDirect?: boolean;
  profileChange?: { from: string; to: string };
  adapterLabel?: string;
  operationId?: string;
}
// The part after "；" becomes the second line of the toast.
export const escResetText = "ESC 已复位；从站程序的 ESC 设置已清除，进不了 OP 时请重启从站";
const operations: Record<string, string> = {
  auto_scan: "扫描从站", scan: "扫描从站", enumerate_adapters: "重新加载网卡", connect: "连接网卡", disconnect: "断开连接",
  read_states: "刷新状态", request_state: "状态请求", clear_error: "清除错误", reconfig: "重新配置",
  esi_load: "打开 XML", eeprom_bin_load: "打开 BIN", esi_config_save: "保存 XML", sii_generate: "准备烧录目标",
  eeprom_flash: "烧录 EEPROM", eeprom_restore: "恢复 EEPROM", eeprom_read: "读取 EEPROM", eeprom_backup: "导出 BIN",
  export_curve: "导出 CSV",
  sdo_read: "SDO 读取", sdo_write: "SDO 写入", coe_dictionary: "读取对象字典", pdo_mapping: "读取 PDO 映射",
  pdo_options: "读取 PDO 分配", pdo_assign: "应用 PDO 分配",
  register_read: "寄存器读取", register_raw_read: "寄存器读取", register_raw_write: "寄存器写入",
  register_prepare_write: "寄存器写入", register_execute_write: "寄存器写入", register_snapshot: "寄存器读取",
  register_reset: "复位 ESC", stop_cycle: "停止周期通信", set_output: "写入输出", set_output_entry: "写入输出变量",
  clear_counters: "清零错误计数",
  clear_frame_stats: "清零主站帧统计",
};
const hex = (value: number, width = 4) => `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;
const fileName = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
type Data = Record<string, unknown>;
const object = (value: unknown): Data => value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const textOf = (value: unknown) => typeof value === "string" ? value : "";
const reading = (label: string, actual: unknown, expected = 1): NonNullable<MessageInput["wkc"]> =>
  typeof actual === "number" && Number.isFinite(actual) ? [{ label, actual, expected }] : [];

export function observedStateLabel(slave: SlaveInfo): string {
  return isSlaveStateUnknown(slave) ? `未知状态${slave.raw_state == null ? "" : `（${hex(slave.raw_state & 0x0F, 2)}）`}` : stateLabel(slave.state);
}
const slaveNumbers = (slaves: SlaveInfo[]) => `从站 ${slaves.map(slave => slave.position).join("、")}`;

function stateText(slave: SlaveInfo): string {
  const code = currentAlCode(slave);
  const state = isSlaveStateUnknown(slave) && slave.raw_state == null ? "无法读取状态" : `当前 ${observedStateLabel(slave)}`;
  return `从站 ${slave.position} · ${state}${code ? ` · AL ${hex(code)}（${alStatusInfo(code).name}）` : ""}`;
}
function alReadings(slave: SlaveInfo): string[] {
  return [slave.raw_state != null ? `从站 ${slave.position}：AL 状态 0x0130 = ${hex(slave.raw_state)}` : undefined,
    currentAlCode(slave) !== undefined ? `从站 ${slave.position}：AL 状态码 0x0134 = ${hex(currentAlCode(slave)!)}` : undefined].filter((item): item is string => Boolean(item));
}
function syncDetail(raw: unknown): string | undefined {
  const cfg = object(raw);
  if (cfg.mode === "sm") return "SM 同步";
  if (cfg.mode === "dc") {
    const parts = [
      typeof cfg.shift_us === "number" ? `移相 ${cfg.shift_us} µs` : "",
      typeof cfg.assign_activate === "number" ? `AssignActivate ${hex(cfg.assign_activate)}` : "",
    ].filter(Boolean);
    return parts.length ? `DC 同步（${parts.join(" · ")}）` : "DC 同步";
  }
  return undefined;
}
interface HistoryError { message: string; code: string; failure?: BridgeFailure }

type RequestMessage = MessageInput & { outputTarget?: string };

export function isSuccessfulRetry(failed: RequestMessage, next: RequestMessage) {
  if (next.result !== "success" || next.operation !== failed.operation) return false;
  return failed.operation === operations.set_output_entry
    ? failed.outputTarget !== undefined && failed.outputTarget === next.outputTarget : next.context === failed.context;
}

export function assignmentFailure(failure?: BridgeFailure) {
  const details = failure?.details;
  const result = details && "assignment_result" in details ? details.assignment_result : "unknown";
  const title = result === "restored" ? "未能应用，已恢复原来的分配"
    : result === "unchanged" ? "未能应用" : "未能确认 PDO 分配，请重新读取";
  return { title, unknown: result === "unknown" };
}

export function createHistoryRequest(method: string, params: Data, before?: WorkbenchStatus, options: HistoryOptions = {}) {
  if (options.history === false || !operations[method] || method === "enumerate_adapters" && options.history !== true
    || method === "register_snapshot" && options.history !== true && params.automatic !== false) return undefined;
  const position = Number(options.position ?? params.position ?? 0);
  const initialSlaves = before?.slaves.map(slave => ({ ...slave })) ?? [];
  const selected = initialSlaves.find(slave => slave.position === position);
  const path = textOf(options.file ?? params.path);
  const operation = method === "eeprom_flash" && path ? /\.xml$/i.test(path) ? "烧录 XML" : "烧录 BIN" : operations[method];
  // "烧录 XML 失败": Latin text keeps a space before Chinese.
  const subject = /[A-Za-z]$/.test(operation) ? `${operation} ` : operation;
  const adapter = textOf(params.adapter ?? before?.adapter);
  const address = options.address ?? params.address;
  const context = [position > 0 ? `从站 ${position}` : undefined,
    path ? fileName(path) : undefined,
    address !== undefined ? `地址 ${hex(Number(address))}` : undefined,
    params.index !== undefined ? `对象 ${hex(Number(params.index))}:${hex(Number(params.subindex ?? 0), 2).slice(2)}` : undefined,
    ["connect", "disconnect", "scan", "auto_scan", "enumerate_adapters"].includes(method) && adapter ? options.adapterLabel || adapter : undefined,
  ].filter(Boolean).join(" · ") || undefined;
  const baseDetails = [selected?.name ? `从站：${selected.name}` : undefined,
    path ? `文件路径：${path}` : undefined, options.device ? `设备型号：${options.device}` : undefined,
    options.size !== undefined || params.size !== undefined ? `长度：${options.size ?? params.size} B` : undefined,
    options.profileChange ? `ESC 型号：${options.profileChange.from} → ${options.profileChange.to}` : undefined,
  ].filter((item): item is string => Boolean(item));
  const repeatKey = options.automatic ? `${before?.host_generation}:${before?.session_id}:${method}:${position}:${path}:${params.ordinal}` : undefined;
  // Several variables on the same station share one visible message context.
  const outputTarget = method === "set_output_entry" && before && position > 0
    && typeof params.bit_offset === "number" && typeof params.bit_length === "number"
    ? { outputTarget: [before.host_generation, before.session_id, position, params.bit_offset, params.bit_length].join(":") } : {};
  const record = (input: Omit<MessageInput, "operation" | "context">, finalContext = context) => messageHistory.append({
    operation, context: finalContext, repeatKey, ...outputTarget, ...input,
    reason: finalContext && input.reason?.startsWith(`${finalContext} · `) ? input.reason.slice(finalContext.length + 3) : input.reason,
    details: [...new Set([...baseDetails, ...(input.reason && input.reason.length > 60 ? [input.reason] : []), ...(input.details ?? [])])]
      .filter(detail => detail !== input.reason || detail.length > 60),
  }, Boolean(options.successText) || method === "register_reset" || Boolean(options.profileChange));
  let finished = false;
  return {
    finish(result?: unknown, error?: HistoryError, after?: WorkbenchStatus) {
      if (finished) return;
      finished = true;
      if (error?.code === "CANCELLED" || (["coe_dictionary", "pdo_options"].includes(method) && error?.code === "PAGE_CHANGED")) return;
      if (method === "pdo_assign") {
        const indices = (items: unknown) => array(items).map(index => hex(Number(index))).join("、") || "—";
        const details = ["rx", "tx"].filter(key => params[key] !== undefined).map(key =>
          `${error ? "请求 " : ""}${key === "rx" ? "0x1C12" : "0x1C13"}：${indices(params["expected_" + key])} → ${indices(params[key])}`);
        if (error) {
          const { title, unknown } = assignmentFailure(error.failure);
          record({ result: unknown ? "warning" : "error", text: title, reason: error.message, historyOnly: true,
            details: [...details, `错误码：${error.code}`] });
        } else record({ result: "success", text: "已应用 PDO 分配", details });
        return;
      }
      const value = object(result);
      if (error?.code === "ISOLATION_FAILED") {
        const name = error.failure?.adapter_label || options.adapterLabel || adapter;
        messageHistory.append({ operation: "网卡隔离", result: "error", text: "隔离网卡失败",
          reason: error.failure?.message, context: name ? `网卡：${name}` : undefined });
        return;
      }
      if (method === "disconnect" && (value.restored || value.restore_error)) {
        const name = options.adapterLabel || adapter;
        const reason = textOf(value.restore_error);
        messageHistory.append({ operation: "网卡隔离", result: reason ? "error" : "recovered",
          text: reason ? "网卡已断开，但 Windows 网络可能没有恢复" : "已恢复网卡", reason: reason || undefined, context: name ? `网卡：${name}` : undefined });
        if (reason) return;
      }
      const finalSlaves = Array.isArray(result) && ["request_state", "read_states", "clear_error", "scan"].includes(method)
        ? result as SlaveInfo[] : after?.slaves ?? [];
      const observed = finalSlaves.find(slave => slave.position === position);
      if (method === "request_state") {
        const target = Number(params.state);
        const affected = position > 0 ? [position] : (initialSlaves.length ? initialSlaves : finalSlaves).map(slave => slave.position);
        const missed: number[] = [], unknown: number[] = [], reached: number[] = [];
        const failures = affected.flatMap(item => {
          const slave = finalSlaves.find(slave => slave.position === item);
          // A failed command can only be described using its fresh response snapshot.
          if (!slave || error && error.code !== "STATE_REQUEST_FAILED") {
            unknown.push(item);
            return [`从站 ${item} · 无法确认请求结果`];
          }
          if (isSlaveStateUnknown(slave)) unknown.push(item);
          else if (!isSlaveStateHealthy(slave) || slave.state !== target) missed.push(item);
          else {
            reached.push(item);
            if (slave.al_status) baseDetails.push(...alReadings(slave));
            return [];
          }
          return [stateText(slave), ...alReadings(slave)];
        });
        if (error || failures.length) {
          const stations = (items: number[]) => `从站 ${items.slice(0, 3).join("、")}${items.length > 3 ? ` 等 ${items.length} 个` : ""}`;
          const summary = [missed.length && `${stations(missed)} 未到 ${stateLabel(target)}`,
            unknown.length && `${stations(unknown)} 未确认`,
            reached.length && `其余 ${reached.length} 个已到 ${stateLabel(target)}`].filter(Boolean).join(" · ");
          const cause = error?.message && !/^(无法确认请求结果|从站 \d+：状态请求失败|状态请求失败)$/.test(error.message) ? error.message : undefined;
          record({ result: missed.length || error && !unknown.length && error.failure?.operation_result !== "unknown" ? "error" : "warning",
            text: `${stateLabel(target)} 状态请求${unknown.length && !missed.length ? "未确认" : "失败"}`,
            reason: cause || (position > 0 ? failures[0] : summary) || error?.message,
            details: [...failures, ...(reached.length ? [`从站 ${reached.join("、")} 已到 ${stateLabel(target)}`] : []), ...(error ? [error.message] : [])] });
          return;
        }
        if (options.successText) {
          const details: string[] = [];
          if (target === 4 || target === 8) {
            if (typeof params.cycle_period_ms === "number") details.push(`通信周期：${params.cycle_period_ms} ms`);
            const syncMap = object(params.sync);
            if (position > 0) {
              const label = syncDetail(syncMap[String(position)]);
              if (label) details.push(`同步方式：${label}`);
            } else {
              for (const [pos, cfg] of Object.entries(syncMap).sort(([a], [b]) => Number(a) - Number(b))) {
                const label = syncDetail(cfg);
                if (label) details.push(`从站 ${pos} 同步方式：${label}`);
              }
            }
          }
          record({ result: "success", text: options.successText, details });
          return;
        }
      } else if (error) {
        if (method === "set_output_entry" && error.failure?.operation_result === "unknown" && options.unconfirmedText) {
          record({ result: "warning", text: options.unconfirmedText, reason: "请核对在线值",
            details: [`错误码：${error.code}`, error.failure.message] }, "");
          return;
        }
        const stateDetails = ["read_states", "clear_error", "reconfig"].includes(method)
          ? finalSlaves.filter(slave => (position === 0 || slave.position === position) && !isSlaveStateHealthy(slave)).flatMap(slave => [stateText(slave), ...alReadings(slave)]) : [];
        const text = `${subject}${error.failure?.operation_result === "unknown" ? "结果未确认" : "失败"}`;
        record({ result: error.failure?.operation_result === "unknown" ? "warning" : "error", historyOnly: method === "pdo_options",
          text, reason: error.message.startsWith(`${text}，`) ? error.message.slice(text.length + 1) : error.message,
          details: [...stateDetails, `错误码：${error.code}`, ...(error.failure?.message && error.failure.message !== error.message ? [error.failure.message] : [])] });
        return;
      } else if (method === "scan" || method === "auto_scan") {
        const slaves = (method === "scan" ? array(result) : array(value.slaves)) as SlaveInfo[];
        const attempts = array(value.attempts).map(object);
        const failed = attempts.filter(attempt => !attempt.probe_only && (attempt.error || attempt.disconnect_error));
        const abnormal = slaves.filter(slave => !isSlaveStateHealthy(slave) || slave.scan_errors?.length);
        for (const slave of slaves) {
          if (slave.al_status && isSlaveStateHealthy(slave)) baseDetails.push(...alReadings(slave));
        }
        const unhealthy = abnormal.filter(slave => !isSlaveStateHealthy(slave));
        const incomplete = abnormal.filter(slave => slave.scan_errors?.length);
        if (failed.length || abnormal.length) {
          const adapters = array(value.adapters).map(object);
          const label = (name: unknown) => textOf(adapters.find(item => item.name === name)?.description) || textOf(name);
          record({ result: attempts.length > 0 && failed.length === attempts.length && !slaves.length ? "error" : "warning", text: "扫描发现异常",
            reason: [failed.length ? `${failed.length} 张网卡扫描异常` : "", unhealthy.length ? `${slaveNumbers(unhealthy)} 状态异常` : "",
              incomplete.length ? `${slaveNumbers(incomplete)} 的信息没有读全，可重新扫描` : ""].filter(Boolean).join("；"),
            details: [...failed.map(attempt => `网卡 ${label(attempt.adapter)}：${textOf(attempt.error)}${attempt.disconnect_error ? `；${attempt.disconnect_error}` : ""}`),
              ...abnormal.flatMap(slave => [stateText(slave), ...(slave.scan_errors ?? []).map(error => `从站 ${slave.position}：${error}`)])],
          }, method === "auto_scan" ? label(value.selected_adapter) || undefined : context);
          return;
        }
        if (method === "auto_scan" && !array(value.adapters).length) {
          record({ result: "error", text: "未发现可用网卡" });
          return;
        }
        if (!slaves.length && (method === "scan" || attempts.length && !attempts.some(item => item.slave_count))) {
          record({ result: "warning", text: "未扫描到从站", historyOnly: true });
          return;
        }
      } else if (method === "read_states") {
        const abnormal = finalSlaves.filter(slave => !isSlaveStateHealthy(slave));
        if (abnormal.length) {
          const single = abnormal.length === 1 ? abnormal[0] : undefined;
          const code = single && currentAlCode(single);
          record({ result: "warning", text: `${slaveNumbers(abnormal)} 状态异常`,
            reason: single && [slaveStateLabel(single), code && `${hex(code)} ${alStatusInfo(code).name}`].filter(Boolean).join(" · "),
            details: abnormal.flatMap(slave => [...single ? [] : [stateText(slave)], ...alReadings(slave)]) });
          return;
        }
      } else if (["eeprom_flash", "eeprom_restore"].includes(method)) {
        const flash = object(value.result), comparison = object(flash.comparison);
        const problem = value.success === false ? "回读不一致，请重新烧录" : flashProblem(flash);
        if (problem) {
          record({ result: value.success === false ? "error" : "warning", text: value.success === false ? `${subject}失败` : problem,
            reason: value.success === false ? problem : undefined,
            details: [value.success === false ? textOf(flash.image_verification) : "", textOf(flash.reload_error), comparison.equal === false ? `差异 ${comparison.differing_bytes} B；首个差异地址 ${comparison.first_difference == null ? "—" : hex(Number(comparison.first_difference), 5)}` : ""].filter(Boolean) });
          return;
        }
      } else if (method === "eeprom_read") {
        const comparison = object(value.comparison);
        // A deliberately short read cannot be parsed as SII; that is not a fault.
        const capacity = finalSlaves.find(slave => slave.position === position)?.eeprom_capacity;
        if (value.sii_valid === false && value.size === capacity) {
          record({ result: "warning", text: "EEPROM 数据异常", reason: "SII 数据无法解析",
            details: [textOf(value.sii_error), comparison.differing_bytes ? `与目标镜像差异 ${comparison.differing_bytes} B` : ""].filter(Boolean) });
          return;
        }
      } else if (method === "register_snapshot") {
        if (value.cancelled === true) return;
        const errors = Object.entries(object(value.errors));
        if (errors.length || value.error) {
          record({ result: array(value.values).length ? "warning" : "error", text: "寄存器读取失败", reason: errors.length ? `${errors.length} 项读取失败` : textOf(value.error),
            details: [...errors.map(([key, error]) => `${key}：${error}`), ...(value.error ? [textOf(value.error)] : [])] });
          return;
        }
      } else if (method === "register_raw_write") {
        const readback = object(value.readback);
        const problem = rawWriteProblem(value.write_wkc, readback.wkc, value.write_error, value.read_error);
        if (problem) {
          record({ result: "warning", text: problem,
            wkc: [...reading("写入 WKC", value.write_wkc), ...reading("回读 WKC", readback.wkc)],
            details: [params.data ? `写入值：${params.data}` : "", textOf(value.write_error), textOf(value.read_error), typeof readback.data === "string" ? `回读值：${readback.data}` : ""].filter(Boolean) });
          return;
        }
        if (options.successText) {
          const difference = registerReadbackDifference(textOf(params.data), textOf(readback.data));
          record({ result: "success", text: difference ?? options.successText, wkc: [...reading("写入 WKC", value.write_wkc), ...reading("回读 WKC", readback.wkc)],
            details: typeof readback.data === "string" ? [`回读值：${readback.data}`] : [] });
          return;
        }
      } else if (method === "register_execute_write" || method === "sdo_write") {
        if (method === "sdo_write" && value.read_error) {
          record({ result: "success", text: options.noReadbackText ?? "SDO 已写入，无法回读",
            details: [`写入值：${params.data}`, textOf(value.read_error), textOf(value.read_detail)].filter(Boolean) });
          return;
        }
        if (method === "register_execute_write" && options.successText && (options.registerDirect && value.verified == null || value.verified === true) && value.fpwr_wkc === 1 && typeof value.readback === "string") {
          const difference = registerReadbackDifference(options.data ?? "", value.readback);
          record({ result: "success", text: difference ?? options.successText, wkc: reading("写入 WKC", value.fpwr_wkc), details: [`回读值：${value.readback}`] });
          return;
        }
        if (method === "sdo_write" && value.verified === false && options.mismatchText) {
          record({ result: "error", text: options.mismatchText(textOf(value.readback)), details: [`写入值：${params.data}`, `回读值：${value.readback}`] });
          return;
        }
        if (value.verified !== true) {
          record({ result: value.verified === false ? "error" : "warning", text: `${subject}${value.verified === false ? "回读不一致" : "结果未确认"}`,
            reason: textOf(value.conclusion) || (value.verified === false ? "写入值与回读值不一致" : "写入已返回，设备动作结果未确认"),
            wkc: method === "register_execute_write" ? reading("写入 WKC", value.fpwr_wkc) : undefined,
            details: [options.data || params.data || value.data ? `写入值：${options.data || params.data || value.data}` : "", typeof value.readback === "string" ? `回读值：${value.readback}` : ""].filter(Boolean) });
          return;
        }
        if (method === "sdo_write" && options.successText) {
          const written = textOf(value.data) || textOf(options.data) || textOf(params.data);
          record({ result: "success", text: options.successText,
            details: [written ? `写入值：${written}` : "", typeof value.readback === "string" ? `回读值：${value.readback}` : ""].filter(Boolean) });
          return;
        }
      } else if (method === "export_curve") {
        record({ result: "success", text: "CSV 文件导出完成", details: [`文件路径：${value.path}`] });
        return;
      } else if (method === "set_output_entry") {
        if (options.successText) {
          record({ result: "success", text: options.successText,
            details: [
              typeof params.bit_offset === "number" ? `位偏移：${params.bit_offset} 位` : "",
              typeof params.bit_length === "number" ? `位长度：${params.bit_length} 位` : "",
            ].filter(Boolean) });
          return;
        }
      } else if (method === "set_output") {
        if (options.successText) {
          const written = textOf(value.data) || textOf(params.data);
          record({ result: "success", text: options.successText, details: written ? [`写入字节：${written}`] : [] });
          return;
        }
      } else if (method === "register_read" || method === "register_raw_read") {
        if (value.wkc !== 1) { record({ result: "error", text: "寄存器读取失败", reason: typeof value.wkc === "number" ? undefined : "未返回 WKC", wkc: reading("读取 WKC", value.wkc) }); return; }
      } else if (method === "register_reset") {
        record({ result: "success", text: escResetText });
        return;
      } else if (["reconfig", "clear_error"].includes(method)) {
        if (!observed || !isSlaveStateHealthy(observed)) {
          record({ result: "warning", text: `${subject}后状态${!observed || isSlaveStateUnknown(observed) ? "未确认" : "异常"}`,
            reason: observed ? stateText(observed) : "无法读取从站状态", details: observed ? alReadings(observed) : [] });
          return;
        }
        if (observed.al_status) baseDetails.push(...alReadings(observed));
        if (method === "reconfig" && options.profileChange && options.profileChange.from !== options.profileChange.to) {
          record({ result: "success", text: `ESC 型号已切换为 ${options.profileChange.to}`,
            reason: [`已完成重新配置 · 原型号 ${options.profileChange.from}`, textOf(value.notice)].filter(Boolean).join(" · ") });
          return;
        }
      }
      if (repeatKey) messageHistory.endRepeat(repeatKey);
      if (options.successText) record({ result: "success", text: options.successText });
    },
  };
}

export function cycleFaultHistory(data: unknown): MessageInput {
  const value = object(data);
  const wkc = typeof value.expected_wkc === "number" ? reading("WKC", value.actual_wkc, value.expected_wkc) : [];
  const reason = typeof value.consecutive_errors === "number" ? `连续异常 ${value.consecutive_errors} 次` : undefined;
  return { operation: "周期通信", result: "error", text: textOf(data) || textOf(value.message) || "周期通信中断", reason, wkc };
}

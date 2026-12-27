import registry from "../../src/ethercat_debug_tool/protocol/commands.json";

export type OperationPhase = "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";
export interface ManagedOperation {
  id: string;
  method: string;
  lane: "control" | "metadata" | "hardware";
  mutating: boolean;
  watch?: boolean;
  hostGeneration?: number;
  sessionId?: number;
  pageGeneration: number;
  phase: OperationPhase;
  error?: BridgeFailure;
}
export interface BridgeFailure {
  code: string;
  adapter_label?: string;
  message: string;
  user_message?: string;
  operation_result?: "failed" | "unknown";
  session_invalidated?: boolean;
  method?: string;
  category?: string;
  details?: StateRequestDetails | { assignment_result: "unchanged" | "restored" | "unknown"; blocked?: "drive" } | null;
}

export interface StateRequestDetails {
  phase: string;
  target: number;
  positions: number[];
  initial_states: Record<string, number>;
  observations: { position: number; raw_state: number; al_status: number }[];
  cause: string;
}

type Spec = { lane: ManagedOperation["lane"]; mutating: boolean };
const specs = registry.commands as Record<string, Spec>;
const terminal = new Set<OperationPhase>(["completed", "failed", "cancelled", "unknown"]);
let sequence = 0;
let pageGeneration = 0;
let hostGeneration: number | undefined;
let sessionId: number | undefined;
let operations: ReadonlyMap<string, ManagedOperation> = new Map();
let updateInProgress = false;
const listeners = new Set<() => void>();
const activityListeners = new Set<() => void>();
interface OperationActivity {
  stateRequestBusy: boolean;
  hardwareBusy: boolean;
  scanning: boolean;
  connecting: boolean;
  configSaveBusy: boolean;
  disconnectHardwareBusy: boolean;
}
let activity: OperationActivity = { stateRequestBusy: false, hardwareBusy: false, scanning: false, connecting: false, configSaveBusy: false, disconnectHardwareBusy: false };

function publish(next: Map<string, ManagedOperation>) {
  operations = next;
  listeners.forEach((listener) => listener());
  const nextActivity: OperationActivity = { stateRequestBusy: false, hardwareBusy: false, scanning: false, connecting: false, configSaveBusy: false, disconnectHardwareBusy: false };
  for (const op of next.values()) {
    if (terminal.has(op.phase)) continue;
    nextActivity.stateRequestBusy ||= op.method === "request_state";
    // Background polling (register monitor, bus error counters) must not mark the device busy.
    nextActivity.hardwareBusy ||= op.lane === "hardware" && !op.watch && !["register_watch", "bus_counters", "frame_stats", "request_state"].includes(op.method);
    nextActivity.scanning ||= ["scan", "auto_scan"].includes(op.method);
    nextActivity.connecting ||= ["connect", "disconnect"].includes(op.method);
    nextActivity.configSaveBusy ||= op.method === "esi_config_save";
    nextActivity.disconnectHardwareBusy ||= op.lane === "hardware" && !op.watch && !["register_snapshot", "register_watch", "bus_counters", "frame_stats", "request_state"].includes(op.method);
  }
  // Routine request transitions must not redraw the application shell.
  if ((Object.keys(activity) as (keyof OperationActivity)[]).some((key) => activity[key] !== nextActivity[key])) {
    activity = nextActivity;
    activityListeners.forEach((listener) => listener());
  }
}

export const operationStore = {
  subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
  snapshot() { return operations; },
  subscribeActivity(listener: () => void) { activityListeners.add(listener); return () => activityListeners.delete(listener); },
  activitySnapshot() { return activity; },
  get(id: string) { return operations.get(id); },
  context() { return { pageGeneration, hostGeneration, sessionId }; },
  setUpdateInProgress(value: boolean) { updateInProgress = value; },
  setSnapshotClock(generation: number, value: number, sourceOperationId?: string) {
    const generationChanged = hostGeneration !== undefined && hostGeneration !== generation;
    const sessionChanged = sessionId !== undefined && sessionId !== value;
    hostGeneration = generation;
    sessionId = value;
    if (generationChanged) {
      this.invalidate(
        "GENERATION_CHANGED",
        "通信服务已重启，请重新连接网卡",
        (op) => op.id !== sourceOperationId,
      );
    } else if (sessionChanged) {
      this.invalidate("SESSION_CHANGED", "连接状态已变化，请刷新状态", (op) =>
        op.id !== sourceOperationId
        && op.sessionId !== undefined
        && op.sessionId !== value
        && !["connect", "disconnect", "scan", "auto_scan", "reconfig", "register_reset", "eeprom_flash", "eeprom_restore"].includes(op.method),
      );
    }
  },
  nextPage() {
    pageGeneration += 1;
    // Adapter discovery, topology and the startup status belong to the bus, not the current page.
    this.invalidate("PAGE_CHANGED", "页面已切换，当前操作已停止", (op) => !op.mutating && op.pageGeneration < pageGeneration
      && !["status", "bus_topology", "scan", "auto_scan", "enumerate_adapters"].includes(op.method));
  },
  begin(method: string, watch = false) {
    const spec = specs[method];
    if (!spec) throw new Error(`未注册前端命令：${method}`);
    // The updater still needs to stop communication and disconnect safely.
    if (updateInProgress && spec.lane === "hardware" && !["stop_cycle", "disconnect"].includes(method)) {
      throw new Error("软件更新中，不可操作从站");
    }
    const id = `ui-${Date.now()}-${++sequence}`;
    if (operations.size > 200) operations = new Map([...operations].filter(([, op]) => !terminal.has(op.phase)).slice(-100));
    const operation: ManagedOperation = { id, method, lane: spec.lane, mutating: spec.mutating, watch, hostGeneration, sessionId, pageGeneration, phase: "queued" };
    publish(new Map(operations).set(id, operation));
    return operation;
  },
  transition(id: string, phase: OperationPhase, error?: BridgeFailure) {
    const current = operations.get(id); if (!current || terminal.has(current.phase)) return;
    publish(new Map(operations).set(id, { ...current, phase, error }));
  },
  invalidate(code: string, message: string, predicate: (op: ManagedOperation) => boolean = () => true) {
    const next = new Map(operations);
    let changed = false;
    for (const [id, op] of next) if (!terminal.has(op.phase) && predicate(op)) {
      const phase: OperationPhase = op.mutating ? "unknown" : "failed";
      next.set(id, { ...op, phase, error: { code, message, operation_result: phase } });
      changed = true;
    }
    if (changed) publish(next);
  },
  active(method?: string) { return [...operations.values()].some((op) => !terminal.has(op.phase) && (!method || op.method === method)); },
  activeHardware() { return [...operations.values()].some((op) => !terminal.has(op.phase) && op.lane === "hardware" && !op.watch && !["register_watch", "bus_counters", "frame_stats"].includes(op.method)); },
};

export function normalizeBridgeFailure(error: unknown): BridgeFailure {
  if (error && typeof error === "object" && "message" in error) {
    const value = error as Partial<BridgeFailure>;
    return { code: value.code ?? "UNKNOWN", message: String(value.message), adapter_label: value.adapter_label, user_message: value.user_message, operation_result: value.operation_result, session_invalidated: value.session_invalidated, method: value.method, category: value.category, details: value.details };
  }
  return { code: "UNKNOWN", message: error instanceof Error ? error.message : String(error) };
}

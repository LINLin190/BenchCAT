import { BridgeRequestError, bridgeRequest } from "./api";
import type { AdapterInfo, AutoScanResult, WorkbenchStatus } from "./types";
import { messageHistory } from "./messageHistory";

interface StartupHandlers {
  preferredAdapter: () => string;
  allowIsolation?: () => boolean;
  onAdapters: (adapters: AdapterInfo[], selected?: string) => void;
  onScan: (result: AutoScanResult) => void;
  onLoading: (loading: boolean) => void;
  onError: (message: string | undefined) => void;
}

// Admission and device discovery have separate completion points.
export function createBridgeStartup(handlers: StartupHandlers) {
  let active = true;
  let subscribed = false;
  let generation: number | undefined;
  let completedGeneration: number | undefined;
  let inFlight = false;
  let pending = false;

  const initialize = async (reloadAdapters = false) => {
    if (!active || !subscribed || generation === undefined
      || (!reloadAdapters && completedGeneration === generation)) return;
    if (inFlight) { pending = true; return; }
    inFlight = true;
    pending = false;
    const expectedGeneration = generation;
    const isCurrent = () => active && generation === expectedGeneration;
    let stage = "读取设备状态";
    let receivedGeneration: number | undefined;
    handlers.onLoading(true);
    handlers.onError(undefined);
    try {
      const status = await bridgeRequest<WorkbenchStatus>("status");
      if (!isCurrent()) return;
      receivedGeneration = status.host_generation;
      // Browser SSE admission has no host clock until the first status response.
      if (expectedGeneration > 0 && receivedGeneration !== expectedGeneration) {
        throw new BridgeRequestError({ code: "INVALID_GENERATION", message: "Unexpected host generation", user_message: "通信服务状态异常，请重启软件" });
      }
      if (!status.connected && !reloadAdapters) {
        stage = "自动扫描网卡和从站";
        const result = await bridgeRequest<AutoScanResult>("auto_scan", { preferred_adapter: handlers.preferredAdapter(), allow_isolation: handlers.allowIsolation?.() ?? true });
        if (!isCurrent()) return;
        handlers.onAdapters(result.adapters, result.selected_adapter || undefined);
        handlers.onScan(result);
      } else {
        stage = "加载网卡列表";
        const adapters = await bridgeRequest<AdapterInfo[]>("enumerate_adapters", {}, { history: reloadAdapters });
        if (!isCurrent()) return;
        handlers.onAdapters(adapters, status.adapter ?? undefined);
      }
      if (isCurrent()) completedGeneration = expectedGeneration;
    } catch (error) {
      if (!isCurrent()) return;
      if (reloadAdapters && stage === "读取设备状态") messageHistory.append({ operation: "重新加载网卡", result: "error", text: error instanceof Error ? error.message : "网卡列表刷新未完成" });
      console.error("Bridge device initialization failed", { stage, expectedGeneration, receivedGeneration, error });
      handlers.onError(error instanceof BridgeRequestError ? error.message : "无法加载网卡，请重试或重启软件");
    } finally {
      inFlight = false;
      if (isCurrent()) handlers.onLoading(false);
      if (active && pending) { pending = false; void initialize(); }
    }
  };

  return {
    ready(value: number) {
      if (!active || (generation !== undefined && value <= generation)) return false;
      generation = value;
      completedGeneration = undefined;
      handlers.onLoading(true);
      void initialize();
      return true;
    },
    subscribed() { subscribed = true; void initialize(); },
    unavailable() {
      generation = undefined;
      completedGeneration = undefined;
      pending = false;
      handlers.onLoading(false);
    },
    reloadAdapters() { void initialize(true); },
    dispose() { active = false; generation = undefined; pending = false; },
  };
}

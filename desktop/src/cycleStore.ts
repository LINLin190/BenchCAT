import type { CycleSnapshot } from "./types";

export type ProcessDataSnapshot = CycleSnapshot & { dc_state?: string[]; dc_diff_ns?: (number | null)[] };
export interface DcStatus { state: string; diff_ns?: number | null }

const listeners = new Set<() => void>();
let snapshot: CycleSnapshot | undefined;
let dcStatus: DcStatus[] = [];

export const cycleStore = {
  subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
  snapshot() { return snapshot; },
  dcStatus(position: number): DcStatus | undefined { return dcStatus[position - 1]; },
  publish(data: ProcessDataSnapshot, cycleRunId: number | null | undefined) {
    // DC can update even when no cyclic run is active.
    dcStatus = (data.dc_state ?? []).map((state, index) => {
      const diff_ns = data.dc_diff_ns?.[index];
      const previous = dcStatus[index];
      return previous && previous.state === state && previous.diff_ns === diff_ns ? previous : { state, diff_ns };
    });
    if (cycleRunId != null && data.cycle_run_id === cycleRunId) snapshot = data;
    listeners.forEach(listener => listener());
  },
  clear(sessionChanged = false) {
    snapshot = undefined;
    if (sessionChanged) dcStatus = [];
    listeners.forEach(listener => listener());
  },
};

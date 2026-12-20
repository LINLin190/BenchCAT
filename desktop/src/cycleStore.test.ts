import { afterEach, describe, expect, it } from "vitest";
import { cycleStore, type ProcessDataSnapshot } from "./cycleStore";

const data: ProcessDataSnapshot = {
  cycle_run_id: 3, period_us: 1000, inputs: ["01"], outputs: ["02"], slave_wkc: [],
  actual_wkc: 3, expected_wkc: 3, cycle_count: 1, timeout_count: 0, lost_frames: 0, wkc_error_count: 0, consecutive_errors: 0,
  dc_state: ["synced", "syncing"], dc_diff_ns: [12, null],
};

describe("cycle store", () => {
  afterEach(() => cycleStore.clear(true));

  it("publishes the snapshot and DC status together and stops notifying after unsubscribe", () => {
    const updates: unknown[] = [];
    const unsubscribe = cycleStore.subscribe(() => updates.push([cycleStore.snapshot(), cycleStore.dcStatus(1)]));
    cycleStore.publish(data, 3);
    unsubscribe();
    cycleStore.clear();
    expect(updates).toEqual([[data, { state: "synced", diff_ns: 12 }]]);
  });

  it("keeps unchanged slave references across updates and drops missing entries", () => {
    cycleStore.publish(data, 3);
    const first = cycleStore.dcStatus(1);
    const second = cycleStore.dcStatus(2);
    cycleStore.publish({ ...data, cycle_count: 2, dc_state: ["synced", "lost"] }, 3);
    expect(cycleStore.dcStatus(1)).toBe(first);
    expect(cycleStore.dcStatus(2)).not.toBe(second);
    cycleStore.publish({ ...data, dc_state: ["synced"], dc_diff_ns: [13] }, 3);
    expect(cycleStore.dcStatus(1)).toEqual({ state: "synced", diff_ns: 13 });
    expect(cycleStore.dcStatus(2)).toBeUndefined();
  });

  it("only exposes the active run and preserves DC until the session changes", () => {
    cycleStore.publish(data, 4);
    expect(cycleStore.snapshot()).toBeUndefined();
    cycleStore.publish(data, 3);
    expect(cycleStore.snapshot()).toBe(data);
    cycleStore.clear();
    expect(cycleStore.snapshot()).toBeUndefined();
    expect(cycleStore.dcStatus(1)?.state).toBe("synced");
    cycleStore.publish({ ...data, dc_state: ["lost"] }, null);
    expect(cycleStore.snapshot()).toBeUndefined();
    expect(cycleStore.dcStatus(1)?.state).toBe("lost");
    cycleStore.clear(true);
    expect(cycleStore.dcStatus(1)).toBeUndefined();
  });
});

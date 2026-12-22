import { describe, expect, it } from "vitest";

import { busStateSummary } from "./busState";

describe("bus state summary", () => {
  it("groups mixed states without choosing a button", () => {
    expect(busStateSummary([{ state: 8 }, { state: 2 }, { state: 8 }, { state: 8 }])).toEqual({ state: undefined, counts: new Map([[8, 3], [2, 1]]), summary: "3 OP · 1 PREOP" });
    expect(busStateSummary([{ state: 1 }, { state: 8, state_error: "lost" }, { state: 3 }]).summary).toBe("1 BOOT · 1 INIT · 1 未知");
  });

  it("reports a uniform state when every slave matches", () => {
    expect(busStateSummary([{ state: 4 }, { state: 4 }])).toEqual({ state: 4, counts: new Map([[4, 2]]), summary: "" });
  });

  it("has no state before slaves are discovered", () => {
    expect(busStateSummary([]).state).toBeUndefined();
  });
});

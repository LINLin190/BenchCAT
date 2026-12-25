import { describe, expect, it } from "vitest";

import { busSlaveStatus, busStateSummary } from "./busState";

it("only marks an active AL error in the sidebar and bus views", () => {
  const slave = { position: 1, name: "test", state: 4, al_status: 0x001B, input_size: 0, output_size: 0,
    chip_model: "ET1100", register_family: "ET1100", identity: { vendor_id: 1, product_code: 2, revision: 1, serial_number: 0 } };
  expect(busSlaveStatus({ ...slave, raw_state: 0x14 })).toEqual({ shortState: "SAFEOP", stateTone: "err", alCode: 0x001B });
  expect(busSlaveStatus({ ...slave, raw_state: 4 })).toEqual({ shortState: "SAFEOP", stateTone: undefined, alCode: undefined });
  expect(busSlaveStatus({ ...slave, raw_state: 0x14, al_status: 0 }).stateTone).toBe("err");
  expect(busSlaveStatus({ ...slave, state_error: "lost" }).stateTone).toBe("warn");
});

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

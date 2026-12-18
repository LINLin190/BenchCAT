import { describe, expect, it, vi } from "vitest";
import type { FrameStats } from "./types";
import { framesPerSecond } from "./useFrameStats";

vi.mock("./api", () => ({ bridgeRequest: vi.fn() }));

const sample = (timestamp_ms: number, cyclic_sent: number, acyclic_sent: number): FrameStats => ({
  timestamp_ms, cyclic_sent, acyclic_sent, cyclic_lost: 0, acyclic_lost: 0,
  cyclic_late: 0, acyclic_late: 0, tx_errors: 0, rx_errors: 0,
});

describe("framesPerSecond", () => {
  it("uses the elapsed bus time and rounds each frame rate", () => {
    expect(framesPerSecond(sample(1000, 100, 10), sample(2500, 251, 12))).toEqual({ cyclic: 101, acyclic: 1 });
  });
  it("waits for two distinct samples and handles cleared counters", () => {
    expect(framesPerSecond(undefined, sample(1000, 100, 10))).toBeUndefined();
    expect(framesPerSecond(sample(1000, 100, 10), sample(1000, 100, 10))).toBeUndefined();
    expect(framesPerSecond(sample(1000, 100, 10), sample(2000, 0, 0))).toEqual({ cyclic: undefined, acyclic: undefined });
    expect(framesPerSecond(sample(2000, 0, 0), sample(3000, 0, 0))).toEqual({ cyclic: 0, acyclic: 0 });
  });
});

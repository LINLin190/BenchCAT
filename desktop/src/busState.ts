import { stateLabel, type SlaveInfo } from "./types";
import { currentAlCode, slaveListStateLabel } from "./slaveState";

// Some slaves retain the previous AL code after the ERROR bit clears.
export function busSlaveStatus(slave: SlaveInfo) {
  const shortState = slaveListStateLabel(slave);
  const error = (slave.raw_state ?? slave.state) & 0x10;
  return { shortState, stateTone: error ? "err" : shortState === "未知" ? "warn" : undefined,
    alCode: error ? currentAlCode(slave) : undefined };
}

export function busStateSummary(slaves: Pick<SlaveInfo, "state" | "state_error">[]) {
  const counts = new Map<number, number>();
  for (const slave of slaves) {
    const state = slave.state_error ? 0 : slave.state;
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const state = counts.size === 1 ? counts.keys().next().value || undefined : undefined;
  const summary = counts.size <= 1 ? "" : [8, 4, 2, 3, 1, 0].filter(key => counts.has(key))
    .map(key => `${counts.get(key)} ${key ? stateLabel(key) : "未知"}`).join(" · ");
  return { state, counts, summary };
}

import { stateLabel, type SlaveInfo } from "./types";

const listStateLabels: Partial<Record<number, string>> = { 1: "INIT", 2: "PREOP", 3: "BOOT", 4: "SAFEOP", 8: "OP" };

export function isSlaveStateUnknown(slave: SlaveInfo): boolean {
  return Boolean(slave.state_error) || slave.state === 0;
}

/** The slave is known not to reply. One with an invalid or unread state can still be written. */
export function isSlaveUnanswered(slave: SlaveInfo): boolean {
  return slave.state_error_kind === "no_response" || slave.state_error_kind === "link_disconnected";
}

export function isSlaveStateHealthy(slave: SlaveInfo): boolean {
  // A slave may retain the previous AL status code after clearing ERROR.
  return !isSlaveStateUnknown(slave) && !((slave.raw_state ?? slave.state) & 0x10);
}

export function slaveStateLabel(slave: SlaveInfo): string {
  if (isSlaveStateUnknown(slave)) return "未知状态";
  return stateLabel(slave.state) + ((slave.raw_state ?? slave.state) & 0x10 ? " + ERROR" : "");
}

export function currentAlCode(slave: SlaveInfo): number | undefined {
  return slave.state_error ? slave.observed_al_status ?? undefined : slave.al_status;
}

export function slaveListStateLabel(slave: SlaveInfo): string {
  if (isSlaveStateUnknown(slave)) return "未知";
  return listStateLabels[slave.state] ?? "未知";
}

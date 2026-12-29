import { isSlaveStateUnknown } from "./slaveState";
import type { EsiDevice, SlaveInfo, WorkbenchStatus } from "./types";

export interface EsiResult {
  document_id: string;
  path: string;
  sha256: string;
  vendor_id: number;
  vendor_name: string;
  devices: EsiDevice[];
}

export type PreservedIdentity = { preserved: false } | { preserved: true; station_alias: number; serial_number: number };

export interface BatchRow {
  position: number;
  checked: boolean;
  document?: EsiResult;
  ordinal: number;
  chooseModel?: boolean;
  identity?: PreservedIdentity;
  result?: "success" | "failed" | "skipped";
  reason?: string;
}

export function initialBatchRows(slaves: SlaveInfo[], current?: SlaveInfo): BatchRow[] {
  return slaves.map(slave => ({
    position: slave.position, ordinal: -1,
    checked: slave.position === current?.position || Boolean(current?.identity_valid
      && slave.identity_valid && slave.identity.vendor_id === current.identity.vendor_id
      && slave.identity.product_code === current.identity.product_code),
  }));
}

export function matchesDevice(slave: SlaveInfo, document: EsiResult, device: EsiDevice) {
  return document.vendor_id === slave.identity.vendor_id && device.product_code === slave.identity.product_code
    && Number(device.revision ?? device.revision_number ?? 0) === slave.identity.revision;
}

export function selectDeviceOrdinal(document: EsiResult, slave?: SlaveInfo, preferred?: number) {
  if (preferred !== undefined && document.devices[preferred]) return preferred;
  const matches = slave && slave.identity_valid !== false ? document.devices.map((device, index) =>
    matchesDevice(slave, document, device) ? index : -1).filter(index => index >= 0) : [];
  return matches.length === 1 ? matches[0] : document.devices.length === 1 ? 0 : -1;
}

export function assignBatchXml(rows: BatchRow[], slaves: SlaveInfo[], document: EsiResult, preferred?: number) {
  const fillEmpty = rows.some(row => row.checked && !row.document);
  return rows.map(row => {
    if (!row.checked || (fillEmpty && row.document)) return row;
    const slave = slaves.find(s => s.position === row.position);
    const ordinal = selectDeviceOrdinal(document, slave?.identity_valid ? slave : undefined, preferred);
    return { ...row, document, ordinal, chooseModel: ordinal < 0, result: undefined, reason: undefined };
  });
}

export function batchTargets(rows: BatchRow[], retry: boolean) {
  return rows.filter(row => row.checked && row.result !== "success" && (!retry || row.result === "failed" || row.result === "skipped"))
    .sort((a, b) => a.position - b.position);
}

export function sameBatchBus(start: WorkbenchStatus, current: WorkbenchStatus) {
  return current.connected && current.worker_healthy !== false && current.host_generation === start.host_generation
    && current.session_id === start.session_id && current.slaves.length === start.slaves.length;
}

export function canContinueBatch(start: WorkbenchStatus, current: WorkbenchStatus, states: SlaveInfo[]) {
  return sameBatchBus(start, current) && states.length === start.slaves.length
    && states.every(slave => !isSlaveStateUnknown(slave) && !slave.state_error_kind);
}

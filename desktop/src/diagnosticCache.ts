import { messageHistory } from "./messageHistory";
import type { SyncMapping } from "./OverviewSync";
import type { ProcessDataSnapshot } from "./cycleStore";
import type { RegisterValue } from "./registerValues";
import type { BusCounterSlave, BusTopology, FrameStats, WorkbenchStatus } from "./types";

type Reading<T> = { at: number; value: T };
type Register = { address: number; name: string; data: string; at: number };
export type Environment = { windows: string | null; npcap: string | null };

// Keep the last accepted reads even when the page that requested them is gone.
export const diagnosticCache = {
  environment: undefined as Reading<Environment> | undefined,
  snapshotAt: 0,
  session: "",
  topology: undefined as Reading<BusTopology> | undefined,
  frames: undefined as Reading<FrameStats> | undefined,
  cycle: undefined as Reading<ProcessDataSnapshot> | undefined,
  dc: undefined as Reading<ProcessDataSnapshot> | undefined,
  counters: new Map<number, Reading<BusCounterSlave>>(),
  sync: new Map<number, Reading<SyncMapping>>(),
  registers: new Map<number, Map<string, Register>>(),
};

export function observeDiagnosticSession(previous: WorkbenchStatus | undefined, next: WorkbenchStatus) {
  const cache = diagnosticCache;
  if (next.connected && (!previous?.connected || previous.host_generation !== next.host_generation || previous.adapter !== next.adapter)) {
    messageHistory.startConnection();
  }
  cache.snapshotAt = Date.now();
  const session = next.connected ? `${next.host_generation}:${next.session_id}` : "";
  if (cache.session !== session) {
    cache.session = session;
    cache.topology = cache.frames = cache.cycle = cache.dc = undefined;
    cache.counters.clear();
    cache.sync.clear();
    cache.registers.clear();
  }
  if (next.cycle_running && cache.cycle?.value.cycle_run_id !== next.cycle_run_id) cache.cycle = undefined;
}

// Only standard ESC identification, control, status, counter, SM/FMMU and DC registers.
// Check the entire range: even a read starting before the alias or EEPROM data can overlap it.
const ranges = [[0x0000, 0x0011], [0x0020, 0x0031], [0x0040, 0x0041], [0x0100, 0x0153],
  [0x0200, 0x0223], [0x0300, 0x0313], [0x0400, 0x0443], [0x0500, 0x0507], [0x0600, 0x08ff], [0x0900, 0x09ff]];

export function rememberRegister(session: string, name: string, value: RegisterValue) {
  const { position, address, data, timestamp } = value;
  if (session !== diagnosticCache.session || value.wkc !== 1 || !/^[\da-f]{2}( [\da-f]{2})*$/i.test(data)) return;
  const size = (data.length + 1) / 3;
  if (!ranges.some(([first, last]) => address >= first && address + size - 1 <= last)) return;
  const rows = diagnosticCache.registers.get(position) ?? new Map<string, Register>();
  rows.set(`${address}:${size}`, { address, name, data, at: timestamp * 1000 });
  diagnosticCache.registers.set(position, rows);
}

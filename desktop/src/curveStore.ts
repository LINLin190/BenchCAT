import { cia402Index, isCia402 } from "./cia402";
import { hex, type PdoEntry, type PdoMapping } from "./types";
import { formatEntryValue, integerKind } from "./valueCodec";

export interface CurveBatch {
  revision: number;
  anchor_us: number;
  period_us: number;
  widths: (number | null)[];
  fault: number | null;
  fault_us?: number | null;
  rows: string;
}

export interface Trace extends PdoEntry {
  position: number;
  key: string;
  cia?: number;
  base?: bigint;
}

export function traceFor(position: number, entry: PdoEntry, cia: boolean): Trace {
  return { ...entry, position, key: [position, entry.direction, entry.index, entry.subindex].join(":"),
    cia: cia402Index(entry.index, entry.subindex, cia) };
}

export const eligible = (entry: PdoEntry) => entry.index !== 0 && entry.bit_length > 0 && entry.bit_length <= 64
  && !/STRING/i.test(entry.data_type ?? "");
export const address = (entry: PdoEntry) => `${hex(entry.index)}:${hex(entry.subindex, 2).slice(2)}`;
export const stepped = (t: Trace) => t.bit_length === 1 || /^(BOOL|BIT\d*|ENUM)/i.test(t.data_type ?? "")
  || [0x6040, 0x6041, 0x6060, 0x6061].includes(t.cia ?? 0);

export function clockTime(us: number) {
  const date = new Date(Math.floor(us / 1000));
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

interface Column {
  spec: PdoEntry;
  raw: BigUint64Array;
  values: Float64Array;
  skip: Uint8Array;
}

interface Block {
  times: Float64Array;
  gaps: Uint8Array;
  period: number;
  first: number;
  columns: Map<Trace, Column>;
}

export function readPoint(block: Block | undefined, index: number, trace: Trace) {
  const column = block?.columns.get(trace);
  if (!column || !Number.isFinite(column.values[index])) return;
  const raw = column.raw[index];
  const formatted = formatEntryValue(raw, column.spec);
  return { raw, text: formatted.decimal ?? formatted.hex ?? "—" };
}

const bytes = new Uint8Array(256);
for (const digit of "0123456789ABCDEFabcdef") bytes[digit.charCodeAt(0)] = parseInt(digit, 16);

function decode(batch: CurveBatch, traces: Trace[], previous?: number): Block {
  const stride = 9 + 8 * traces.length;
  const data = new Uint8Array(batch.rows.length / 2);
  for (let i = 0; i < data.length; i++) {
    data[i] = bytes[batch.rows.charCodeAt(2 * i)] * 16 + bytes[batch.rows.charCodeAt(2 * i + 1)];
  }
  const view = new DataView(data.buffer);
  const times = new Float64Array(data.length / stride);
  const gaps = new Uint8Array(times.length);
  const columns = new Map<Trace, Column>();
  for (let i = 0; i < times.length; i++) {
    const time = batch.anchor_us + Number(view.getBigUint64(i * stride, true));
    times[i] = time;
    gaps[i] = data[i * stride + 8] & 128 || (previous !== undefined && time - previous >= batch.period_us * 2 ? 1 : 0);
    previous = time;
  }
  traces.forEach((trace, slot) => {
    const bits = batch.widths[slot] ?? trace.bit_length;
    if (!bits) return;
    const spec = { ...trace, bit_length: bits };
    const raw = new BigUint64Array(times.length);
    const values = new Float64Array(times.length);
    const signed = integerKind(spec) === "signed";
    const float = /^(L?REAL|REAL32|REAL64)$/i.test(spec.data_type ?? "");
    for (let i = 0; i < times.length; i++) {
      const offset = i * stride + 9 + slot * 8;
      if (!(data[i * stride + 8] & (1 << slot))) { values[i] = NaN; continue; }
      raw[i] = view.getBigUint64(offset, true);
      if (float && bits === 32) values[i] = view.getFloat32(offset, true);
      else if (float && bits === 64) values[i] = view.getFloat64(offset, true);
      else {
        const value = signed ? BigInt.asIntN(bits, raw[i]) : raw[i];
        // Subtract before converting so a one-count change near 2^63 stays visible.
        if (bits > 53) trace.base ??= value;
        values[i] = Number(value - (trace.base ?? 0n));
      }
    }
    // Skip only interior samples of a continuous group, retaining both extrema in order.
    const skip = new Uint8Array(values.length);
    for (let first = 0; first + 15 < values.length; first += 16) {
      let low = first, high = first;
      let continuous = Number.isFinite(values[first]);
      for (let j = first + 1; continuous && j <= first + 15; j++) {
        continuous = !gaps[j] && Number.isFinite(values[j]);
        if (values[j] < values[low]) low = j;
        if (values[j] > values[high]) high = j;
      }
      if (!continuous) continue;
      const a = Math.min(low, high), b = Math.max(low, high);
      skip[first] = 15;
      if (a !== first) skip[first] = a - first;
      if (b !== a) skip[a] = b - a;
      skip[b] = 15 + first - b;
    }
    columns.set(trace, { spec, raw, values, skip });
  });
  return { times, gaps, columns, first: 0, period: batch.period_us };
}

export class CurveStore {
  open = false;
  paused = false;
  fault?: number;
  faultTime?: number;
  seconds = 10;
  traces: Trace[] = [];
  blocks: Block[] = [];
  revision = 0;
  private plans = new Map<number, Trace[]>();
  private listeners = new Set<() => void>();
  private version = 0;
  configure?: (revision: number, traces: Trace[]) => void;
  snapshot = () => this.version;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  get last() { return this.blocks.at(-1)?.times.at(-1); }
  current(trace: Trace) {
    const last = this.blocks.at(-1);
    if (!this.paused) return last && readPoint(last, last.times.length - 1, trace);
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const block = this.blocks[i];
      const column = block.columns.get(trace);
      if (!column) continue;
      for (let j = column.values.length - 1; j >= block.first; j--) {
        if (Number.isFinite(column.values[j])) return readPoint(block, j, trace);
      }
    }
  }

  publish() {
    this.version++;
    this.listeners.forEach(listener => listener());
  }

  reset() {
    this.open = this.paused = false;
    this.fault = undefined;
    this.faultTime = undefined;
    this.seconds = 10;
    this.traces = [];
    this.blocks = [];
    this.plans.clear();
    this.publish();
  }

  private sync() {
    this.revision++;
    const active = this.open && !this.paused ? this.traces : [];
    if (active.length) this.plans.set(this.revision, active);
    this.configure?.(this.revision, active);
    this.publish();
  }

  show(add?: Trace) {
    this.open = true;
    if (add && eligible(add) && this.traces.length < 4 && !this.traces.some(t => t.key === add.key)) {
      this.traces = [...this.traces, add];
    }
    if (!this.traces.length || this.paused) this.publish();
    else this.sync();
  }

  close() {
    this.open = this.paused = false;
    this.fault = undefined;
    this.blocks = [];
    this.plans.clear();
    this.traces = this.traces.map(t => ({ ...t, base: undefined }));
    this.sync();
  }

  remove(trace: Trace) {
    this.traces = this.traces.filter(t => t.key !== trace.key);
    if (!this.traces.length) {
      this.blocks = [];
      this.plans.clear();
    }
    if (this.open && !this.paused) this.sync();
    else this.publish();
  }

  pause() {
    this.paused = !this.paused;
    this.fault = undefined;
    this.plans.clear();
    this.sync();
  }

  remap(position: number, mapping: PdoMapping) {
    const cia = isCia402(mapping.device_type, [...mapping.rx, ...mapping.tx]);
    for (const t of this.traces) {
      if (t.position !== position) continue;
      const entry = mapping[t.direction].find(e => e.index === t.index && e.subindex === t.subindex && eligible(e));
      if (!entry) this.remove(t);
      else Object.assign(t, traceFor(position, entry, cia));
    }
    this.publish();
  }

  append(batch: CurveBatch) {
    const plan = this.plans.get(batch.revision);
    if (!plan || this.paused || !this.open) return;
    for (const version of this.plans.keys()) if (version < batch.revision) this.plans.delete(version);
    if (batch.rows) {
      const block = decode(batch, plan, this.last);
      this.blocks.push(block);
      const cutoff = this.last! - 60_000_000;
      while (this.blocks[0].times.at(-1)! <= cutoff) this.blocks.shift();
      const first = this.blocks[0];
      while (first.times[first.first] <= cutoff) first.first++;
    }
    if (batch.fault != null && this.traces.some(t => t.position === batch.fault)) {
      this.fault = batch.fault;
      this.faultTime = batch.fault_us ?? this.last;
      this.paused = true;
      this.plans.clear();
    }
    plan.forEach((t, i) => {
      if (batch.widths[i] === 0 && this.traces.includes(t)) this.remove(t);
    });
    this.publish();
  }

  nearest(time: number) {
    let distance = Infinity;
    let point: { block: Block; index: number } | undefined;
    for (const block of this.blocks) {
      if (time < block.times[block.first] - block.period || time > block.times.at(-1)! + block.period) continue;
      for (let i = block.first; i < block.times.length; i++) {
        const delta = Math.abs(block.times[i] - time);
        if (delta <= block.period / 2 && delta < distance) {
          distance = delta;
          point = { block, index: i };
        }
      }
    }
    return point;
  }

  csv() {
    // The trusted station prefix keeps device text out of the formula position.
    const headers = this.traces.map(t => `"从站 ${t.position} · ${(t.name || address(t)).replaceAll('"', '""')} (${address(t)})"`);
    const lines = [["时间", "相对时间 ms", ...headers].join(",")];
    const start = this.blocks[0]?.times[this.blocks[0].first];
    for (const block of this.blocks) {
      const columns = this.traces.map(t => block.columns.get(t));
      for (let i = block.first; i < block.times.length; i++) {
        const time = block.times[i];
        const values = columns.map(c => !c || !Number.isFinite(c.values[i]) ? ""
          : formatEntryValue(c.raw[i], c.spec, true).decimal ?? c.raw[i].toString());
        lines.push([clockTime(time), ((time - start) / 1000).toFixed(3), ...values].join(","));
      }
    }
    return lines.join("\r\n") + "\r\n";
  }
}

export const curveStore = new CurveStore();

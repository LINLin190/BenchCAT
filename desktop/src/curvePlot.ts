import { readPoint, stepped, type CurveStore, type Trace } from "./curveStore";

type Block = CurveStore["blocks"][number];

// Keep first, both extrema in time order and last in every continuous pixel column.
export function plot(blocks: Block[], trace: Trace, start: number, span: number, width: number) {
  const points: number[] = [];
  let min = Infinity, max = -Infinity;
  let minBlock: Block | undefined, maxBlock: Block | undefined, minIndex = 0, maxIndex = 0;
  let column = -1, lo = 0, hi = 0, last = 0, first = 0, lowFirst = true;
  const flush = () => {
    if (column < 0) return;
    const a = lowFirst ? lo : hi, b = lowFirst ? hi : lo;
    if (a !== first) points.push(column, a);
    if (b !== a && b !== last) points.push(column, b);
    if (last !== first || hi !== lo) points.push(column, last);
    column = -1;
  };
  const scale = width / span;
  for (const block of blocks) {
    if (block.times.at(-1)! < start) continue;
    const series = block.columns.get(trace);
    if (!series) { flush(); continue; }
    const { values, skip } = series;
    const { times, gaps } = block;
    for (let i = block.first; i < values.length; i++) {
      const time = times[i];
      if (time < start) continue;
      const value = values[i];
      if (!Number.isFinite(value)) { flush(); continue; }
      if (value < min) { min = value; minBlock = block; minIndex = i; }
      if (value > max) { max = value; maxBlock = block; maxIndex = i; }
      const x = Math.floor((time - start) * scale);
      if (gaps[i]) flush();
      if (x !== column) {
        const move = column < 0;
        flush();
        if (move) points.push(NaN, NaN);
        points.push(x, value);
        column = x;
        first = lo = hi = value;
      } else if (value < lo) { lo = value; lowFirst = false; }
      else if (value > hi) { hi = value; lowFirst = true; }
      last = value;
      const jump = skip[i];
      if (jump > 1 && Math.floor((times[i + jump] - start) * scale) === x) i += jump - 1;
    }
  }
  flush();
  return { points, min, max, low: readPoint(minBlock, minIndex, trace)?.text, high: readPoint(maxBlock, maxIndex, trace)?.text };
}

export function drawPlot(canvas: HTMLCanvasElement, series: ReturnType<typeof plot>, trace: Trace, color: string, w: number, h: number) {
  const { points, min, max } = series;
  const ratio = window.devicePixelRatio;
  if (canvas.width !== Math.round(w * ratio)) canvas.width = Math.round(w * ratio);
  if (canvas.height !== Math.round(h * ratio)) canvas.height = Math.round(h * ratio);
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.beginPath();
  const step = stepped(trace);
  let previous = NaN;
  for (let i = 0; i < points.length; i += 2) {
    const x = points[i];
    if (Number.isNaN(x)) { previous = NaN; continue; }
    const y = max === min ? h / 2 : h - 6 - (points[i + 1] - min) / (max - min) * (h - 12);
    if (Number.isNaN(previous)) ctx.moveTo(x, y);
    else if (step) ctx.lineTo(x, previous);
    ctx.lineTo(x, y);
    previous = y;
  }
  ctx.stroke();
}

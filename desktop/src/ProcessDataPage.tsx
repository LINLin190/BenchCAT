import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Box, Button, Card, Stack, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography } from "@mui/material";
import { StopRounded } from "@mui/icons-material";
import { bridgeRequest } from "./api";
import { EmptyState } from "./pageShared";
import { hex, slaveInCycle, type CycleSnapshot, type PdoEntry, type SlaveInfo, type WorkbenchStatus } from "./types";

type Run = <T>(operation: () => Promise<T>, success?: string) => Promise<T | undefined>;

// TwinCAT writes sizes and offsets as bytes.bits: "2.0" is 16 bit, "0.1" is one bit.
const byteBits = (bits: number) => `${Math.floor(bits / 8)}.${bits % 8}`;

const SIGNED = new Set(["SINT", "INT", "DINT", "LINT", "INTEGER8", "INTEGER16", "INTEGER32", "INTEGER64"]);
const UNSIGNED = new Set(["BOOL", "BIT", "USINT", "UINT", "UDINT", "ULINT", "UNSIGNED8", "UNSIGNED16", "UNSIGNED32", "UNSIGNED64", "BYTE", "WORD", "DWORD", "LWORD"]);
const FLOAT = new Set(["REAL", "REAL32", "LREAL", "REAL64"]);

// The bus reports each slave's process image as plain hex ("0a1b...").
const imageBytes = (text?: string) => text ? Uint8Array.from(text.match(/[0-9a-f]{2}/gi) ?? [], (pair) => parseInt(pair, 16)) : undefined;

/** Decodes one entry from a slave's process image: little-endian, bit offsets counted from bit 0 of byte 0. */
function entryValue(image: Uint8Array, entry: PdoEntry): { text: string; hex?: string } | undefined {
  const end = entry.bit_offset + entry.bit_length;
  if (end > image.length * 8) return undefined;
  let raw = 0n;
  for (let byte = Math.floor((end - 1) / 8); byte >= Math.floor(entry.bit_offset / 8); byte--) raw = (raw << 8n) | BigInt(image[byte]);
  raw = (raw >> BigInt(entry.bit_offset % 8)) & ((1n << BigInt(entry.bit_length)) - 1n);
  if (entry.bit_length === 1) return { text: raw ? "1" : "0" };
  const hexText = `0x${raw.toString(16).toUpperCase().padStart(Math.ceil(entry.bit_length / 4), "0")}`;
  const type = (entry.data_type ?? "").trim().toUpperCase();
  if (FLOAT.has(type) && entry.bit_length === 32) {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, Number(raw), true);
    return { text: String(view.getFloat32(0, true)), hex: hexText };
  }
  if (FLOAT.has(type) && entry.bit_length === 64) {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, raw, true);
    return { text: String(view.getFloat64(0, true)), hex: hexText };
  }
  if (SIGNED.has(type)) return { text: BigInt.asIntN(entry.bit_length, raw).toString(), hex: hexText };
  if (UNSIGNED.has(type) || /^BIT\d+$/.test(type)) return { text: raw.toString(), hex: hexText };
  return { text: hexText };
}

/** PDO Content in TwinCAT's column order, grouped under each PDO, with the live value of every entry. */
function PdoTable({ entries, image }: { entries: PdoEntry[]; image?: Uint8Array }) {
  // The SDO mapping carries no names or types; hide those columns instead of filling them with dashes.
  const described = entries.some((entry) => entry.name || entry.data_type);
  const rows: ReactNode[] = [];
  entries.forEach((entry, i) => {
    if (i === 0 || entries[i - 1].pdo_index !== entry.pdo_index) {
      rows.push(<TableRow key={`pdo-${i}`} className="pdo-group"><TableCell colSpan={described ? 6 : 4}><span className="mono">{hex(entry.pdo_index)}</span>{entry.pdo_name && <span style={{ marginLeft: 8, fontWeight: 400, color: "var(--bc-ink-3)" }}>{entry.pdo_name}</span>}</TableCell></TableRow>);
    }
    // Index 0 marks a gap in the PDO, not an object.
    const gap = entry.index === 0;
    const value = !gap && image ? entryValue(image, entry) : undefined;
    rows.push(<TableRow hover key={i} className={gap ? "pdo-gap" : undefined}>
      <TableCell className={gap && !described ? undefined : "mono"}>{gap ? described ? "—" : "填充" : `${hex(entry.index)}:${entry.subindex.toString(16).toUpperCase().padStart(2, "0")}`}</TableCell>
      {described && <TableCell className="pdo-name" title={entry.name || undefined}>{gap ? "填充" : entry.name || "—"}</TableCell>}
      {described && <TableCell>{gap ? "" : entry.data_type || "—"}</TableCell>}
      <TableCell align="right" className="mono">{byteBits(entry.bit_offset)}</TableCell>
      <TableCell align="right" className="mono">{byteBits(entry.bit_length)}</TableCell>
      <TableCell align="right" className="mono">{gap ? "" : value ? <>{value.text}{value.hex && <span className="pdo-hex">{value.hex}</span>}</> : "—"}</TableCell>
    </TableRow>);
  });
  return <Table size="small" className="pdo-table">
    <colgroup>{described ? <><col style={{ width: 100 }} /><col /><col style={{ width: 88 }} /></> : <col />}<col style={{ width: 60 }} /><col style={{ width: 60 }} /><col style={{ width: 176 }} /></colgroup>
    <TableHead><TableRow><TableCell>Index</TableCell>{described && <><TableCell>名称</TableCell><TableCell>类型</TableCell></>}<TableCell align="right">Offs</TableCell><TableCell align="right">Size</TableCell><TableCell align="right">在线值</TableCell></TableRow></TableHead>
    <TableBody>{rows}</TableBody>
  </Table>;
}

export type PdoMapping = { rx: PdoEntry[]; tx: PdoEntry[] };

export function ProcessDataPage({ slave, status, snapshot, run, refresh, actionsHost, mapping, onMapping }: { slave?: SlaveInfo; status: WorkbenchStatus; snapshot?: CycleSnapshot; run: Run; refresh: () => void; actionsHost: HTMLElement | null; mapping?: PdoMapping; onMapping: (position: number, mapping: PdoMapping) => void }) {
  const [output, setOutput] = useState("");
  useEffect(() => { setOutput(""); }, [slave?.position]);
  const load = () => slave && run(() => bridgeRequest<PdoMapping>("pdo_mapping", { position: slave.position }).then((value) => { onMapping(slave.position, value); return value; }));
  // Slaves enter OP from the overview page; this page only stops the cycle.
  const stop = () => run(() => bridgeRequest("stop_cycle", {}).then((result) => { refresh(); return result; }), "周期通信已安全停止");
  const actions = actionsHost && createPortal(<>
    <Button size="small" variant="outlined" disabled={!slave} onClick={load}>读取映射</Button>
    <Button size="small" color="error" variant="contained" disabled={!status.cycle_running} startIcon={<StopRounded />} onClick={stop}>安全停止</Button>
  </>, actionsHost);
  if (!slave) return <>{actions}<EmptyState text="选择从站后查看其过程数据" /></>;

  const inCycle = slaveInCycle(status, slave.position);
  const index = slave.position - 1;
  const rawInput = snapshot?.inputs?.[index];
  // Inputs of a slave outside the cycle, or flagged invalid by the bus, are not current values.
  const inputCurrent = Boolean(rawInput) && inCycle && snapshot?.input_valid?.[index] !== false;
  const inputText = !rawInput ? "尚无周期数据" : !inputCurrent ? "数据已失效" : rawInput.match(/[0-9a-f]{2}/gi)!.join(" ").toUpperCase();
  const outputImage = inCycle ? imageBytes(snapshot?.outputs?.[index]) : undefined;
  // Check the byte count before sending; malformed hex is left to the bridge parser.
  const outputDigits = output.replace(/\s+/g, "");
  const outputBytes = /^([0-9a-fA-F]{2})+$/.test(outputDigits) ? outputDigits.length / 2 : undefined;
  const lengthMismatch = slave.output_size != null && outputBytes !== undefined && outputBytes !== slave.output_size;
  const size = (value?: number | null) => value == null ? "—" : `${value} B`;
  const body = (entries?: PdoEntry[], image?: Uint8Array) => !mapping ? <Typography className="pdo-empty">尚未读取映射</Typography>
    : entries?.length ? <PdoTable entries={entries} image={image} /> : <Typography className="pdo-empty">没有映射条目</Typography>;

  return <>
    {actions}
    <Box className="process-grid">
      <Card className="process-card">
        <Box className="panel-head"><Typography className="panel-head-title">输入 · TxPDO</Typography><Typography className="mono panel-head-note">IN {size(slave.input_size)}</Typography></Box>
        {body(mapping?.tx, inputCurrent ? imageBytes(rawInput) : undefined)}
        <Box className="process-foot">
          <Typography className="section-label">原始数据</Typography>
          <Typography className="mono process-raw">{inputText}</Typography>
        </Box>
      </Card>
      <Card className="process-card">
        <Box className="panel-head"><Typography className="panel-head-title">输出 · RxPDO</Typography><Typography className="mono panel-head-note">OUT {size(slave.output_size)}</Typography></Box>
        {body(mapping?.rx, outputImage)}
        <Box className="process-foot">
          <Stack direction="row" alignItems="flex-start" gap={1}>
            <TextField fullWidth size="small" label={`SM OUT · ${slave.output_size} B`} value={output} onChange={(e) => setOutput(e.target.value)} error={lengthMismatch} helperText={lengthMismatch ? `长度不符：需要 ${slave.output_size} 字节，当前 ${outputBytes} 字节` : undefined} inputProps={{ className: "mono" }} />
            <Button variant="contained" sx={{ flexShrink: 0, whiteSpace: "nowrap" }} disabled={!inCycle || !slave.output_size || !output.trim() || lengthMismatch} onClick={() => run(() => bridgeRequest("set_output", { position: slave.position, data: output }), `从站 ${slave.position} 的输出已发送`)}>发送输出</Button>
          </Stack>
          <Typography variant="caption" color="text.secondary">仅在周期运行时可写；后台确认成功后才更新状态。</Typography>
        </Box>
      </Card>
    </Box>
  </>;
}

import { useEffect, useState } from "react";
import { Card, CardContent, Table, TableBody, TableCell, TableHead, TableRow, Typography } from "@mui/material";
import { bridgeRequest, BridgeRequestError } from "./api";
import { CardHeading } from "./OverviewDisclosure";
import { diagnosticCache } from "./diagnosticCache";

export interface SyncMapping {
  sms: { index: number; kind: number | null; start: number; expected: number | null; length: number; active: boolean; watchdog: boolean }[];
  fmmus: { index: number; logical: number; physical: number; length: number; access: number }[];
  watchdog_ns: number;
  timeouts: number;
  dc_control: number;
  dc_activation: number;
}

const purposes = ["", "邮箱输出", "邮箱输入", "过程数据输出", "过程数据输入"];
const hex = (value: number, width = 4) => `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;

function dcText({ dc_control: control, dc_activation: activation }: SyncMapping) {
  if (!(activation & 1) || !(activation & 6)) return "未启用";
  const owner = (pdi: number) => pdi ? "PDI" : "ECAT";
  return [activation & 2 && `SYNC0（${owner(control & 1)}）`,
    activation & 4 && `SYNC1（${owner((control ^ (control >> 1)) & 1)}）`].filter(Boolean).join(" · ");
}

export function SyncMappingCard({ data, error }: { data?: SyncMapping; error?: string }) {
  const rows = data?.sms.map(sm => {
    const result = !sm.active || !sm.start ? "未配置" : sm.expected == null ? "尚未对照"
      : sm.length === sm.expected ? "一致" : "不一致";
    return { ...sm, result };
  }) ?? [];
  const mismatches = rows.filter(row => row.result === "不一致");
  const verdict = mismatches.length ? `${mismatches.map(sm => "SM" + sm.index).join("、")} 长度不一致`
    : rows.some(row => row.result === "一致") && rows.every(row => row.result === "一致" || (row.result === "未配置" && row.expected == null)) ? "SM 长度一致" : "";
  return <Card variant="outlined" className="ov-mapping"><CardContent>
    <CardHeading title="同步与映射" action={verdict && <span className="status-text" data-tone={mismatches.length ? "err" : "ok"}>
      <i className="led" data-tone={mismatches.length ? "err" : "ok"} />{verdict}</span>} />
    {!data ? <Typography variant="body2" color="text.secondary">{error || "读取中…"}</Typography> :
      <div className="ov-mapping-grid">
        <Table size="small" className="overview-data-table">
          <TableHead><TableRow>{["SM 与用途", "起始地址", "预期长度", "当前长度", "结果"].map(label =>
            <TableCell key={label}>{label}</TableCell>)}</TableRow></TableHead>
          <TableBody>{rows.map(sm => <TableRow key={sm.index}>
            <TableCell>SM{sm.index} {purposes[sm.kind ?? 0]}</TableCell>
            <TableCell className="mono">{sm.start ? hex(sm.start) : "—"}</TableCell>
            <TableCell className="mono">{sm.expected == null ? "—" : `${sm.expected} B`}</TableCell>
            <TableCell className="mono">{!sm.start && !sm.length ? "—" : `${sm.length} B`}</TableCell>
            <TableCell><span className="ov-result">
              {sm.result === "一致" && <i className="led" data-tone="ok" />}
              {sm.result === "不一致" && <i className="led" data-tone="err" />}{sm.result}</span></TableCell>
          </TableRow>)}
          {!rows.length && <TableRow><TableCell colSpan={5}>未配置</TableCell></TableRow>}</TableBody>
        </Table>
        <div>
          <div className="ov-mapping-title">FMMU 与 DC</div>
          {data.fmmus.length ? data.fmmus.map(fmmu => <div key={fmmu.index} className="kv-identity">
            <span className="section-label">FMMU{fmmu.index} {["", "输入", "输出", "输入 / 输出"][fmmu.access]}</span>
            <span className="mono">{hex(fmmu.logical, 8)} → {hex(fmmu.physical)} · {fmmu.length} B</span>
          </div>) : <div className="kv-identity"><span className="section-label">FMMU</span>未启用</div>}
          <div className="kv-identity"><span className="section-label">SM 看门狗</span>
            <span>{data.watchdog_ns ? `${data.watchdog_ns / 1e6} ms` : "已禁用"}
              {data.watchdog_ns > 0 && rows.some(sm => sm.active && (sm.kind ?? 0) > 2) && !rows.some(sm => sm.active && sm.watchdog) && " · SM 未启用"} · 超时 {data.timeouts} 次</span></div>
          <div className="kv-identity"><span className="section-label">DC 同步</span>{dcText(data)}</div>
        </div>
      </div>}
  </CardContent></Card>;
}

/** Read on demand only; the previous values stay visible until the new read finishes. */
export function OverviewSync({ position, revision }: { position: number; revision: string }) {
  const [data, setData] = useState<SyncMapping>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void bridgeRequest<SyncMapping>("sync_mapping", { position }, { history: false }).then(result => {
      if (!active) return;
      diagnosticCache.sync.set(position, { at: Date.now(), value: result });
      setData(result);
      setError(undefined);
    }, cause => {
      if (!active) return;
      setData(undefined);
      setError(cause instanceof BridgeRequestError ? cause.message : "同步与映射读取失败");
    });
    return () => { active = false; };
  }, [position, revision]);
  return <SyncMappingCard data={data} error={error} />;
}

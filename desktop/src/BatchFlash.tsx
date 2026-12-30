import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Box, Button, Card, Checkbox, DialogActions, LinearProgress, MenuItem, Stack, TextField, Typography } from "@mui/material";
import { BridgeRequestError, bridgeRequest, currentBusSnapshot } from "./api";
import { assignBatchXml, batchTargets, canContinueBatch, initialBatchRows, matchesDevice, sameBatchBus,
  type BatchRow, type EsiResult, type PreservedIdentity } from "./batchFlashModel";
import { flashDoneText, normalizeConfigData, loadRecentEsi, writeRecentEsi, type FlashHistoryEntry } from "./eepromConfig";
import { checksum, decodeEepromPrefix } from "./eepromDiagnostics";
import { ChipIcon } from "./lineIcons";
import { esiDeviceSelectionLabel, slaveDisplayName, slaveIdentityKey } from "./pageShared";
import type { EepromProgressState, FlashPayload, RequestSlaveState, TargetResult } from "./QuickEepromFlashDialog";
import { isSlaveStateUnknown } from "./slaveState";
import { eepromBlockedByOp, type SlaveInfo, type WorkbenchStatus } from "./types";

interface BatchProps {
  open: boolean;
  active: boolean;
  status: WorkbenchStatus;
  slave?: SlaveInfo;
  progress?: EepromProgressState;
  setProgress: (value?: EepromProgressState) => void;
  onFlashStart: (position: number) => void;
  onSuccess: (entry: FlashHistoryEntry) => void;
  requestState: RequestSlaveState;
  stateRequestBlocked: boolean;
  onClose: () => void;
}

function originalAlias(slave: SlaveInfo) {
  const bytes = decodeEepromPrefix(slave.eeprom_prefix)?.bytes;
  return bytes && checksum(bytes).tone === "ok" ? bytes[8] | (bytes[9] << 8) : undefined;
}

// The status column already says that programming failed.
const withoutPrefix = (message: string) => message.replace(/^(?:烧录失败[：:]\s*)+/, "");

function failureMessage(error: unknown) {
  if (!(error instanceof BridgeRequestError)) return "烧录结果未确认，请重新读取从站确认";
  return withoutPrefix(error.message);
}

/** Name the first identity field that differs: the model names alone may well be equal. */
function identityDifference(slave: SlaveInfo, document: EsiResult, device: EsiResult["devices"][number]) {
  if (document.vendor_id !== slave.identity.vendor_id) return "Vendor ID 不同";
  if (device.product_code !== slave.identity.product_code) return "型号不同";
  return matchesDevice(slave, document, device) ? "" : "Revision 不同";
}

function rowStatus(row: BatchRow, slave: SlaveInfo, inCycle: boolean, running: boolean, progress?: EepromProgressState, difference = "") {
  let label = "—", tone = "";
  if (row.result === "success") { label = "已烧录"; tone = "ok"; }
  else if (row.result === "unverified") { label = "未核对"; tone = "warn"; }
  else if (row.result === "failed") { label = "烧录失败"; tone = "err"; }
  else if (progress?.batchPosition === row.position) {
    const percent = Math.round(100 * progress.completed / progress.total);
    label = progress.stage === "full-verify" ? `回读 ${percent}%` : progress.stage === "write-verify" ? `写入 ${percent}%` : "准备中…";
    tone = "busy";
  } else if (row.result === "skipped" && !running) label = "未烧录";
  else if (row.checked && isSlaveStateUnknown(slave)) { label = "无应答"; tone = "err"; }
  else if (row.checked && inCycle) { label = "处于 OP"; tone = "warn"; }
  else if (row.checked && running) label = "等待";
  else if (row.checked && row.document) { if (row.ordinal < 0) label = "请选择型号"; else if (difference) { label = difference; tone = "warn"; } }
  return tone ? <span className="batch-state"><i className="led" data-tone={tone} />{label}</span> : label;
}

export function useBatchFlash({ open, active, status, slave, progress, setProgress, onFlashStart, onSuccess,
  requestState, stateRequestBlocked, onClose }: BatchProps) {
  const [rows, setRows] = useState<BatchRow[]>([]);
  const [focus, setFocus] = useState<number>();
  const [run, setRun] = useState<{ index: number; total: number; position: number }>();
  const [loading, setLoading] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState("");
  const [stopping, setStopping] = useState(false);
  const stop = useRef(false);
  const request = useRef(0);
  const session = `${status.host_generation}:${status.session_id}`;

  useLayoutEffect(() => {
    if (!active) {
      setRows([]);
      setFocus(undefined);
      return;
    }
    if (!open) return;
    setRows(initialBatchRows(status.slaves, slave));
    setFocus(undefined);
    setError("");
    setLoading(false);
    setSwitching(false);
    return () => { request.current++; };
  }, [active, open, session]);

  const locked = Boolean(run || loading || switching);
  const loadXml = useCallback(async (path: string) => {
    const id = ++request.current;
    if (!rows.some(row => row.checked)) { setError("请勾选从站"); return; }
    if (!/\.xml$/i.test(path)) {
      setRows(assignBatchXml(rows, status.slaves));
      setError("批量烧录只支持 XML，BIN 请单个烧录");
      return;
    }
    setError("");
    setLoading(true);
    try {
      const document = await bridgeRequest<EsiResult>("esi_load", { path });
      if (id !== request.current) return;
      writeRecentEsi([document.path, ...loadRecentEsi()]);
      const next = assignBatchXml(rows, status.slaves, document);
      setRows(next);
      if (next.some(row => row.position === (focus ?? slave?.position) && row.document === document)) {
        setFocus(focus ?? slave?.position);
      } else {
        setFocus(next.find(row => row.document === document)?.position);
      }
    } catch (err) {
      if (id !== request.current) return;
      setRows(assignBatchXml(rows, status.slaves));
      setError(err instanceof BridgeRequestError ? err.message : "无法打开所选 XML，请检查文件");
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [rows, status.slaves, focus, slave?.position]);

  const selected = rows.filter(row => row.checked);
  const done = !run && selected.length > 0 && selected.every(row => row.result);
  const targets = batchTargets(rows, done);
  const pending = status.slaves.filter(s => targets.some(row => row.position === s.position));
  const cyclic = pending.filter(s => eepromBlockedByOp(status, s));
  const missing = pending.filter(isSlaveStateUnknown);
  const numbers = (items: SlaveInfo[]) => items.map(item => item.position).join("、");
  const blocker = !selected.length ? "请勾选从站"
    : !status.connected || pending.length !== targets.length ? "从站列表已更新，请重新选择"
    : missing.length ? `从站 ${numbers(missing)} 无应答，请检查连接`
    : cyclic.length ? `从站 ${numbers(cyclic)} 处于 OP，不能烧录`
    : targets.some(row => !row.document) ? "请为勾选的从站选择文件"
    : targets.some(row => row.ordinal < 0) ? "请为勾选的从站选择设备型号" : "";
  const isCurrent = () => sameBatchBus(status, currentBusSnapshot() ?? status);

  const switchToSafeOp = async () => {
    setSwitching(true);
    setError("");
    const id = request.current;
    try {
      for (const target of cyclic) {
        if (id !== request.current || !isCurrent()) break;
        let failed = false;
        await requestState(4, message => {
          failed = true;
          if (id === request.current) setError(message);
        }, target);
        if (failed) break;
      }
    } finally {
      if (id === request.current) setSwitching(false);
    }
  };

  const flash = async () => {
    if (locked || blocker || !targets.length || !isCurrent()) return;
    stop.current = false;
    setStopping(false);
    setError("");
    const id = ++request.current;
    const current = () => id === request.current && isCurrent();
    const update = (position: number, changes: Partial<BatchRow>) => {
      setRows(previous => previous.map(row => row.position === position ? { ...row, ...changes } : row));
    };
    // Unstarted targets keep this result if the user stops or the connection changes.
    setRows(rows.map(row => targets.includes(row) ? { ...row, result: "skipped", reason: undefined } : row));
    try {
      for (const [index, row] of targets.entries()) {
        if (stop.current || !current()) break;
        const { position, ordinal } = row;
        const document = row.document!;
        const target = pending.find(item => item.position === position)!;
        const device = document.devices[ordinal];
        const context = { file: document.path, device: device.type_name || device.name };
        setRun({ index, total: targets.length, position });
        setProgress({ operation: "eeprom-flash", batchPosition: position, stage: "prepare", completed: 0, total: 1, detail: "", percent: 0, cancellable: false });
        let reason = "";
        let failure: BatchRow["result"] = "failed";
        try {
          const generated = await bridgeRequest<TargetResult & { preserve_identity: PreservedIdentity }>("sii_generate", {
            document_id: document.document_id, ordinal, position, preserve_identity: row.identity ?? true,
          }, context);
          if (!current()) break;
          update(position, { identity: generated.preserve_identity });
          onFlashStart(position);
          const payload = await bridgeRequest<FlashPayload>("eeprom_flash", {
            position, target_id: generated.target_id, auto_reset: false,
          }, { ...context, size: generated.size, successText: `EEPROM ${flashDoneText(false)}` });
          if (id !== request.current) break;
          if (payload.success) {
            update(position, { result: "success" });
            onSuccess({
              path: document.path, documentSha256: document.sha256, ordinal, deviceName: context.device,
              vendorId: document.vendor_id, productCode: device.product_code, revision: Number(device.revision ?? device.revision_number ?? 0),
              byteSize: generated.size, originalConfigData: generated.original_config_data, effectiveConfigData: generated.effective_config_data,
              flashedAt: new Date().toISOString(), slaveKey: `${session}:${slaveIdentityKey(target)}`,
            });
            continue;
          }
          reason = withoutPrefix(payload.result.image_verification);
        } catch (err) {
          reason = failureMessage(err);
          if (err instanceof BridgeRequestError && err.code === "EEPROM_READBACK_FAILED") failure = "unverified";
        }
        if (id !== request.current) break;
        // Record it even if the connection is gone: this slave may already be partly written.
        update(position, { result: failure, reason });
        try {
          const states = await bridgeRequest<SlaveInfo[]>("read_states", { check_topology: true }, { automatic: true });
          if (!current() || !canContinueBatch(status, currentBusSnapshot() ?? status, states)) break;
        } catch (err) {
          if (current()) setError(err instanceof BridgeRequestError ? err.message : "无法读取从站状态，请检查连接");
          break;
        }
      }
    } finally {
      setRun(undefined);
      setProgress(undefined);
    }
  };

  const check = (checked: boolean, position?: number) => {
    setError("");
    setRows(rows.map(row => (position === undefined || row.position === position) && row.checked !== checked
      ? { ...row, checked, result: undefined, reason: undefined } : row));
  };
  const focused = rows.find(row => row.position === focus);
  const station = status.slaves.find(item => item.position === focus);
  const device = focused?.document?.devices[focused.ordinal];
  const alias = focused?.identity ? (focused.identity.preserved ? focused.identity.station_alias : undefined)
    : station && originalAlias(station);
  const comparison = station && device ? {
    station: `从站 ${station.position} · ${slaveDisplayName(station)}`,
    current: normalizeConfigData(station.eeprom_prefix?.trim().split(/\s+/, 14).join(" ") ?? ""),
    xml: normalizeConfigData(device.config_data ?? ""), alias,
  } : undefined;
  const successes = selected.filter(row => row.result === "success").length;
  const failures = selected.filter(row => row.result === "failed").length;
  const unverified = selected.filter(row => row.result === "unverified").length;
  const skipped = selected.length - successes - failures - unverified;
  const summary = done ? [successes && `已烧录 ${successes} 个`, failures && `失败 ${failures} 个`, unverified && `未核对 ${unverified} 个`, skipped && `未烧录 ${skipped} 个`].filter(Boolean).join("，")
    : `已选 ${selected.length} 个，共 ${rows.length} 个`;
  const percent = run ? Math.min(99, Math.round((run.index + (progress?.percent ?? 0) / 95) * 100 / run.total)) : 0;
  const completion = done && successes > 0 ? "重启从站后生效" : "";
  const usesXml = pending.some(item => {
    const saved = targets.find(row => row.position === item.position)?.identity;
    return saved ? !saved.preserved : Boolean(item.eeprom_prefix && originalAlias(item) === undefined);
  });
  const ready = usesXml ? "原配置无效的从站使用 XML 中的站别名和序列号，烧录后需重启从站" : "保留各自的站别名和序列号，烧录后需重启从站";
  const hint = run ? run.index + 1 < run.total ? `停止前会先烧完从站 ${run.position}` : "烧录时不要断开从站电源"
    : loading ? "正在加载 XML…" : switching ? "正在切换到 SAFEOP…"
    : [error || blocker, completion].filter(Boolean).join(" · ")
      || (done ? "" : ready);
  const retry = targets.length === 1 ? `重试从站 ${targets[0].position}` : `重试 ${targets.length} 个从站`;
  const canFlash = active && open && !locked && !blocker && !stateRequestBlocked;
  const content = active && <>
    {run && <Box sx={{ px: 1.5, py: 0.5, borderRadius: 1, bgcolor: "var(--bc-selected)", border: 1, borderColor: "var(--bc-line)" }}>
      <Stack direction="row" alignItems="center" gap={2}>
        <Typography fontWeight={600}>正在烧录从站 {run.position}</Typography>
        <Typography variant="caption" color="text.secondary" sx={{ flex: 1 }}>第 {run.index + 1} 个，共 {run.total} 个</Typography>
        <Typography className="mono" fontWeight={600}>{percent}%</Typography>
      </Stack>
      <LinearProgress variant="determinate" value={percent} sx={{ mt: 0.75 }} />
    </Box>}
    <Card className="eeprom-summary" variant="outlined">
      <div className="eeprom-summary-head">从站<span>{summary}</span></div>
      <div className="batch-scroll"><table className="data-table batch-table">
        <colgroup><col style={{ width: 44 }} /><col style={{ width: 44 }} /><col style={{ width: 128 }} /><col /><col style={{ width: 92 }} /><col style={{ width: 138 }} /></colgroup>
        <thead><tr>
          <th><Checkbox size="small" inputProps={{ "aria-label": "全选从站" }} checked={selected.length === rows.length}
            indeterminate={selected.length > 0 && selected.length < rows.length} disabled={locked} onChange={(_, checked) => check(checked)} /></th>
          <th className="data-number">位置</th><th>当前型号</th><th>烧录文件</th><th className="data-number">站别名</th><th>状态</th>
        </tr></thead>
        <tbody>{rows.map(row => {
          const { position, document, ordinal } = row;
          const item = status.slaves.find(s => s.position === position);
          if (!item) return null;
          const model = document?.devices[ordinal];
          return <tr className="data-row" key={position} data-selected={focus === position} onClick={() => setFocus(position)}>
            <td><Checkbox size="small" inputProps={{ "aria-label": `选择从站 ${position}` }} checked={row.checked} disabled={locked}
              onChange={(_, checked) => check(checked, position)} /></td>
            <td className="mono data-number">{position}</td>
            <td className="data-name" title={slaveDisplayName(item)}>{slaveDisplayName(item) || "—"}</td>
            <td className="batch-file">{document ? <>
              <span title={document.path}>{document.path.split(/[\\/]/).at(-1)}</span>
              {document.devices.length > 1 && <TextField select fullWidth size="small" value={ordinal} disabled={locked}
                inputProps={{ "aria-label": `从站 ${position} 的设备型号` }}
                onChange={event => {
                  setError("");
                  setRows(rows.map(entry => entry === row ? { ...entry, ordinal: Number(event.target.value), result: undefined, reason: undefined } : entry));
                }}>
                <MenuItem value={-1} disabled>请选择设备型号</MenuItem>
                {document.devices.map((option, index) => <MenuItem key={index} value={index}>{esiDeviceSelectionLabel(option, document.devices)}</MenuItem>)}
              </TextField>}
              {model && item.identity_valid && !matchesDevice(item, document, model) && <small>{model.type_name || model.name}</small>}
              {row.reason && <small>{row.reason}</small>}
            </> : row.checked ? <span className="batch-hint">点左侧的文件</span> : "—"}</td>
            <td className="mono data-number">{originalAlias(item) ?? "—"}</td>
            <td>{rowStatus(row, item, eepromBlockedByOp(status, item), Boolean(run), progress, model && item.identity_valid ? identityDifference(item, document!, model) : "")}</td>
          </tr>;
        })}</tbody>
      </table></div>
    </Card>
  </>;
  const actions = <DialogActions sx={{ px: 2, py: 1, justifyContent: "flex-end" }}>
    <Typography variant="caption" color="text.secondary" role={error ? "alert" : undefined}>{hint}</Typography>
    {run ? run.index + 1 < run.total && <Button variant="outlined" disabled={stopping}
      onClick={() => { stop.current = true; setStopping(true); }}>{stopping ? "停止中…" : "停止"}</Button> : <>
      {cyclic.length > 0 && <Button size="small" variant="outlined" className="quick-flash-safeop"
        disabled={locked || stateRequestBlocked} onClick={switchToSafeOp}>切换到 SAFEOP</Button>}
      <Button onClick={onClose} disabled={locked}>{done ? "关闭" : "取消"}</Button>
      {done ? targets.length > 0 && <Button variant="contained" disabled={!canFlash} onClick={flash}>{retry}</Button>
        : <Button variant="contained" startIcon={<ChipIcon />} disabled={!canFlash} onClick={flash}>
          {targets.length && targets.every(row => row.document) ? `烧录 ${targets.length} 个从站` : "烧录"}
        </Button>}
    </>}
  </DialogActions>;
  return { content, comparison, actions, locked, loadXml };
}

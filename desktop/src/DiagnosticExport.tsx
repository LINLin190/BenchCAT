import { useEffect, useState } from "react";
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle } from "@mui/material";
import { BridgeRequestError, bridgeRequest, pickDirectory } from "./api";
import type { collectDiagnostics } from "./diagnostics";

const rows = [
  ["从站", "状态、AL 状态码、身份、SM 与映射、EEPROM 诊断"],
  ["总线", "拓扑、端口、错误计数、WKC、丢帧、周期和抖动"],
  ["记录", "本次连接的消息、已读过的寄存器"],
  ["环境", "软件、Windows 和 Npcap 版本，网卡型号"],
];

export function DiagnosticExport({ collect, onSaved }: { collect: () => ReturnType<typeof collectDiagnostics>; onSaved: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    setError("");
    try {
      await navigator.clipboard.writeText(collect().summary);
      setCopied(true);
    } catch {
      setError("复制失败，请检查剪贴板权限");
    }
  };
  const save = async () => {
    setError("");
    setBusy(true);
    try {
      const directory = await pickDirectory();
      if (!directory) return;
      const { path } = await bridgeRequest<{ path: string }>("diagnostic_export", { directory, ...collect() });
      setOpen(false);
      onSaved(path);
    } catch (cause) {
      setError(cause instanceof BridgeRequestError ? cause.message : "导出失败，请检查保存位置");
    } finally {
      setBusy(false);
    }
  };

  return <>
    <Button className="message-export" size="small" variant="text" onClick={() => { setError(""); setCopied(false); setOpen(true); }}>导出诊断信息</Button>
    <Dialog open={open} onClose={() => { if (!busy) setOpen(false); }} slotProps={{ paper: { sx: { width: 560 } } }}>
      <DialogTitle>导出诊断信息</DialogTitle>
      <DialogContent sx={{ pb: "18px" }}>
        {rows.map(([title, content]) => <div className="diagnostic-row" key={title}><span>{title}</span><span>{content}</span></div>)}
        <div className="diagnostic-privacy">不包含序列号、MAC 地址、用户名、文件路径、EEPROM 内容和过程数据的值</div>
        {error && <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" sx={{ mr: "auto", minWidth: 82 }} onClick={() => void copy()}>{copied ? "已复制" : "复制摘要"}</Button>
        <Button disabled={busy} onClick={() => setOpen(false)}>取消</Button>
        <Button variant="contained" disabled={busy} onClick={() => void save()}>{busy ? "导出中…" : "导出 ZIP"}</Button>
      </DialogActions>
    </Dialog>
  </>;
}

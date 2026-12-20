import { useRef, type ReactNode } from "react";
import { Box, Button, CircularProgress, Collapse, Stack, Typography } from "@mui/material";
import { DeveloperBoardRounded } from "@mui/icons-material";
import { hex, type AdapterInfo, type AutoScanAttempt, type EsiDevice, type SlaveInfo, type WorkbenchStatus } from "./types";

/** Retain the last details through exit without keeping the panel interactive. */
export function RegisterDetailsPanel({ open, animate, children }: { open: boolean; animate: boolean; children: ReactNode }) {
  const content = useRef<ReactNode>(null);
  if (open) content.current = children;
  return <Collapse in={open} orientation="horizontal" easing="ease-out" appear mountOnEnter unmountOnExit
    timeout={!animate ? 0 : { enter: 180, exit: 140 }}
    sx={{ flexShrink: 0, height: "100%", "& .MuiCollapse-wrapper, & .MuiCollapse-wrapperInner": { height: "100%" } }}>
    <Box inert={!open} aria-hidden={!open} sx={{ width: 352, pl: 1.5, height: "100%", boxSizing: "border-box",
      animation: !animate ? "none" : `${open ? "register-details-enter" : "register-details-exit"} ${open ? 180 : 140}ms ease-out both`,
      "@keyframes register-details-enter": { from: { opacity: 0, transform: "translateX(12px)" }, to: { opacity: 1, transform: "translateX(0)" } },
      "@keyframes register-details-exit": { from: { opacity: 1, transform: "translateX(0)" }, to: { opacity: 0, transform: "translateX(12px)" } },
    }}>{open ? children : content.current}</Box>
  </Collapse>;
}

export function slaveIdentityKey(slave?: SlaveInfo): string {
  if (!slave) return "none";
  const identity = slave.identity;
  return [slave.position, identity.vendor_id, identity.product_code, identity.revision, identity.serial_number, slave.configured_address ?? ""].join(":");
}

export function slaveDisplayName(slave: SlaveInfo): string {
  return slave.product_model || slave.name;
}

export function esiDeviceDisplayName(device: EsiDevice): string {
  return device.type_name || device.name;
}

export function esiDeviceSelectionLabel(device: EsiDevice, devices: EsiDevice[]): string {
  const name = esiDeviceDisplayName(device) || "—";
  const duplicate = devices.filter(item => (esiDeviceDisplayName(item) || "—") === name).length > 1;
  return duplicate ? `${name} · Rev ${hex(Number(device.revision ?? device.revision_number ?? 0), 8)}` : name;
}

export function PageTitle({ title, subtitle, actions }: { title: string; subtitle: string; actions?: ReactNode }) {
  return (
    <Stack direction="row" alignItems="center" justifyContent="space-between" gap={2} sx={{ mb: 1.25 }}>
      <Box>
        <Typography variant="h5" fontWeight={750}>{title}</Typography>
        {subtitle && <Typography variant="body2" color="text.secondary" sx={{ mt: 0.2 }}>{subtitle}</Typography>}
      </Box>
      {actions && <Stack direction="row" gap={1}>{actions}</Stack>}
    </Stack>
  );
}

/** 16x14 device image from the ESI file, shown at its native size like the TwinCAT I/O tree.
 *  Without a matching XML a neutral chip glyph keeps names aligned. */
export function EsiIcon({ icon, title }: { icon?: string; title?: string }) {
  return icon
    ? <img className="esi-icon" src={`data:image/bmp;base64,${icon}`} alt="" title={title} width={16} height={14} />
    : <span className="esi-icon esi-icon-empty" title={title}><DeveloperBoardRounded /></span>;
}

export function EmptyState({ text }: { text: string }) {
  return (
    <Box className="empty-state">
      <Stack alignItems="center" spacing={1}>
        <DeveloperBoardRounded />
        <Typography variant="body2" color="text.secondary">{text}</Typography>
      </Stack>
    </Box>
  );
}

export function ScanEmptyState({ status, adapter, adapters, attempts, scanning, disabled, onConnect, onScan }: {
  status: WorkbenchStatus; adapter: string; adapters: AdapterInfo[]; attempts: AutoScanAttempt[];
  scanning: boolean; disabled: boolean; onConnect: (name: string) => void; onScan: () => void;
}) {
  if (scanning) return <div className="empty-state scan-empty" role="status">
    <CircularProgress size={26} />
    <strong>正在扫描…</strong>
  </div>;

  const label = (name: string) => adapters.find(item => item.name === name)?.description || name;
  // A reset or a failed scan clears the slaves without a scan result.
  const rescan = status.connected && !status.last_scan;
  const found = status.connected ? [] : attempts.filter(item => item.slave_count > 0);
  const checked = found.length ? attempts.filter(item => item.error || item.disconnect_error) : attempts;
  const current = status.connected ? status.last_scan : attempts.find(item => item.adapter === adapter);
  const noLink = current?.link_up === false;
  const scanned = status.connected || Boolean(current);
  return <div className="empty-state scan-empty">
    <DeveloperBoardRounded />
    {found.length ? found.map(item => <div className={found.length > 1 ? "scan-found-row" : "scan-found"} key={item.adapter}>
      <strong>在 {label(item.adapter)} 上发现 {item.slave_count} 个从站</strong>
      <Button variant="contained" size="small" disabled={disabled} onClick={() => onConnect(item.adapter)}>连接</Button>
    </div>) : <>
      <strong>{!scanned ? "网卡未连接" : rescan ? "需要重新扫描" : noLink ? "网卡没有链路" : "未扫描到从站"}</strong>
      {!scanned ? <span>选择网卡后点“连接”，会自动扫描从站</span> : rescan ? <span>从站列表已清空，重新扫描后继续操作</span> : <ul>
        {noLink && <li>网线是否插好</li>}
        <li>从站是否上电</li>
        {!noLink && <>
          <li>网线是否插在从站的 IN 口</li>
          <li>网卡是否选对（当前：{label(adapter)}）</li>
        </>}
      </ul>}
      <Button variant="contained" size="small" disabled={disabled}
        onClick={status.connected ? onScan : () => onConnect(adapter)}>{status.connected ? "重新扫描" : "连接"}</Button>
    </>}
    {checked.length > 0 && <div className="scan-checked">已检查：{checked.map(item => {
      const reason = item.error || item.disconnect_error ? "检查失败" : item.link_up === false ? "无链路" : "无应答";
      return `${label(item.adapter)}（${reason}）`;
    }).join(" · ")}</div>}
  </div>;
}

import { useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Box, Button, CircularProgress, Stack, Typography } from "@mui/material";
import { decodeConfigData, hexByte, isBinFile } from "./eepromConfig";
import { hex, type AdapterInfo, type AutoScanAttempt, type EsiDevice, type SlaveInfo, type WorkbenchStatus } from "./types";
import { ChipIcon, lineIcons, SearchIcon } from "./lineIcons";

/** The same leading icon for every search box. */
export const searchIcon = <SearchIcon sx={{ fontSize: 16, color: "text.secondary", mr: 0.75 }} />;

/** File name, device and PDI type; shared by quick programming and the EEPROM page. */
export function EepromFileText({ path, showPath, byteSize, device, productCode, configData, children }: {
  path: string; showPath: boolean; byteSize: number; device?: string; productCode: number; configData: string; children?: ReactNode;
}) {
  const decoded = decodeConfigData(configData);
  const name = Array.from(path.split(/[\\/]/).at(-1) ?? path);
  return <div className="eeprom-file-text">
    <div className="eeprom-file-name"><span>{name.slice(0, -13).join("")}</span><span>{name.slice(-13).join("")}</span></div>
    {showPath && <div title={path}>{path}</div>}
    <div>{isBinFile(path) ? `BIN${byteSize ? ` · ${byteSize} B` : ""} · 原始数据`
      : device === undefined ? "XML · 加载后选择设备型号" : <>{device} · <span className="mono">{hex(productCode, 8)}</span></>}</div>
    {!isBinFile(path) && device !== undefined && <div className="eeprom-file-pdi">{decoded ? `${hexByte(decoded.pdiCode)} · ${decoded.pdiLabel}` : "ConfigData 未解析"}</div>}
    {children}
  </div>;
}

/** 列表宽度一步到位，只有面板自己淡入；逐帧改宽度会让表格各列来回跳。 */
function DetailsPanel({ animate, leaving, onLeft, children }: { animate: boolean; leaving: boolean; onLeft: () => void; children: ReactNode }) {
  // 只看打开那一刻，已打开的面板换内容时不重播。
  const [entering] = useState(animate);
  // Opening the panel narrows the list, so the second click of a double-click on a value lands in here.
  // Ignore it: it would change the draft and take the focus from the value being edited.
  const clickedHere = useRef(false);
  const ignoreStrayClick = (event: MouseEvent) => {
    if (event.type === "mousedown" && event.detail === 1) clickedHere.current = true;
    if (event.detail > 1 && !clickedHere.current) { event.preventDefault(); event.stopPropagation(); }
  };
  return <Box className="details-panel" data-entering={entering && !leaving || undefined} data-leaving={leaving || undefined} inert={leaving}
    onAnimationEnd={event => { if (leaving && event.target === event.currentTarget) onLeft(); }} onMouseDownCapture={ignoreStrayClick} onClickCapture={ignoreStrayClick}>{children}</Box>;
}

export function RegisterDetailsPanel({ open, animate, children }: { open: boolean; animate: boolean; children: ReactNode }) {
  // Closing keeps the last content until it has faded out.
  const [shown, setShown] = useState(open);
  const last = useRef(children);
  if (open) last.current = children;
  if (open && !shown) setShown(true);
  return shown ? <DetailsPanel animate={animate} leaving={!open} onLeft={() => setShown(false)}>{last.current}</DetailsPanel> : null;
}

export function slaveIdentityKey(slave?: SlaveInfo): string {
  if (!slave) return "none";
  const identity = slave.identity;
  return [slave.position, identity.vendor_id, identity.product_code, identity.revision, identity.serial_number, slave.configured_address ?? ""].join(":");
}

export function slaveDisplayName(slave: SlaveInfo): string {
  return slave.product_model || slave.name;
}

/** An identity value to be programmed; marked when it differs from the known slave value. */
export function TargetIdentity({ value, current }: { value: number; current?: number }) {
  return <span className={current !== undefined && current !== value ? "value-different" : undefined}>{hex(value, 8)}</span>;
}

export function esiDeviceDisplayName(device: EsiDevice): string {
  return device.type_name || device.name;
}

export function esiDeviceSelectionLabel(device: EsiDevice, devices: EsiDevice[]): string {
  const name = esiDeviceDisplayName(device) || "—";
  const duplicate = devices.filter(item => (esiDeviceDisplayName(item) || "—") === name).length > 1;
  return duplicate ? `${name} · Rev ${hex(Number(device.revision ?? device.revision_number ?? 0), 8)}` : name;
}

/** 16x14 device image from the ESI file, shown at its native size like the TwinCAT I/O tree.
 *  Without a matching XML a neutral chip glyph keeps names aligned. */
export function EsiIcon({ icon, title }: { icon?: string; title?: string }) {
  return icon
    ? <img className="esi-icon" src={`data:image/bmp;base64,${icon}`} alt="" title={title} width={16} height={14} />
    : <span className="esi-icon esi-icon-empty" title={title}>{lineIcons.eeprom}</span>;
}

export function EmptyState({ text }: { text: string }) {
  return (
    <Box className="empty-state">
      <Stack alignItems="center" spacing={1}>
        <ChipIcon />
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
    <ChipIcon />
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

import { useState } from "react";
import { Button, Dialog, DialogContent, DialogTitle, FormControl, IconButton, MenuItem, Select, Stack, Switch, Tab, Tabs, Tooltip } from "@mui/material";
import GitHubIcon from "@mui/icons-material/GitHub";
import { CloseIcon, ExternalIcon, FeedbackIcon, lineIcons } from "./lineIcons";
import packageInfo from "../package.json";
import type { AlStatusLanguage } from "./alStatus";
import { ReleaseNotesDialog } from "./UpdateDialog";
const brandIconUrl = new URL("../src-tauri/icons/icon.png", import.meta.url).href;
const PROJECT_URL = "https://github.com/LINLin190/BenchCAT";
const ISSUES_URL = `${PROJECT_URL}/issues`;

const features = [
  [lineIcons.bus, "总线", "拓扑、链路和错误计数"],
  [lineIcons.overview, "概览", "状态切换和硬件信息"],
  [lineIcons.registers, "寄存器", "读写、监视和参考手册"],
  [lineIcons.eeprom, "EEPROM", "读取、对照和烧录"],
  [lineIcons.process, "过程数据", "在线值和 PDO 分配"],
  [lineIcons.coe, "CoE", "对象字典读写和监视"],
] as const;

interface Props {
  onClose: () => void;
  alLanguage: AlStatusLanguage;
  onLanguageChange: (value: AlStatusLanguage) => void;
  opCyclePeriodMs: number;
  onOpCyclePeriodChange: (value: number) => void;
  autoCheckUpdates: boolean;
  onAutoCheckChange: (value: boolean) => void;
  networkIsolation: boolean;
  isolationNotice?: "missing" | "unauthorized";
  isolationBusy: boolean;
  isolationActionDisabled: boolean;
  isolationActionHint: string;
  onAuthorizeIsolation: () => void;
  onNetworkIsolationChange: (value: boolean) => void;
  updateState: string;
  checkError?: string;
  updating: boolean;
  availableVersion?: string;
  visit: (url: string) => void;
  checkUpdate: () => Promise<boolean>;
  onShowUpdate: () => void;
}
export function SettingsDialog({ onClose, alLanguage, onLanguageChange, opCyclePeriodMs, onOpCyclePeriodChange, autoCheckUpdates, onAutoCheckChange, networkIsolation, isolationNotice, isolationBusy, isolationActionDisabled, isolationActionHint, onAuthorizeIsolation, onNetworkIsolationChange, updateState, checkError, updating, availableVersion, visit, checkUpdate, onShowUpdate }: Props) {
  const [settingsTab, setSettingsTab] = useState(0);
  // The parent removes the dialog after it has faded out.
  const [open, setOpen] = useState(true);
  const close = () => setOpen(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [updateTone, updateText] = updateState === "latest" ? ["ok", "已是最新版本"]
    : checkError ? ["err", checkError]
    : !availableVersion ? []
    : updating ? ["busy", `正在更新到 v${availableVersion}`]
    : updateState === "error" ? ["err", `v${availableVersion} 更新失败`] : ["new", `有新版本 v${availableVersion}`];
  return <Dialog open={open} onClose={close} fullWidth maxWidth="sm" aria-labelledby="settings-title" slotProps={{ paper: { sx: { height: 500 } }, transition: { onExited: onClose } }}>
    <DialogTitle component="div" sx={{ display: "flex", alignItems: "center", height: 56, py: 0, fontSize: 16 }}>
      <span id="settings-title">设置</span>
      <Tabs value={settingsTab} onChange={(_, value) => setSettingsTab(value)} aria-label="设置页面" sx={{ ml: 2.5, mr: "auto", "& .MuiTab-root": { width: 68 } }}>
        <Tab label="通用" />
        <Tab label="关于" />
      </Tabs>
      <IconButton size="small" className="close-end" aria-label="关闭设置" onClick={close}><CloseIcon fontSize="small" /></IconButton>
    </DialogTitle>
    <DialogContent className="settings-content" sx={{ pt: 0, pb: "18px" }}>
      {settingsTab === 0 ? <>
        <div className="settings-label">通信</div>
        <div className="settings-card">
          <div className="settings-row">
            <div><b>通信周期</b><small>用于周期通信和 DC SYNC0</small></div>
            <FormControl size="small">
              <Select inputProps={{ "aria-label": "通信周期" }} value={opCyclePeriodMs} onChange={event => onOpCyclePeriodChange(Number(event.target.value))}>
                {[2, 4, 10, 20, 50].map(period => <MenuItem key={period} value={period}>{period} ms</MenuItem>)}
              </Select>
            </FormControl>
          </div>
          <div className="settings-row">
            <div><b>网卡隔离</b><small data-warning={Boolean(isolationNotice)}>{isolationNotice === "missing" ? "网卡隔离服务未安装，连接时不会隔离" : isolationNotice === "unauthorized" ? "这张网卡未授权，连接时不会隔离" : "连接时关闭网卡上的 Windows 协议，断开或退出时恢复"}</small></div>
            <Stack direction="row" alignItems="center" gap={1}>
              {isolationNotice && <Tooltip title={isolationActionHint}><span>
                <Button variant="outlined" disabled={isolationActionDisabled} onClick={onAuthorizeIsolation}>
                  {isolationNotice === "missing" ? isolationBusy ? "安装中…" : "安装" : isolationBusy ? "授权中…" : "授权"}
                </Button>
              </span></Tooltip>}
              <Switch inputProps={{ "aria-label": "网卡隔离" }} checked={networkIsolation} onChange={event => onNetworkIsolationChange(event.target.checked)} />
            </Stack>
          </div>
        </div>
        <div className="settings-label">显示</div>
        <div className="settings-card">
          <div className="settings-row">
            <div><b>AL 状态码语言</b><small>概览页和总线页的 AL 状态码名称</small></div>
            <FormControl size="small">
              <Select inputProps={{ "aria-label": "AL 状态码语言" }} value={alLanguage} onChange={event => onLanguageChange(event.target.value as AlStatusLanguage)}>
                <MenuItem value="zh">中文</MenuItem><MenuItem value="en">English</MenuItem>
              </Select>
            </FormControl>
          </div>
        </div>
        <div className="settings-label">更新</div>
        <div className="settings-card">
          <div className="settings-row">
            <div>
              <b>版本 {packageInfo.version}</b>
              {updateText ? <span className="status-text" data-tone={updateTone} role="status"><i className="led" data-tone={updateTone} /><span>{updateText}</span></span>
                : <small>{updateState === "checking" ? "正在检查更新" : "点“检查更新”看看有没有新版本"}</small>}
            </div>
            {availableVersion ? <Button variant={updateTone === "new" ? "contained" : "outlined"} onClick={onShowUpdate}>{updating ? "查看进度" : "查看更新"}</Button>
              : <Button variant="outlined" disabled={updateState === "checking"} onClick={() => void checkUpdate()}>{updateState === "checking" ? "检查中…" : "检查更新"}</Button>}
          </div>
          <div className="settings-row">
            <div><b>自动检查更新</b><small>发现新版本时弹窗提醒，关闭后只在右下角提示</small></div>
            <Switch inputProps={{ "aria-label": "自动检查更新" }} checked={autoCheckUpdates} onChange={event => onAutoCheckChange(event.target.checked)} />
          </div>
        </div>
      </> : <>
        <div className="about-hero">
          <img src={brandIconUrl} alt="" width="52" height="52" />
          <div><b>BenchCAT</b><span>{packageInfo.version}</span><p>面向 Windows 的 EtherCAT 从站调试与诊断工作台</p></div>
          <Button variant="outlined" onClick={() => setNotesOpen(true)}>更新内容</Button>
        </div>
        <div className="settings-card about-features">
          {features.map(([icon, name, description]) => <div key={name}>{icon}<b>{name}</b><small>{description}</small></div>)}
        </div>
        <div className="settings-card about-links">
          <div className="settings-row">
            <GitHubIcon sx={{ fontSize: 22 }} />
            <div><b>GitHub 项目</b><small>查看源代码和更新记录，点 Star 可以收藏</small></div>
            <Button variant="contained" endIcon={<ExternalIcon />} onClick={() => visit(PROJECT_URL)}>去看看</Button>
          </div>
          <div className="settings-row">
            <FeedbackIcon sx={{ width: 22, fontSize: 18, color: "var(--bc-ink-2)" }} />
            <div><b>问题反馈</b><small>遇到问题或有新想法，欢迎提出来</small></div>
            <Button variant="outlined" endIcon={<ExternalIcon />} onClick={() => visit(ISSUES_URL)}>去反馈</Button>
          </div>
        </div>
        <div className="about-foot"><span>通信服务使用 Rust 编写</span><span>PolyForm NC 1.0 许可证 · 非商业用途可免费使用</span></div>
      </>}
    </DialogContent>
    <ReleaseNotesDialog open={notesOpen} onClose={() => setNotesOpen(false)} />
  </Dialog>;
}

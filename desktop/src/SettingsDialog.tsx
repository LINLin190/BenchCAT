import { useState } from "react";
import { Box, Button, Dialog, DialogContent, DialogTitle, Divider, FormControl, IconButton, MenuItem, Select, Stack, Switch, Tab, Tabs, Tooltip, Typography } from "@mui/material";
import { AutoStoriesRounded, BugReportRounded, CloseRounded, GitHub as GitHubIcon, InfoOutlineRounded, OpenInNewRounded, SettingsRounded } from "@mui/icons-material";
import packageInfo from "../package.json";
import type { AlStatusLanguage } from "./alStatus";
const brandIconUrl = new URL("./assets/BenchCAT.png", import.meta.url).href;
const PROJECT_URL = "https://github.com/LINLin190/BenchCAT";
const ISSUES_URL = `${PROJECT_URL}/issues`;
interface Props {
  onClose: () => void;
  onOpenGuide: () => void;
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
export function SettingsDialog({ onClose, onOpenGuide, alLanguage, onLanguageChange, opCyclePeriodMs, onOpCyclePeriodChange, autoCheckUpdates, onAutoCheckChange, networkIsolation, isolationNotice, isolationBusy, isolationActionDisabled, isolationActionHint, onAuthorizeIsolation, onNetworkIsolationChange, updateState, checkError, updating, availableVersion, visit, checkUpdate, onShowUpdate }: Props) {
  const [settingsTab, setSettingsTab] = useState(0);
  const [updateTone, updateText] = updateState === "latest" ? ["ok", "已是最新版本"]
    : checkError ? ["err", checkError]
    : !availableVersion ? []
    : updating ? ["busy", `正在更新到 v${availableVersion}`]
    : updateState === "error" ? ["err", `v${availableVersion} 更新失败`] : ["new", `有新版本 v${availableVersion}`];
  return <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      {/* Changes apply at once, so there is nothing to confirm and no footer. */}
      <DialogTitle sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", pb: 1 }}>设置
        <IconButton size="small" className="close-end" aria-label="关闭设置" onClick={onClose}><CloseRounded fontSize="small" /></IconButton>
      </DialogTitle>
      <Tabs value={settingsTab} onChange={(_, value) => setSettingsTab(value)} sx={{ px: 2.5, minHeight: 42 }}>
        <Tab icon={<SettingsRounded fontSize="small" />} iconPosition="start" label="通用" sx={{ minHeight: 42 }} />
        <Tab icon={<InfoOutlineRounded fontSize="small" />} iconPosition="start" label="关于" sx={{ minHeight: 42 }} />
      </Tabs>
      <Divider />
      <DialogContent sx={{ display: "flex", flexDirection: "column", minHeight: 376, "& > *": { flexShrink: 0 } }}>
        {settingsTab === 0 ? <Box sx={{ mt: 0.5, border: "1px solid var(--bc-line)", borderRadius: 1.5, overflow: "hidden", "& > :not(:last-child)": { borderBottom: "1px solid var(--bc-line-soft)" } }}>
          <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 2, p: "14px 16px" }}><Box><Typography fontWeight={600} fontSize={13.5}>功能导览</Typography><Typography variant="body2" fontSize={12.5} color="text.secondary">了解快速烧录、拖入 XML/BIN 和寄存器参考手册</Typography></Box><Button variant="outlined" startIcon={<AutoStoriesRounded />} onClick={onOpenGuide} sx={{ flexShrink: 0 }}>查看演示</Button></Box>
          <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", p: "14px 16px" }}><Box><Typography fontWeight={600} fontSize={13.5}>AL 状态码语言</Typography><Typography variant="body2" fontSize={12.5} color="text.secondary">概览页和总线页的 AL 状态码名称</Typography></Box><FormControl size="small" sx={{ width: 150 }}><Select value={alLanguage} onChange={(event) => onLanguageChange(event.target.value as AlStatusLanguage)}><MenuItem value="zh">中文</MenuItem><MenuItem value="en">English</MenuItem></Select></FormControl></Box>
          <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", p: "14px 16px" }}><Box><Typography fontWeight={600} fontSize={13.5}>通信周期</Typography><Typography variant="body2" fontSize={12.5} color="text.secondary">用于周期通信和 DC SYNC0</Typography></Box><FormControl size="small" sx={{ width: 150 }}><Select value={opCyclePeriodMs} onChange={(event) => onOpCyclePeriodChange(Number(event.target.value))}><MenuItem value={2}>2 ms</MenuItem><MenuItem value={4}>4 ms</MenuItem><MenuItem value={10}>10 ms</MenuItem><MenuItem value={20}>20 ms</MenuItem><MenuItem value={50}>50 ms</MenuItem></Select></FormControl></Box>
          <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 2, p: "14px 16px" }}><Box><Typography fontWeight={600} fontSize={13.5}>自动检查更新</Typography><Typography variant="body2" fontSize={12.5} color="text.secondary">发现新版本时弹窗提醒，关闭后只在右下角提示</Typography></Box><Switch checked={autoCheckUpdates} onChange={(event) => onAutoCheckChange(event.target.checked)} /></Box>
          <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 2, p: "14px 16px" }}><Box><Typography fontWeight={600} fontSize={13.5}>网卡隔离</Typography><Typography variant="body2" fontSize={12.5} color={isolationNotice ? "warning.main" : "text.secondary"}>{isolationNotice === "missing" ? "网卡助手未安装，连接时不会隔离" : isolationNotice === "unauthorized" ? "这张网卡未授权，连接时不会隔离" : "连接时关闭网卡上的 Windows 协议，断开或退出时恢复"}</Typography></Box><Stack direction="row" alignItems="center" gap={1} sx={{ flexShrink: 0 }}>{isolationNotice && <Tooltip title={isolationActionHint}><span><Button variant="outlined" disabled={isolationActionDisabled} onClick={onAuthorizeIsolation}>{isolationNotice === "missing" ? isolationBusy ? "安装中…" : "安装" : isolationBusy ? "授权中…" : "授权"}</Button></span></Tooltip>}<Switch checked={networkIsolation} onChange={(event) => onNetworkIsolationChange(event.target.checked)} /></Stack></Box>
        </Box> : <Stack spacing={2} sx={{ flex: 1, pt: 0.5 }}>
          <Box sx={{ display: "flex", alignItems: "center", gap: 2, p: 2, border: 1, borderColor: "divider", borderRadius: 1.5, bgcolor: "var(--bc-well)" }}>
            <Box component="img" src={brandIconUrl} alt="BenchCAT" sx={{ width: 56, height: 56, borderRadius: 1.5, display: "block", flexShrink: 0 }} />
            <Box sx={{ minWidth: 0, flex: 1 }}><Typography variant="h6">BenchCAT</Typography><Typography variant="body2" color="text.secondary">面向 Windows 的 EtherCAT 从站调试与诊断工作台</Typography></Box>
          </Box>
          <Typography variant="body2" color="text.secondary">用于 EtherCAT 总线诊断、状态控制、寄存器读写、过程数据、CoE 与 EEPROM 烧录</Typography>
          <Box sx={{ display: "grid", gridTemplateColumns: "2.2fr 1fr 1fr", gap: 1.2 }}>
            <div className="about-cell">
              <div><Typography variant="caption" color="text.secondary">版本</Typography><div className="about-value"><strong>{packageInfo.version}</strong>
                {updateText && <span className="status-text" data-tone={updateTone} role="status"><i className="led" data-tone={updateTone} /><span>{updateText}</span></span>}</div></div>
              {availableVersion ? <Button size="small" variant={updateTone === "new" ? "contained" : "outlined"} onClick={onShowUpdate}>{updating ? "查看进度" : "查看更新"}</Button>
                : <Button size="small" variant="outlined" disabled={updateState === "checking"} onClick={() => void checkUpdate()}>{updateState === "checking" ? "检查中…" : "检查更新"}</Button>}
            </div>
            {[["通信服务", "Rust"], ["许可证", "PolyForm NC 1.0"]].map(([label, value]) => <div key={label} className="about-cell"><div><Typography variant="caption" color="text.secondary">{label}</Typography><div className="about-value"><strong>{value}</strong></div></div></div>)}
          </Box>
          <Divider />
          <Stack direction="row" gap={1} flexWrap="wrap">
            <Button variant="outlined" startIcon={<GitHubIcon />} endIcon={<OpenInNewRounded fontSize="small" />} onClick={() => visit(PROJECT_URL)}>GitHub 项目</Button>
            <Button variant="outlined" startIcon={<BugReportRounded />} endIcon={<OpenInNewRounded fontSize="small" />} onClick={() => visit(ISSUES_URL)}>问题反馈</Button>
          </Stack>
          <Typography variant="caption" color="text.secondary" sx={{ pt: 2, mt: "auto !important" }}>Copyright © BenchCAT contributors</Typography>
        </Stack>}
      </DialogContent>
    </Dialog>;
}

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  Alert,
  AppBar,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Drawer,
  FormControl,
  IconButton,
  InputAdornment,
  LinearProgress,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Popover,
  Select,
  Stack,
  TextField,
  Toolbar,
  Tooltip,
  Typography,
} from "@mui/material";
import {
  AccountTreeRounded,
  AutoStoriesRounded,
  LanRounded,
  CloseRounded,
  DashboardRounded,
  ErrorRounded,
  DataObjectRounded,
  GitHub as GitHubIcon,
  MemoryRounded,
  RefreshRounded,
  SettingsRounded,
  StopRounded,
  SyncAltRounded,
  TuneRounded,
} from "@mui/icons-material";
import packageInfo from "../package.json";
import { eepromDiagnostics } from "./eepromDiagnostics";
import { OverviewSync, SyncMappingCard } from "./OverviewSync";
import { OverviewEeprom } from "./OverviewEeprom";
import { EepromPage, type EepromOperationResult, type EepromReadResult } from "./EepromPage";
import { RegistersPage } from "./RegistersPage";
import { SettingsDialog } from "./SettingsDialog";
import { FeatureGuideDialog } from "./FeatureGuideDialog";
import { EmptyState, EsiIcon, ScanEmptyState, slaveDisplayName, slaveIdentityKey } from "./pageShared";
import { CoePage, type CoeCache } from "./CoePage";
import { jumpView, type ViewMemory } from "./dataView";
import { ProcessDataPage, type PdoMappingState } from "./ProcessDataPage";
import { BusPage, SlavePortsCard, type BusView } from "./BusPage";
import { BUS_COUNTER_MAX, busPortConnections, calculateBranchLevels } from "./useBusCounters";
import { CardHeading } from "./OverviewDisclosure";
import { EscHardwareCard } from "./EscHardwareCard";
import { defaultRegisterProfile, registerProfiles } from "./escHardware";
import { alStatusInfo, type AlStatusLanguage } from "./alStatus";
import {
  BridgeRequestError,
  bridgeRequest,
  onBridgeEvent,
  onBridgeExited,
  onEepromOpenRequest,
  initialEepromPath,
  openExternal,
  previewMode,
  networkIsolationStatus,
  authorizeNetworkIsolation,
  subscribeBusSnapshot,
  type AdapterInfo,
} from "./api";
import { busStateSummary } from "./busState";
import { operationStore } from "./operationStore";
import { cycleStore, type DcStatus, type ProcessDataSnapshot } from "./cycleStore";
import { currentAlCode, isSlaveStateHealthy, isSlaveStateUnknown, slaveListStateLabel, slaveStateLabel } from "./slaveState";
import { messageHistory } from "./messageHistory";
import { MessageHistoryPanel } from "./MessageHistoryPanel";
import { cycleFaultHistory } from "./bridgeHistory";
import { createBridgeStartup } from "./bridgeStartup";
import { loadEepromAutoReset, saveEepromAutoReset, type FixedEsiEntry } from "./eepromConfig";
import { QuickEepromFlashDialog, type EepromDetailSelection, type EepromProgressState, type EepromLaunchSource } from "./QuickEepromFlashDialog";
import type {
  BridgeEvent,
  BridgeExitInfo,
  OperationProgress,
  SlaveInfo,
  AutoScanAttempt,
  AutoScanResult,
  BusTopology,
  BusCounterSlave,
  FrameStats,
  WorkbenchStatus,
} from "./types";
import { hex, slaveInCycle, stateLabel } from "./types";
import { checkForUpdate, type AvailableUpdate } from "./updater";

const appIconUrl = new URL("../src-tauri/icons/icon.png", import.meta.url).href;

type PageKey = "bus" | "overview" | "registers" | "eeprom" | "process" | "coe";
type Run = <T>(operation: () => Promise<T>, success?: string | ((result: T) => string | undefined), statePositions?: number[]) => Promise<T | undefined>;
interface ToastMessage { text: string; severity: "success" | "error" | "info" | "warning"; record?: boolean; id?: number; historyId?: number }
const PREFERRED_ADAPTER_KEY = "benchcat.preferred-adapter";
const AL_LANGUAGE_KEY = "benchcat.al-language";
const OP_CYCLE_PERIOD_KEY = "benchcat.op-cycle-period-ms";
const OP_CYCLE_PERIOD_OPTIONS = [2, 4, 10, 20, 50] as const;
function loadOpCyclePeriod(): number {
  const stored = Number(window.localStorage.getItem(OP_CYCLE_PERIOD_KEY));
  return (OP_CYCLE_PERIOD_OPTIONS as readonly number[]).includes(stored) ? stored : 20;
}
const AUTO_UPDATE_KEY = "benchcat.auto-check-updates";
const NETWORK_ISOLATION_KEY = "benchcat.network-isolation";
const IGNORED_UPDATE_KEY = "benchcat.ignored-update-version";
const PROJECT_URL = "https://github.com/LINLin190/BenchCAT";
const DOWNLOAD_URL = `${PROJECT_URL}/releases/latest`;

function orderAdapters(items: AdapterInfo[]): AdapterInfo[] {
  return [...items].sort((left, right) => Number(right.physical_ethernet) - Number(left.physical_ethernet)
    || left.description.localeCompare(right.description));
}

interface SlaveContextMenu {
  mouseX: number;
  mouseY: number;
  position: number;
}

const pageTitles: Record<PageKey, string> = { bus: "总线", overview: "概览", registers: "寄存器", eeprom: "EEPROM", process: "过程数据", coe: "CoE" };
const pages: { key: PageKey; label: string; icon: ReactNode }[] = [
  { key: "bus", label: "总线", icon: <AccountTreeRounded /> },
  { key: "overview", label: "概览", icon: <DashboardRounded /> },
  { key: "registers", label: "寄存器", icon: <TuneRounded /> },
  { key: "eeprom", label: "EEPROM", icon: <MemoryRounded /> },
  { key: "process", label: "过程数据", icon: <SyncAltRounded /> },
  { key: "coe", label: "CoE", icon: <DataObjectRounded /> },
];

const cardSx = { minWidth: 0 };
const controllableStates = [1, 2, 4, 8];

function isEepromOperation(operation?: string): boolean {
  return Boolean(operation?.startsWith("eeprom"));
}

function escModelLabel(chipModel: string | undefined, profile: string): string {
  return chipModel === "E252" && profile === "LAN9252" ? "E252" : profile;
}

// Only OP and error states carry colour; intermediate states stay neutral.
function StateChip({ state, error = false }: { state: number; error?: boolean }) {
  return <span className="state-tag" data-tone={error ? "err" : state === 8 ? "ok" : undefined}><span className="led" />{`${stateLabel(state)}${error ? " + ERROR" : ""}`}</span>;
}

function UnknownStateChip() {
  return <span className="state-tag" data-tone="warn"><span className="led" />未知状态</span>;
}

type UpdateState = "idle" | "checking" | "available" | "preparing" | "downloading" | "installing" | "latest" | "error";
type UpdateStage = "checking" | "preparing" | "downloading" | "installing";
interface UpdateFailure { stage: UpdateStage; message: string }
const UPDATE_STAGE_LABELS: Record<UpdateStage, string> = {
  checking: "检查更新",
  preparing: "准备更新",
  downloading: "下载更新",
  installing: "准备安装",
};
const UPDATE_ERROR_LABELS: Record<UpdateStage, string> = {
  checking: "检查更新失败",
  preparing: "准备更新失败",
  downloading: "下载更新失败",
  installing: "安装启动失败",
};
// Share retry and manual-download guidance while preserving other error details.
function updateFailureMessage(error: UpdateFailure): string {
  const requestStage = error.stage === "checking" || error.stage === "downloading";
  if (requestStage && /error sending request/i.test(error.message)) {
    return `${UPDATE_ERROR_LABELS[error.stage]}，请检查网络后重试，或前往 GitHub 下载`;
  }
  return `${UPDATE_ERROR_LABELS[error.stage]}${requestStage ? "，请重试或前往 GitHub 下载" : ""}`;
}

function isUpdateInProgress(state: UpdateState): state is "preparing" | "downloading" | "installing" {
  return state === "preparing" || state === "downloading" || state === "installing";
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function UpdateDialog({
  open,
  state,
  update,
  progress,
  blockedReason,
  error,
  onClose,
  onIgnore,
  onInstall,
  onRetry,
  onDownloadPage,
}: {
  open: boolean;
  state: UpdateState;
  update?: AvailableUpdate;
  progress: { downloaded: number; total: number };
  blockedReason: string;
  error?: UpdateFailure;
  onClose: () => void;
  onIgnore: () => void;
  onInstall: () => void;
  onRetry: () => void;
  onDownloadPage: () => void;
}) {
  const downloading = state === "downloading";
  const updating = isUpdateInProgress(state);
  const percentage = progress.total > 0
    ? Math.min(100, Math.round(progress.downloaded / progress.total * 100))
    : undefined;
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm" aria-labelledby="update-dialog-title">
      <DialogTitle id="update-dialog-title" sx={{ pr: 7 }}>
        {updating ? "正在更新软件" : state === "error" ? "在线更新未完成" : state === "checking" ? "正在检查更新" : "发现新版本"}
        <IconButton aria-label={updating ? "后台运行" : "关闭更新弹窗"} onClick={onClose} sx={{ position: "absolute", right: 12, top: 12 }}><CloseRounded /></IconButton>
      </DialogTitle>
      <DialogContent dividers>
        <Stack spacing={1.5}>
          {update && <Typography fontWeight={700}>当前 v{packageInfo.version} → 新版本 v{update.version}</Typography>}
          {!updating && update?.date && Number.isFinite(Date.parse(update.date)) && <Typography variant="body2" color="text.secondary">发布时间：{new Date(update.date).toLocaleString("zh-CN")}</Typography>}
          {!updating && update && <Box sx={{ maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", p: 1.5, bgcolor: "action.hover", borderRadius: 1 }}>{update.notes?.trim() || "此版本无更新说明"}</Box>}
          {(updating || state === "checking") && <>
            <Typography role="status" variant="body2">{UPDATE_STAGE_LABELS[state]}{state === "installing" ? "，即将启动安装程序…" : "…"}</Typography>
            <LinearProgress aria-label={UPDATE_STAGE_LABELS[state]} variant={downloading && percentage !== undefined ? "determinate" : "indeterminate"} value={downloading ? percentage : undefined} />
          </>}
          {downloading && <>
            <Stack direction="row" justifyContent="space-between" gap={2}>
              <Typography variant="body2" color="text.secondary">已下载 {formatBytes(progress.downloaded)}{progress.total > 0 ? ` / ${formatBytes(progress.total)}` : ""}</Typography>
              {percentage !== undefined && <Typography variant="body2" color="text.secondary">{percentage}%</Typography>}
            </Stack>
          </>}
          {blockedReason && !updating && <Alert severity="info">{blockedReason}</Alert>}
          {state === "error" && error && <Alert severity="warning" sx={{ overflowWrap: "anywhere" }}>{updateFailureMessage(error)}</Alert>}
        </Stack>
      </DialogContent>
      <Box sx={{ px: 3, pt: 1.5 }}>
        <Typography variant="caption" color="text.secondary">{updating
          ? "关闭窗口后会在后台继续更新，安装时自动重启。"
          : "更新会停止通信并断开网卡，安装时自动重启。忽略后不再提醒此版本。"}</Typography>
      </Box>
      <DialogActions sx={{ px: 3, pb: 2, pt: 1.5, gap: 0.5 }}>
        {state === "available" && <Button onClick={onIgnore} sx={{ mr: "auto" }}>忽略本次更新</Button>}
        {state === "error" && <Button startIcon={<GitHubIcon />} onClick={onDownloadPage} sx={{ mr: "auto" }}>前往 GitHub 下载</Button>}
        <Button onClick={onClose}>{updating ? "后台运行" : state === "available" ? "取消" : "关闭"}</Button>
        {state === "available" && <Button variant="contained" disabled={Boolean(blockedReason) || !update} onClick={onInstall}>立即更新</Button>}
        {state === "error" && <Button variant="contained" disabled={error?.stage !== "checking" && Boolean(blockedReason)} onClick={onRetry}>{error?.stage === "checking" ? "重新检查" : "重试更新"}</Button>}
      </DialogActions>
    </Dialog>
  );
}

function StateSelector({ state, disabled, onRequest, label, className = "" }: {
  state?: number;
  disabled: boolean;
  onRequest: (state: number) => Promise<unknown>;
  label: string;
  className?: string;
}) {
  const [pendingState, setPendingState] = useState<number>();
  const requesting = useRef(false);
  const group = useRef<HTMLDivElement>(null);
  const [requestRunning, setRequestRunning] = useState(false);
  const displayedState = pendingState ?? state;
  const selectedIndex = controllableStates.indexOf(displayedState ?? 0);
  useEffect(() => {
    if (pendingState === undefined) return;
    const timer = window.setTimeout(() => setPendingState(undefined), 1600);
    return () => window.clearTimeout(timer);
  }, [pendingState]);
  useEffect(() => {
    if (pendingState !== undefined && state === pendingState) setPendingState(undefined);
  }, [state, pendingState]);
  const request = async (target: number) => {
    if (disabled || requesting.current) return;
    requesting.current = true;
    setRequestRunning(true);
    setPendingState(target);
    try {
      await onRequest(target);
    } finally {
      requesting.current = false;
      if (group.current) setRequestRunning(false);
    }
  };
  return <Box ref={group} role="group" aria-label={label} aria-busy={requestRunning} className={`state-selector ${className}`}>
    <Box aria-hidden="true" className="state-selector-thumb" sx={{ opacity: selectedIndex < 0 ? 0 : 1, transform: `translateX(${Math.max(0, selectedIndex) * 100}%)` }} />
    {controllableStates.map((target) => <Button key={target} size="small" disableRipple aria-pressed={displayedState === target} disabled={disabled || requestRunning || pendingState !== undefined} className={pendingState === target ? "state-selector-pending" : undefined} onClick={() => void request(target)}>{stateLabel(target)}</Button>)}
  </Box>;
}

interface SyncSettings { mode: "sm" | "dc"; shift_us: number; assign_activate: number }
const defaultSyncSettings: SyncSettings = { mode: "sm", shift_us: 0, assign_activate: 0x0300 };
const syncSettingsKey = (slave: SlaveInfo) => `benchcat.sync.${slaveIdentityKey(slave)}@${slave.position}`;
function loadSyncSettings(slave: SlaveInfo): SyncSettings {
  try {
    return { ...defaultSyncSettings, ...JSON.parse(localStorage.getItem(syncSettingsKey(slave)) ?? "{}") };
  } catch {
    return defaultSyncSettings;
  }
}

// SAFE-OP and OP requests carry each target slave's saved sync settings; the bus applies them at PRE-OP -> SAFE-OP.
function stateRequestParams(slaves: SlaveInfo[], state: number, periodMs: number) {
  if (state !== 4 && state !== 8) return {};
  return { cycle_period_ms: periodMs, sync: Object.fromEntries(slaves.map(slave => [slave.position, loadSyncSettings(slave)])) };
}

const dcStateLabel = (dc?: DcStatus) => {
  if (dc?.state === "synced") return dc.diff_ns == null ? "已同步" : `已同步 · ${dc.diff_ns} ns`;
  if (dc?.state === "syncing") return "同步中";
  if (dc?.state === "lost") return "同步中断";
  return "未生效";
};
const dcStateTone = (dc?: DcStatus) => dc?.state === "synced" ? "ok" : dc?.state === "lost" ? "err" : undefined;

function DcStatusChip({ position }: { position: number }) {
  const dc = useSyncExternalStore(cycleStore.subscribe, () => cycleStore.dcStatus(position));
  return <span className="status-text ov-sync-state" data-tone={dcStateTone(dc)}><span className="led" data-tone={dcStateTone(dc)} />{dcStateLabel(dc)}</span>;
}

function SyncSettingsRow({ slave, periodMs, disabled }: { slave: SlaveInfo; periodMs: number; disabled: boolean }) {
  const [settings, setSettings] = useState(() => loadSyncSettings(slave));
  const [activateText, setActivateText] = useState(() => hex(settings.assign_activate, 4));
  // Sync settings take effect at PRE-OP -> SAFE-OP, so they are locked once the slave is past PRE-OP.
  const locked = disabled || (slave.state & 0x0f) >= 4;
  const update = (next: Partial<SyncSettings>) => setSettings((current) => {
    const value = { ...current, ...next };
    localStorage.setItem(syncSettingsKey(slave), JSON.stringify(value));
    return value;
  });
  const activateValid = /^(0x)?[0-9a-f]{1,4}$/i.test(activateText.trim());
  const modes = [["sm", "SM 同步"], ["dc", "DC 同步"]] as const;
  const selectedIndex = modes.findIndex(([mode]) => mode === settings.mode);
  return <Box className="ov-sync">
    <Typography className="section-label">同步方式</Typography>
    <Tooltip title={locked && !disabled ? "请先将该从站切换到 PREOP，再修改同步设置" : ""}>
      <Box role="group" aria-label="同步方式" className="state-selector state-selector-two">
        <Box aria-hidden="true" className="state-selector-thumb" sx={{ transform: `translateX(${selectedIndex * 100}%)` }} />
        {modes.map(([mode, label]) => <Button key={mode} size="small" disableRipple aria-pressed={settings.mode === mode} disabled={locked} onClick={() => update({ mode })}>{label}</Button>)}
      </Box>
    </Tooltip>
    {settings.mode === "dc" && <>
      <Box className="ov-sync-field"><Typography className="section-label">SYNC0 周期</Typography><Typography className="mono ov-strong">{periodMs} ms</Typography></Box>
      <Box className="ov-sync-field"><Typography className="section-label">移相</Typography>
        <TextField size="small" type="number" value={settings.shift_us} disabled={locked} onChange={(event) => update({ shift_us: Math.trunc(Number(event.target.value) || 0) })} slotProps={{ htmlInput: { "aria-label": "SYNC0 移相", className: "mono", step: 10 }, input: { endAdornment: <InputAdornment position="end">µs</InputAdornment> } }} sx={{ width: 112 }} />
      </Box>
      <Box className="ov-sync-field"><Typography className="section-label">AssignActivate</Typography>
        <TextField size="small" value={activateText} error={!activateValid} disabled={locked} onChange={(event) => {
          setActivateText(event.target.value);
          if (/^(0x)?[0-9a-f]{1,4}$/i.test(event.target.value.trim())) update({ assign_activate: parseInt(event.target.value.trim().replace(/^0x/i, ""), 16) });
        }} slotProps={{ htmlInput: { "aria-label": "AssignActivate", className: "mono" } }} sx={{ width: 96 }} />
      </Box>
      <DcStatusChip position={slave.position} />
    </>}
  </Box>;
}

const OverviewPage = memo(function OverviewPage({ slave, status, busy, stateRequestBusy, run, requestState, mappingRevision, openEeprom, registerProfile, onRegisterProfileChange, alLanguage, opCyclePeriodMs, portsCard }: { slave?: SlaveInfo; status: WorkbenchStatus; busy: boolean; stateRequestBusy: boolean; run: Run; requestState: (state: number) => Promise<unknown>; mappingRevision: number; openEeprom: () => void; registerProfile: string; onRegisterProfileChange: (profile: string) => void; alLanguage: AlStatusLanguage; opCyclePeriodMs: number; portsCard?: ReactNode }) {
  const cards = useRef<HTMLDivElement>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const warning = slave && eepromDiagnostics(slave, registerProfile).warning;
  const [switchingProfile, setSwitchingProfile] = useState<string>();
  const changeEscModel = async (profile: string) => {
    if (!slave || profile === registerProfile || switchingProfile) return;
    setSwitchingProfile(profile);
    try {
      const result = await run(
        () => bridgeRequest<{ succeeded: boolean; slaves: SlaveInfo[] }>("reconfig", { position: slave.position }, { profileChange: { from: registerProfile, to: profile } }),
      );
      if (result) onRegisterProfileChange(profile);
    } finally {
      if (cards.current) setSwitchingProfile(undefined);
    }
  };
  const alCode = slave ? currentAlCode(slave) : undefined;
  const stationInCycle = slaveInCycle(status, slave?.position);
  const resetBlocked = busy || stateRequestBusy || status.cycle_running || !status.connected;
  const clearErrorBlocked = !status.cycle_positions && status.cycle_running;
  const alInfo = alStatusInfo(alCode ?? 0, alLanguage);
  const alAdvice = alStatusInfo(alCode ?? 0);
  return (
    <>
      {!slave ? <EmptyState text="在左侧选择从站" /> : (
        <Stack ref={cards} spacing={1.5} className="overview-cards">
          {slave.scan_errors?.some(error => !error.includes("0x0130") && !error.includes("0x0134") && !error.includes("AL 状态值")) && <Alert severity="warning">部分从站信息读取失败，可重新扫描</Alert>}
          <Box className="overview-grid">
            <Card sx={cardSx} className="ov-runtime"><CardContent className="ov-card-body">
              <CardHeading title={`从站 ${slave.position} 状态`} />
              <Box className="ov-runtime-facts">
                <Typography className="section-label">当前状态</Typography>
                {isSlaveStateUnknown(slave) ? <UnknownStateChip /> : <StateChip state={slave.state} error={Boolean((slave.raw_state ?? slave.state) & 0x10)} />}
                <Typography className="section-label">AL 状态码</Typography>
                <Typography className="ov-strong">{alCode === undefined ? "—" : <><span className="mono">{hex(alCode)}</span> · {alInfo.name}</>}</Typography>
                <Typography className="ov-pdo-label"><span>过程数据</span>输入<b className="mono">{slave.input_size == null ? "—" : `${slave.input_size} B`}</b><i>·</i>输出<b className="mono">{slave.output_size == null ? "—" : `${slave.output_size} B`}</b></Typography>
              </Box>
              {warning && <div className="ov-fault"><ErrorRounded fontSize="small" />
                <div><b>EEPROM 未加载，从站程序不能访问过程数据</b><div>{warning}</div></div>
              </div>}
              {!!alCode && <div className="ov-fault"><ErrorRounded fontSize="small" />
                <div><b>{alAdvice.detail}</b><div>{alAdvice.action}</div></div>
              </div>}
              <Box className="ov-runtime-actions">
                <Typography className="section-label">状态请求</Typography>
                <StateSelector key={`${status.session_id}:${slaveIdentityKey(slave)}`} state={isSlaveStateUnknown(slave) ? undefined : slave.state} disabled={busy || stateRequestBusy} onRequest={requestState} label="从站状态请求" className="overview-state-buttons" />
                <Tooltip title={clearErrorBlocked ? "请先切换到 SAFEOP，再清除错误" : "清除当前从站的状态错误，保持当前状态"}>
                  <span><Button className="overview-clear-error" size="small" variant="outlined" disabled={busy || clearErrorBlocked} onClick={() => run(() => bridgeRequest<SlaveInfo[]>("clear_error", { position: slave.position }, { successText: "已清除状态错误" }), result => result.some(item => item.position === slave.position && isSlaveStateHealthy(item)) ? "已清除状态错误" : undefined)}>清除错误</Button></span>
                </Tooltip>
              </Box>
              <SyncSettingsRow key={`${status.session_id}:${slaveIdentityKey(slave)}:${slave.position}`} slave={slave} periodMs={opCyclePeriodMs} disabled={busy || stateRequestBusy} />
            </CardContent></Card>

            {portsCard}
            <Box className="overview-diagnostics">
            <EscHardwareCard
              key={`${slave.position}-${registerProfile}`}
              slave={slave}
              profile={registerProfile}
              identity={<>
                <Typography className="ov-section-title">从站标识</Typography>
              <Box>
                {([
                  ["站地址", slave.configured_address == null ? "—" : hex(slave.configured_address)],
                  ["Vendor ID", slave.identity_valid === false ? "—" : hex(slave.identity.vendor_id, 8)],
                  ["Product Code", slave.identity_valid === false ? "—" : hex(slave.identity.product_code, 8)],
                  ["Revision", slave.identity_valid === false ? "—" : hex(slave.identity.revision, 8)],
                  ["类型", slave.product_type || "—"],
                ] as const).map(([label, value]) => <Box className="kv-identity" key={label}><Typography className="section-label">{label}</Typography><Typography variant="body2" className="mono ov-strong">{value}</Typography></Box>)}
              </Box>
                <Divider sx={{ my: 1.5 }} />
              </>}
              modelControl={<Tooltip title={stationInCycle ? (status.cycle_positions ? "请先将该从站切换到 SAFEOP，再切换 ESC 型号" : "请先切换到 SAFEOP，再切换 ESC 型号（停止周期通信会影响整条总线）") : ""}><FormControl size="small" sx={{ width: 140, maxWidth: "100%" }}>
                <Select inputProps={{ "aria-label": "ESC 型号" }} value={registerProfile} onChange={(event) => void changeEscModel(String(event.target.value))} disabled={busy || stationInCycle || Boolean(switchingProfile)}>
                  {registerProfiles.map((profile) => <MenuItem key={profile} value={profile}>{escModelLabel(slave.chip_model, profile)}</MenuItem>)}
                </Select>
              </FormControl></Tooltip>}
              modelNote={switchingProfile && <Typography variant="caption" color="text.secondary" className="ov-state-flow">
                {`正在切换为 ${switchingProfile} 并重新配置…`}
              </Typography>}
            />
            <OverviewEeprom key={`eeprom-${slave.position}`} slave={slave} profile={registerProfile}
              disabled={resetBlocked} onFlash={openEeprom} onReset={() => setConfirmReset(true)} />
            </Box>
            {isSlaveStateUnknown(slave) || !status.connected ? <SyncMappingCard error="从站状态未确认" />
              : <OverviewSync position={slave.position} revision={`${mappingRevision}:${slave.state}:${slave.eeprom_written}`} />}
            <Dialog open={confirmReset} onClose={() => setConfirmReset(false)}>
              <DialogTitle>复位 ESC</DialogTitle>
              <DialogContent><Alert severity="warning">复位会中断该从站及其后从站的通信，完成后自动重新扫描。从站程序的 ESC 设置会被清除，之后进不了 OP 时请重启从站</Alert></DialogContent>
              <DialogActions>
                <Button onClick={() => setConfirmReset(false)}>取消</Button>
                <Button color="error" variant="contained" disabled={resetBlocked} onClick={() => {
                  setConfirmReset(false);
                  void run(() => bridgeRequest("register_reset", { position: slave.position, profile: registerProfile }));
                }}>复位</Button>
              </DialogActions>
            </Dialog>
          </Box>
        </Stack>
      )}
    </>
  );
});

/** Bus-wide cycle health on every page; TwinCAT keeps the same counters on the master's Online tab. */
function CycleStatusBar({ running, slaves, busy, onStop, onOpenBus, children }: { running: boolean; slaves: SlaveInfo[]; busy: boolean; onStop: () => void; onOpenBus: () => void; children: ReactNode }) {
  const snapshot = useSyncExternalStore(cycleStore.subscribe, cycleStore.snapshot);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const runId = snapshot?.cycle_run_id;
  useEffect(() => setAnchor(null), [running, runId]);
  const wkcMismatch = snapshot && snapshot.actual_wkc !== snapshot.expected_wkc;
  return <Box className="status-bar">
    <div className="status-bar-metrics">
      <span className="status-bar-state">
        <span className="led" data-tone={!running ? undefined : wkcMismatch ? "warn" : "ok"} />
        <span>{running ? `周期通信${snapshot?.period_us ? ` · ${snapshot.period_us / 1000} ms` : "运行中"}` : "周期通信未运行"}</span>
        {running && <Tooltip title="停止周期通信，全部从站退到 SAFEOP">
          <span><Button className="status-bar-stop" size="small" variant="text" disabled={busy} onClick={onStop}><StopRounded />停止</Button></span>
        </Tooltip>}
      </span>
      {running && snapshot && <>
        <Button className="status-bar-wkc" aria-haspopup="dialog" onClick={event => setAnchor(event.currentTarget)}>WKC<b>{snapshot.actual_wkc} / {snapshot.expected_wkc}</b></Button>
        <Button className="status-bar-wkc" onClick={onOpenBus}>丢帧<b data-error={snapshot.lost_frames > 0}>{snapshot.lost_frames}</b></Button>
        <Button className="status-bar-wkc" aria-haspopup="dialog" onClick={event => setAnchor(event.currentTarget)}>WKC 错误<b data-error={snapshot.wkc_error_count > 0}>{snapshot.wkc_error_count}</b></Button>
        <Tooltip title="最近 5 秒内发送间隔与周期的最大偏差"><Button className="status-bar-wkc" onClick={onOpenBus}>抖动<b>{snapshot.max_jitter_us != null ? `${snapshot.max_jitter_us} µs` : "—"}</b></Button></Tooltip>
        {(snapshot.missed_ticks ?? 0) > 0 && <span>漏发<b data-error="true">{snapshot.missed_ticks}</b></span>}
      </>}
    </div>
    {children}
    <Popover open={Boolean(running && snapshot && anchor)} anchorEl={anchor} onClose={() => setAnchor(null)}
      anchorOrigin={{ vertical: "top", horizontal: "left" }} transformOrigin={{ vertical: "bottom", horizontal: "left" }}
      slotProps={{ paper: { className: "wkc-popover", role: "dialog", "aria-label": "各从站 WKC" } }}>
      <div className="wkc-popover-title">各从站 WKC</div>
      <table className="data-table">
        <colgroup><col /><col style={{ width: 96 }} /><col style={{ width: 80 }} /></colgroup>
        <thead><tr><th>从站</th><th>本周期</th><th className="data-number">累计错误</th></tr></thead>
        <tbody>{slaves.map(slave => {
          const wkc = snapshot?.slave_wkc?.[slave.position - 1];
          const name = `${slave.position} · ${slaveDisplayName(slave)}`;
          return <tr className="data-row" key={slave.position} data-error={Boolean(wkc && (wkc.actual !== wkc.expected || wkc.errors > 0))}>
            <td title={name}>{name}</td>
            <td className={wkc ? "mono" : "bus-muted"}>{wkc ? `${wkc.actual} / ${wkc.expected}` : "未在周期内"}</td>
            <td className="mono data-number">{wkc?.errors ?? "—"}</td>
          </tr>;
        })}</tbody>
      </table>
    </Popover>
  </Box>;
}

export default function App() {
  const reloadAdaptersRef = useRef<() => void>(() => undefined);
  const requestedPage = new URLSearchParams(window.location.search).get("page") as PageKey | null;
  const [page, setPage] = useState<PageKey>(pages.some((item) => item.key === requestedPage) ? requestedPage! : "bus");
  const [status, setStatus] = useState<WorkbenchStatus>({ host_generation: 0, phase: "disconnected", connected: false, cycle_running: false, slaves: [], session_id: 0, revision: 0 });
  const startupEepromPath = initialEepromPath();
  const [adapters, setAdapters] = useState<AdapterInfo[]>([]);
  const [scanAttempts, setScanAttempts] = useState<AutoScanAttempt[]>([]);
  const [adapter, setAdapter] = useState("");
  const [adaptersLoading, setAdaptersLoading] = useState(true);
  const [adapterLoadError, setAdapterLoadError] = useState<string>();
  const [selectedPosition, setSelectedPosition] = useState<number | undefined>(() => startupEepromPath ? 1 : undefined);
  const processDataRef = useRef<{ latest?: ProcessDataSnapshot; timer?: number; publishedAt: number }>({ publishedAt: -Infinity });
  const [confirmedBusSession, setConfirmedBusSession] = useState<string>();
  const busView = useRef<BusView>({ expanded: new Set(), scrollTop: 0 });
  const [topologyRead, setTopologyRead] = useState<{ session: string; topology?: BusTopology; error?: string }>();
  const [disconnecting, setDisconnecting] = useState(false);
  // DC status arrives with every process-data event, including while DC slaves wait in SAFE-OP without a PDO cycle.
  const [bridgeAvailable, setBridgeAvailable] = useState(false);
  const [bridgeStarting, setBridgeStarting] = useState(true);
  const [bridgeExit, setBridgeExit] = useState<BridgeExitInfo>();
  const [messages, setMessages] = useState<Array<ToastMessage & { id: number }>>([]);
  const toastSequence = useRef(0);
  const backgroundErrorRecorded = useRef(false);
  const cycleFaultRecorded = useRef(false);
  const setMessage = useCallback((value: ToastMessage) => {
    let historyId = value.historyId;
    if (value.record !== false && (value.severity === "error" || value.severity === "warning")) {
      const [text, ...remaining] = value.text.split("。");
      const reason = remaining.filter(Boolean).join("。");
      historyId = messageHistory.append({ operation: "通知", result: value.severity, text, reason: reason || undefined, details: reason ? [value.text] : undefined })?.id;
    } else if (!historyId && (value.severity === "error" || value.severity === "warning")) {
      const latest = messageHistory.snapshot().entries[0];
      if (latest && Date.now() - latest.time < 1000 && [latest.text, latest.reason, ...(latest.details ?? [])].includes(value.text)) historyId = latest.id;
    }
    const id = ++toastSequence.current;
    setMessages(queue => [...queue, { ...value, historyId, id }]);
  }, []);
  const consumeMessages = useCallback((throughId: number) => setMessages(queue => queue.filter(message => message.id > throughId)), []);
  const [settings, setSettings] = useState(false);
  // ESI files in the library folder, used only to show device icons.
  const [esiLibrary, setEsiLibrary] = useState<FixedEsiEntry[]>([]);
  const preopPositions = useRef(new Set<number>());
  const pdoReadAttempts = useRef(new Set<string>());
  const [pdoMappings, setPdoMappings] = useState<Record<string, { version: number; value?: PdoMappingState; writing?: boolean }>>({});
  const storePdoMapping = useCallback((key: string, version: number, value?: PdoMappingState) => {
    setPdoMappings(current => {
      const entry = current[key];
      if ((entry?.version ?? 0) !== version) return current;
      return { ...current, [key]: { ...entry, version, value } };
    });
  }, []);
  const mappingChange = useCallback((key: string, phase: "pending" | "changed" | "failed") => {
    if (phase === "changed") pdoReadAttempts.current.delete(key);
    setPdoMappings(current => {
      const entry = current[key] ?? { version: 0 };
      // A read started before this change must never restore obsolete offsets.
      if (phase === "changed") return { ...current, [key]: { version: entry.version + 1 } };
      return { ...current, [key]: { ...entry, writing: phase === "pending" } };
    });
  }, []);
  const coeReadAttempts = useRef(new Set<string>());
  const dataViews = useRef<ViewMemory>(new Map());
  const [coeCache, setCoeCache] = useState<Record<string, CoeCache>>({});
  const updateCoeCache = useCallback((key: string, change: (previous: CoeCache) => CoeCache) =>
    setCoeCache(current => ({ ...current, [key]: change(current[key] ?? {}) })), []);
  // Pages render their header actions into this slot through a portal.
  const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null);
  const [featureGuideOpen, setFeatureGuideOpen] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateState>("idle");
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate>();
  const [updateProgress, setUpdateProgress] = useState({ downloaded: 0, total: 0 });
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [updateError, setUpdateError] = useState<UpdateFailure>();
  const [pendingUpdateReminder, setPendingUpdateReminder] = useState(false);
  const [ignoredUpdateVersion, setIgnoredUpdateVersion] = useState(() => window.localStorage.getItem(IGNORED_UPDATE_KEY) ?? "");
  const updateTaskRef = useRef(false);
  const startupUpdateCheckedRef = useRef(false);
  const [alLanguage, setAlLanguage] = useState<AlStatusLanguage>(() => window.localStorage.getItem(AL_LANGUAGE_KEY) === "en" ? "en" : "zh");
  const [opCyclePeriodMs, setOpCyclePeriodMs] = useState(loadOpCyclePeriod);
  const [eepromAutoReset, setEepromAutoReset] = useState(() => loadEepromAutoReset());
  const [autoCheckUpdates, setAutoCheckUpdates] = useState(() => window.localStorage.getItem(AUTO_UPDATE_KEY) === "true");
  const [networkIsolation, setNetworkIsolation] = useState(() => window.localStorage.getItem(NETWORK_ISOLATION_KEY) !== "false");
  const networkIsolationRef = useRef(networkIsolation);
  networkIsolationRef.current = networkIsolation;
  const [isolationInfo, setIsolationInfo] = useState<{ installed: boolean; authorized: boolean; enabled: boolean }>();
  const [isolationDismissed, setIsolationDismissed] = useState(false);
  const [isolationBusy, setIsolationBusy] = useState(false);
  const [isolationRetry, setIsolationRetry] = useState<string>();
  const autoCheckUpdatesRef = useRef(autoCheckUpdates);
  autoCheckUpdatesRef.current = autoCheckUpdates;
  const [slaveContextMenu, setSlaveContextMenu] = useState<SlaveContextMenu>();
  const [quickFlashOpen, setQuickFlashOpen] = useState(() => Boolean(startupEepromPath));
  const [quickFlashSource, setQuickFlashSource] = useState<EepromLaunchSource | undefined>(() => startupEepromPath ? { path: startupEepromPath } : undefined);
  const [pendingFlashSource, setPendingFlashSource] = useState<EepromLaunchSource>();
  const [quickFlashBusy, setQuickFlashBusy] = useState(false);
  const consumeQuickFlashSource = useCallback(() => setQuickFlashSource(undefined), []);
  const [eepromDetailSelection, setEepromDetailSelection] = useState<EepromDetailSelection>();
  const [mappingRevision, setMappingRevision] = useState(0);
  const [eepromReadCache, setEepromReadCache] = useState<Record<string, EepromReadResult | undefined>>({});
  // Kept here because an ESC reset starts a new session and remounts the EEPROM page.
  const [eepromResult, setEepromResult] = useState<{ position?: number; result?: EepromOperationResult }>();
  const showEepromResult = useCallback((position?: number, result?: EepromOperationResult) => setEepromResult({ position, result }), []);
  const [progress, setProgress] = useState<EepromProgressState>();
  const [registerProfileOverrides, setRegisterProfileOverrides] = useState<Record<string, string>>({});
  const [offlineRegisterProfile, setOfflineRegisterProfile] = useState(() => {
    const saved = localStorage.getItem("benchcat-registers:offline-profile") ?? "ET1100";
    return registerProfiles.includes(saved) ? saved : "ET1100";
  });
  const appliedClockRef = useRef<{ hostGeneration: number; sessionId: number; cycleRunId: number | null } | undefined>(undefined);
  const clearPendingProcessData = useCallback(() => {
    const pending = processDataRef.current;
    window.clearTimeout(pending.timer);
    pending.timer = undefined;
    pending.latest = undefined;
    pending.publishedAt = -Infinity;
  }, []);
  const clearCycleSnapshot = useCallback((sessionChanged = false) => {
    clearPendingProcessData();
    cycleStore.clear(sessionChanged);
  }, [clearPendingProcessData]);
  useEffect(() => () => cycleStore.clear(true), []);
  const queueProcessData = useCallback((data: ProcessDataSnapshot) => {
    const cycleRunId = appliedClockRef.current?.cycleRunId;
    if (cycleRunId != null && data.cycle_run_id !== cycleRunId) return;
    const pending = processDataRef.current;
    pending.latest = data;
    if (pending.timer !== undefined) return;

    const publish = () => {
      pending.timer = undefined;
      const latest = pending.latest;
      pending.latest = undefined;
      if (!latest) return;
      pending.publishedAt = performance.now();
      cycleStore.publish(latest, appliedClockRef.current?.cycleRunId);
    };
    // Publish at most every 100 ms, including the last event after a burst.
    const delay = 100 - (performance.now() - pending.publishedAt);
    if (delay <= 0) publish();
    else pending.timer = window.setTimeout(publish, Math.ceil(delay));
  }, []);
  const slave = status.slaves.find((item) => item.position === selectedPosition);
  const selectedSlaveKey = slaveIdentityKey(slave);
  const eepromReadCacheKey = `${status.host_generation}:${status.session_id}:${slave?.position}`;
  const eeprom = eepromReadCache[eepromReadCacheKey];
  const registerProfile = slave ? registerProfileOverrides[selectedSlaveKey] ?? defaultRegisterProfile(slave.chip_model) : "ET1100";
  const { stateRequestBusy, hardwareBusy, scanning, connecting, configSaveBusy, disconnectHardwareBusy } = useSyncExternalStore(operationStore.subscribeActivity, operationStore.activitySnapshot);
  const eepromExclusive = isEepromOperation(progress?.operation) && progress!.percent < 100;
  const updating = isUpdateInProgress(updateState);
  const busy = hardwareBusy || updating || isolationBusy;
  // A disconnect cancels pending register frames before closing the same Worker.
  const disconnectBusy = disconnecting || updating || disconnectHardwareBusy || isolationBusy;
  // Settings show whether the connected (or selected) adapter can be isolated.
  const isolationTarget = status.adapter || adapter;
  const [settingsIsolation, setSettingsIsolation] = useState<{ installed: boolean; authorized: boolean; enabled: boolean }>();
  useEffect(() => {
    let active = true;
    // Keep the shown state while authorizing; re-read once it finishes.
    if (isolationBusy) return;
    setSettingsIsolation(undefined);
    if (!settings || !networkIsolation || !isolationTarget) return;
    void networkIsolationStatus(isolationTarget).then(info => { if (active) setSettingsIsolation(info); }).catch(() => undefined);
    return () => { active = false; };
  }, [settings, networkIsolation, isolationTarget, isolationBusy, status.isolated]);
  const settingsIsolationNotice = !settingsIsolation?.enabled ? undefined
    : !settingsIsolation.installed ? "missing" as const : !settingsIsolation.authorized ? "unauthorized" as const : undefined;
  const updateBlockedReason = eepromExclusive
    ? "EEPROM 操作进行中，完成后可更新"
    : hardwareBusy || stateRequestBusy || isolationBusy ? "从站操作进行中，完成后可更新" : "";
  const { state: busState, summary: mixedStates } = busStateSummary(status.slaves);
  const linkDisconnected = status.slaves.some((item) => item.state_error_kind === "link_disconnected");
  // Counts from before isolation are mostly Windows frames, so an isolated connect starts from zero.
  // Earlier non-zero values are kept in the message history.
  const isolationCountersCleared = useRef(false);
  useEffect(() => {
    if (!status.connected) { isolationCountersCleared.current = false; return; }
    // Slaves listed during a scan still belong to the session it is about to replace.
    if (scanning || !status.isolated || !status.slaves.length || isolationCountersCleared.current) return;
    isolationCountersCleared.current = true;
    const context = `网卡：${adapters.find(item => item.name === status.adapter)?.description || status.adapter}`;
    void (async () => {
      try {
        const { slaves } = await bridgeRequest<{ slaves: BusCounterSlave[] }>("bus_counters", {}, { history: false });
        const show = (value: number) => value === BUS_COUNTER_MAX ? `${value}+` : String(value);
        const details = slaves.flatMap(slave => {
          if ("error" in slave) return [];
          const portMax = (field: "invalid_frame" | "rx_error" | "forwarded" | "lost_link") => Math.max(...slave.ports.map(port => port[field]));
          const counts = [
            ["无效帧", portMax("invalid_frame")], ["接收错误", portMax("rx_error")], ["转发错误", portMax("forwarded")],
            ["链路丢失", portMax("lost_link")], ["处理单元错误", slave.processing_unit], ["PDI 错误", slave.pdi],
          ] as const;
          const text = counts.filter(([, value]) => value > 0).map(([label, value]) => `${label} ${show(value)}`).join(" · ");
          return text ? [`从站 ${slave.position}：${text}`] : [];
        });
        await bridgeRequest("clear_counters", {}, { history: false });
        if (details.length) messageHistory.append({ operation: "网卡隔离", result: "success", text: "已清零连接前的错误计数", details, context });
      } catch (error) {
        messageHistory.append({ operation: "网卡隔离", result: "error", text: "清零错误计数失败",
          reason: error instanceof Error ? error.message : String(error), context });
      }
    })();
  }, [scanning, status.connected, status.isolated, status.slaves.length, status.adapter, adapters]);
  useEffect(() => {
    if (status.cycle_running && cycleFaultRecorded.current) {
      messageHistory.append({ operation: "周期通信", result: "recovered", text: "周期通信已恢复" });
      cycleFaultRecorded.current = false;
    }
  }, [status.cycle_running]);
  const connectionObservation = useRef<{ service?: boolean; link?: boolean; adapter?: string; session?: number; isolated?: boolean }>({});
  const serviceFault = useRef<{ text: string; details: string[] }>({ text: "通信服务不可用，请重启软件", details: [] });
  useEffect(() => {
    const previous = connectionObservation.current;
    if (!bridgeStarting) {
      if (!bridgeAvailable && previous.service !== false) messageHistory.append({ operation: "通信服务", result: "error", text: serviceFault.current.text.split("。")[0], details: serviceFault.current.details });
      if (bridgeAvailable && previous.service === false) messageHistory.append({ operation: "通信服务", result: "recovered", text: "通信服务已恢复" });
      previous.service = bridgeAvailable;
    }
    if (status.connected) {
      if (previous.adapter !== (status.adapter ?? undefined) || previous.session !== status.session_id) previous.link = undefined;
      previous.adapter = status.adapter ?? undefined;
      previous.session = status.session_id;
      const context = status.adapter ? `网卡：${adapters.find(adapter => adapter.name === status.adapter)?.description || status.adapter}` : undefined;
      if (status.isolated && !previous.isolated) messageHistory.append({ operation: "网卡隔离", result: "success", text: "已隔离网卡", context });
      previous.isolated = status.isolated;
      if (linkDisconnected && previous.link !== false) messageHistory.append({ operation: "网卡链路", result: "error", text: "网卡链路已断开", context });
      // Missing state responses cannot establish that a disconnected link recovered.
      const linkResponding = status.slaves.some(slave => !slave.state_error && slave.state !== 0 || slave.state_error_kind === "invalid_state");
      if (linkDisconnected) previous.link = false;
      else if (linkResponding) {
        if (previous.link === false) messageHistory.append({ operation: "网卡链路", result: "recovered", text: "网卡链路已恢复", context });
        previous.link = true;
      }
    } else {
      previous.link = undefined;
      previous.isolated = false;
    }
  }, [bridgeStarting, bridgeAvailable, status.connected, status.adapter, status.isolated, status.session_id, status.slaves, linkDisconnected, adapters]);
  useEffect(() => {
    let active = true;
    setIsolationInfo(undefined);
    if (status.isolated) setIsolationRetry(undefined);
    if (!networkIsolation || !status.connected || !status.adapter || !bridgeAvailable || status.isolated || isolationDismissed || adaptersLoading) return;
    void networkIsolationStatus(status.adapter).then(info => { if (active) setIsolationInfo(info); }).catch(error => {
      if (active) messageHistory.append({ operation: "网卡隔离", result: "error", text: "无法读取网卡协议",
        context: `网卡：${adapters.find(item => item.name === status.adapter)?.description || status.adapter}`, details: [String(error)] });
    });
    return () => { active = false; };
  }, [networkIsolation, bridgeAvailable, status.connected, status.adapter, status.isolated, isolationDismissed, adaptersLoading, adapters]);
  const busStateBlockedReason = !bridgeAvailable
    ? "通信服务不可用，请重启软件"
    : !status.connected
      ? "请先连接 EtherCAT 网卡"
      : !status.slaves.length
        ? "请先扫描从站"
        : eepromExclusive
          ? "EEPROM 操作期间不能切换状态"
          : stateRequestBusy
            ? "正在切换从站状态"
            : busy
            ? "请等待当前硬件操作完成"
            : "";

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void onEepromOpenRequest((path) => {
      if (!active) return;
      setQuickFlashOpen(true);
      setPendingFlashSource({ path });
    }).then((stop) => { if (active) unlisten = stop; else stop(); })
      .catch(() => { if (active) setMessage({ text: "无法接收 XML 右键烧录请求，请重启软件", severity: "error" }); });
    return () => { active = false; unlisten?.(); };
  }, []);

  useEffect(() => {
    if (!pendingFlashSource || eepromExclusive || configSaveBusy || quickFlashBusy || updating) return;
    setSelectedPosition(1);
    setQuickFlashSource(pendingFlashSource);
    setPendingFlashSource(undefined);
  }, [pendingFlashSource, eepromExclusive, configSaveBusy, quickFlashBusy, updating]);

  useEffect(() => subscribeBusSnapshot((next) => {
    const previousClock = appliedClockRef.current;
    const cycleRunId = next.cycle_running ? next.cycle_run_id ?? null : null;
    const sessionChanged = previousClock !== undefined && (
      previousClock.hostGeneration !== next.host_generation
      || previousClock.sessionId !== next.session_id
    );
    appliedClockRef.current = {
      hostGeneration: next.host_generation,
      sessionId: next.session_id,
      cycleRunId,
    };
    setStatus(next);
    setConfirmedBusSession(next.connected && next.slaves.length ? `${next.host_generation}:${next.session_id}` : undefined);
    setSelectedPosition((current) => current !== undefined && next.slaves.some((item) => item.position === current)
      ? current
      : next.slaves[0]?.position);
    if (sessionChanged || previousClock?.cycleRunId !== cycleRunId) clearCycleSnapshot(sessionChanged);
    if (sessionChanged) {
      setRegisterProfileOverrides({});
      setEepromReadCache({});
      setEepromResult(undefined);
      preopPositions.current.clear();
      pdoReadAttempts.current.clear();
      setPdoMappings({});
      coeReadAttempts.current.clear();
      dataViews.current.clear();
      setCoeCache({});
    }
    for (const item of next.slaves) {
      if (isSlaveStateUnknown(item)) continue;
      if (item.state === 2) preopPositions.current.add(item.position);
      else if (preopPositions.current.delete(item.position) && (item.state === 4 || item.state === 8)) {
        mappingChange(`${next.host_generation}:${next.session_id}:${item.position}`, "changed");
      }
    }
  }), [clearCycleSnapshot, mappingChange]);

  const refresh = useCallback(async () => {
    await bridgeRequest<WorkbenchStatus>("status");
  }, []);

  const reportRegisterError = useCallback((text: string) => setMessage({ text, severity: "error", record: false }), [setMessage]);

  const run: Run = useCallback(async (operation, success, statePositions) => {
    try {
      const result = await operation();
      backgroundErrorRecorded.current = false;
      const completion = typeof success === "function" ? success(result) : success;
      if (completion) setMessage({ text: completion, severity: "success", record: false });
      return result;
    } catch (error) {
      const text = error instanceof BridgeRequestError ? error.message : "操作未完成，请检查连接后重试";
      const cancelled = error instanceof BridgeRequestError && error.code === "CANCELLED";
      const severity = error instanceof BridgeRequestError ? error.severity : "error";
      setMessage({ text: cancelled ? `已取消：${text}` : text, severity: cancelled ? "info" : severity, record: !(error instanceof BridgeRequestError && error.historyRecorded) });
      if (cancelled) return undefined;
      if (!statePositions) setProgress((previous) => previous ? { ...previous, stage: severity === "warning" ? "结果未确认" : "操作失败", detail: text, tone: severity } : previous);
      return undefined;
    }
  }, [setMessage]);

  const requestSlaveState = useCallback(async (state: number, onError?: (message: string) => void) => {
    if (!slave) return;
    return run(async () => {
      try {
        return await bridgeRequest<SlaveInfo[]>("request_state", { position: slave.position, state, ...stateRequestParams([slave], state, opCyclePeriodMs) }, {
          successText: `从站 ${slave.position} 已切换到 ${stateLabel(state)}`,
        });
      } catch (error) {
        if (!onError) throw error;
        onError(error instanceof BridgeRequestError ? error.message : "切换到 SAFEOP 失败，请检查连接后重试");
      }
    }, undefined, [slave.position]);
  }, [slave, opCyclePeriodMs, run]);

  const refreshStates = useCallback(async () => {
    if (!status.connected || !status.slaves.length) {
      await refresh();
      return;
    }
    try {
      await bridgeRequest<SlaveInfo[]>("read_states", { refresh_eeprom: true });
    } finally {
      setMappingRevision(value => value + 1);
    }
  }, [refresh, status.connected, status.slaves.length]);

  const stopCycle = () => run(async () => {
    const result = await bridgeRequest("stop_cycle", {}, { successText: "周期通信已停止" });
    void run(refreshStates);
    return result;
  }, "周期通信已停止");

  const applyAdapters = useCallback((items: AdapterInfo[], selected?: string) => {
    const ordered = orderAdapters(items);
    const preferred = selected || window.localStorage.getItem(PREFERRED_ADAPTER_KEY) || "";
    setAdapters(ordered);
    setScanAttempts([]);
    setAdapter(ordered.some((item) => item.name === preferred) ? preferred : ordered[0]?.name ?? "");
    setAdapterLoadError(items.length ? undefined : "未找到可用网卡，请确认已启用后点“重新加载网卡”");
  }, []);

  const applyAutoScan = useCallback((result: AutoScanResult) => {
    if (!result.connected) setScanAttempts(result.attempts);
    if (result.connected && result.slaves.length && result.selected_adapter) window.localStorage.setItem(PREFERRED_ADAPTER_KEY, result.selected_adapter);
    // The request observer already announces partial scans.
    if (!result.connected || !result.slaves.length
      || result.attempts.some(attempt => attempt.error || attempt.disconnect_error)
      || result.slaves.some(slave => !isSlaveStateHealthy(slave) || slave.scan_errors?.length)) return;
    const adapterName = result.adapters.find(item => item.name === result.selected_adapter)?.description || result.selected_adapter;
    setMessage({ text: `已在 ${adapterName} 上发现 ${result.slaves.length} 个从站`, severity: "success", record: false });
  }, []);

  useEffect(() => {
    const disableBrowserContextMenu = (event: MouseEvent) => event.preventDefault();
    document.addEventListener("contextmenu", disableBrowserContextMenu);
    return () => document.removeEventListener("contextmenu", disableBrowserContextMenu);
  }, []);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    let unlistenExit: (() => void) | undefined;
    const startup = createBridgeStartup({
      preferredAdapter: () => window.localStorage.getItem(PREFERRED_ADAPTER_KEY) ?? "",
      allowIsolation: () => networkIsolationRef.current,
      onAdapters: applyAdapters,
      onScan: applyAutoScan,
      onLoading: setAdaptersLoading,
      onError: (text) => {
        setAdapterLoadError(text);
      },
    });
    reloadAdaptersRef.current = startup.reloadAdapters;
    const eventReady = onBridgeEvent((event: BridgeEvent) => {
      if (!active) return;
      if (event.kind === "host_ready") {
        const generation = event.host_generation
          ?? (event.data as { host_generation?: number } | undefined)?.host_generation ?? 0;
        if (!startup.ready(generation)) return;
        setAdapters([]);
        setAdapter("");
        setBridgeAvailable(true);
        setBridgeStarting(false);
        setBridgeExit(undefined);
        backgroundErrorRecorded.current = false;
        setMessages(queue => queue.filter(message => message.text !== "通信服务不可用，请重启软件"));
      }
      if (event.kind === "host_restart_failed") {
        const data = event.data as { message?: string; reason?: string } | undefined;
        serviceFault.current = { text: "通信服务未能启动，请重启软件", details: [data?.message, data?.reason].filter((text): text is string => Boolean(text)) };
        startup.unavailable();
        setAdapters([]);
        setAdapter("");
        setBridgeAvailable(false);
        setBridgeStarting(false);
        console.error("Bridge startup failed", event.data);
      }
      if (event.kind === "heartbeat") {
        // Heartbeat is telemetry only. Command responses and bus_snapshot events
        // are the authoritative source of EtherCAT session and state.
      }
      if (event.kind === "cycle_fault") {
        // A Rust session reports slaves leaving the cycle with their positions; only whole-cycle faults are deduplicated.
        const stationFault = event.data as { message?: string; positions?: number[] } | undefined;
        const stationText = stationFault?.positions?.length ? stationFault.message : undefined;
        if (stationText || !cycleFaultRecorded.current) {
          if (!stationText) cycleFaultRecorded.current = true;
          const fault = messageHistory.append(cycleFaultHistory(event.data));
          setMessage({ text: fault?.text ?? "周期通信已中断，请刷新状态", severity: "error", record: false, historyId: fault?.id });
        }
      }
      // Background observations update the snapshot without replacing operation notifications.
      if (event.kind === "worker_fatal") {
        const text = "通信服务已停止，请重启软件";
        const data = event.data as { message?: string; reason?: string } | undefined;
        serviceFault.current = { text, details: (typeof event.data === "string" ? [event.data] : [data?.message, data?.reason]).filter((text): text is string => Boolean(text)) };
        console.error("Bridge worker stopped", event.data);
        startup.unavailable();
        setBridgeAvailable(false);
        operationStore.invalidate("WORKER_FATAL", text);
        setSelectedPosition(undefined);
        clearCycleSnapshot();
        setRegisterProfileOverrides({});
        setProgress((previous) => previous && previous.percent < 100 ? { ...previous, completed: previous.total, percent: 100, stage: "通信服务已停止", detail: text, tone: "error", cancellable: false } : previous);
      }
      if (event.kind === "process_data") {
        queueProcessData(event.data as ProcessDataSnapshot);
      }
      if (event.kind === "scan_discovered") {
        const data = event.data as { adapter?: string; slaves?: SlaveInfo[] };
        const discovered = data.slaves ?? [];
        if (discovered.length) {
          setStatus((current) => ({
            ...current,
            phase: "bus_scanned",
            adapter: data.adapter ?? current.adapter,
            connected: true,
            slaves: discovered,
          }));
          setSelectedPosition((current) => current !== undefined && discovered.some((item) => item.position === current)
            ? current
            : discovered[0].position);
          setMessage({ text: `已发现 ${discovered.length} 个从站，正在读取信息…`, severity: "info", record: false });
        }
      }
      if (event.kind === "progress") {
        const next = event.data as OperationProgress;
        const fraction = next.total > 0 ? Math.min(1, next.completed / next.total) : 0;
        const ranges: Record<string, [number, number]> = {
          "write-verify": [0, 75], "full-verify": [75, 95], reset: [95, 97], "reload-verify": [97, 99],
        };
        const range = ranges[next.stage];
        const calculated = Math.round(range ? range[0] + (range[1] - range[0]) * fraction : fraction * 100);
        const labels: Record<string, string> = {
          read: "正在读取…", "backup-read": "正在导出 BIN…", "write-verify": "正在写入…",
          "full-verify": "正在回读校验…", reset: "正在复位 ESC…", "reload-verify": "正在核对复位后的内容…",
        };
        setProgress((previous) => {
          if (previous?.percent === 100 && previous.tone !== "info") return previous;
          return { ...next, detail: "", stage: labels[next.stage] ?? next.stage, percent: Math.max(previous?.percent ?? 0, calculated), tone: "info" };
        });
      }
      if (event.kind === "error" && !operationStore.active() && !backgroundErrorRecorded.current) {
        backgroundErrorRecorded.current = true;
        setMessage({ text: "后台通信异常，请刷新状态", severity: "error" });
      }
    }).then((value) => { if (active) unlisten = value; else value(); });
    const exitReady = onBridgeExited((info) => {
      if (!active) return;
      serviceFault.current = { text: "通信服务已停止，请重启软件", details: [info.message, info.reason,
        info.exit_code !== undefined ? `退出码：${info.exit_code}` : undefined, info.log_path ? `日志路径：${info.log_path}` : undefined].filter((text): text is string => Boolean(text)) };
      startup.unavailable();
      setAdapters([]);
      setAdapter("");
      setBridgeAvailable(false);
      setBridgeStarting(false);
      setBridgeExit(info);
      operationStore.invalidate("PROCESS_EXITED", "通信服务已停止");
      setProgress((previous) => previous && previous.percent < 100 ? {
        ...previous,
        completed: previous.total,
        percent: 100,
        stage: "通信服务已停止",
        detail: "写入结果未确认，请先读取从站确认",
        tone: "error",
        cancellable: false,
      } : previous);
      setSelectedPosition(undefined);
      clearCycleSnapshot();
      setRegisterProfileOverrides({});
    }).then((value) => { if (active) unlistenExit = value; else value(); });
    Promise.all([eventReady, exitReady]).then(() => {
      if (active) startup.subscribed();
    }).catch((error) => {
      if (!active) return;
      startup.unavailable();
      active = false;
      startup.dispose();
      clearPendingProcessData();
      unlisten?.();
      unlistenExit?.();
      unlisten = undefined;
      unlistenExit = undefined;
      setBridgeAvailable(false);
      setBridgeStarting(false);
      console.error("Bridge event subscriptions failed", error);
    });
    return () => { active = false; startup.dispose(); clearPendingProcessData(); reloadAdaptersRef.current = () => undefined; unlisten?.(); unlistenExit?.(); };
  }, [applyAdapters, applyAutoScan, clearCycleSnapshot, clearPendingProcessData, queueProcessData]);

  const connect = async (target: string) => {
    if (status.connected) {
      setDisconnecting(true);
      try {
        const result = await run(() => bridgeRequest<{ restore_error?: string }>("disconnect", {}, { successText: "已断开网卡" }));
        if (result) setMessage(result.restore_error
          ? { text: `网卡已断开，但 Windows 网络可能没有恢复（${result.restore_error}）`, severity: "error", record: false }
          : { text: "已断开网卡", severity: "success", record: false });
      } finally {
        setDisconnecting(false);
      }
    } else {
      if (target !== adapter) selectAdapter(target);
      if (await run(() => bridgeRequest("connect", { adapter: target, allow_isolation: networkIsolation }, { successText: "已连接网卡" }))) {
        window.localStorage.setItem(PREFERRED_ADAPTER_KEY, target);
        await scan();
      }
    }
  };
  const autoIsolate = async () => {
    const target = status.adapter || isolationRetry || adapter;
    if (busy || status.cycle_running || !target) return;
    setIsolationBusy(true);
    const context = `网卡：${adapters.find(item => item.name === target)?.description || target}`;
    try {
      if (target !== isolationRetry && !await authorizeNetworkIsolation(target)) return;
      const current = await bridgeRequest<WorkbenchStatus>("status");
      // Authorized from settings while disconnected: the next connect isolates the adapter.
      if (!current.connected && target !== isolationRetry) {
        setMessage({ text: "已授权网卡，连接时自动隔离", severity: "success", record: false });
        return;
      }
      if (current.host_generation !== status.host_generation || current.session_id !== status.session_id
        || (current.connected && current.adapter !== target)) throw new Error("连接状态已变化，请重新连接网卡");
      if (current.cycle_running) throw new Error("请先停止周期通信");
      setIsolationRetry(target);
      if (current.connected) await bridgeRequest("disconnect");
      const result = await bridgeRequest<{ isolated: boolean }>("connect", { adapter: target, allow_isolation: true });
      if (!result.isolated) {
        setIsolationRetry(undefined);
        throw new Error("网卡助手未启用，请检查服务状态");
      }
      setIsolationRetry(undefined);
      setIsolationInfo(undefined);
      await scan();
    } catch (error) {
      const reason = error instanceof Error ? error.message : typeof error === "string" ? error : "操作未完成";
      if (error instanceof BridgeRequestError && error.code === "ISOLATION_FAILED") {
        setMessage({ text: reason, severity: "error", record: false });
      } else {
        messageHistory.append({ operation: "网卡隔离", result: "error", text: "隔离网卡失败", reason, context });
        setMessage({ text: `隔离网卡失败（${reason}）`, severity: "error", record: false });
      }
    } finally { setIsolationBusy(false); }
  };
  const checkUpdate = useCallback(async (automatic = false) => {
    if (automatic && startupUpdateCheckedRef.current) return true;
    if (updateTaskRef.current) return false;
    // Manual checks take over from startup retries, including manual failures.
    if (!automatic) startupUpdateCheckedRef.current = true;
    updateTaskRef.current = true;
    setPendingUpdateReminder(false);
    setUpdateError(undefined);
    setAvailableUpdate(undefined);
    setUpdateState("checking");
    try {
      const update = await checkForUpdate();
      startupUpdateCheckedRef.current = true;
      if (!update) {
        setUpdateState("latest");
        setUpdateDialogOpen(false);
        return true;
      }
      setAvailableUpdate(update);
      setUpdateProgress({ downloaded: 0, total: 0 });
      setUpdateState("available");
      if (automatic) {
        const ignored = window.localStorage.getItem(IGNORED_UPDATE_KEY) === update.version;
        if (!ignored && autoCheckUpdatesRef.current) {
          setPendingUpdateReminder(true);
        } else if (!ignored) {
          setMessage({ text: `发现新版本 v${update.version}，可在“设置 → 关于”查看`, severity: "info" });
        }
      } else {
        setUpdateDialogOpen(true);
      }
      return true;
    } catch (error) {
      if (automatic) {
        setUpdateState("idle");
        return false;
      }
      setUpdateState("error");
      setUpdateError({ stage: "checking", message: error instanceof Error ? error.message : String(error) });
      setUpdateDialogOpen(true);
      return true;
    } finally {
      updateTaskRef.current = false;
    }
  }, []);
  useEffect(() => () => { void availableUpdate?.close().catch(console.error); }, [availableUpdate]);
  useEffect(() => {
    if (!autoCheckUpdates) {
      setPendingUpdateReminder(false);
      return;
    }
    if (pendingUpdateReminder && updateState === "available" && !updateBlockedReason) {
      setPendingUpdateReminder(false);
      setUpdateDialogOpen(true);
    }
  }, [autoCheckUpdates, pendingUpdateReminder, updateState, updateBlockedReason]);
  const closeUpdateDialog = () => {
    setPendingUpdateReminder(false);
    setUpdateDialogOpen(false);
  };
  const ignoreUpdate = () => {
    if (!availableUpdate || updateTaskRef.current) return;
    try {
      window.localStorage.setItem(IGNORED_UPDATE_KEY, availableUpdate.version);
      setIgnoredUpdateVersion(availableUpdate.version);
      closeUpdateDialog();
    } catch {
      setMessage({ text: "无法保存设置，请点“取消”关闭", severity: "error" });
    }
  };
  const installUpdate = async () => {
    if (!availableUpdate || updateTaskRef.current || eepromExclusive || operationStore.activeHardware()) return;
    updateTaskRef.current = true;
    operationStore.setUpdateInProgress(true);
    setPendingUpdateReminder(false);
    setUpdateError(undefined);
    setUpdateState("preparing");
    setUpdateDialogOpen(true);
    setQuickFlashOpen(false);
    setSlaveContextMenu(undefined);
    let stage: UpdateStage = "preparing";
    try {
      const current = await bridgeRequest<WorkbenchStatus>("status");
      if (current.cycle_running) await bridgeRequest("stop_cycle", {}, { successText: "周期通信已停止" });
      if (current.connected) await bridgeRequest("disconnect", {}, { successText: "已断开网卡" });
      setUpdateProgress({ downloaded: 0, total: 0 });
      stage = "downloading";
      setUpdateState("downloading");
      await availableUpdate.downloadAndInstall((next) => {
        stage = next.phase;
        setUpdateState(next.phase);
        setUpdateProgress({ downloaded: next.downloaded, total: next.total ?? 0 });
      });
    } catch (error) {
      operationStore.setUpdateInProgress(false);
      setUpdateState("error");
      setUpdateError({ stage, message: error instanceof Error ? error.message : String(error) });
      setUpdateDialogOpen(true);
      updateTaskRef.current = false;
    }
  };
  // Retry silent startup failures with increasing intervals, stopping on success or manual takeover.
  useEffect(() => {
    let cancelled = false;
    let retryDelay = 30_000;
    const attempt = async () => {
      const complete = await checkUpdate(true);
      if (cancelled || complete) return;
      timer = window.setTimeout(() => { void attempt(); }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 5 * 60_000);
    };
    let timer = window.setTimeout(() => { void attempt(); }, 25_000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [checkUpdate]);
  const scan = async () => {
    setScanAttempts([]);
    const found = await run(() => bridgeRequest<SlaveInfo[]>("scan"));
    if (found?.length && found.every(slave => isSlaveStateHealthy(slave) && !slave.scan_errors?.length)) setMessage({ text: `扫描完成，发现 ${found.length} 个从站`, severity: "success", record: false });
  };
  const requestBusState = (state: number) => run(
    () => bridgeRequest<SlaveInfo[]>("request_state", { position: 0, state, ...stateRequestParams(status.slaves, state, opCyclePeriodMs) }, {
      successText: `全部从站已切换到 ${stateLabel(state)}`,
    }),
    undefined, status.slaves.map(item => item.position),
  );
  const selectAdapter = (value: string) => {
    setIsolationRetry(undefined);
    setAdapter(value);
  };

  const navigate = useCallback((nextPage: PageKey) => {
    if (nextPage === page || updateState === "preparing") return;
    // Advance before rendering the target page so its initial bridge calls are
    // born into the new page generation instead of being cancelled immediately.
    operationStore.nextPage();
    setPage(nextPage);
  }, [page, updateState]);
  // Clearing a snapshot must also remove its cached copy after programming.
  const setSelectedEepromReadResult = useCallback((value?: EepromReadResult) => {
    setEepromReadCache(current => ({ ...current, [eepromReadCacheKey]: value }));
  }, [eepromReadCacheKey]);
  const consumeEepromDetailSelection = useCallback(() => setEepromDetailSelection(undefined), []);

  const openSlaveContextMenu = (event: ReactMouseEvent, position: number) => {
    event.preventDefault();
    if (updating) return;
    setSelectedPosition(position);
    setSlaveContextMenu({ mouseX: event.clientX + 2, mouseY: event.clientY - 6, position });
  };

  const openSlaveEeprom = () => {
    if (slaveContextMenu) setSelectedPosition(slaveContextMenu.position);
    setSlaveContextMenu(undefined);
    setQuickFlashOpen(true);
  };

  const visit = (url: string) => {
    openExternal(url).catch((_error) => setMessage({
      text: "无法打开链接，请重试",
      severity: "error",
    }));
  };

  // Keep page and settings controls on the same persisted reset preference.
  const changeEepromAutoReset = useCallback((value: boolean) => setEepromAutoReset(saveEepromAutoReset(value)), []);

  const changeRegisterProfile = useCallback((profile: string) => {
    if (slave) setRegisterProfileOverrides(current => ({ ...current, [selectedSlaveKey]: profile }));
  }, [slave, selectedSlaveKey]);

  const hasSlaves = status.slaves.length > 0;
  const busSession = bridgeAvailable && status.worker_healthy !== false ? confirmedBusSession : undefined;
  const busMonitoring = Boolean(busSession) && !scanning && !disconnecting && !eepromExclusive && !updating;
  const currentTopology = topologyRead?.session === busSession ? topologyRead : undefined;
  const topology = currentTopology?.topology;
  const topologyError = currentTopology?.error;
  useEffect(() => {
    if (!busSession) {
      setTopologyRead(undefined);
      return;
    }
    if (currentTopology) return;
    let cancelled = false;
    bridgeRequest<BusTopology>("bus_topology", {}, { history: false }).then(
      result => { if (!cancelled) setTopologyRead({ session: busSession, topology: result }); },
      error => { if (!cancelled) setTopologyRead({ session: busSession, error: error instanceof Error ? error.message : String(error) }); },
    );
    return () => { cancelled = true; };
  }, [busSession, currentTopology]);

  const branchLevels = useMemo(() => calculateBranchLevels(topology?.slaves ?? []), [topology]);
  const portConnections = useMemo(() => busPortConnections(topology?.slaves ?? []), [topology]);
  const refreshTopology = useCallback(() => setTopologyRead(undefined), []);
  const clearBusCounters = useCallback((positions?: number[]) => {
    const successText = positions === undefined ? "已清零全部从站的错误计数"
      : positions.length === 1 ? `已清零从站 ${positions[0]} 的错误计数` : `已清零 ${positions.length} 个从站的错误计数`;
    return run(
      () => bridgeRequest<{ cleared: number[] }>("clear_counters", positions === undefined ? {} : { positions }, {
        successText, ...(positions?.length === 1 ? { position: positions[0] } : {}),
      }),
      successText,
    );
  }, [run]);
  const clearFrameStats = useCallback(() => run(
    () => bridgeRequest<FrameStats>("clear_frame_stats", {}, { successText: "已清零主站帧统计" }), "已清零主站帧统计",
  ), [run]);
  const openBusSlave = useCallback((position: number) => {
    setSelectedPosition(position);
    navigate("overview");
  }, [navigate]);
  const displayedAdapter = status.adapter ?? adapter;
  const adapterName = adapters.find(item => item.name === displayedAdapter)?.description || displayedAdapter;

  useEffect(() => {
    if (!bridgeAvailable || !hasSlaves) return;
    let cancelled = false;
    // Icons are decoration: an unreadable library folder just leaves the neutral glyph.
    bridgeRequest<{ entries: FixedEsiEntry[] }>("esi_library_list", { refresh: false })
      .then((library) => { if (!cancelled) setEsiLibrary(library.entries); }, () => undefined);
    return () => { cancelled = true; };
  }, [bridgeAvailable, hasSlaves, status.session_id]);

  const content = useMemo(() => {
    const props = {
      slave: (page === "overview" || page === "eeprom") && slave && (!status.connected || eepromExclusive)
        ? { ...slave, eeprom_status: null, dl_status: null, eeprom_prefix: null, eeprom_prefix_error: null }
        : page === "eeprom" && slave ? { ...slave, diagnostic_profile: registerProfile } : slave,
      run,
    };
    const countersKey = busMonitoring ? busSession : undefined;
    if (page === "bus") return <BusPage key={countersKey} view={busView.current} session={countersKey} slaves={status.slaves} topology={topology} topologyError={topologyError} connections={portConnections} levels={branchLevels}
      enabled={busMonitoring} adapterName={adapterName} running={status.cycle_running} selectedPosition={selectedPosition} alLanguage={alLanguage}
      onSelect={setSelectedPosition} onOpenOverview={openBusSlave} onClear={clearBusCounters} onClearFrameStats={clearFrameStats} onRefresh={refreshTopology}
      actionsHost={actionsHost} busy={busy || stateRequestBusy} />;
    if (page === "overview") return <OverviewPage key={eepromReadCacheKey} {...props} status={status} busy={busy} stateRequestBusy={stateRequestBusy} requestState={requestSlaveState} mappingRevision={mappingRevision} openEeprom={() => navigate("eeprom")} registerProfile={registerProfile} alLanguage={alLanguage} opCyclePeriodMs={opCyclePeriodMs} onRegisterProfileChange={changeRegisterProfile}
      portsCard={slave && <SlavePortsCard key={`${countersKey}:${slave.position}`} position={slave.position} node={topology?.slaves.find(node => node.position === slave.position)}
        topologyError={topologyError} connections={portConnections} enabled={busMonitoring} busy={busy || stateRequestBusy} onClear={clearBusCounters} />} />;
    if (page === "process") {
      const mappingKey = `${status.host_generation}:${status.session_id}:${slave?.position}`;
      const entry = pdoMappings[mappingKey];
      const version = entry?.version ?? 0;
      return <ProcessDataPage key={mappingKey} {...props} status={status} actionsHost={actionsHost}
        busy={busy || stateRequestBusy}
        onAssign={async changes => {
          if (!slave) return;
          mappingChange(mappingKey, "pending");
          try {
            await bridgeRequest("pdo_assign", {
              position: slave.position, ...changes, cycle_period_ms: opCyclePeriodMs,
              ...stateRequestParams([slave], slave.state, opCyclePeriodMs),
            }, { successText: "已应用 PDO 分配" });
          } finally {
            // This also runs after navigation and after an inconclusive write.
            mappingChange(mappingKey, "changed");
            updateCoeCache(mappingKey, previous => {
              if (!previous.dictionary) return previous;
              const affected = (id: string) => [0x1C12, 0x1C13, 0x1C32, 0x1C33].includes(Number(id.split(":")[0]));
              const values = Object.fromEntries(Object.entries(previous.values ?? {}).filter(([id]) => !affected(id)));
              const round = previous.round ? Object.fromEntries(Object.entries(previous.round).filter(([id]) => !affected(id))) : values;
              return { ...previous, values, round, changedValues: previous.changedValues?.filter(id => !affected(id)) };
            });
          }
        }}
        memory={dataViews.current} dictionary={coeCache[mappingKey]?.dictionary}
        onJump={(id, parent) => {
          const key = `coe:${mappingKey}`;
          dataViews.current.set(key, jumpView(dataViews.current.get(key), id, parent));
          navigate("coe");
        }}
        mappingKey={mappingKey} version={version} mappingState={entry?.writing ? "writing" : entry?.value}
        readAttempts={pdoReadAttempts} onMapping={storePdoMapping} />;
    }
    if (page === "coe") {
      const cacheKey = `${status.host_generation}:${status.session_id}:${slave?.position}`;
      const mapping = pdoMappings[cacheKey];
      return <CoePage key={`${cacheKey}:${selectedSlaveKey}`} {...props} busy={busy} scanning={scanning} notify={setMessage} actionsHost={actionsHost} cacheKey={cacheKey}
        memory={dataViews.current} mapping={!mapping?.writing && typeof mapping?.value === "object" ? mapping.value : undefined}
        onJump={id => {
          const key = `process:${cacheKey}`;
          dataViews.current.set(key, jumpView(dataViews.current.get(key), id));
          navigate("process");
        }}
        cache={coeCache[cacheKey]} readAttempts={coeReadAttempts.current} onCache={updateCoeCache} onMappingChange={mappingChange} />;
    }
    if (page === "registers") {
      const profile = slave ? registerProfile : offlineRegisterProfile;
      return <RegistersPage key={`${status.host_generation}:${status.session_id}:${selectedSlaveKey}:${profile}`} {...props} actionsHost={actionsHost} onError={reportRegisterError} registerProfile={profile} onOfflineProfileChange={value => { setOfflineRegisterProfile(value); localStorage.setItem("benchcat-registers:offline-profile", value); }} deviceOperationsBlocked={updating} sessionContext={`${status.host_generation}:${status.session_id}`} />;
    }
    return <EepromPage key={eepromReadCacheKey} {...props} status={status} progress={progress} setProgress={setProgress} readResult={eeprom} configurationChanged={Boolean(slave?.eeprom_written && !slave.eeprom_prefix)} setReadResult={setSelectedEepromReadResult} operationResult={eepromResult && eepromResult.position === slave?.position ? eepromResult.result : undefined} onOperationResult={showEepromResult} initialSelection={eepromDetailSelection} onInitialSelectionConsumed={consumeEepromDetailSelection} autoResetEsc={eepromAutoReset} onAutoResetChange={changeEepromAutoReset} fileDropEnabled={!quickFlashOpen} deviceOperationsBlocked={updating} requestState={requestSlaveState} stateRequestBlocked={busy || stateRequestBusy} />;
  }, [page, actionsHost, pdoMappings, storePdoMapping, mappingChange, coeCache, updateCoeCache, changeRegisterProfile, registerProfile, offlineRegisterProfile, selectedSlaveKey, selectedPosition, slave, status, progress, mappingRevision, navigate, eepromExclusive, run, reportRegisterError, scanning, setMessage, busy, stateRequestBusy, requestSlaveState, updating, alLanguage, opCyclePeriodMs, eepromAutoReset, changeEepromAutoReset, quickFlashOpen, eeprom, eepromResult, showEepromResult, eepromReadCacheKey, eepromDetailSelection, setSelectedEepromReadResult, consumeEepromDetailSelection, busSession, busMonitoring, topology, topologyError, portConnections, branchLevels, adapterName, openBusSlave, clearBusCounters, clearFrameStats, refreshTopology]);

  const railItem = (key: string, label: string, icon: ReactNode, onClick: () => void, options: { tooltip?: string; selected?: boolean; disabled?: boolean } = {}) => {
    const button = <ListItemButton key={key} className="app-rail-item" aria-label={options.tooltip ?? label} disabled={options.disabled} selected={options.selected} onClick={onClick}>
      <ListItemIcon>{icon}</ListItemIcon><Typography className="app-rail-label">{label}</Typography>
    </ListItemButton>;
    return options.tooltip ? <Tooltip key={key} title={options.tooltip} placement="right"><span>{button}</span></Tooltip> : button;
  };
  // Like TwinCAT's ESI cache lookup: vendor and product code must match; the same revision is preferred.
  const slaveIcon = (item: SlaveInfo) => {
    if (item.identity_valid === false) return undefined;
    const matches = esiLibrary.filter((entry) => entry.icon && entry.vendor_id === item.identity.vendor_id && entry.product_code === item.identity.product_code);
    return (matches.find((entry) => entry.revision === item.identity.revision) ?? matches[0])?.icon;
  };
  const connectionTone = !bridgeAvailable ? bridgeStarting ? "busy" : "err" : status.connected ? "ok" : undefined;
  const fillPage = (page === "eeprom" && hasSlaves) || page === "registers" || page === "process" || page === "coe";
  const scanningNow = bridgeStarting || adaptersLoading || scanning || (connecting && !disconnecting);
  const showScanState = !hasSlaves && page !== "registers";
  const scanState = showScanState && (scanningNow || (bridgeAvailable && !adapterLoadError && displayedAdapter)) &&
    <ScanEmptyState status={status} adapter={displayedAdapter} adapters={adapters} attempts={scanAttempts}
      scanning={scanningNow} disabled={busy || eepromExclusive || status.cycle_running} onConnect={connect} onScan={scan} />;

  return <Box sx={{ display: "flex", height: "100vh", bgcolor: "background.default" }}>
    <Drawer variant="permanent" PaperProps={{ className: "app-rail" }}>
      <Box className="app-rail-brand"><Box component="img" src={appIconUrl} alt="BenchCAT" /></Box>
      <List className="app-rail-nav">{pages.map((item) => railItem(item.key, item.label, item.icon, () => navigate(item.key), {
        selected: page === item.key, disabled: (updateState === "preparing" && item.key !== page) || (eepromExclusive && item.key !== "eeprom"),
      }))}</List>
      <Box sx={{ flexGrow: 1 }} />
      <List className="app-rail-nav" sx={{ borderTop: 1, borderColor: "divider" }}>
        {railItem("guide", "导览", <AutoStoriesRounded />, () => setFeatureGuideOpen(true), { tooltip: "功能导览" })}
        {railItem("settings", "设置", <SettingsRounded />, () => setSettings(true))}
      </List>
    </Drawer>
    <Box sx={{ ml: "64px", flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
      <AppBar className="workbench-toolbar" position="static" color="inherit" elevation={0}>
        <Toolbar sx={{ flexWrap: "nowrap", "&:hover .connection-disconnect:not(.Mui-disabled)": { color: "error.main", borderColor: "error.main", transitionDelay: "300ms, 300ms, 0s" } }}>
          <Box className="connection-status">
            <span className="led" data-tone={connectionTone} />
            <Typography className="connection-status-label">{!bridgeAvailable ? bridgeStarting ? "正在启动" : "通信服务不可用" : status.connected ? "网卡已连接" : scanning ? "正在扫描…" : "网卡未连接"}</Typography>
            {!bridgeAvailable && <Typography className="connection-status-detail">{bridgeStarting ? "正在启动通信服务…" : "请重启软件"}</Typography>}
            {previewMode && <Chip size="small" variant="outlined" label="预览" />}
          </Box>
          {status.connected && status.slaves.length > 0 && status.slaves.length !== 1 && <>
            <Box className="toolbar-divider" />
            <Typography className="toolbar-scope">全部从站（{status.slaves.length}）</Typography>
            <Tooltip title={busStateBlockedReason || `全部从站状态控制 · 当前 ${mixedStates || (busState === undefined ? "未知状态" : stateLabel(busState))}`}>
              <span style={{ flexShrink: 0 }}>
                <StateSelector key={status.session_id} state={busState} disabled={Boolean(busStateBlockedReason)} onRequest={requestBusState} label="全部从站状态控制" />
              </span>
            </Tooltip>
            {mixedStates && <span className="toolbar-states">{mixedStates}</span>}
          </>}
          <Box sx={{ display: "flex", alignItems: "center", justifyContent: "flex-end", flex: "0 1 auto", minWidth: 0, ml: "auto", gap: 1 }}>
            {/* While connected the adapter cannot change, so its name replaces the select in the same place. */}
            {status.connected && <Typography className="toolbar-adapter" title={adapterName}>{adapterName}</Typography>}
            {!status.connected && <FormControl size="small" sx={{ width: 350, minWidth: 280 }}><Select displayEmpty title={adapterName} inputProps={{ "aria-label": "网卡" }} MenuProps={{ PaperProps: { sx: { width: 350, maxWidth: 380 } } }} value={adapter} disabled={!bridgeAvailable || adaptersLoading || eepromExclusive || status.connected || busy} onChange={(e) => selectAdapter(e.target.value)}>{adapters.map((item) => <MenuItem value={item.name} key={item.name} title={item.description || item.name} sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12 }}>{item.description || item.name}</MenuItem>)}</Select></FormControl>}
            {/* Disabled state fades by opacity: the delayed colour change after hover would otherwise keep an enabled button grey. */}
            <Button className={status.connected && status.slaves.length > 0 ? "connection-disconnect" : undefined} size="small" variant={status.connected ? "outlined" : "contained"} color={status.connected ? "error" : "primary"} startIcon={connecting ? <CircularProgress size={18} color="inherit" /> : <LanRounded />} disabled={!bridgeAvailable || eepromExclusive || (status.connected ? disconnectBusy : busy || adaptersLoading) || (!status.connected && !adapter)} onClick={() => connect(adapter)} sx={{ flexShrink: 0, whiteSpace: "nowrap", ...(status.connected && status.slaves.length > 0 ? { color: "text.secondary", borderColor: "divider", transition: "color 0s 800ms, border-color 0s 800ms, background-color 150ms", "&.Mui-disabled": { transition: "none", color: "text.secondary", borderColor: "divider", opacity: 0.58 } } : {}) }}>{status.connected ? "断开" : "连接"}</Button>
            <Button size="small" variant="outlined" startIcon={<RefreshRounded className={scanning ? "operation-icon-spinning" : undefined} />} disabled={!bridgeAvailable || adaptersLoading || eepromExclusive || busy || !status.connected || status.cycle_running} onClick={scan} sx={{ flexShrink: 0, whiteSpace: "nowrap" }}>{scanning ? "扫描中…" : "扫描"}</Button>
          </Box>
        </Toolbar>
      </AppBar>
      {bridgeAvailable && adapterLoadError && <Alert severity="error" sx={{ borderRadius: 0, flexShrink: 0 }} action={<Button color="inherit" size="small" disabled={!bridgeAvailable || adaptersLoading || eepromExclusive || busy} onClick={() => reloadAdaptersRef.current()}>重新加载网卡</Button>}>{adapterLoadError}</Alert>}
      {bridgeAvailable && linkDisconnected && <Alert severity="error" sx={{ borderRadius: 0, flexShrink: 0 }}>网卡没有链路，请检查网线和从站电源</Alert>}
      {bridgeAvailable && networkIsolation && !isolationDismissed && !status.isolated
        && ((status.connected && isolationInfo?.enabled && (!isolationInfo.installed || !isolationInfo.authorized)) || (isolationRetry && isolationRetry === adapter)) &&
        <Alert severity="warning" sx={{ borderRadius: 0, flexShrink: 0 }} action={<Stack direction="row" alignItems="center" spacing={0.5}>
          <Tooltip title={status.cycle_running ? "请先停止周期通信" : ""}><span>
            <Button color="inherit" size="small" disabled={busy || disconnectBusy || eepromExclusive || status.cycle_running} onClick={() => void autoIsolate()}>{isolationBusy ? "隔离中…" : "自动隔离"}</Button>
          </span></Tooltip>
          <IconButton color="inherit" size="small" aria-label="关闭" onClick={() => setIsolationDismissed(true)}><CloseRounded fontSize="small" /></IconButton>
        </Stack>}>Windows 协议会干扰 EtherCAT，可自动隔离，会重新连接一次</Alert>}
      {!bridgeStarting && !bridgeAvailable && <Alert severity="error" sx={{ borderRadius: 0, flexShrink: 0 }}>{bridgeExit ? "通信服务已停止" : "通信服务不可用"}，请重启软件</Alert>}
      <Box sx={{ display: "flex", minHeight: 0, flex: 1 }}>
        {status.slaves.length > 0 && <Box component="aside" className="slave-list">
          <Box className="slave-list-head">从站 · {status.slaves.length}</Box>
          <List dense>{status.slaves.map((item) => {
          const errorFlag = Boolean((item.raw_state ?? item.state) & 0x10);
          const stateError = !item.state_error && errorFlag;
          const eepromWarning = item.eeprom_status != null && (item.eeprom_status & 0x1000) ? eepromDiagnostics(item).warning : "";
          const shortState = slaveListStateLabel(item);
          const stateTone = errorFlag || item.al_status ? "err" : shortState === "未知" ? "warn" : undefined;
          const name = slaveDisplayName(item);
          const branchLevel = branchLevels.get(item.position) ?? 0;
          return <ListItemButton className="slave-item" style={branchLevel ? { paddingLeft: 10 + 12 * branchLevel } : undefined} disabled={eepromExclusive} key={item.position} selected={item.position === selectedPosition} onClick={() => page === "bus" ? openBusSlave(item.position) : setSelectedPosition(item.position)} onContextMenu={(event) => openSlaveContextMenu(event, item.position)}>
            {/* RUN indicator, with the ERR indicator beside it when the AL error flag is set. */}
            {eepromWarning ? <span className="slave-led" title={`EEPROM 未加载，${eepromWarning}`}><ErrorRounded className="slave-eeprom-error" aria-label="EEPROM 未加载" /></span>
              : <span className="slave-led"><span className="led" data-state={item.state_error ? 0 : item.state} />{stateError && <span className="led-err" role="img" aria-label="状态错误" title="状态错误" />}</span>}
            <EsiIcon icon={slaveIcon(item)} />
            <span className="mono slave-item-position" style={{ width: `${String(status.slaves.length).length}ch` }}>{item.position}</span>
            <span className="slave-item-name" title={name}>{name}</span>
            <span className={shortState === "未知" ? "slave-item-state" : "mono slave-item-state"} data-tone={stateTone} title={slaveStateLabel(item)}>{shortState}</span>
          </ListItemButton>;
        })}</List></Box>}
        <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {/* One header for every page: page name, selected slave, and page-level actions. */}
          <Box className="page-header">
            <Typography component="h1" className="page-header-title">{pageTitles[page]}</Typography>
            {page !== "bus" && slave && <>
              <Typography noWrap className="page-header-slave" onContextMenu={(event) => openSlaveContextMenu(event, slave.position)} title={slaveDisplayName(slave)}><EsiIcon icon={slaveIcon(slave)} />从站 {slave.position} · {slaveDisplayName(slave)}</Typography>
              {page !== "overview" && (isSlaveStateUnknown(slave) ? <UnknownStateChip /> : page === "registers" && slave.state === 1 ? null : <StateChip state={slave.state} error={Boolean((slave.raw_state ?? slave.state) & 0x10)} />)}
            </>}
            {page === "registers" && !slave && <Typography className="page-header-slave">未连接从站 · 只能查看说明</Typography>}
            {(hasSlaves || page === "registers") && <Box className="page-header-actions">
              {page === "overview" && <Button size="small" variant="outlined" disabled={busy} onClick={() => run(refreshStates)}>刷新状态</Button>}
              <Box component="span" ref={setActionsHost} sx={{ display: "contents" }} />
            </Box>}
          </Box>
        <Box component="main" sx={{ flex: 1, minWidth: 0, minHeight: 0, overflow: fillPage ? "hidden" : "auto", p: 2 }}><Box sx={{ width: "100%", maxWidth: 1840, mx: "auto", ...(fillPage ? { height: "100%", minHeight: 0, display: "flex", flexDirection: "column" } : {}) }}>{showScanState ? scanState : content}</Box></Box>
        </Box>
      </Box>
      <CycleStatusBar running={status.cycle_running} slaves={status.slaves} busy={busy || stateRequestBusy} onStop={stopCycle} onOpenBus={() => navigate("bus")}>
        <MessageHistoryPanel messages={messages} onMessagesConsumed={consumeMessages} progress={!updateDialogOpen && updating ? {
          key: "online-update", title: UPDATE_STAGE_LABELS[updateState], severity: "info", running: true,
          detail: updateState === "downloading" ? `${formatBytes(updateProgress.downloaded)}${updateProgress.total > 0 ? ` / ${formatBytes(updateProgress.total)}` : ""}`
            : updateState === "installing" ? "即将退出并打开安装器" : "正在停止通信并断开网卡",
          percent: updateState === "downloading" && updateProgress.total > 0 ? Math.min(100, updateProgress.downloaded / updateProgress.total * 100) : undefined,
          actionLabel: "详情", onAction: () => setUpdateDialogOpen(true),
        } : progress && !isEepromOperation(progress.operation) ? {
          key: `${progress.operation}:${progress.percent < 100 ? "running" : `finished:${progress.tone}`}`,
          title: progress.stage, detail: progress.detail, severity: progress.tone ?? "info", percent: progress.percent, running: progress.percent < 100,
          actionLabel: "取消", onAction: progress.percent < 100 && progress.cancellable !== false ? () => { void bridgeRequest("cancel"); } : undefined,
          onDismiss: () => setProgress(undefined),
        } : undefined} />
      </CycleStatusBar>
    </Box>
    <Menu
      open={Boolean(slaveContextMenu)}
      onClose={() => setSlaveContextMenu(undefined)}
      anchorReference="anchorPosition"
      anchorPosition={slaveContextMenu ? { top: slaveContextMenu.mouseY, left: slaveContextMenu.mouseX } : undefined}
      slotProps={{ paper: { sx: { minWidth: 210 } } }}
    >
      <MenuItem onClick={openSlaveEeprom}>
        <ListItemIcon><MemoryRounded fontSize="small" /></ListItemIcon>
        <ListItemText primary="烧录 EEPROM" />
      </MenuItem>
    </Menu>
    <QuickEepromFlashDialog open={quickFlashOpen} onFlashStart={setSelectedEepromReadResult} slave={slave} onSelectSlave={setSelectedPosition} initialSource={quickFlashSource} onInitialSourceConsumed={consumeQuickFlashSource} onBusyChange={setQuickFlashBusy} status={status} progress={progress} autoResetEsc={eepromAutoReset} setProgress={setProgress} requestState={requestSlaveState} stateRequestBlocked={busy || stateRequestBusy} onClose={() => { setQuickFlashOpen(false); setQuickFlashSource(undefined); }} onOpenDetails={(selection) => { setQuickFlashOpen(false); setEepromDetailSelection(selection); navigate("eeprom"); }} />
    {settings &&
      <SettingsDialog onClose={() => setSettings(false)} onOpenGuide={() => { setSettings(false); setFeatureGuideOpen(true); }} alLanguage={alLanguage} onLanguageChange={value => { setAlLanguage(value); window.localStorage.setItem(AL_LANGUAGE_KEY, value); }} opCyclePeriodMs={opCyclePeriodMs} onOpCyclePeriodChange={value => { setOpCyclePeriodMs(value); window.localStorage.setItem(OP_CYCLE_PERIOD_KEY, String(value)); }} autoCheckUpdates={autoCheckUpdates} onAutoCheckChange={enabled => { setAutoCheckUpdates(enabled); window.localStorage.setItem(AUTO_UPDATE_KEY, String(enabled)); }} networkIsolation={networkIsolation} isolationNotice={settingsIsolationNotice} isolationBusy={isolationBusy} isolationActionDisabled={busy || disconnectBusy || eepromExclusive || status.cycle_running} isolationActionHint={status.cycle_running ? "请先停止周期通信" : ""} onAuthorizeIsolation={() => void autoIsolate()} onNetworkIsolationChange={enabled => { setNetworkIsolation(enabled); window.localStorage.setItem(NETWORK_ISOLATION_KEY, String(enabled)); }} updateState={updateState} updateError={updateError ? updateFailureMessage(updateError) : undefined} updateStageLabel={updating ? UPDATE_STAGE_LABELS[updateState as UpdateStage] : undefined} updating={updating} availableVersion={availableUpdate?.version} ignoredUpdateVersion={ignoredUpdateVersion} pendingUpdateReminder={pendingUpdateReminder} visit={visit} checkUpdate={checkUpdate} onShowUpdate={() => setUpdateDialogOpen(true)} onShowAvailableUpdate={() => { setPendingUpdateReminder(false); setUpdateDialogOpen(true); }} />
    }
    {featureGuideOpen &&
      <FeatureGuideDialog onClose={() => setFeatureGuideOpen(false)} />
    }
    <UpdateDialog
      open={updateDialogOpen}
      state={updateState}
      update={availableUpdate}
      progress={updateProgress}
      blockedReason={updateBlockedReason}
      error={updateError}
      onClose={closeUpdateDialog}
      onIgnore={ignoreUpdate}
      onInstall={() => void installUpdate()}
      onRetry={() => { if (updateError?.stage === "checking") void checkUpdate(); else void installUpdate(); }}
      onDownloadPage={() => visit(DOWNLOAD_URL)}
    />
  </Box>;
}

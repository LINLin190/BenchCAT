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
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  ClickAwayListener,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Fade,
  FormControl,
  IconButton,
  InputAdornment,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Paper,
  Popper,
  Select,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import packageInfo from "../package.json";
import { eepromDiagnostics } from "./eepromDiagnostics";
import { emergencyHistory, type CoeEmergency } from "./emergencyCodes";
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
  currentBusSnapshot,
  isTauri,
  BridgeRequestError,
  bridgeRequest,
  onBridgeEvent,
  onBridgeExited,
  onCloseBlocked,
  onEepromOpenRequest,
  initialEepromPath,
  openExternal,
  previewMode,
  networkIsolationStatus,
  revealPath,
  authorizeNetworkIsolation,
  subscribeBusSnapshot,
  type AdapterInfo,
} from "./api";
import { busSlaveStatus, busStateSummary } from "./busState";
import { operationStore } from "./operationStore";
import { cycleStore, type DcStatus, type ProcessDataSnapshot } from "./cycleStore";
import { curveStore, type CurveBatch } from "./curveStore";
import { useFrameStats } from "./useFrameStats";
import { currentAlCode, isSlaveStateHealthy, isSlaveStateUnknown, slaveStateLabel } from "./slaveState";
import { messageHistory } from "./messageHistory";
import { diagnosticCache, type Environment } from "./diagnosticCache";
import { collectDiagnostics, type MappingRead } from "./diagnostics";
import { MessageHistoryPanel } from "./MessageHistoryPanel";
import type { DockProgress } from "./MessageDock";
import { ChipIcon, CloseIcon, lineIcons } from "./lineIcons";
import { cycleFaultHistory, escResetText } from "./bridgeHistory";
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
import { hex, shortAdapterName, slaveInCycle, stateLabel } from "./types";
import { checkForUpdate, type AvailableUpdate } from "./updater";
import { isUpdateInProgress, UpdateDialog, updateFailureMessage, updatePercent, updateProgressText, type UpdateFailure, type UpdateStage, type UpdateState } from "./UpdateDialog";
import { WindowControls } from "./WindowControls";

const appIconUrl = new URL("../src-tauri/icons/icon.png", import.meta.url).href;

type PageKey = "bus" | "overview" | "registers" | "eeprom" | "process" | "coe";
type Run = <T>(operation: () => Promise<T>, success?: string | ((result: T) => string | undefined), statePositions?: number[]) => Promise<T | undefined>;
interface ToastMessage { text: string; severity: "success" | "error" | "info" | "warning"; record?: boolean; id?: number; historyId?: number }
const SIDEBAR_WIDTH_KEY = "benchcat.sidebar-width";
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
const NO_ADAPTER = "未找到可用网卡，请确认已启用后点“重新加载网卡”";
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
  { key: "bus", label: "总线", icon: lineIcons.bus },
  { key: "overview", label: "概览", icon: lineIcons.overview },
  { key: "registers", label: "寄存器", icon: lineIcons.registers },
  { key: "eeprom", label: "EEPROM", icon: lineIcons.eeprom },
  { key: "process", label: "过程数据", icon: lineIcons.process },
  { key: "coe", label: "CoE", icon: lineIcons.coe },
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

function StateSelector({ state, counts, disabled, onRequest, label, className = "", syncInvalid = false }: {
  state?: number;
  /** Slaves per state, shown while they are not all in the same one. */
  counts?: ReadonlyMap<number, number>;
  disabled: boolean;
  onRequest: (state: number) => Promise<unknown>;
  label: string;
  className?: string;
  /** SAFEOP and OP send the sync settings, so they wait until those are valid. */
  syncInvalid?: boolean;
}) {
  const [pendingState, setPendingState] = useState<number>();
  const requesting = useRef(false);
  const displayedState = pendingState ?? state;
  const selectedIndex = controllableStates.indexOf(displayedState ?? 0);
  const request = async (target: number) => {
    if (disabled || requesting.current) return;
    requesting.current = true;
    setPendingState(target);
    try {
      await onRequest(target);
    } finally {
      requesting.current = false;
      setPendingState(undefined);
    }
  };
  return <Box role="group" aria-label={label} aria-busy={pendingState !== undefined} className={`state-selector ${className}`}>
    <Box aria-hidden="true" className="state-selector-thumb" sx={{ opacity: selectedIndex < 0 ? 0 : 1, transform: `translateX(${Math.max(0, selectedIndex) * 100}%)` }} />
    {controllableStates.map((target) => <Button key={target} size="small" disableRipple aria-pressed={displayedState === target} disabled={disabled || pendingState !== undefined || syncInvalid && target >= 4} className={pendingState === target ? "state-selector-pending" : undefined} onClick={() => void request(target)}>{stateLabel(target)}{displayedState === undefined && !!counts?.get(target) && <i>{counts.get(target)}</i>}</Button>)}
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

function SyncSettingsRow({ slave, periodMs, disabled, onInvalid }: { slave: SlaveInfo; periodMs: number; disabled: boolean; onInvalid: (invalid: boolean) => void }) {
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
  const invalid = settings.mode === "dc" && !activateValid;
  useEffect(() => {
    onInvalid(invalid);
    return () => onInvalid(false);
  }, [invalid, onInvalid]);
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
      {invalid ? <span className="status-text ov-sync-state"><span className="led" data-tone="err" />{/^(0x)?[0-9a-f]+$/i.test(activateText.trim()) ? "最多 4 位" : "请输入十六进制数"}</span>
        : <DcStatusChip position={slave.position} />}
    </>}
  </Box>;
}

const OverviewPage = memo(function OverviewPage({ slave, status, busy, stateRequestBusy, run, requestState, mappingRevision, openEeprom, registerProfile, onRegisterProfileChange, alLanguage, opCyclePeriodMs, portsCard, syncInvalid, onSyncInvalid }: { syncInvalid: boolean; onSyncInvalid: (invalid: boolean) => void; slave?: SlaveInfo; status: WorkbenchStatus; busy: boolean; stateRequestBusy: boolean; run: Run; requestState: (state: number) => Promise<unknown>; mappingRevision: number; openEeprom: () => void; registerProfile: string; onRegisterProfileChange: (profile: string) => void; alLanguage: AlStatusLanguage; opCyclePeriodMs: number; portsCard?: ReactNode }) {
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
        `ESC 型号已切换为 ${profile}`,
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
  // A code without the ERROR bit is left over from an earlier error.
  const alError = Boolean(slave && (slave.raw_state ?? slave.state) & 0x10);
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
                <Typography className="ov-strong">{alCode === undefined ? "—" : <><span className="mono">{hex(alCode)}</span> · {alError && !alCode ? "从站未说明原因" : alInfo.name}{!alError && !!alCode && slave.raw_state != null && "（非当前错误）"}</>}</Typography>
                <Typography className="ov-pdo-label"><span>过程数据</span>输入<b className="mono">{slave.input_size == null ? "—" : `${slave.input_size} B`}</b><i>·</i>输出<b className="mono">{slave.output_size == null ? "—" : `${slave.output_size} B`}</b></Typography>
                {alError && !!alCode && <>
                  <Typography className="section-label">错误说明</Typography>
                  <div className="ov-fault">{alStatusInfo(alCode).detail}</div>
                </>}
                {warning && <>
                  <Typography className="section-label">EEPROM</Typography>
                  <div className="ov-fault"><i className="led" data-tone="err" />未加载，从站程序不能访问过程数据<span>{warning}</span></div>
                </>}
              </Box>
              <Box className="ov-runtime-actions">
                <Typography className="section-label">状态请求</Typography>
                <StateSelector key={`${status.session_id}:${slaveIdentityKey(slave)}`} state={isSlaveStateUnknown(slave) ? undefined : slave.state} disabled={busy || stateRequestBusy} syncInvalid={syncInvalid} onRequest={requestState} label="从站状态请求" className="overview-state-buttons" />
                <Tooltip title={clearErrorBlocked ? "请先切换到 SAFEOP，再清除错误" : "清除当前从站的状态错误，保持当前状态"}>
                  <span><Button className="overview-clear-error" size="small" variant="outlined" disabled={busy || clearErrorBlocked} onClick={() => run(() => bridgeRequest<SlaveInfo[]>("clear_error", { position: slave.position }, { successText: "已清除状态错误" }), result => result.some(item => item.position === slave.position && isSlaveStateHealthy(item)) ? "已清除状态错误" : undefined)}>清除错误</Button></span>
                </Tooltip>
              </Box>
              <SyncSettingsRow key={`${status.session_id}:${slaveIdentityKey(slave)}:${slave.position}`} slave={slave} periodMs={opCyclePeriodMs} disabled={busy || stateRequestBusy} onInvalid={onSyncInvalid} />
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
                ] as const).map(([label, value]) => <Box className="kv-identity" key={label}><Typography className="section-label">{label}</Typography><Typography variant="body2" className="mono ov-strong" noWrap title={value}>{value}</Typography></Box>)}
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
                  void run(() => bridgeRequest("register_reset", { position: slave.position, profile: registerProfile }), escResetText);
                }}>复位</Button>
              </DialogActions>
            </Dialog>
          </Box>
        </Stack>
      )}
    </>
  );
});

const cycleMetric = (name: string, value: ReactNode, onClick: (event: ReactMouseEvent<HTMLElement>) => void, dialog = false) =>
  <button type="button" className="cycle-metric" disabled={value === undefined} aria-haspopup={dialog ? "dialog" : undefined} onClick={onClick}>{name}<b>{value ?? "—"}</b></button>;

/** Without a cycle the bridge still reads every AL status twice a second, and pages read and write registers. */
function AcyclicMetrics({ slaves, onOpenBus }: { slaves: SlaveInfo[]; onOpenBus: () => void }) {
  const { stats, rates } = useFrameStats(true);
  const answered = slaves.filter(slave => !slave.state_error || slave.state_error_kind === "invalid_state").length;
  // DC synchronisation already sends cyclic frames in SAFEOP.
  const rate = rates?.cyclic === undefined || rates.acyclic === undefined ? undefined : rates.cyclic + rates.acyclic;
  return <div className="cycle-metrics">
    <Tooltip describeChild placement="right" title="读取状态时有应答的从站数 / 从站总数">{cycleMetric("WKC", `${answered}/${slaves.length}`, onOpenBus)}</Tooltip>
    {cycleMetric("WKC 错误", stats?.acyclic_wkc_errors, onOpenBus)}
    {cycleMetric("网络帧", rate === undefined ? undefined : `${rate}/s`, onOpenBus)}
    {cycleMetric("丢帧", stats?.acyclic_lost, onOpenBus)}
  </div>;
}

/** Bus-wide cycle health on every page; TwinCAT keeps the same counters on the master's Online tab. */
function CycleStatus({ running, slaves, positions, busy, onStop, onOpenBus }: { running: boolean; slaves: SlaveInfo[]; positions?: number[] | null; busy: boolean; onStop: () => void; onOpenBus: () => void }) {
  const snapshot = useSyncExternalStore(cycleStore.subscribe, cycleStore.snapshot);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const runId = snapshot?.cycle_run_id;
  useEffect(() => setAnchor(null), [running, runId]);
  const live = running ? snapshot : undefined;
  const wkcMismatch = live && live.actual_wkc !== live.expected_wkc;
  const detail = [positions && positions.length < slaves.length && `${positions.length} / ${slaves.length} 站`, live?.period_us && `${live.period_us / 1000} ms`].filter(Boolean).join(" · ");
  const label = !running ? "周期通信未运行" : wkcMismatch ? "WKC 不符" : live ? "周期通信" : "周期通信运行中";
  const wkcOpen = Boolean(live && anchor);
  const openWkc = (event: ReactMouseEvent<HTMLElement>) => setAnchor(anchor ? null : event.currentTarget.closest<HTMLElement>(".link-card"));
  return <>
    <div className="link-line">
      <span title={running ? undefined : "切换到 OP 后开始"}><i className="led" data-tone={!running ? undefined : wkcMismatch ? "warn" : "ok"} />{label}{running && detail && ` · ${detail}`}</span>
      {running && <Tooltip placement="right" title="停止周期通信，参与通信的从站退到 SAFEOP">
        <span><Button size="small" variant="text" disabled={busy} onClick={onStop}>停止</Button></span>
      </Tooltip>}
    </div>
    {!running && slaves.length > 0 && <AcyclicMetrics slaves={slaves} onOpenBus={onOpenBus} />}
    {running && <div className="cycle-metrics" onKeyDown={event => {
      if (wkcOpen && event.key === "Escape") { event.stopPropagation(); setAnchor(null); }
    }}>
      {cycleMetric("WKC", live && `${live.actual_wkc}/${live.expected_wkc}`, openWkc, true)}
      {cycleMetric("WKC 错误", live?.wkc_error_count, openWkc, true)}
      {cycleMetric("丢帧", live?.lost_frames, onOpenBus)}
      <Tooltip describeChild placement="right" title={live ? "最近 5 秒内发送间隔与周期的最大偏差" : ""}>{cycleMetric("抖动", live && (live.max_jitter_us != null ? `${live.max_jitter_us} µs` : "—"), onOpenBus)}</Tooltip>
      {!!live?.missed_ticks && cycleMetric("漏发", live.missed_ticks, onOpenBus)}
    </div>}
    {/* Beside the card and without a backdrop, so stop stays visible and takes one click. */}
    <Popper open={wkcOpen} anchorEl={anchor} transition placement="right-end" modifiers={[{ name: "offset", options: { offset: [0, 20] } }]} sx={{ zIndex: "popover" }}>{({ TransitionProps }) => <Fade {...TransitionProps}><div>
      <ClickAwayListener onClickAway={event => { if (!(event.target as HTMLElement).closest(".cycle-metric[aria-haspopup]")) setAnchor(null); }}>
      <Paper className="wkc-popover" role="dialog" aria-label="各从站 WKC">
      <div className="wkc-popover-title">各从站 WKC</div>
      <table className="data-table">
        <colgroup><col /><col style={{ width: 96 }} /><col style={{ width: 80 }} /></colgroup>
        <thead><tr><th>从站</th><th>本周期</th><th className="data-number">累计错误</th></tr></thead>
        <tbody>{slaves.map(slave => {
          const wkc = snapshot?.slave_wkc?.[slave.position - 1];
          const name = `${slave.position} · ${slaveDisplayName(slave)}`;
          return <tr className="data-row" key={slave.position}>
            <td title={name}>{name}</td>
            <td className={wkc ? "mono" : "bus-muted"} data-error={Boolean(wkc && wkc.actual !== wkc.expected)}>{wkc ? `${wkc.actual} / ${wkc.expected}` : "未在周期内"}</td>
            <td className="mono data-number">{wkc?.errors ?? "—"}</td>
          </tr>;
        })}</tbody>
      </table>
      </Paper></ClickAwayListener>
    </div></Fade>}</Popper>
  </>;
}

function restoreSidebarWidth(sidebar: HTMLElement | null) {
  const width = localStorage.getItem(SIDEBAR_WIDTH_KEY);
  if (width) sidebar?.style.setProperty("--sidebar-width", width);
}

export default function App() {
  const sidebarOffset = useRef(0);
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
  const [exportNotice, setExportNotice] = useState<DockProgress>();
  const showExported = useCallback((title: string, path: string) => setExportNotice({
    key: `export-${Date.now()}`, running: false, percent: 100, severity: "success", title, detail: path.split(/[\\/]/).at(-1)!,
    actionLabel: "打开导出位置", onDismiss: () => setExportNotice(undefined),
    onAction: () => void revealPath(path).catch(() => setExportNotice({
      key: "reveal-error", running: false, percent: 100, severity: "error", title: "无法打开导出位置", detail: path,
      onDismiss: () => setExportNotice(undefined),
    })),
  }), []);
  const consumeMessages = useCallback((throughId: number) => setMessages(queue => queue.filter(message => message.id > throughId)), []);
  const [settings, setSettings] = useState(false);
  // ESI files in the library folder, used only to show device icons.
  const [esiLibrary, setEsiLibrary] = useState<FixedEsiEntry[]>([]);
  const preopPositions = useRef(new Set<number>());
  const noMailboxPositions = useRef(new Set<number>());
  const pdoReadAttempts = useRef(new Set<string>());
  const [pdoMappings, setPdoMappings] = useState<Record<string, MappingRead>>({});
  const storePdoMapping = useCallback((key: string, version: number, value?: PdoMappingState) => {
    const readAt = typeof value === "object" ? Date.now() : undefined;
    setPdoMappings(current => {
      const entry = current[key];
      if ((entry?.version ?? 0) !== version) return current;
      return { ...current, [key]: { ...entry, version, value, readAt } };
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
  const [messageTriggerHost, setMessageTriggerHost] = useState<HTMLElement | null>(null);
  const [featureGuideOpen, setFeatureGuideOpen] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateState>("idle");
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate>();
  const [updateProgress, setUpdateProgress] = useState({ downloaded: 0, total: 0 });
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [updateError, setUpdateError] = useState<UpdateFailure>();
  const [pendingUpdateReminder, setPendingUpdateReminder] = useState(false);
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
  // Separate from its slave, so the text stays while the menu fades out.
  const [slaveMenuOpen, setSlaveMenuOpen] = useState(false);
  const [quickFlashOpen, setQuickFlashOpen] = useState(() => Boolean(startupEepromPath));
  const [batchMode, setBatchMode] = useState(false);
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
      const reading = { at: Date.now(), value: latest };
      if (latest.dc_state) diagnosticCache.dc = reading;
      if (latest === cycleStore.snapshot()) diagnosticCache.cycle = reading;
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
  const { stateRequestBusy, hardwareBusy, scanning, connecting, configSaveBusy, disconnectHardwareBusy, busyText } = useSyncExternalStore(operationStore.subscribeActivity, operationStore.activitySnapshot);
  const eepromExclusive = isEepromOperation(progress?.operation) && progress!.percent < 100;
  // Most requests finish at once; only a longer wait needs a word.
  const [shownBusyText, setShownBusyText] = useState("");
  useEffect(() => {
    if (!busyText) { setShownBusyText(""); return; }
    const timer = window.setTimeout(() => setShownBusyText(busyText), 300);
    return () => window.clearTimeout(timer);
  }, [busyText]);
  const [syncInvalid, setSyncInvalid] = useState(false);
  const [closeBlocked, setCloseBlocked] = useState(false);
  useEffect(() => {
    if (!eepromExclusive) setCloseBlocked(false);
  }, [eepromExclusive]);
  useEffect(() => {
    const stop = onCloseBlocked(() => setCloseBlocked(true));
    return () => { void stop.then(unlisten => unlisten()); };
  }, []);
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
  const { state: busState, counts: busStateCounts, summary: mixedStates } = busStateSummary(status.slaves);
  const singleSlave = status.slaves.length === 1;
  const stateControlLabel = singleSlave ? "从站 1 状态控制" : "全部从站状态控制";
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
        diagnosticCache.counters.clear();
        if (details.length) messageHistory.append({ operation: "网卡隔离", result: "success", text: "已清零连接前的错误计数", details, context }, true);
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
    setBatchMode(false);
    setSelectedPosition(current => current ?? 1);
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
    if (sessionChanged || !next.connected) curveStore.reset();
    if (sessionChanged) {
      setRegisterProfileOverrides({});
      setEepromReadCache({});
      setEepromResult(undefined);
      preopPositions.current.clear();
      noMailboxPositions.current.clear();
      pdoReadAttempts.current.clear();
      setPdoMappings({});
      coeReadAttempts.current.clear();
      dataViews.current.clear();
      setCoeCache({});
    }
    for (const item of next.slaves) {
      if (isSlaveStateUnknown(item)) continue;
      if (item.state !== 1 && item.state !== 3) noMailboxPositions.current.delete(item.position);
      else if (!noMailboxPositions.current.has(item.position)) {
        noMailboxPositions.current.add(item.position);
        // The empty round reads every value again once the mailbox is back, whichever page is open.
        updateCoeCache(`${next.host_generation}:${next.session_id}:${item.position}`, previous => previous.dictionary ? { dictionary: previous.dictionary, round: {} } : {});
      }
      if (item.state === 2) preopPositions.current.add(item.position);
      else if (preopPositions.current.delete(item.position) && (item.state === 4 || item.state === 8)) {
        mappingChange(`${next.host_generation}:${next.session_id}:${item.position}`, "changed");
      }
    }
  }), [clearCycleSnapshot, mappingChange, updateCoeCache]);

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

  useEffect(() => {
    curveStore.configure = (revision, traces) => {
      const variables = traces.map(({ position, direction, index, subindex, bit_offset }) =>
        ({ position, direction, index, subindex, bit_offset }));
      void run(async () => {
        try {
          await bridgeRequest("set_curve", { revision, variables }, { watch: true });
        } catch (error) {
          if (curveStore.open && curveStore.revision === revision) {
            curveStore.paused = true;
            curveStore.publish();
          }
          throw error;
        }
      });
    };
    return () => { curveStore.configure = undefined; };
  }, [run]);

  const requestSlaveState = useCallback(async (state: number, onError?: (message: string) => void, target = slave) => {
    if (!target) return;
    return run(async () => {
      try {
        return await bridgeRequest<SlaveInfo[]>("request_state", { position: target.position, state, ...stateRequestParams([target], state, opCyclePeriodMs) }, {
          successText: `从站 ${target.position} 已切换到 ${stateLabel(state)}`,
        });
      } catch (error) {
        if (!onError) throw error;
        onError(error instanceof BridgeRequestError ? error.message : `切换到 ${stateLabel(state)} 失败，请检查连接后重试`);
      }
    }, undefined, [target.position]);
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
    setAdapterLoadError(items.length ? undefined : NO_ADAPTER);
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
        void bridgeRequest<Environment>("diagnostic_environment").then(value => {
          diagnosticCache.environment = { at: Date.now(), value };
        }, error => console.error("无法读取诊断环境", error));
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
      if (event.kind === "coe_emergency") messageHistory.append(emergencyHistory(event.data as CoeEmergency));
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
      if (event.kind === "curve_batch") curveStore.append(event.data as CurveBatch);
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
            // A rescan keeps the old list, so its cached values never appear under a new name.
            slaves: current.slaves.length ? current.slaves : discovered,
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
          if (previous?.batchPosition !== undefined) {
            return { ...next, batchPosition: previous.batchPosition, percent: calculated, cancellable: false };
          }
          if (previous?.percent === 100 && previous.tone !== "info") return previous;
          return { ...next, phase: next.stage, detail: "", stage: labels[next.stage] ?? next.stage, percent: Math.max(previous?.percent ?? 0, calculated), tone: "info" };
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
        // A failed restore announces itself through its history entry.
        if (result && !result.restore_error) setMessage({ text: "已断开网卡", severity: "success", record: false });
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
        throw new Error("网卡隔离服务未启用，请检查服务状态");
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
          setMessage({ text: `发现新版本 v${update.version}，可在“设置 → 通用”查看`, severity: "info" });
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
      closeUpdateDialog();
    } catch {
      setMessage({ text: "无法保存设置，请点右上角关闭", severity: "error" });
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
    setSlaveMenuOpen(false);
    let stage: UpdateStage = "preparing";
    let stoppingCycle = false;
    try {
      const current = await bridgeRequest<WorkbenchStatus>("status");
      if (current.cycle_running) {
        stoppingCycle = true;
        await bridgeRequest("stop_cycle", {}, { successText: "周期通信已停止" });
        stoppingCycle = false;
      }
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
      setUpdateError({ stage, message: stoppingCycle ? "停止通信失败，请先断开网卡" : error instanceof Error ? error.message : String(error) });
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
    // The states are read again after the scan; that read can fail on its own.
    const unread = currentBusSnapshot()?.slaves.filter(isSlaveStateUnknown) ?? [];
    if (found?.length && unread.length) setMessage({ text: `发现 ${found.length} 个从站，没有读到状态，请到概览点“刷新状态”`, severity: "warning" });
    else if (found?.length && found.every(slave => isSlaveStateHealthy(slave) && !slave.scan_errors?.length)) setMessage({ text: `扫描完成，发现 ${found.length} 个从站`, severity: "success", record: false });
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
    // The menu is 210 px wide and must not open under the window buttons.
    const underWindowButtons = isTauri && event.clientX + 212 > window.innerWidth - 138;
    setSlaveContextMenu({ mouseX: event.clientX + 2, mouseY: Math.max(event.clientY - 6, underWindowButtons ? 56 : 0), position });
    setSlaveMenuOpen(true);
  };

  const openSlaveEeprom = () => {
    if (slaveContextMenu) setSelectedPosition(slaveContextMenu.position);
    setSlaveMenuOpen(false);
    setBatchMode(false);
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
      result => {
        if (cancelled) return;
        diagnosticCache.topology = { at: Date.now(), value: result };
        setTopologyRead({ session: busSession, topology: result });
      },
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
      async () => {
        const result = await bridgeRequest<{ cleared: number[] }>("clear_counters", positions === undefined ? {} : { positions }, {
          successText, ...(positions?.length === 1 ? { position: positions[0] } : {}),
        });
        for (const position of result.cleared) diagnosticCache.counters.delete(position);
        return result;
      },
      successText,
    );
  }, [run]);
  const clearFrameStats = useCallback(() => run(
    async () => {
      const value = await bridgeRequest<FrameStats>("clear_frame_stats", {}, { successText: "已清零主站帧统计" });
      diagnosticCache.frames = { at: Date.now(), value };
      return value;
    }, "已清零主站帧统计",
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
      enabled={busMonitoring} adapterName={adapterName} running={status.cycle_running} selectedPosition={selectedPosition} menuPosition={slaveMenuOpen ? slaveContextMenu?.position : undefined} alLanguage={alLanguage}
      onSelect={setSelectedPosition} onOpenOverview={openBusSlave} onSlaveMenu={openSlaveContextMenu} onClear={clearBusCounters} onClearFrameStats={clearFrameStats} onRefresh={refreshTopology}
      onBatchFlash={() => { setBatchMode(true); setQuickFlashOpen(true); }}
      actionsHost={actionsHost} busy={busy || stateRequestBusy} />;
    if (page === "overview") return <OverviewPage key={eepromReadCacheKey} {...props} status={status} busy={busy} stateRequestBusy={stateRequestBusy} syncInvalid={syncInvalid} onSyncInvalid={setSyncInvalid} requestState={requestSlaveState} mappingRevision={mappingRevision} openEeprom={() => navigate("eeprom")} registerProfile={registerProfile} alLanguage={alLanguage} opCyclePeriodMs={opCyclePeriodMs} onRegisterProfileChange={changeRegisterProfile}
      portsCard={slave && <SlavePortsCard key={`${countersKey}:${slave.position}`} position={slave.position} node={topology?.slaves.find(node => node.position === slave.position)}
        topologyError={topologyError} connections={portConnections} enabled={busMonitoring} busy={busy || stateRequestBusy} onClear={clearBusCounters} />} />;
    if (page === "process") {
      const mappingKey = `${status.host_generation}:${status.session_id}:${slave?.position}`;
      const entry = pdoMappings[mappingKey];
      const version = entry?.version ?? 0;
      return <ProcessDataPage key={mappingKey} {...props} status={status} actionsHost={actionsHost} onExported={showExported}
        busy={busy || stateRequestBusy} requestState={requestSlaveState}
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
      return <CoePage key={`${cacheKey}:${selectedSlaveKey}`} {...props} busy={busy || stateRequestBusy} requestState={requestSlaveState} scanning={scanning} notify={setMessage} actionsHost={actionsHost} cacheKey={cacheKey}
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
      return <RegistersPage key={`${status.host_generation}:${status.session_id}:${selectedSlaveKey}:${profile}`} {...props} actionsHost={actionsHost} onError={reportRegisterError} registerProfile={profile} onOfflineProfileChange={value => { setOfflineRegisterProfile(value); localStorage.setItem("benchcat-registers:offline-profile", value); }}
        busy={busy || stateRequestBusy} cycleRunning={status.cycle_running} deviceOperationsBlocked={updating || !status.connected} sessionContext={`${status.host_generation}:${status.session_id}`} />;
    }
    return <EepromPage key={eepromReadCacheKey} {...props} status={status} progress={progress} setProgress={setProgress} readResult={eeprom} configurationChanged={Boolean(slave?.eeprom_written && !slave.eeprom_prefix)} setReadResult={setSelectedEepromReadResult} operationResult={eepromResult && eepromResult.position === slave?.position ? eepromResult.result : undefined} onOperationResult={showEepromResult} initialSelection={eepromDetailSelection} onInitialSelectionConsumed={consumeEepromDetailSelection} autoResetEsc={eepromAutoReset} onAutoResetChange={changeEepromAutoReset} fileDropEnabled={!quickFlashOpen} deviceOperationsBlocked={updating} requestState={requestSlaveState} stateRequestBlocked={busy || stateRequestBusy} />;
  }, [page, syncInvalid, actionsHost, pdoMappings, storePdoMapping, mappingChange, coeCache, updateCoeCache, changeRegisterProfile, registerProfile, offlineRegisterProfile, selectedSlaveKey, selectedPosition, slave, status, progress, mappingRevision, navigate, eepromExclusive, run, reportRegisterError, scanning, setMessage, busy, stateRequestBusy, requestSlaveState, updating, alLanguage, opCyclePeriodMs, eepromAutoReset, changeEepromAutoReset, quickFlashOpen, eeprom, eepromResult, showEepromResult, eepromReadCacheKey, eepromDetailSelection, setSelectedEepromReadResult, consumeEepromDetailSelection, busSession, busMonitoring, topology, topologyError, portConnections, branchLevels, adapterName, openBusSlave, clearBusCounters, clearFrameStats, refreshTopology]);

  // Like TwinCAT's ESI cache lookup: vendor and product code must match; the same revision is preferred.
  const slaveIcon = (item: SlaveInfo) => {
    if (item.identity_valid === false) return undefined;
    const matches = esiLibrary.filter((entry) => entry.icon && entry.vendor_id === item.identity.vendor_id && entry.product_code === item.identity.product_code);
    return (matches.find((entry) => entry.revision === item.identity.revision) ?? matches[0])?.icon;
  };
  const fillPage = (page === "eeprom" && hasSlaves) || page === "registers" || page === "process" || page === "coe";
  const scanningNow = bridgeStarting || adaptersLoading || scanning || (connecting && !disconnecting);
  const showScanState = !hasSlaves && page !== "registers";
  const [adapterErrorTitle, ...adapterErrorDetails] = adapterLoadError?.split("，") ?? [];
  const scanState = bridgeAvailable && adapterLoadError ? <div className="empty-state scan-empty" role="alert">
    <ChipIcon />
    <strong>{adapterErrorTitle}</strong>
    <span>{adapterErrorDetails.join("，") || "请重新加载网卡"}</span>
    <Button variant="contained" size="small" disabled={adaptersLoading || eepromExclusive || busy} onClick={() => reloadAdaptersRef.current()}>重新加载网卡</Button>
  </div> : (scanningNow || (bridgeAvailable && displayedAdapter)) &&
    <ScanEmptyState status={status} adapter={displayedAdapter} adapters={adapters} attempts={scanAttempts}
      scanning={scanningNow} disabled={busy || eepromExclusive || status.cycle_running} onConnect={connect} onScan={scan} />;

  return <Box sx={{ display: "flex", height: "100vh", bgcolor: "background.default" }}>
    {isTauri && <WindowControls />}
    <Box component="aside" className="app-sidebar" ref={restoreSidebarWidth}>
      <div className="sidebar-divider"
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          event.preventDefault();
          const grip = event.currentTarget;
          sidebarOffset.current = event.clientX - grip.parentElement!.offsetWidth;
          grip.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.parentElement!.style.setProperty("--sidebar-width", `${event.clientX - sidebarOffset.current}px`);
          }
        }}
        onLostPointerCapture={event => {
          // Keep the clamped width even if the pointer was released outside the window.
          const sidebar = event.currentTarget.parentElement!;
          const width = `${sidebar.offsetWidth}px`;
          sidebar.style.setProperty("--sidebar-width", width);
          localStorage.setItem(SIDEBAR_WIDTH_KEY, width);
        }}
        onDoubleClick={event => {
          event.currentTarget.parentElement!.style.removeProperty("--sidebar-width");
          localStorage.removeItem(SIDEBAR_WIDTH_KEY);
        }} />
      <div className="sidebar-brand" data-tauri-drag-region="deep"><img src={appIconUrl} alt="" />BenchCAT{previewMode && <Chip size="small" variant="outlined" label="预览" />}</div>
      <List component="nav" aria-label="页面" disablePadding>{pages.map(item => <ListItemButton key={item.key} className="sidebar-item" selected={page === item.key}
        disabled={(updateState === "preparing" && item.key !== page) || (eepromExclusive && item.key !== "eeprom")} onClick={() => navigate(item.key)}>
        {item.icon}<span className="sidebar-item-name">{item.label}</span>
      </ListItemButton>)}</List>
      <div className="sidebar-head">
        <span>{status.slaves.length > 1 ? `全部从站（${status.slaves.length}）` : status.slaves.length ? "从站（1）" : "从站"}</span>
        {scanning ? <span className="sidebar-busy" role="status"><CircularProgress size={12} color="inherit" />正在扫描…</span>
          : eepromExclusive ? <span className="sidebar-busy">{progress?.operation === "eeprom-flash" ? `正在烧录从站 ${progress.batchPosition ?? selectedPosition}` : "EEPROM 操作进行中"}</span>
          : shownBusyText ? <span className="sidebar-busy" role="status"><CircularProgress size={12} color="inherit" />{shownBusyText}</span>
          : status.connected && <Tooltip placement="right" title={status.cycle_running ? "请先停止周期通信，再扫描" : "扫描从站"}><span>
            <IconButton aria-label="扫描" size="small" disabled={!bridgeAvailable || adaptersLoading || busy || status.cycle_running} onClick={scan}>{lineIcons.scan}</IconButton>
          </span></Tooltip>}
      </div>
      {status.connected && hasSlaves && <Tooltip placement="right" title={busStateBlockedReason || (syncInvalid ? "同步参数有误，改好后才能切换到 SAFEOP 和 OP" : "") || `${stateControlLabel} · 当前 ${mixedStates || (busState === undefined ? "未知状态" : stateLabel(busState))}`}>
        <span className="sidebar-states">
          <StateSelector key={status.session_id} state={busState} counts={busStateCounts} disabled={Boolean(busStateBlockedReason)} syncInvalid={syncInvalid} onRequest={singleSlave ? requestSlaveState : requestBusState} label={stateControlLabel} />
        </span>
      </Tooltip>}
      <List className="slave-list" aria-label="从站" disablePadding data-compact={status.slaves.length > 8}>{status.slaves.map((item) => {
        const eepromWarning = item.eeprom_status != null && (item.eeprom_status & 0x1000) ? eepromDiagnostics(item).warning : "";
        const { shortState, stateTone } = busSlaveStatus(item);
        const name = slaveDisplayName(item);
        const branchLevel = branchLevels.get(item.position) ?? 0;
        return <ListItemButton className="sidebar-item slave-item" data-menu-target={slaveMenuOpen && slaveContextMenu?.position === item.position || undefined} style={branchLevel ? { paddingLeft: 10 + 12 * branchLevel } : undefined} disabled={eepromExclusive} key={item.position} selected={item.position === selectedPosition} onClick={() => page === "bus" ? openBusSlave(item.position) : setSelectedPosition(item.position)} onContextMenu={(event) => openSlaveContextMenu(event, item.position)}>
          <span className="mono slave-item-position">{item.position}</span>
          <EsiIcon icon={slaveIcon(item)} />
          <span className="sidebar-item-name" title={name}>{name}</span>
          {eepromWarning && <span className="slave-item-warning" role="img" aria-label="EEPROM 未加载" title={`EEPROM 未加载，${eepromWarning}`}>{lineIcons.warning}</span>}
          <span className={shortState === "未知" ? "slave-item-state" : "mono slave-item-state"} data-tone={stateTone} title={slaveStateLabel(item)}>{shortState}</span>
        </ListItemButton>;
      })}
        {bridgeAvailable && !status.slaves.length && !scanningNow && (status.connected || adapters.length > 0) && <li className="sidebar-note">{!status.connected ? "连接网卡后自动扫描" : !status.last_scan ? "需要重新扫描" : status.last_scan.link_up === false ? "网卡没有链路" : "未扫描到从站"}</li>}
      </List>
      <div className="link-card">
        {!bridgeAvailable ? <>
          <div className="link-line"><span><i className="led" data-tone={bridgeStarting ? "busy" : "err"} />{bridgeStarting ? "正在启动通信服务…" : bridgeExit ? "通信服务已停止" : "通信服务不可用"}</span></div>
          {!bridgeStarting && <div className="link-note">请重启软件</div>}
        </> : status.connected ? <>
          <CycleStatus running={status.cycle_running} slaves={status.slaves} positions={status.cycle_positions} busy={busy || stateRequestBusy} onStop={stopCycle} onOpenBus={() => navigate("bus")} />
          <div className="link-line">
            <span title={adapterName}>{linkDisconnected ? <><i className="led" data-tone="err" />网卡没有链路</> : shortAdapterName(adapterName)}</span>
            <Button size="small" variant="text" disabled={eepromExclusive || disconnectBusy} onClick={() => connect(adapter)}>断开</Button>
          </div>
        </> : <>
          <div className="link-line"><span><i className="led" data-tone={scanningNow ? "busy" : undefined} />{connecting ? "正在连接…" : scanningNow ? "正在扫描…" : adapterLoadError === NO_ADAPTER ? "未找到可用网卡" : adapterLoadError && !adapters.length ? "网卡列表加载失败" : "网卡未连接"}</span></div>
          {adapterLoadError === NO_ADAPTER && <div className="link-note">请确认网卡已启用</div>}
          {adapters.length > 0 ? <>
            <Select size="small" fullWidth displayEmpty title={adapterName} inputProps={{ "aria-label": "网卡" }} renderValue={() => shortAdapterName(adapterName)} value={adapter} disabled={adaptersLoading || eepromExclusive || busy} onChange={(event) => selectAdapter(event.target.value)}>
              {adapters.map((item) => <MenuItem value={item.name} key={item.name}>{item.description || item.name}</MenuItem>)}
            </Select>
            <Button fullWidth variant="contained" disabled={eepromExclusive || busy || adaptersLoading || !adapter} onClick={() => connect(adapter)}>连接</Button>
          </> : adapterLoadError && <Button fullWidth variant="outlined" disabled={adaptersLoading || eepromExclusive || busy} onClick={() => reloadAdaptersRef.current()}>重新加载网卡</Button>}
        </>}
      </div>
      <div className="sidebar-foot">
        <Button variant="text" onClick={() => setSettings(true)}>{lineIcons.settings}设置</Button>
        <Button variant="text" onClick={() => setFeatureGuideOpen(true)}>{lineIcons.guide}导览</Button>
        <Box component="span" ref={setMessageTriggerHost} sx={{ display: "contents" }} />
      </div>
    </Box>
    <Box sx={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
      {/* One header for every page: page name, selected slave, and page-level actions. */}
      <Box className="page-header" data-tauri-drag-region="deep">
        <Typography component="h1" className="page-header-title">{pageTitles[page]}</Typography>
        {page !== "bus" && slave && <>
          <Typography noWrap className="page-header-slave" onContextMenu={(event) => openSlaveContextMenu(event, slave.position)} title={slaveDisplayName(slave)}><EsiIcon icon={slaveIcon(slave)} /><span className="sidebar-item-name">从站 {slave.position} · {slaveDisplayName(slave)}</span></Typography>
          {page !== "overview" && (isSlaveStateUnknown(slave) ? <UnknownStateChip /> : page === "registers" && slave.state === 1 ? null : <StateChip state={slave.state} error={Boolean((slave.raw_state ?? slave.state) & 0x10)} />)}
        </>}
        {page === "registers" && !slave && <Typography className="page-header-slave">未连接从站 · 只能查看说明</Typography>}
        {(hasSlaves || page === "registers") && <Box className="page-header-actions">
          {page === "overview" && <Button size="small" variant="outlined" disabled={busy} onClick={() => run(refreshStates)}>刷新状态</Button>}
          <Box component="span" ref={setActionsHost} sx={{ display: "contents" }} />
        </Box>}
      </Box>
      <Box className="page-alerts">
        {bridgeAvailable && adapterLoadError && !showScanState && <Alert severity="error" action={<Button color="inherit" size="small" disabled={!bridgeAvailable || adaptersLoading || eepromExclusive || busy} onClick={() => reloadAdaptersRef.current()}>重新加载网卡</Button>}>{adapterLoadError}</Alert>}
        {bridgeAvailable && linkDisconnected && <Alert severity="error">网卡没有链路，请检查网线和从站电源</Alert>}
        {bridgeAvailable && networkIsolation && !isolationDismissed && !status.isolated
          && ((status.connected && isolationInfo?.enabled && (!isolationInfo.installed || !isolationInfo.authorized)) || (isolationRetry && isolationRetry === adapter)) &&
          <Alert severity="warning" action={<Stack direction="row" alignItems="center" spacing={0.5}>
            <Tooltip title={status.cycle_running ? "请先停止周期通信" : ""}><span>
              <Button color="inherit" size="small" disabled={busy || disconnectBusy || eepromExclusive || status.cycle_running} onClick={() => void autoIsolate()}>{isolationBusy ? "隔离中…" : "自动隔离"}</Button>
            </span></Tooltip>
            <IconButton color="inherit" size="small" aria-label="关闭" onClick={() => setIsolationDismissed(true)}><CloseIcon fontSize="small" /></IconButton>
          </Stack>}>Windows 协议会干扰 EtherCAT，可自动隔离（{isolationRetry === adapter ? "" : "需要管理员授权，"}会重新连接一次）</Alert>}
        {!bridgeStarting && !bridgeAvailable && <Alert severity="error">{bridgeExit ? "通信服务已停止" : "通信服务不可用"}，请重启软件</Alert>}
      </Box>
      <Box component="main" sx={{ flex: 1, minWidth: 0, minHeight: 0, overflow: fillPage ? "hidden" : "auto", scrollbarGutter: "stable", p: "4px 6px 16px 16px" }}><Box sx={{ width: "100%", maxWidth: 1840, mx: "auto", ...(fillPage ? { height: "100%", minHeight: 0, display: "flex", flexDirection: "column" } : {}) }}>{showScanState ? scanState : content}</Box></Box>
      <MessageHistoryPanel onExported={showExported} collect={() => collectDiagnostics(currentBusSnapshot() ?? status, adapters, pdoMappings)}
        triggerHost={messageTriggerHost} messages={messages} onMessagesConsumed={consumeMessages} progress={!updateDialogOpen && updating ? {
        key: "online-update", title: `正在更新到 v${availableUpdate?.version}`, severity: "info", running: true,
        detail: updateProgressText(updateState, updateProgress), percent: updatePercent(updateState, updateProgress),
        actionLabel: "查看", onAction: () => setUpdateDialogOpen(true),
      } : progress && !isEepromOperation(progress.operation) ? {
        key: `${progress.operation}:${progress.percent < 100 ? "running" : `finished:${progress.tone}`}`,
        title: progress.stage, detail: progress.detail, severity: progress.tone ?? "info", percent: progress.percent, running: progress.percent < 100,
        actionLabel: "取消", onAction: progress.percent < 100 && progress.cancellable !== false ? () => { void bridgeRequest("cancel"); } : undefined,
        onDismiss: () => setProgress(undefined),
      } : exportNotice} />
    </Box>
    <Menu
      open={slaveMenuOpen}
      onClose={() => setSlaveMenuOpen(false)}
      anchorReference="anchorPosition"
      anchorPosition={slaveContextMenu ? { top: slaveContextMenu.mouseY, left: slaveContextMenu.mouseX } : undefined}
      slotProps={{ paper: { sx: { minWidth: 210 } } }}
    >
      <MenuItem onClick={openSlaveEeprom}>
        <ListItemIcon>{lineIcons.eeprom}</ListItemIcon>
        <ListItemText primary="烧录 XML" />
      </MenuItem>
    </Menu>
    <QuickEepromFlashDialog open={quickFlashOpen} batchMode={batchMode && status.slaves.length >= 2} onBatchMode={setBatchMode}
      onFlashStart={position => {
        const key = `${status.host_generation}:${status.session_id}:${position}`;
        setEepromReadCache(current => ({ ...current, [key]: undefined }));
        setEepromResult(undefined);
      }}
      slave={slave} onSelectSlave={setSelectedPosition} initialSource={quickFlashSource} onInitialSourceConsumed={consumeQuickFlashSource} onBusyChange={setQuickFlashBusy} status={status} progress={progress} autoResetEsc={eepromAutoReset} setProgress={setProgress} requestState={requestSlaveState} stateRequestBlocked={busy || stateRequestBusy} onClose={() => { setQuickFlashOpen(false); setQuickFlashSource(undefined); }} onOpenDetails={(selection) => { setQuickFlashOpen(false); setEepromDetailSelection(selection); navigate("eeprom"); }} />
    <Dialog open={closeBlocked} onClose={() => setCloseBlocked(false)} fullWidth maxWidth="xs">
      <DialogTitle>正在烧录 EEPROM</DialogTitle>
      <DialogContent><Typography fontSize={13}>请等烧录完成后再关闭软件，否则 EEPROM 只会写入一半</Typography></DialogContent>
      <DialogActions><Button variant="contained" onClick={() => setCloseBlocked(false)}>知道了</Button></DialogActions>
    </Dialog>
    {settings &&
      <SettingsDialog onClose={() => setSettings(false)} alLanguage={alLanguage} onLanguageChange={value => { setAlLanguage(value); window.localStorage.setItem(AL_LANGUAGE_KEY, value); }} opCyclePeriodMs={opCyclePeriodMs} onOpCyclePeriodChange={value => { setOpCyclePeriodMs(value); window.localStorage.setItem(OP_CYCLE_PERIOD_KEY, String(value)); }} autoCheckUpdates={autoCheckUpdates} onAutoCheckChange={enabled => { setAutoCheckUpdates(enabled); window.localStorage.setItem(AUTO_UPDATE_KEY, String(enabled)); }} networkIsolation={networkIsolation} isolationNotice={settingsIsolationNotice} isolationBusy={isolationBusy} isolationActionDisabled={busy || disconnectBusy || eepromExclusive || status.cycle_running} isolationActionHint={status.cycle_running ? "请先停止周期通信" : ""} onAuthorizeIsolation={() => void autoIsolate()} onNetworkIsolationChange={enabled => { setNetworkIsolation(enabled); window.localStorage.setItem(NETWORK_ISOLATION_KEY, String(enabled)); }} updateState={updateState} checkError={updateError?.stage === "checking" ? updateFailureMessage(updateError) : undefined} updating={updating} availableVersion={availableUpdate?.version} visit={visit} checkUpdate={checkUpdate} onShowUpdate={() => { setPendingUpdateReminder(false); setUpdateDialogOpen(true); }} />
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
      onDownloadPage={() => visit(DOWNLOAD_URL)}
    />
  </Box>;
}

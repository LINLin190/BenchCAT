import { EepromTag } from "./OverviewEeprom";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Alert,
  Box,
  Button,
  Card,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  LinearProgress,
  MenuItem,
  Select,
  Stack,
  Switch,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { MemoryRounded, SaveAltRounded, EditRounded, FolderOpenRounded } from "@mui/icons-material";
import { operationStore } from "./operationStore";
import { EepromDataView } from "./EepromDataView";
import { messageTime } from "./messageHistory";
import { EepromSources } from "./EepromSources";
import type { ImageSnapshot } from "./eepromViewModel";
import { BridgeRequestError, bridgeRequest, onFileDrop, pickDirectory, pickFile, revealPath } from "./api";
import {
  decodeConfigData,
  resetCycleBlocker,
  isBinFile,
  loadRecentEsi,
  normalizeConfigData,
  sameEepromSource,
  writeRecentEsi,
  type EepromBinTarget,
  type FixedEsiEntry,
} from "./eepromConfig";
import { useEepromSafeOp, type EepromDetailSelection, type EepromProgressState, type RequestSlaveState } from "./QuickEepromFlashDialog";
import type { EsiDevice, SlaveInfo, WorkbenchStatus } from "./types";
import { hex } from "./types";
import { EmptyState, EsiIcon, TargetIdentity, esiDeviceDisplayName, esiDeviceSelectionLabel, slaveDisplayName, slaveIdentityKey } from "./pageShared";
type Run = <T>(operation: () => Promise<T>, success?: string) => Promise<T | undefined>;
const isEepromOperation = (operation?: string) => Boolean(operation?.startsWith("eeprom"));

interface EsiResult { document_id: string; path: string; sha256: string; vendor_id: number; vendor_name: string; devices: EsiDevice[] }
interface TargetResult { target_id: string; size: number; sha256: string; supported: string[]; omitted: string[]; device: EsiDevice; original_config_data?: string; effective_config_data?: string }
type ProgressState = EepromProgressState;
interface EepromComparisonResult { equal: boolean; differing_bytes: number; first_difference?: number | null; target_sha256: string; readback_sha256: string }
export interface EepromReadResult extends ImageSnapshot { data: string; size: number; sha256: string; read_at: string; sii_valid: boolean; sii_error?: string; identity?: { vendor_id: number; product_code: number; revision: number; serial_number: number }; category_count?: number; categories?: number[]; end_offset?: number; comparison?: EepromComparisonResult }
interface EepromFlashDetails { bytes_read_back: number; words_written: number; comparison: EepromComparisonResult; sii_valid: boolean; semantic_valid: boolean | null; image_verification: string; reset_sequence?: boolean[] | null; rediscovered?: boolean | null; reload_verified?: boolean | null; reload_error?: string | null }
interface EepromFlashPayload { success: boolean; result: EepromFlashDetails; slaves: SlaveInfo[] }
export interface EepromOperationResult { title: string; severity: "success" | "warning" | "error" | "info"; payload?: EepromFlashPayload; error?: string }
interface EepromSourceState {
  esi?: EsiResult; bin?: EepromBinTarget; ordinal: number; target?: TargetResult;
  configData: string; configDraft?: string; generatedConfig: string; targetContext: string; generationError: string;
}
const sourceCache = new Map<string, EepromSourceState>();
let sourceSession = "";

function deviceRevision(device: EsiDevice): number {
  return Number(device.revision ?? device.revision_number ?? 0);
}

function deviceConfigData(device?: EsiDevice): string {
  const value = typeof device?.config_data === "string" ? device.config_data : "";
  return normalizeConfigData(value).formatted ?? "";
}

/** Align current and target facts, and mark only known differing configuration bytes. */
function EepromSummaryColumn({ title, tag, rows, config, configLabel, configTag, compareConfig, placeholder, configInput, configAction, configNotice, configError, emptyState, headerActions, warning, footer, dragOver }: {
  title: string; tag?: ReactNode; rows: { label: string; value: ReactNode }[];
  config: string; configLabel?: string; configTag?: ReactNode; compareConfig?: string; placeholder: string;
  configInput?: ReactNode; configAction?: ReactNode; configNotice?: string; configError?: string; emptyState?: ReactNode;
  headerActions?: ReactNode; warning?: ReactNode; footer?: ReactNode; dragOver?: boolean;
}) {
  const parsed = normalizeConfigData(config);
  const comparison = normalizeConfigData(compareConfig ?? "");
  const decoded = decodeConfigData(config);
  return <Card className="eeprom-summary" variant="outlined" sx={dragOver ? { borderColor: "primary.main", bgcolor: "var(--bc-accent-soft)" } : undefined}>
    <Stack direction="row" className="eeprom-summary-head">
      <Typography fontSize={13.5} fontWeight={600} noWrap>{title}</Typography>{tag}
      {headerActions && <Box sx={{ flex: 1 }} />}
      {dragOver && <Typography variant="caption" color="primary.main" aria-live="polite" sx={{ whiteSpace: "nowrap" }}>松开以加载 XML/BIN</Typography>}
      {headerActions}
    </Stack>
    {warning}
    {/* An unloaded target replaces all placeholder facts and configuration bytes. */}
    {emptyState ?? <><Box sx={{ px: 2, py: 0.5 }}>{rows.map((row) => <Box key={row.label} className="eeprom-summary-row"><Typography variant="caption" color="text.secondary">{row.label}</Typography><Box className="eeprom-summary-value">{row.value}</Box></Box>)}</Box>
    <Box className="eeprom-config-summary" sx={footer ? { borderRadius: 0 } : undefined}>
      <Stack direction="row" alignItems="center" gap={1} sx={{ height: 18 }}><Typography variant="caption" color="text.secondary" fontWeight={400}>{configLabel ?? (parsed.bytes ? `ConfigData · ${parsed.bytes.length} B` : "ConfigData")}</Typography>{configTag}</Stack>
      <Stack direction="row" gap={1} alignItems="center" className="eeprom-config-row" sx={{ mt: 0.5 }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>{configInput ?? <Box className="mono eeprom-config-bytes">{parsed.bytes ? parsed.bytes.map((byte, index) => <span key={index} className={comparison.bytes?.[index] !== undefined && comparison.bytes[index] !== byte ? "value-different" : undefined}>{byte.toString(16).toUpperCase().padStart(2, "0")}</span>) : <Typography variant="body2" color="text.secondary">{placeholder}</Typography>}</Box>}</Box>
        {configAction}
      </Stack>
      <Typography variant="caption" color={configError ? "error" : "text.secondary"} role={configError ? "alert" : undefined} sx={{ display: "flex", gap: 2, mt: 0.5, minHeight: 20 }}>
        {configError || <><span>{decoded ? `PDI ${hex(decoded.pdiCode, 2)} · ${decoded.pdiLabel}` : "PDI —"}</span>{configNotice && <span>{configNotice}</span>}</>}
      </Typography>
    </Box></>}
    {footer && <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ px: 2, py: 1.25, borderTop: "1px solid var(--bc-line-soft)", "& .MuiButton-root": { height: 28, minHeight: 28, py: 0 } }}>{footer}</Stack>}
  </Card>;
}

interface EepromPageProps {
  slave?: SlaveInfo;
  status: WorkbenchStatus;
  progress?: ProgressState;
  setProgress: (value?: ProgressState) => void;
  run: Run;
  readResult?: EepromReadResult;
  configurationChanged: boolean;
  setReadResult: (value?: EepromReadResult) => void;
  operationResult?: EepromOperationResult;
  onOperationResult: (position?: number, result?: EepromOperationResult) => void;
  initialSelection?: EepromDetailSelection;
  onInitialSelectionConsumed: () => void;
  autoResetEsc: boolean;
  onAutoResetChange: (value: boolean) => void;
  fileDropEnabled: boolean;
  deviceOperationsBlocked: boolean;
  requestState: RequestSlaveState;
  stateRequestBlocked: boolean;
}

// ConfigData drafts are written to the selected XML only after an explicit save.
export const EepromPage = memo(function EepromPage({ slave, status, progress, setProgress, run, readResult, configurationChanged, setReadResult, operationResult, onOperationResult, initialSelection, onInitialSelectionConsumed, autoResetEsc, onAutoResetChange, fileDropEnabled, deviceOperationsBlocked, requestState, stateRequestBlocked }: EepromPageProps) {
  const sessionKey = `${status.host_generation}:${status.session_id}`;
  const contextKey = `${sessionKey}:${slaveIdentityKey(slave)}`;
  const savedSource = useRef(sourceSession === sessionKey ? sourceCache.get(contextKey) : undefined);
  const restoredTargetAttempted = useRef(false);
  const [esi, setEsi] = useState<EsiResult | undefined>(savedSource.current?.esi);
  const [bin, setBin] = useState<EepromBinTarget | undefined>(savedSource.current?.bin);
  const [ordinal, setOrdinal] = useState(savedSource.current?.ordinal ?? -1);
  const [target, setTarget] = useState<TargetResult | undefined>(savedSource.current?.target);
  const flashTarget = bin ?? target;
  const [generationError, setGenerationError] = useState(savedSource.current?.generationError ?? "");
  const [backupPath, setBackupPath] = useState("");
  const [readLength, setReadLength] = useState("");
  const [readRange, setReadRange] = useState<"device" | "target" | "custom">();
  const [configDraft, setConfigDraft] = useState(savedSource.current?.configDraft);
  const configEditing = configDraft !== undefined;
  const [configSaving, setConfigSaving] = useState(false);
  const [configSaveError, setConfigSaveError] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  // Resolve one explicit range for both reading and exporting; never silently fall back.
  const effectiveRange = readRange ?? (slave?.eeprom_capacity != null ? "device" : flashTarget ? "target" : "custom");
  const capacity = effectiveRange === "device" ? slave?.eeprom_capacity ?? undefined
    : effectiveRange === "target" ? flashTarget && flashTarget.size + flashTarget.size % 2
    : readLength.trim() ? Number(readLength) : undefined;
  const invalidReadLength = capacity !== undefined && (!Number.isInteger(capacity) || capacity < 2 || capacity > 131072 || capacity % 2 !== 0);
  const readLengthRequired = capacity === undefined;
  const readLengthHint = invalidReadLength ? "请输入 2–131072 范围的偶数"
    : readLengthRequired ? effectiveRange === "device" ? "声明容量未知，请选择其他范围" : effectiveRange === "target" ? "请先选择 XML/BIN 目标" : "请填写读取长度" : "";
  const fullSiiRead = readResult?.size === slave?.eeprom_capacity;
  const [recentEsi, setRecentEsi] = useState(loadRecentEsi);
  // Refresh records changed by quick programming when its dialog closes.
  useEffect(() => { if (fileDropEnabled) setRecentEsi(loadRecentEsi()); }, [fileDropEnabled]);
  const [configData, setConfigData] = useState(savedSource.current?.configData ?? "");
  const setOperationResult = useCallback((result?: EepromOperationResult) => onOperationResult(slave?.position, result), [onOperationResult, slave?.position]);
  const generationRequestRef = useRef(0);
  const loadRequestRef = useRef(0);
  const generatedConfigRef = useRef(savedSource.current?.generatedConfig ?? "");
  const targetContextRef = useRef(savedSource.current?.targetContext ?? "");
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;
  const currentDevice = esi?.devices[ordinal];
  const configDataResult = normalizeConfigData(configDraft ?? configData);
  const { inCycle, error: stateError, switchToSafeOp } = useEepromSafeOp(status, slave?.position, requestState);
  const operationInProgress = isEepromOperation(progress?.operation) && progress!.percent < 100;
  const resetBlocker = autoResetEsc && resetCycleBlocker(status.cycle_positions, slave?.position, "写入后复位 ESC");
  const canFlash = Boolean(!resetBlocker && slave && flashTarget && !configEditing && !configSaving && (!esi || !configDataResult.error) && !generationError && targetContextRef.current === contextKey && !inCycle && !operationInProgress && !deviceOperationsBlocked);
  const blockers = [resetBlocker, deviceOperationsBlocked && "软件正在更新", operationInProgress && "EEPROM 操作进行中", inCycle && (switchToSafeOp ? "需要将该从站切换到 SAFEOP" : "需要停止周期通信"), configEditing && "请先保存或取消 ConfigData 编辑", configSaving && "正在保存 XML", !slave && "请选择从站", esi && ordinal < 0 && "请选择设备型号", esi && ordinal >= 0 && configDataResult.error, generationError, !flashTarget && "需要准备 XML/BIN 目标", flashTarget && targetContextRef.current !== contextKey && "目标从站或连接已变化"].filter(Boolean) as string[];
  const cancelConfigEdit = useCallback(() => {
    setConfigDraft(undefined);
    setConfigSaveError("");
  }, []);
  useEffect(() => {
    if (!configEditing || configSaving || detailsOpen || !fileDropEnabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) cancelConfigEdit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cancelConfigEdit, configEditing, configSaving, detailsOpen, fileDropEnabled]);
  useEffect(() => {
    if (sourceSession !== sessionKey) { sourceCache.clear(); sourceSession = sessionKey; }
    generationRequestRef.current += 1;
    loadRequestRef.current += 1;
    return () => { generationRequestRef.current += 1; loadRequestRef.current += 1; };
  }, [contextKey]);
  // Source documents and drafts survive page navigation, scoped to the same slave and connection.
  useEffect(() => {
    sourceCache.set(contextKey, { esi, bin, ordinal, target, configData, configDraft,
      generatedConfig: generatedConfigRef.current, targetContext: targetContextRef.current, generationError });
  }, [contextKey, esi, bin, ordinal, target, configData, configDraft, generationError]);

  // Generate a new XML target whenever its selected Device or ConfigData changes.
  const generate = useCallback(async (document: EsiResult, selectedOrdinal: number, effectiveConfig?: string, automatic = false) => {
    const requestId = ++generationRequestRef.current;
    const context = contextKey;
    const normalized = normalizeConfigData(effectiveConfig ?? deviceConfigData(document.devices[selectedOrdinal])).formatted;
    generatedConfigRef.current = normalized ?? "";
    setTarget(undefined); setOperationResult(undefined); setGenerationError("");
    const value = await run(async () => {
      try { return await bridgeRequest<TargetResult>("sii_generate", { document_id: document.document_id, ordinal: selectedOrdinal, position: slave?.position, ...(normalized ? { config_data: normalized } : {}) }, { file: document.path, device: esiDeviceDisplayName(document.devices[selectedOrdinal]), automatic }); }
      catch (error) {
        if (generationRequestRef.current === requestId && contextRef.current === context) setGenerationError(error instanceof BridgeRequestError ? error.message : "无法生成烧录目标，请检查所选 XML");
        throw error;
      }
    });
    if (value && generationRequestRef.current === requestId && contextRef.current === context) {
      targetContextRef.current = context;
      setTarget(value);
    }
  }, [contextKey, run, slave?.position]);

  useEffect(() => {
    if (restoredTargetAttempted.current) return;
    restoredTargetAttempted.current = true;
    const saved = savedSource.current;
    if (!initialSelection && saved?.esi && saved.ordinal >= 0 && !saved.target && !saved.generationError) {
      void generate(saved.esi, saved.ordinal, saved.configData, true);
    }
  }, [generate]);

  const loadXml = useCallback(async (path: string, preferredOrdinal?: number, overrideConfig?: string, record = true) => {
    const loadId = ++loadRequestRef.current;
    const context = contextKey;
    generationRequestRef.current += 1;
    generatedConfigRef.current = "";
    setTarget(undefined); setEsi(undefined); setBin(undefined); setGenerationError("");
    cancelConfigEdit(); setOperationResult(undefined);
    const document = await run(() => bridgeRequest<EsiResult>("esi_load", { path }, { history: record, position: slave?.position }));
    if (document && loadRequestRef.current === loadId && contextRef.current === context) {
      setRecentEsi(writeRecentEsi([document.path, ...loadRecentEsi()]));
      const matches = slave && slave.identity_valid !== false ? document.devices.map((device, index) =>
        document.vendor_id === slave.identity.vendor_id && device.product_code === slave.identity.product_code && deviceRevision(device) === slave.identity.revision ? index : -1,
      ).filter((index) => index >= 0) : [];
      const selectedOrdinal = preferredOrdinal !== undefined && document.devices[preferredOrdinal] ? preferredOrdinal : matches.length === 1 ? matches[0] : document.devices.length === 1 ? 0 : -1;
      const original = deviceConfigData(document.devices[selectedOrdinal]);
      const effective = normalizeConfigData(overrideConfig ?? original).formatted ?? original;
      setEsi(document); setOrdinal(selectedOrdinal); setConfigData(effective);
      if (selectedOrdinal >= 0) await generate(document, selectedOrdinal, effective, !record);
    }
  }, [cancelConfigEdit, contextKey, generate, run, slaveIdentityKey(slave)]);
  // Load BIN bytes into a frozen target; XML follows the existing Device workflow.
  const loadFile = useCallback(async (path: string, preferredOrdinal?: number, overrideConfig?: string, record = true) => {
    if (!isBinFile(path)) return loadXml(path, preferredOrdinal, overrideConfig, record);
    const loadId = ++loadRequestRef.current;
    const context = contextKey;
    generationRequestRef.current += 1;
    generatedConfigRef.current = "";
    setEsi(undefined); setBin(undefined); setTarget(undefined); setOrdinal(-1);
    setConfigData(""); setGenerationError(""); setOperationResult(undefined);
    cancelConfigEdit();
    const value = await run(async () => {
      try { return await bridgeRequest<EepromBinTarget>("eeprom_bin_load", { path, position: slave?.position }, { history: record }); }
      catch (error) {
        if (loadRequestRef.current === loadId && contextRef.current === context) setGenerationError(error instanceof BridgeRequestError ? error.message : "无法打开所选 BIN，请检查文件");
        throw error;
      }
    });
    if (value && loadRequestRef.current === loadId && contextRef.current === context) {
      targetContextRef.current = context;
      setBin(value);
      setRecentEsi(writeRecentEsi([value.path, ...loadRecentEsi()]));
    }
  }, [cancelConfigEdit, contextKey, loadXml, run, slave?.position]);

  useEffect(() => {
    if (!initialSelection) return;
    onInitialSelectionConsumed();
    void loadFile(initialSelection.path, initialSelection.ordinal, initialSelection.configData, false);
  }, [initialSelection, loadFile, onInitialSelectionConsumed]);
  // XML and BIN use one picker and one programming button.
  const selectFile = useCallback(async () => {
    const path = await pickFile(["xml", "bin"]); if (path) await loadFile(path);
  }, [loadFile]);
  // Stable source actions keep the file list independent of progress updates.
  const selectSource = useCallback((path: string, deviceOrdinal?: number) => { void loadFile(path, deviceOrdinal); }, [loadFile]);
  const removeRecentSource = useCallback((path: string) => {
    setRecentEsi(writeRecentEsi(loadRecentEsi().filter(item => !sameEepromSource({ path: item }, { path }))));
  }, []);
  useEffect(() => {
    setDragOver(false);
    if (!fileDropEnabled) return;
    let cancelled = false;
    let dispose: (() => void) | undefined;
    void onFileDrop((paths) => {
      const source = paths.find((path) => /\.(xml|bin)$/i.test(path));
      if (source && !operationInProgress && !configSaving && !deviceOperationsBlocked) void loadFile(source);
    }, hovering => setDragOver(hovering && !operationInProgress && !configSaving && !deviceOperationsBlocked)).then((value) => { if (cancelled) value(); else dispose = value; });
    return () => { cancelled = true; dispose?.(); };
  }, [fileDropEnabled, loadFile, operationInProgress, configSaving, deviceOperationsBlocked]);
  useEffect(() => {
    if (configEditing || configSaving || !esi || ordinal < 0 || !configDataResult.formatted || configDataResult.formatted === generatedConfigRef.current) return;
    setTarget(undefined);
    const timer = window.setTimeout(() => void generate(esi, ordinal, configDataResult.formatted!, true), 250);
    return () => window.clearTimeout(timer);
  }, [configData, configDataResult.formatted, configEditing, configSaving, esi, generate, ordinal]);
  // Selecting another Device starts from its original XML configuration.
  const changeDevice = async (value: number) => {
    cancelConfigEdit();
    setOrdinal(value);
    if (esi) {
      const nextConfig = deviceConfigData(esi.devices[value]);
      setConfigData(nextConfig);
      await generate(esi, value, nextConfig);
    }
  };
  // Persist the draft to its loaded Device, then generate a target from the saved XML.
  const saveConfig = async () => {
    if (!esi || ordinal < 0 || !configDataResult.formatted || configSaving || operationInProgress || deviceOperationsBlocked) return;
    const selectedOrdinal = ordinal;
    const requestId = ++loadRequestRef.current;
    const context = contextKey;
    generationRequestRef.current += 1;
    setConfigSaving(true); setConfigSaveError("");
    try {
      const saved = await run(async () => {
        try {
          return await bridgeRequest<EsiResult>("esi_config_save", { document_id: esi.document_id, ordinal: selectedOrdinal, config_data: configDataResult.formatted }, { file: esi.path, device: esiDeviceDisplayName(esi.devices[selectedOrdinal]), successText: "ConfigData 已保存到 XML" });
        } catch (error) {
          if (contextRef.current === context && loadRequestRef.current === requestId) setConfigSaveError(error instanceof BridgeRequestError ? error.message : "无法保存 XML，请检查文件写入权限");
          throw error;
        }
      }, "ConfigData 已保存到 XML");
      if (saved && contextRef.current === context && loadRequestRef.current === requestId) {
        const savedConfig = deviceConfigData(saved.devices[selectedOrdinal]);
        setRecentEsi(writeRecentEsi([saved.path, ...loadRecentEsi()]));
        setEsi(saved); setConfigData(savedConfig); cancelConfigEdit(); setTarget(undefined);
        await generate(saved, selectedOrdinal, savedConfig);
      }
    } finally {
      if (contextRef.current === context && loadRequestRef.current === requestId) setConfigSaving(false);
    }
  };
  const operation = async <T,>(fn: () => Promise<T>, success: string, failure = "操作失败", resetRequested = true): Promise<T | undefined> => {
    if (["eeprom_read", "eeprom_backup", "eeprom_flash", "eeprom_restore"].some((method) => operationStore.active(method))) return undefined;
    setOperationResult(undefined);
    setProgress({ operation: "eeprom", stage: "准备", completed: 0, total: 100, percent: 0, detail: "正在检查操作条件", tone: "info", cancellable: true });
    try {
      const value = await fn();
      const flashPayload = value as EepromFlashPayload;
      if (flashPayload && typeof flashPayload === "object" && "success" in flashPayload) {
        if (!flashPayload.success) {
          const title = "烧录失败";
          setProgress({ operation: "eeprom", stage: title, completed: 100, total: 100, percent: 100, detail: flashPayload.result.image_verification, tone: "error" });
          setOperationResult({ title, severity: "error", payload: flashPayload, error: flashPayload.result.image_verification });
          return value;
        }
        const reloadFailed = flashPayload.result.reload_verified === false;
        const hasWarning = reloadFailed || !resetRequested || flashPayload.result.sii_valid === false || flashPayload.result.semantic_valid === false;
        const title = reloadFailed ? "烧录完成，复位后未确认重载" : success;
        setProgress({ operation: "eeprom", stage: title, completed: 100, total: 100, percent: 100, detail: reloadFailed ? "镜像校验通过，但复位后未确认生效，请重新读取" : success, tone: hasWarning ? "warning" : "success" });
        setOperationResult({ title, severity: hasWarning ? "warning" : "success", payload: flashPayload, error: reloadFailed ? "镜像校验通过，但复位后未确认生效，请重新读取" : undefined });
      } else if (value && typeof value === "object" && (value as Partial<EepromReadResult>).sii_valid === false) {
        const text = "SII 数据无法解析";
        setProgress({ operation: "eeprom", stage: "读取完成，数据存在异常", completed: 100, total: 100, percent: 100, detail: text, tone: "warning" });
        setOperationResult({ title: "读取完成，数据存在异常", severity: "warning", error: text });
      } else {
        // Before programming, a difference from the target is expected, not a fault.
        const comparison = (value as Partial<EepromReadResult> | undefined)?.comparison;
        const title = comparison?.equal === false ? `${success}，与目标镜像有 ${comparison.differing_bytes} B 不同` : success;
        setProgress({ operation: "eeprom", stage: title, completed: 100, total: 100, percent: 100, detail: title, tone: "success" });
        setOperationResult({ title, severity: "success" });
      }
      return value;
    } catch (error) {
      const text = error instanceof BridgeRequestError ? error.message : "EEPROM 操作未完成，请检查文件与当前连接";
      if (error instanceof BridgeRequestError && error.code === "CANCELLED") {
        setProgress({ operation: "eeprom", stage: "已取消", completed: 100, total: 100, percent: 100, detail: text, tone: "info" });
        setOperationResult({ title: "操作已取消", severity: "info", error: text });
        return undefined;
      }
      const severity = error instanceof BridgeRequestError ? error.severity : "error";
      const title = severity === "warning" ? "结果未确认" : failure;
      setProgress({ operation: "eeprom", stage: title, completed: 100, total: 100, percent: 100, detail: text, tone: severity });
      setOperationResult({ title, severity, error: text });
      return undefined;
    }
  };
  // Read exactly the displayed range and retain the raw bytes for Hex navigation.
  const readFull = async () => {
    if (!slave || invalidReadLength || readLengthRequired) return;
    const value = await operation(() => bridgeRequest<EepromReadResult>("eeprom_read", { position: slave.position, target_id: flashTarget?.target_id, capacity }), "读取完成");
    if (value) setReadResult(value);
  };
  // Export the raw bytes under the selected slave's name.
  const exportBin = async () => {
    if (!slave || invalidReadLength || readLengthRequired) return;
    const directory = await pickDirectory();
    if (!directory) return;
    // Clear the previous export before attempting another destination.
    setBackupPath("");
    const value = await operation(() => bridgeRequest<{ binary_path: string }>("eeprom_backup", {
      position: slave.position,
      directory,
      capacity,
    }), "BIN 文件导出完成");
    if (value) setBackupPath(value.binary_path);
  };
  // Both sources write the frozen target selected for this slave and session.
  const flash = () => {
    if (!canFlash || !slave || !flashTarget) return;
    // A write attempt can change bytes even when it fails; discard the old read snapshot.
    return operation(() => {
      setReadResult(undefined);
      return bridgeRequest<EepromFlashPayload>("eeprom_flash", { position: slave.position, target_id: flashTarget.target_id, auto_reset: autoResetEsc }, { file: bin?.path ?? esi?.path, device: bin ? "原始 BIN" : currentDevice ? esiDeviceDisplayName(currentDevice) : undefined, size: flashTarget.size, successText: "EEPROM 烧录完成" });
    }, autoResetEsc ? "烧录完成" : "烧录完成（未复位 ESC）", "烧录失败", autoResetEsc);
  };

  // Prefer a complete read snapshot; shorter reads cannot describe the configuration area.
  const actualConfig = useMemo(() => configurationChanged ? "" : readResult && readResult.size >= 14
    ? readResult.data.trim().split(/\s+/, 14).join(" ")
    : slave?.eeprom_prefix?.trim().split(/\s+/, 14).join(" ") ?? "", [configurationChanged, readResult, slave?.eeprom_prefix]);
  // A draft carried over from quick programming is flashed as shown but not yet in the XML.
  const configUnsaved = Boolean(currentDevice && configDataResult.formatted) && configDataResult.formatted !== normalizeConfigData(deviceConfigData(currentDevice)).formatted;
  const effectiveConfig = bin ? "" : configDraft ?? target?.effective_config_data ?? configData;
  const currentIdentity = readResult?.identity ?? slave?.identity;
  const identityKnown = Boolean(readResult?.identity || slave?.identity_valid !== false);
  const sourcePath = bin?.path ?? esi?.path;
  // Source shortcuts retain Device selection; the image still comes from the loaded XML/BIN.
  const sourceEntry = useMemo<FixedEsiEntry | undefined>(() => sourcePath ? {
    path: sourcePath, sha256: bin?.sha256 ?? esi?.sha256 ?? "", ordinal: bin ? -1 : ordinal,
    vendor_id: esi?.vendor_id ?? 0, vendor_name: esi?.vendor_name ?? "",
    device_name: currentDevice?.name ?? "", type_name: currentDevice ? esiDeviceDisplayName(currentDevice) : "",
    icon: currentDevice?.icon,
    product_code: currentDevice?.product_code ?? 0, revision: currentDevice ? deviceRevision(currentDevice) : 0,
    byte_size: flashTarget?.size ?? currentDevice?.byte_size ?? 0, config_data: currentDevice ? deviceConfigData(currentDevice) : "",
  } : undefined, [sourcePath, bin, esi, ordinal, currentDevice, flashTarget?.size]);
  const readBlocker = deviceOperationsBlocked ? "软件正在更新" : operationInProgress ? "EEPROM 操作进行中"
    : inCycle ? (switchToSafeOp ? (slave?.state === 8 ? "该从站处于 OP，不能读取和烧录" : "该从站正在周期通信，不能读取和烧录") : "请先停止周期通信") : !slave ? "请选择从站" : readLengthHint;
  const readDisabled = Boolean(readBlocker);
  const activeProgress = progress && isEepromOperation(progress.operation) && operationInProgress;
  const sourceDisabled = operationInProgress || configSaving || deviceOperationsBlocked;
  const sourceDragOver = dragOver && !sourceDisabled;
  const showOperationStatus = activeProgress || (!operationInProgress && (backupPath || operationResult));

  return <Box className="eeprom-workspace">
    {!slave ? <Box sx={{ flex: 1 }}><EmptyState text="在左侧选择从站" /></Box> : <>
      <Box className="eeprom-content">
      <Box className="eeprom-top">
        <Box className="eeprom-comparison">
          <EepromSummaryColumn title="当前从站" tag={<EepromTag slave={slave} />}
            config={actualConfig} configLabel="ConfigData · 前 14 B" placeholder={configurationChanged ? "写入后请重新读取从站配置" : "无从站配置数据"}
            rows={[
              { label: "从站", value: <Typography variant="body2" fontWeight={600} noWrap title={slaveDisplayName(slave)}>从站 {slave.position} · {slaveDisplayName(slave)}</Typography> },
              { label: "类型", value: slave.product_type || "—" },
              { label: "Vendor ID", value: identityKnown && currentIdentity ? hex(currentIdentity.vendor_id, 8) : "—" },
              { label: "Product Code", value: identityKnown && currentIdentity ? hex(currentIdentity.product_code, 8) : "—" },
              { label: "Revision", value: identityKnown && currentIdentity ? hex(currentIdentity.revision, 8) : "—" },
              { label: "声明容量", value: slave.eeprom_capacity == null ? "—" : `${slave.eeprom_capacity} B` },
            ]}
            footer={<>
              <Stack direction="row" alignItems="center" gap={1}>
                {effectiveRange !== "custom" && <Typography className="section-label">读取范围</Typography>}
                <FormControl size="small" sx={{ width: 140, flexShrink: 0, "& .MuiOutlinedInput-root": { height: 28 } }}><Select inputProps={{ "aria-label": "读取范围" }} MenuProps={{ slotProps: { paper: { sx: { "& .MuiMenuItem-root": { minHeight: 30, fontSize: 12 } } } } }} value={effectiveRange} disabled={operationInProgress || deviceOperationsBlocked} onChange={(event) => setReadRange(event.target.value as "device" | "target" | "custom")}><MenuItem value="device">声明容量</MenuItem><MenuItem value="target">目标镜像长度</MenuItem><MenuItem value="custom">自定义长度</MenuItem></Select></FormControl>
                {effectiveRange === "custom" && <TextField placeholder="字节数" size="small" sx={{ width: 96, flexShrink: 0, "& .MuiOutlinedInput-root": { height: 28 } }} value={readLength} disabled={operationInProgress || deviceOperationsBlocked} error={invalidReadLength} onChange={(event) => setReadLength(event.target.value)} inputProps={{ inputMode: "numeric", "aria-label": "字节数（偶数）" }} />}
              </Stack>
              <Stack direction="row" alignItems="center" gap={1}>
                <Tooltip title={readBlocker}><span><Button variant="outlined" size="small" disableRipple={false} disabled={readDisabled} onClick={() => void readFull()}>读取</Button></span></Tooltip>
                <Tooltip title={readBlocker || "按所选范围重新读取并导出"}><span><Button variant="outlined" size="small" disableRipple={false} startIcon={<SaveAltRounded />} disabled={readDisabled} onClick={() => void exportBin()}>导出 BIN</Button></span></Tooltip>
              </Stack>
            </>} />
          <EepromSources recent={recentEsi} current={sourceEntry} disabled={sourceDisabled} active={fileDropEnabled} onChoose={selectFile} onSelect={selectSource} onRemoveRecent={removeRecentSource}>
            {({ listButton, revealButton, warning }) => <EepromSummaryColumn title="待烧录目标"
              headerActions={listButton} warning={warning} dragOver={sourceDragOver}
              footer={<>
                <Stack component="label" direction="row" alignItems="center" gap={1} sx={{ flexShrink: 0 }}><Switch size="small" checked={autoResetEsc} disabled={operationInProgress || deviceOperationsBlocked} onChange={(event) => onAutoResetChange(event.target.checked)} inputProps={{ "aria-label": "写入后复位 ESC" }} /><Typography variant="body2">写入后复位 ESC</Typography></Stack>
                <Tooltip title={blockers.join("；")}><span><Button size="small" variant="contained" disableRipple={false} disabled={!canFlash} startIcon={<MemoryRounded />} onClick={() => void flash()}>烧录 EEPROM</Button></span></Tooltip>
              </>}
              emptyState={!esi && !bin ? <Stack spacing={0.75} alignItems="center" justifyContent="center" sx={{ flex: 1, minHeight: 100, p: 3, textAlign: "center" }}><Button size="small" variant="outlined" disableRipple={false} startIcon={<FolderOpenRounded />} disabled={sourceDisabled} onClick={() => void selectFile()}>选择 XML/BIN</Button>{!dragOver && <Typography variant="body2" color="text.secondary">选择或拖入 XML/BIN 文件</Typography>}</Stack> : undefined}
              configInput={configEditing ? <TextField fullWidth autoFocus size="small" value={configDraft} disabled={configSaving || operationInProgress || deviceOperationsBlocked} error={Boolean(configDataResult.error || configSaveError)}
                onChange={(event) => { setConfigDraft(event.target.value.toUpperCase()); setConfigSaveError(""); }}
                onBlur={() => setConfigDraft(draft => draft === undefined ? undefined : normalizeConfigData(draft).formatted ?? draft)}
                inputProps={{ "aria-label": "XML ConfigData", className: "mono", spellCheck: false }} /> : undefined}
              configAction={configEditing ? <>
                <Button size="small" sx={{ minWidth: 48 }} disabled={configSaving} onClick={cancelConfigEdit}>取消</Button>
                <Button size="small" variant="contained" startIcon={configSaving ? <CircularProgress size={14} color="inherit" /> : undefined} disabled={configSaving || operationInProgress || deviceOperationsBlocked || Boolean(configDataResult.error)} onClick={() => void saveConfig()}>保存到 XML</Button>
              </> : esi && ordinal >= 0 ? <Button size="small" className="text-action-end" startIcon={<EditRounded />} disabled={operationInProgress || deviceOperationsBlocked} onClick={() => setConfigDraft(configData)}>编辑</Button> : undefined}
              configNotice={configEditing ? "保存会修改当前设备型号的 ConfigData" : undefined}
              configError={configEditing ? configSaveError || configDataResult.error : undefined}
              config={effectiveConfig} configTag={configUnsaved && <span className="state-tag eeprom-unsaved" data-tone="warn">未保存</span>} compareConfig={actualConfig} placeholder={bin ? "BIN 按原始字节写入，不编辑 ConfigData" : ordinal < 0 && esi ? "请选择设备型号" : "选择 XML 后显示配置"}
              rows={[
                { label: "文件", value: <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1}><Typography variant="body2" fontWeight={600} noWrap title={sourcePath}>{sourcePath?.split(/[\\/]/).at(-1)}</Typography>{revealButton}</Stack> },
                { label: "设备型号", value: esi ? <Stack direction="row" alignItems="center" gap={1}><EsiIcon icon={currentDevice?.icon} /><FormControl fullWidth size="small" sx={{ minWidth: 0 }}><Select value={ordinal} inputProps={{ "aria-label": "设备型号" }} disabled={operationInProgress || configSaving || deviceOperationsBlocked} onChange={(event) => void changeDevice(Number(event.target.value))}
                  renderValue={() => currentDevice ? esiDeviceSelectionLabel(currentDevice, esi.devices) : "请选择设备型号"}>
                  <MenuItem value={-1} disabled>请选择设备型号</MenuItem>{esi.devices.map((device, index) => <MenuItem key={index} value={index}>{esiDeviceDisplayName(device)}<Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 1 }}>· {hex(device.product_code, 8)} · Rev {hex(deviceRevision(device), 8)}</Typography></MenuItem>)}
                </Select></FormControl></Stack> : "—" },
                { label: "Vendor ID", value: currentDevice && esi ? <TargetIdentity value={esi.vendor_id} current={identityKnown ? currentIdentity?.vendor_id : undefined} /> : "—" },
                { label: "Product Code", value: currentDevice ? <TargetIdentity value={currentDevice.product_code} current={identityKnown ? currentIdentity?.product_code : undefined} /> : "—" },
                { label: "Revision", value: currentDevice ? <TargetIdentity value={deviceRevision(currentDevice)} current={identityKnown ? currentIdentity?.revision : undefined} /> : "—" },
                { label: "目标镜像长度", value: flashTarget ? `${flashTarget.size} B` : generationError ? "生成失败" : esi && ordinal >= 0 ? "生成中…" : "—" },
              ]} />}
          </EepromSources>
        </Box>

        {bin && <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 1 }}>按原始字节从地址 0 写入，不修改内容和校验</Typography>}
        {generationError && <Alert severity="error" sx={{ mt: 1 }}>{generationError}</Alert>}
      </Box>

      {showOperationStatus && <Stack spacing={1} sx={{ flexShrink: 0 }}>
        {activeProgress && <Stack direction="row" alignItems="center" gap={1}><Typography variant="caption" sx={{ minWidth: 120 }}>{progress.stage}</Typography><LinearProgress variant="determinate" value={progress.percent} sx={{ flex: 1 }} /><Typography variant="caption" className="mono">{progress.percent}%</Typography><Typography variant="caption" color="text.secondary" noWrap title={progress.detail} sx={{ maxWidth: "45%" }}>{progress.detail}</Typography>{progress.cancellable !== false && <Button size="small" onClick={() => void run(() => bridgeRequest("cancel"))}>取消</Button>}</Stack>}
        {!operationInProgress && backupPath && <Button size="small" sx={{ alignSelf: "flex-start" }} title={backupPath} onClick={() => void run(() => revealPath(backupPath))}>打开导出位置</Button>}
        {!operationInProgress && operationResult && <Alert severity={operationResult.severity} sx={{ py: 0 }} action={<Button size="small" color="inherit" onClick={() => setDetailsOpen(true)}>详情</Button>}>{operationResult.title}{operationResult.error ? `：${operationResult.error}` : ""}</Alert>}
      </Stack>}
      <EepromDataView read={readResult} targetId={flashTarget?.target_id} fullRead={fullSiiRead} readBlocker={readBlocker}
        switchToSafeOp={switchToSafeOp} stateError={stateError} stateRequestBlocked={stateRequestBlocked || operationInProgress || configSaving} />
      </Box>
    </>}
    <Dialog open={detailsOpen} onClose={() => setDetailsOpen(false)} maxWidth="md" fullWidth>
      <DialogTitle>EEPROM 操作详情</DialogTitle>
      <DialogContent dividers><Stack spacing={2}>
        {flashTarget && <Box><Typography fontWeight={600}>待烧录目标 · {flashTarget.size} B</Typography><Typography variant="caption" color="text.secondary">SHA-256</Typography><Typography className="mono" variant="body2" sx={{ overflowWrap: "anywhere" }}>{flashTarget.sha256}</Typography></Box>}
        {readResult && <Box><Typography fontWeight={600}>最近读取 · {readResult.size} B</Typography><Typography variant="body2">{messageTime(Date.parse(readResult.read_at), Date.now(), true)}</Typography><Typography variant="caption" color="text.secondary">SHA-256</Typography><Typography className="mono" variant="body2" sx={{ overflowWrap: "anywhere" }}>{readResult.sha256}</Typography>{readResult.sii_error && <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>{readResult.sii_error}</Typography>}</Box>}
        {readResult?.comparison && <Box><Typography fontWeight={600}>读取时的目标对比</Typography><Typography variant="body2">差异 {readResult.comparison.differing_bytes} B · 首个差异地址 {readResult.comparison.first_difference == null ? "无" : hex(readResult.comparison.first_difference, 5)}</Typography><Typography variant="caption" color="text.secondary">当时的目标 SHA-256</Typography><Typography variant="body2" className="mono" sx={{ overflowWrap: "anywhere" }}>{readResult.comparison.target_sha256}</Typography></Box>}
        {backupPath && <Box><Typography fontWeight={600}>BIN 导出位置</Typography><Typography className="mono" variant="body2" sx={{ overflowWrap: "anywhere" }}>{backupPath}</Typography></Box>}
        {operationResult && <Alert severity={operationResult.severity}>{operationResult.title}{operationResult.error ? `：${operationResult.error}` : ""}</Alert>}
        {operationResult?.payload && <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 1.5 }}>{[
          ["写入字数", operationResult.payload.result.words_written], ["完整回读", `${operationResult.payload.result.bytes_read_back} B`],
          ["差异字节", operationResult.payload.result.comparison.differing_bytes], ["首个差异字节地址", operationResult.payload.result.comparison.first_difference == null ? "无" : hex(operationResult.payload.result.comparison.first_difference, 5)],
          ["目标 SHA-256", operationResult.payload.result.comparison.target_sha256], ["回读 SHA-256", operationResult.payload.result.comparison.readback_sha256],
          ["SII 结构", operationResult.payload.result.sii_valid ? "可解析" : "未解析"], ["XML 语义", operationResult.payload.result.semantic_valid == null ? "不适用" : operationResult.payload.result.semantic_valid ? "可解析" : "与 XML 描述不同"],
          ["ESC 复位", operationResult.payload.result.reset_sequence == null ? "未执行" : operationResult.payload.result.reset_sequence.every(Boolean) ? "已完成" : "未完成"],
          ["重新发现", operationResult.payload.result.rediscovered == null ? "未执行" : operationResult.payload.result.rediscovered ? "成功" : "失败"],
          ["重新加载复核", operationResult.payload.result.reload_verified == null ? "未执行" : operationResult.payload.result.reload_verified ? "成功" : "失败"],
        ].map(([label, value]) => <Box key={String(label)} minWidth={0}><Typography variant="caption" color="text.secondary">{label}</Typography><Typography variant="body2" className={String(label).includes("SHA") ? "mono" : ""} sx={{ overflowWrap: "anywhere" }}>{String(value)}</Typography></Box>)}</Box>}
      </Stack></DialogContent>
      <DialogActions><Button onClick={() => setDetailsOpen(false)}>关闭</Button></DialogActions>
    </Dialog>
  </Box>;
});

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Alert, Box, Button, Card, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  Divider, IconButton, LinearProgress, List, ListItemButton, Stack, Tab, Tabs,
  MenuItem, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from "@mui/material";
import {
  TrashIcon, FolderOpenIcon, HistoryIcon, ChipIcon, SaveIcon,
  RefreshIcon, StarIcon, StarFilledIcon,
} from "./lineIcons";
import { BridgeRequestError, bridgeRequest, onFileDrop, pickFile, revealPath } from "./api";
import {
  addFixedEsiEntry, configDataForSave, flashDoneText, flashProblem, resetCycleBlocker, fixedEsiEntries, fixedEsiKey, hexByte, hexWord, loadFixedEsiState, loadFlashHistory,
  loadQuickFlashTab, loadRecentEsi, normalizeConfigData, removeFixedEsiEntry, removeFlashHistory, sameEepromSource, saveFixedEsiState, saveFlashHistory, saveQuickFlashTab, writeRecentEsi,
  FLASH_HISTORY_LIMIT, eepromSourceIndex, isBinFile, pdiMeaning, sourcePathKey,
  type EepromBinTarget, type FixedEsiEntry, type FixedEsiState, type FlashHistoryEntry,
} from "./eepromConfig";
import { EepromFileText, EsiIcon, TargetIdentity, esiDeviceSelectionLabel, searchIcon } from "./pageShared";
import { messageTime } from "./messageHistory";
import { isSlaveUnanswered } from "./slaveState";
import type { EsiDevice, OperationProgress, SlaveInfo, WorkbenchStatus } from "./types";
import { hex, eepromBlockedByOp } from "./types";
import { useBatchFlash } from "./BatchFlash";
import { selectDeviceOrdinal, type EsiResult } from "./batchFlashModel";

export interface EepromProgressState extends OperationProgress {
  percent: number;
  batchPosition?: number;
  /** Backend stage key; `stage` holds the text shown to the user. */
  phase?: string;
  tone?: "error" | "success" | "info" | "warning";
}

const FLASH_STEPS = { "write-verify": "写入", "full-verify": "回读校验", reset: "复位 ESC", "reload-verify": "核对" };

/** All programming steps in order: finished, current with its byte count, and still to come. */
function FlashSteps({ progress, size, autoReset }: { progress: EepromProgressState; size: number; autoReset: boolean }) {
  const steps = Object.entries(FLASH_STEPS).slice(0, autoReset ? 4 : 2);
  const current = Math.max(0, steps.findIndex(([phase]) => phase === progress.phase));
  // The write step counts 16-bit words.
  const bytes = Math.min(size, progress.phase === "write-verify" ? progress.completed * 2 : progress.completed);
  return <div className="flash-steps">{steps.map(([phase, label], index) => {
    const tone = index < current ? "ok" : index === current ? "busy" : undefined;
    const amount = phase === "reset" || !tone ? "" : tone === "ok" ? `${size} B` : `${bytes} / ${size} B`;
    return <span key={phase} data-tone={tone}><i className="led" data-tone={tone} />{label}{amount && <span className="mono">{amount}</span>}</span>;
  })}</div>;
}

export function EepromProgress({ progress, size, autoReset, onCancel }: {
  progress: EepromProgressState; size?: number; autoReset: boolean; onCancel?: () => void;
}) {
  const flashing = progress.operation === "eeprom-flash";
  return <Box sx={{ flexShrink: 0, px: 1.5, py: 1, borderRadius: 1, bgcolor: "var(--bc-selected)", border: 1, borderColor: "var(--bc-line)" }}>
    <Stack direction="row" alignItems="center" gap={2}>
      {flashing && size ? <FlashSteps progress={progress} size={size} autoReset={autoReset} />
        : <Typography fontWeight={600} sx={{ flex: 1 }}>{progress.stage}</Typography>}
      {flashing ? <Typography variant="caption" color="text.secondary" noWrap>烧录时不要断开从站电源</Typography>
        : onCancel && progress.cancellable !== false && <Button size="small" onClick={onCancel}>取消</Button>}
      <Typography className="mono" fontWeight={600}>{progress.percent}%</Typography>
    </Stack>
    <LinearProgress variant="determinate" value={progress.percent} sx={{ mt: 0.75 }} />
  </Box>;
}

export interface TargetResult {
  target_id: string;
  size: number;
  sha256: string;
  device: EsiDevice;
  original_config_data: string;
  effective_config_data: string;
  omitted: string[];
}

interface EepromHeader {
  config_data: string;
  crc_valid: boolean;
  size: number | null;
  sii_status?: string;
  sii_error?: string | null;
}

type LibraryEntry = FixedEsiEntry;

interface LibraryResult {
  directory: string;
  entries: LibraryEntry[];
  errors: { path: string; error: string }[];
}

export interface FlashPayload {
  success: boolean;
  result: { image_verification: string; reload_verified?: boolean; reload_error?: string; words_written: number; sii_valid?: boolean; rediscovered?: boolean | null };
}

/** The file as it was opened here, so the EEPROM page shows the same content even if it changed on disk since. */
export interface EepromDetailSelection {
  bin?: EepromBinTarget;
  esi?: EsiResult;
  ordinal: number;
  configData: string;
}

export interface EepromLaunchSource {
  path: string;
}

export type RequestSlaveState = (state: number, onError: (message: string) => void, target?: SlaveInfo) => void | Promise<unknown>;

export function useEepromSafeOp(status: WorkbenchStatus, slave: SlaveInfo | undefined, requestState: RequestSlaveState, active = true) {
  const [error, setError] = useState("");
  const context = `${status.host_generation}:${status.session_id}:${slave?.position}:${active}`;
  const contextRef = useRef(context);
  contextRef.current = context;
  useEffect(() => setError(""), [context]);
  const blockedByOp = eepromBlockedByOp(status, slave);
  return {
    blockedByOp, error,
    switchToSafeOp: blockedByOp && (slave?.state === 8 || status.cycle_positions) ? () => {
      setError("");
      requestState(4, message => { if (contextRef.current === context) setError(message); });
    } : undefined,
  };
}

interface Props {
  open: boolean;
  batchMode: boolean;
  onBatchMode: (value: boolean) => void;
  slave?: SlaveInfo;
  onSelectSlave: (position: number) => void;
  initialSource?: EepromLaunchSource;
  onInitialSourceConsumed: () => void;
  onBusyChange: (busy: boolean) => void;
  status: WorkbenchStatus;
  progress?: EepromProgressState;
  autoResetEsc: boolean;
  onFlashStart: (position: number) => void;
  setProgress: (value?: EepromProgressState) => void;
  requestState: RequestSlaveState;
  stateRequestBlocked: boolean;
  onClose: () => void;
  onOpenDetails: (selection?: EepromDetailSelection) => void;
}

const fileName = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
const slaveKey = (slave?: SlaveInfo) => slave ? [
  slave.position, slave.identity.vendor_id, slave.identity.product_code, slave.identity.revision,
  slave.identity.serial_number, slave.configured_address ?? "",
].join(":") : "none";

function deviceConfigData(device?: EsiDevice): string {
  const value = typeof device?.config_data === "string" ? device.config_data : "";
  return normalizeConfigData(value).formatted ?? "";
}

function deviceDisplayName(device?: EsiDevice): string {
  return device?.type_name || device?.name || "—";
}

function slaveDisplayName(slave?: SlaveInfo): string {
  return slave?.product_model || slave?.name || "—";
}

function SummaryRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="eeprom-summary-row">
    <Typography variant="caption">{label}</Typography>
    <div className="eeprom-summary-value">{children}</div>
  </div>;
}

function configWord(bytes: number[], offset: number) {
  return bytes.length >= offset + 2 ? bytes[offset] | (bytes[offset + 1] << 8) : undefined;
}

// Same rule as the image generator: a shorter draft keeps the remaining XML bytes, then zeroes fill the 14-byte area.
export function writtenConfigData(draft: number[], original: number[]) {
  const bytes = [...draft, ...original.slice(draft.length)];
  return [...bytes, ...Array<number>(14 - bytes.length).fill(0)];
}

// The byte rows show each source as it is; the table compares the values that would be written.
export function ConfigDataComparison({ current, xml, written = [], notice, unsaved, children, alias, station }: {
  current: ReturnType<typeof normalizeConfigData>; xml?: ReturnType<typeof normalizeConfigData>; written?: number[];
  notice?: string; unsaved?: boolean; children?: ReactNode; alias?: number; station?: string;
}) {
  if (alias !== undefined) {
    written = [...written];
    written[8] = alias & 0xff;
    written[9] = alias >> 8;
  }
  const actual = current.bytes ?? [];
  const described = xml ? written : actual;
  const pdi = described[0];
  const pulse = configWord(described, 4);
  const rows = [
    ["PDI 控制", "0x0140", actual[0], written[0], hexByte, pdi === undefined ? "" : pdiMeaning(pdi)],
    ["ESC 配置", "0x0141", actual[1], written[1], hexByte],
    ["PDI 配置", "0x0150", actual[2], written[2], hexByte],
    ["SYNC / LATCH 配置", "0x0151", actual[3], written[3], hexByte],
    ["SYNC 脉宽", "0x0982", configWord(actual, 4), configWord(written, 4), hexWord, pulse === undefined ? "" : pulse === 0 ? "ACK 模式" : `${pulse / 100} µs`],
    ["PDI 扩展配置", "0x0152", configWord(actual, 6), configWord(written, 6), hexWord],
    ["站别名", "0x0012", configWord(actual, 8), configWord(written, 8), hexWord, alias !== undefined ? "保留从站原来的" : ""],
    // Reserved bytes have no register; list them only when they would change.
    ...[10, 12].map(offset => ["保留字节", `${offset}–${offset + 1}`, configWord(actual, offset), configWord(written, offset), hexWord] as const)
      .filter(([, , value, target]) => value !== undefined && target !== undefined && value !== target),
  ] as const;
  const comparable = rows.filter(([, , value, target]) => value !== undefined && target !== undefined);
  const differences = comparable.filter(([, , value, target]) => value !== target).length;

  return <Card className="eeprom-summary" variant="outlined">
    <div className="eeprom-summary-head"><div className="config-station">ConfigData 对照{station && <span title={station}>{station}</span>}</div>
      {comparable.length > 0 && <span>{differences ? `${differences} 项不同` : "一致"}</span>}
    </div>
    <Box sx={{ py: 0.75 }}>
      <div className="quick-flash-raw">
        <span>从站当前{actual.length > 0 && ` · ${actual.length} B`}</span>
        <Stack direction="row" alignItems="center" gap={2} sx={{ pl: "10px" }}>
          <span className="mono">{current.formatted ?? "—"}</span>
          {notice && <Typography variant="caption" color="text.secondary">{notice}</Typography>}
        </Stack>
      </div>
      <div className="quick-flash-raw">
        <span>XML{xml?.bytes && ` · ${xml.bytes.length} B`}{unsaved && <span className="state-tag eeprom-unsaved" data-tone="warn"><span className="led" />未保存</span>}</span>
        {children ?? <Box sx={{ pl: "10px" }}>{xml?.formatted ? <span className="mono">{xml.formatted}</span> : "—"}</Box>}
      </div>
    </Box>
    <table className="quick-flash-table">
      <colgroup><col style={{ width: 232 }} /><col style={{ width: 132 }} /><col style={{ width: 132 }} /><col /></colgroup>
      <thead><tr><th>配置</th><th>从站当前</th><th>XML</th><th>说明</th></tr></thead>
      <tbody>{rows.map(([name, address, value, target, format, description]) => <tr key={address}>
        <td>{name} <span className="mono">{address}</span></td>
        <td className="mono">{value === undefined ? "—" : format(value)}</td>
        <td className="mono">{target === undefined ? "—" : value !== undefined && target !== value
          ? <span className="value-different">{format(target)}</span> : format(target)}</td>
        <td>{description}</td>
      </tr>)}</tbody>
    </table>
  </Card>;
}

export function QuickEepromFlashDialog({ open, batchMode, onBatchMode, slave, onSelectSlave, initialSource, onInitialSourceConsumed, onBusyChange, status, progress, autoResetEsc, onFlashStart, setProgress, requestState, stateRequestBlocked, onClose, onOpenDetails }: Props) {
  const [tab, setTab] = useState<0 | 1>(() => loadQuickFlashTab());
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(50);
  const [dragOver, setDragOver] = useState(false);
  const [library, setLibrary] = useState<LibraryResult>({ directory: "", entries: [], errors: [] });
  const [history, setHistory] = useState<FlashHistoryEntry[]>(() => loadFlashHistory());
  const [fixedState, setFixedState] = useState<FixedEsiState>(() => loadFixedEsiState());
  const [esi, setEsi] = useState<EsiResult>();
  const [bin, setBin] = useState<EepromBinTarget>();
  const [ordinal, setOrdinal] = useState(-1);
  const [target, setTarget] = useState<TargetResult>();
  const headerRequest = useRef(0);
  const [headerStale, setHeaderStale] = useState(false);
  const [header, setHeader] = useState<EepromHeader>();
  const [headerError, setHeaderError] = useState("");
  const [configData, setConfigData] = useState("");
  const [originalConfigData, setOriginalConfigData] = useState("");
  const [loading, setLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [generationError, setGenerationError] = useState("");
  const [result, setResult] = useState<{ severity: "success" | "warning" | "error" | "info"; text: string }>();
  const [lastFlash, setLastFlash] = useState<{ position: number; sha256: string; severity: "success" | "warning"; text: string }>();
  const [sourcePath, setSourcePath] = useState(() => initialSource?.path ?? "");
  const sourceRequestRef = useRef<{ path: string; ordinal?: number; configData?: string } | undefined>(undefined);
  const requestRef = useRef(0);
  const loadRequestRef = useRef(0);
  const generatedConfigRef = useRef("");
  const openedContextRef = useRef("");
  const libraryRequestRef = useRef(0);
  const targetContextRef = useRef("");
  const currentDevice = esi?.devices[ordinal];
  const flashTarget = bin ?? target;
  const position = slave?.position;
  const { blockedByOp, error: stateError, switchToSafeOp } = useEepromSafeOp(status, slave, requestState, open);
  const parsedConfig = normalizeConfigData(configData);
  const operationInProgress = Boolean(progress?.operation?.startsWith("eeprom") && progress.percent < 100);
  const batch = useBatchFlash({
    open, active: batchMode, status, slave, progress, setProgress, onFlashStart, requestState, stateRequestBlocked,
    onSuccess: entry => setHistory(current => saveFlashHistory(entry, window.localStorage, current)),
    onClose: () => handleClose(),
  });
  const sourceLocked = operationInProgress || configSaving || (batchMode && batch.locked);
  useEffect(() => onBusyChange(sourceLocked), [sourceLocked, onBusyChange]);
  const contextKey = `${status.host_generation}:${status.session_id}:${slaveKey(slave)}`;
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;
  if (esi && !loading) sourceRequestRef.current = { path: esi.path, ordinal: ordinal >= 0 ? ordinal : undefined, configData };

  // Discard generated targets when the source or selected slave changes.
  const generate = useCallback(async (document: EsiResult, selectedOrdinal: number, effectiveConfig: string, automatic = false) => {
    const requestId = ++requestRef.current;
    const context = contextKey;
    generatedConfigRef.current = effectiveConfig;
    setTarget(undefined);
    setGenerationError("");
    try {
      const value = await bridgeRequest<TargetResult>("sii_generate", {
        document_id: document.document_id,
        ordinal: selectedOrdinal,
        config_data: effectiveConfig,
        position: slave?.position,
      }, { file: document.path, device: deviceDisplayName(document.devices[selectedOrdinal]), automatic });
      if (requestRef.current === requestId && contextRef.current === context) {
        targetContextRef.current = context;
        setTarget(value);
      }
    } catch (error) {
      if (requestRef.current === requestId && contextRef.current === context) setGenerationError(error instanceof BridgeRequestError ? error.message : "无法生成烧录目标，请检查所选 XML 和设备型号");
    }
  }, [contextKey, slave?.position]);

  // XML keeps its Device selection and temporary ConfigData override.
  const loadXml = useCallback(async (path: string, preferredOrdinal?: number, overrideConfig?: string, record = true) => {
    sourceRequestRef.current = { path, ordinal: preferredOrdinal, configData: overrideConfig };
    setSourcePath(path);
    const loadId = ++loadRequestRef.current;
    const context = contextKey;
    requestRef.current += 1;
    generatedConfigRef.current = "";
    setTarget(undefined);
    setEsi(undefined);
    setBin(undefined);
    setGenerationError("");
    setLoading(true);
    setResult(undefined);
    try {
      const document = await bridgeRequest<EsiResult>("esi_load", { path }, { history: record, position: slave?.position });
      if (loadRequestRef.current !== loadId || contextRef.current !== context) return;
      writeRecentEsi([document.path, ...loadRecentEsi()]);
      const selectedOrdinal = selectDeviceOrdinal(document, slave, preferredOrdinal);
      const original = deviceConfigData(document.devices[selectedOrdinal]);
      const effective = normalizeConfigData(overrideConfig ?? original).formatted ?? original;
      sourceRequestRef.current = { path: document.path, ordinal: selectedOrdinal >= 0 ? selectedOrdinal : undefined, configData: effective };
      setEsi(document);
      setOrdinal(selectedOrdinal);
      setOriginalConfigData(original);
      setConfigData(effective);
      if (selectedOrdinal >= 0) await generate(document, selectedOrdinal, effective, !record);
    } catch (error) {
      if (loadRequestRef.current === loadId && contextRef.current === context) setGenerationError(error instanceof BridgeRequestError ? error.message : "无法打开所选 XML，请检查文件");
    } finally {
      if (loadRequestRef.current === loadId && contextRef.current === context) setLoading(false);
    }
  }, [contextKey, generate, slave]);

  // BIN selection freezes the original bytes in the same target store as XML.
  const loadFile = useCallback(async (path: string, preferredOrdinal?: number, overrideConfig?: string, record = true) => {
    if (record) setLastFlash(undefined);
    if (!isBinFile(path)) return loadXml(path, preferredOrdinal, overrideConfig, record);
    sourceRequestRef.current = { path };
    setSourcePath(path);
    const loadId = ++loadRequestRef.current;
    const context = contextKey;
    requestRef.current += 1;
    generatedConfigRef.current = "";
    setEsi(undefined); setTarget(undefined); setBin(undefined); setOrdinal(-1);
    setConfigData(""); setOriginalConfigData(""); setGenerationError("");
    setLoading(true); setResult(undefined);
    try {
      const value = await bridgeRequest<EepromBinTarget>("eeprom_bin_load", { path, position: slave?.position }, { history: record });
      if (loadRequestRef.current === loadId && contextRef.current === context) {
        targetContextRef.current = context;
        setBin(value);
        writeRecentEsi([value.path, ...loadRecentEsi()]);
      }
    } catch (error) {
      if (loadRequestRef.current === loadId && contextRef.current === context) {
        setGenerationError(error instanceof BridgeRequestError ? error.message : "无法打开所选 BIN，请检查文件");
      }
    } finally {
      if (loadRequestRef.current === loadId && contextRef.current === context) setLoading(false);
    }
  }, [contextKey, loadXml, slave?.position]);

  useEffect(() => {
    if (!open) {
      requestRef.current += 1;
      loadRequestRef.current += 1;
      openedContextRef.current = "";
      // The next open resets the rest; clearing it here would blank the dialog while it fades out.
      return;
    }
    if (openedContextRef.current === contextKey) return;
    const previousContext = openedContextRef.current;
    const firstOpen = !previousContext;
    const clockChanged = previousContext.split(":").slice(0, 2).join(":") !== contextKey.split(":").slice(0, 2).join(":");
    openedContextRef.current = contextKey;
    // Reload shared favorites when opening after a main-page source-list edit.
    if (firstOpen) {
      setLastFlash(undefined);
      setFixedState(loadFixedEsiState());
      setHistory(loadFlashHistory());
    }
    setResult(undefined);
    requestRef.current += 1;
    loadRequestRef.current += 1;
    setLoading(false);
    setConfigSaving(false);
    generatedConfigRef.current = "";
    setTarget(undefined);
    setGenerationError("");
    if (firstOpen) {
      sourceRequestRef.current = undefined;
      setSourcePath(initialSource?.path ?? "");
      setEsi(undefined);
      setBin(undefined);
      setOrdinal(-1);
      setConfigData("");
      setOriginalConfigData("");
    } else if (status.host_generation > 0 && sourceRequestRef.current && (clockChanged || bin || loading)) {
      const source = sourceRequestRef.current;
      void loadFile(source.path, source.ordinal, source.configData, false);
    }
    // A slave switch keeps the XML draft; generation binds a fresh target to that slave.
  }, [contextKey, open, slave, status.host_generation, initialSource, bin, loading, loadFile]);

  useEffect(() => {
    const headerId = ++headerRequest.current;
    if (!open || batchMode) return;
    setHeaderStale(false);
    setHeader(undefined);
    setHeaderError("");
    if (position === undefined || blockedByOp) return;
    void bridgeRequest<EepromHeader>("eeprom_header", { position })
      .then(value => { if (headerId === headerRequest.current) setHeader(value); })
      .catch(error => { if (headerId === headerRequest.current) setHeaderError(error instanceof BridgeRequestError ? error.message : "无法读取从站当前配置"); });
  }, [contextKey, open, position, blockedByOp, batchMode]);

  const loadLibrary = useCallback(async (refresh = false) => {
    const request = ++libraryRequestRef.current;
    try {
      const value = await bridgeRequest<LibraryResult>("esi_library_list", { refresh });
      if (libraryRequestRef.current === request) setLibrary(value);
    } catch (error) {
      if (libraryRequestRef.current !== request) return;
      if (refresh) setResult({ severity: "error", text: error instanceof BridgeRequestError ? error.message : "无法刷新文件列表" });
      else setLibrary({ directory: "", entries: [], errors: [{ path: "", error: "无法读取 XML/BIN 文件列表" }] });
    }
  }, []);

  // Library metadata belongs to the dialog, independently of the selected slave.
  useEffect(() => {
    if (open && status.host_generation > 0) void loadLibrary();
    return () => { libraryRequestRef.current += 1; };
  }, [open, status.host_generation, loadLibrary]);

  useEffect(() => {
    if (!open || !initialSource || status.host_generation === 0 || operationInProgress || configSaving) return;
    void loadFile(initialSource.path);
    onInitialSourceConsumed();
  }, [open, initialSource, status.host_generation, operationInProgress, configSaving, loadFile, onInitialSourceConsumed]);

  useEffect(() => {
    if (!open || batchMode || configSaving || !esi || ordinal < 0 || !parsedConfig.formatted || parsedConfig.formatted === generatedConfigRef.current) return;
    setTarget(undefined);
    const timer = window.setTimeout(() => void generate(esi, ordinal, parsedConfig.formatted!, true), 250);
    return () => window.clearTimeout(timer);
  }, [configData, configSaving, esi, generate, open, ordinal, parsedConfig.formatted, batchMode]);

  // Save the selected Device's draft to XML and rebuild its target from the saved source.
  const saveConfigToFile = async () => {
    if (!esi || ordinal < 0 || !parsedConfig.formatted || loading || configSaving || operationInProgress) return;
    const loadId = ++loadRequestRef.current;
    const context = contextKey;
    const selectedOrdinal = ordinal;
    requestRef.current += 1;
    generatedConfigRef.current = "";
    setConfigSaving(true); setResult(undefined);
    try {
      const saved = await bridgeRequest<EsiResult>("esi_config_save", {
        document_id: esi.document_id, ordinal: selectedOrdinal, config_data: configDataForSave(parsedConfig.formatted, originalConfigData),
      }, { file: esi.path, device: deviceDisplayName(esi.devices[selectedOrdinal]), successText: "ConfigData 已保存到 XML" });
      if (loadRequestRef.current !== loadId || contextRef.current !== context || openedContextRef.current !== context) return;
      const savedConfig = deviceConfigData(saved.devices[selectedOrdinal]);
      writeRecentEsi([saved.path, ...loadRecentEsi()]);
      setEsi(saved); setOriginalConfigData(savedConfig); setConfigData(savedConfig);
      setResult({ severity: "success", text: "ConfigData 已保存到 XML" });
      await generate(saved, selectedOrdinal, savedConfig);
    } catch (error) {
      if (loadRequestRef.current === loadId && contextRef.current === context && openedContextRef.current === context) {
        setResult({ severity: "error", text: error instanceof BridgeRequestError ? error.message : "无法保存 XML，请检查文件写入权限" });
      }
    } finally {
      if (loadRequestRef.current === loadId && contextRef.current === context && openedContextRef.current === context) setConfigSaving(false);
    }
  };

  const selectFile = batchMode ? batch.loadXml : loadFile;
  const chooseFile = async () => {
    const path = await pickFile(batchMode ? ["xml"] : ["xml", "bin"]);
    if (path) await selectFile(path);
  };

  useEffect(() => {
    setDragOver(false);
    if (!open) return;
    let cancelled = false;
    let dispose: (() => void) | undefined;
    void onFileDrop((paths) => {
      const source = paths.find((path) => /\.(xml|bin)$/i.test(path));
      if (source && !sourceLocked) void selectFile(source);
    }, hovering => setDragOver(hovering && !sourceLocked)).then((value) => { if (cancelled) value(); else dispose = value; });
    return () => { cancelled = true; dispose?.(); };
  }, [selectFile, open, sourceLocked]);

  const search = useDeferredValue(query).trim().toLowerCase();
  const visibleHistory = useMemo(() => batchMode ? history.filter(item => /\.xml$/i.test(item.path)) : history, [history, batchMode]);
  const historySearch = useMemo(() => visibleHistory.map(item => ({ item, text: `${item.path} ${item.deviceName} ${hex(item.productCode, 8)} ${item.effectiveConfigData}`.toLowerCase() })), [visibleHistory]);
  const filteredHistory = useMemo(() => historySearch.filter(entry => entry.text.includes(search)).map(entry => entry.item), [historySearch, search]);
  const fixedEntries = useMemo(() => fixedEsiEntries(fixedState, library.entries).filter(item => !batchMode || /\.xml$/i.test(item.path)), [fixedState, library.entries, batchMode]);
  // Without a history the favourites are the useful list, as on the EEPROM page.
  useEffect(() => { if (!visibleHistory.length && fixedEntries.length) setTab(1); }, [visibleHistory.length, fixedEntries.length]);
  const libraryIcons = useMemo(() => new Map(library.entries.map(entry => [fixedEsiKey(entry), entry.icon])), [library.entries]);
  const librarySearch = useMemo(() => fixedEntries.map(item => ({ item, text: `${item.path} ${item.type_name} ${item.device_name} ${hex(item.product_code, 8)} ${item.config_data}`.toLowerCase() })), [fixedEntries]);
  const filteredLibrary = useMemo(() => librarySearch.filter(entry => entry.text.includes(search)).map(entry => entry.item), [librarySearch, search]);
  const fixedIndex = useMemo(() => eepromSourceIndex(fixedEntries), [fixedEntries]);
  const displayedIndex = useMemo(() => eepromSourceIndex<{ path: string }>(tab === 0 ? filteredHistory : filteredLibrary), [tab, filteredHistory, filteredLibrary]);
  useEffect(() => { setVisibleCount(50); }, [search, tab, fixedEntries, history, open]);

  // The reset switch is only on the EEPROM page.
  const resetBlocker = autoResetEsc && resetCycleBlocker(status.cycle_positions, slave?.position) && "请先停止周期通信，或到 EEPROM 页关闭“烧录后复位 ESC”";
  const blocker = operationInProgress ? "EEPROM 操作正在执行"
    : slave && isSlaveUnanswered(slave) ? `从站 ${position} 没有应答，不能烧录`
    : configSaving ? "正在修改 XML 文件"
    : blockedByOp ? (switchToSafeOp ? `从站 ${position} ${slave?.state === 8 ? "处于 OP" : "正在周期通信"}，不能烧录` : "周期通信运行中，请先停止")
      : resetBlocker || (!slave ? status.slaves.length ? "请选择从站" : "没有从站，请先扫描"
        : loading ? "正在加载 XML/BIN"
          : generationError ? generationError
            : !esi && !bin ? "请选择 XML/BIN"
              : esi && ordinal < 0 ? "XML 包含多个设备型号，请选择设备型号"
                : esi && parsedConfig.error ? parsedConfig.error
                  : !flashTarget || targetContextRef.current !== contextKey ? "正在准备烧录目标"
                    : "");

  // Reset can change the session and regenerate the same image under a new target ID.
  const flashed = lastFlash && lastFlash.position === position && lastFlash.sha256 === flashTarget?.sha256;
  const notice = result ?? (flashed ? lastFlash : undefined);
  const resetHint = flashed || (result && result.severity !== "success") ? "" : autoResetEsc ? "烧录后复位 ESC" : "烧录后需重启从站";
  const footerHint = operationInProgress || generationError ? "" : blocker || resetHint;

  // Both file formats share one programming command and one history list.
  const flash = async () => {
    if (!slave || !flashTarget || blocker) return;
    setLastFlash(undefined);
    setResult(undefined);
    setProgress({ operation: "eeprom-flash", stage: "准备", completed: 0, total: 100, percent: 0, detail: "准备写入与完整回读", tone: "info", cancellable: true });
    try {
      onFlashStart(slave.position);
      const headerId = ++headerRequest.current;
      setHeader(undefined);
      setHeaderError("");
      setHeaderStale(true);
      const payload = await bridgeRequest<FlashPayload>("eeprom_flash", { position: slave.position, target_id: flashTarget.target_id, auto_reset: autoResetEsc }, { file: bin?.path ?? esi?.path, device: bin ? "原始 BIN" : deviceDisplayName(currentDevice), size: flashTarget.size, successText: `EEPROM ${flashDoneText(autoResetEsc)}` });
      if (!payload.success) {
        const text = "烧录失败：回读不一致，请重新烧录";
        setResult({ severity: "error", text });
        setProgress({ operation: "eeprom-flash", stage: "烧录失败", completed: 100, total: 100, percent: 100, detail: text, tone: "error" });
        return;
      }
      const effective = bin ? "" : parsedConfig.formatted!;
      const entry: FlashHistoryEntry = {
        path: bin?.path ?? esi!.path,
        documentSha256: bin?.sha256 ?? esi!.sha256,
        ordinal: bin ? -1 : ordinal,
        deviceName: bin ? "原始 BIN" : deviceDisplayName(currentDevice),
        vendorId: bin ? 0 : esi!.vendor_id,
        productCode: bin ? 0 : currentDevice!.product_code,
        revision: bin ? 0 : Number(currentDevice!.revision ?? currentDevice!.revision_number ?? 0),
        byteSize: flashTarget.size,
        originalConfigData: bin ? "" : originalConfigData || effective,
        effectiveConfigData: effective,
        flashedAt: new Date().toISOString(),
        slaveKey: contextKey,
      };
      setHistory((current) => saveFlashHistory(entry, window.localStorage, current));
      if (contextRef.current === contextKey) {
        void bridgeRequest<EepromHeader>("eeprom_header", { position: slave.position })
          .then((value) => { if (headerId === headerRequest.current && contextRef.current === contextKey) { setHeader(value); setHeaderStale(false); setHeaderError(""); } })
          .catch(() => { if (headerId === headerRequest.current && contextRef.current === contextKey) setHeaderError("无法读取设备当前配置"); });
      }
      const problem = flashProblem(payload.result);
      const text = problem || flashDoneText(autoResetEsc);
      const severity = problem ? "warning" : "success";
      setLastFlash({ position: slave.position, sha256: flashTarget.sha256, severity, text });
      if (payload.result.rediscovered === false) setResult({ severity, text });
      setProgress({ operation: "eeprom-flash", stage: "烧录完成", completed: 100, total: 100, percent: 100, detail: text, tone: severity, cancellable: false });
    } catch (error) {
      const text = error instanceof BridgeRequestError ? error.message : "烧录未完成，请重新读取从站确认";
      const cancelled = error instanceof BridgeRequestError && error.code === "CANCELLED";
      const severity = cancelled ? "info" : error instanceof BridgeRequestError ? error.severity : "error";
      setResult({ severity, text });
      setProgress({ operation: "eeprom-flash", stage: cancelled ? "已取消" : severity === "warning" ? "烧录结果未确认" : "烧录失败", completed: 100, total: 100, percent: 100, detail: text, tone: severity, cancellable: false });
    }
  };

  // Favorites describe the XML source, while history retains the bytes actually written.
  const favoriteHistory = useCallback((item: FlashHistoryEntry) => {
    const favorite: LibraryEntry = {
      path: item.path,
      sha256: item.documentSha256,
      vendor_id: item.vendorId,
      vendor_name: "",
      ordinal: item.ordinal,
      device_name: item.deviceName,
      type_name: item.deviceName,
      product_code: item.productCode,
      revision: item.revision,
      byte_size: item.byteSize,
      config_data: item.originalConfigData,
    };
    setFixedState((current) => saveFixedEsiState(addFixedEsiEntry(current, favorite)));
  }, []);

  // List deletion and unfavoriting only remove shortcuts, never files.
  const removeFixed = useCallback((item: { path: string }) => {
    setFixedState((current) => saveFixedEsiState(removeFixedEsiEntry(current, item, library.entries)));
  }, [library.entries]);

  // Report location failures next to the programming result.
  const openXmlLocation = useCallback(async (path: string) => {
    try {
      await revealPath(path);
    } catch (_error) {
      setResult({ severity: "error", text: "无法打开文件位置，请检查文件是否存在" });
    }
  }, []);

  // Selecting a source reloads its XML original instead of replaying a saved override.
  const renderSource = useCallback((item: LibraryEntry | FlashHistoryEntry, recent: boolean) => {
    const path = item.path;
    const deviceName = recent ? (item as FlashHistoryEntry).deviceName : (item as LibraryEntry).type_name || (item as LibraryEntry).device_name;
    const productCode = recent ? (item as FlashHistoryEntry).productCode : (item as LibraryEntry).product_code;
    const sourceConfig = recent ? (item as FlashHistoryEntry).effectiveConfigData : (item as LibraryEntry).config_data;
    const itemOrdinal = recent ? (item as FlashHistoryEntry).ordinal : (item as LibraryEntry).ordinal;
    const binary = isBinFile(path);
    const itemIcon = recent ? undefined : (item as LibraryEntry).icon;
    const loadedIcon = esi && sameEepromSource(esi, item) ? esi.devices[itemOrdinal]?.icon : undefined;
    const icon = binary ? undefined : itemIcon || loadedIcon || libraryIcons.get(fixedEsiKey(item));
    const byteSize = recent ? (item as FlashHistoryEntry).byteSize : (item as LibraryEntry).byte_size;
    const selected = !batchMode && Boolean((bin || esi) && sameEepromSource({ path: bin?.path ?? esi!.path }, item));
    const inFixedList = fixedIndex.byPath.has(sourcePathKey(item));
    // Equal filenames at different locations remain distinct and display their paths.
    const showPath = displayedIndex.duplicateNames.has(fileName(path).toLowerCase());
    const rowKey = path.toLowerCase();
    return <Box key={rowKey} className="eeprom-file-row" sx={{ position: "relative", mb: 0.4 }}>
      <ListItemButton
        disableRipple={false}
        selected={selected}
        disabled={sourceLocked}
        onClick={() => void selectFile(path, !batchMode && recent ? itemOrdinal : undefined)}
        onDoubleClick={() => void openXmlLocation(path)}
        title={`${path}\n双击打开文件位置`}
        sx={{ alignItems: "flex-start", gap: 1, borderRadius: 1, p: "8px 33px 8px 11px", "& > .esi-icon": { mt: "3px" } }}
      >
        <EsiIcon icon={icon} />
        <EepromFileText path={path} showPath={showPath} byteSize={byteSize} device={itemOrdinal >= 0 ? deviceName : undefined} productCode={productCode} configData={sourceConfig}>
          {recent && <div>{messageTime(Date.parse((item as FlashHistoryEntry).flashedAt), Date.now(), true)}</div>}
        </EepromFileText>
      </ListItemButton>
      <Stack sx={{ position: "absolute", top: 3, right: 4 }}>
        {recent ? <Tooltip title={inFixedList ? "取消收藏" : "添加到收藏列表"}><span className={inFixedList ? undefined : "eeprom-hover-action"}><IconButton size="small" disabled={operationInProgress || configSaving} aria-label={inFixedList ? "取消收藏" : "添加到收藏列表"} onClick={() => inFixedList ? removeFixed(item) : favoriteHistory(item as FlashHistoryEntry)}>{inFixedList ? <StarFilledIcon sx={{ fontSize: 17 }} /> : <StarIcon sx={{ fontSize: 17 }} />}</IconButton></span></Tooltip> : <Tooltip title="取消收藏（不删除文件）"><span className="eeprom-hover-action" data-keep><IconButton size="small" disabled={operationInProgress || configSaving} aria-label="取消收藏" onClick={() => removeFixed(item)}><StarFilledIcon sx={{ fontSize: 17 }} /></IconButton></span></Tooltip>}
        {recent && <Tooltip title="删除记录（不删除文件）"><span className="eeprom-hover-action"><IconButton size="small" disabled={operationInProgress || configSaving} aria-label={`删除记录 ${fileName(path)}`} onClick={() => setHistory(current => removeFlashHistory(item, current))}><TrashIcon sx={{ fontSize: 17 }} /></IconButton></span></Tooltip>}
      </Stack>
    </Box>;
  }, [bin?.path, esi, fixedIndex, libraryIcons, displayedIndex, operationInProgress, configSaving, sourceLocked, selectFile, batchMode, openXmlLocation, favoriteHistory, removeFixed]);

  // Reuse row elements while only telemetry changes, and mount long lists in batches.
  const sourceRows = useMemo(() => tab === 0 ? filteredHistory.map(item => renderSource(item, true))
    : filteredLibrary.slice(0, visibleCount).map(item => renderSource(item, false)), [tab, filteredHistory, filteredLibrary, visibleCount, renderSource]);

  // A manual refresh bypasses cached metadata, including malformed-file results.
  const refreshLibrary = async () => {
    await loadLibrary(true);
  };

  const handleClose = () => {
    if (sourceLocked) return;
    saveQuickFlashTab(tab);
    openedContextRef.current = "";
    onClose();
  };

  const identity = slave?.identity_valid === false ? undefined : slave?.identity;
  const path = bin?.path ?? esi?.path;
  const headerNotice = !slave ? "等待从站连接…" : blockedByOp ? undefined : headerError ? "无法读取从站当前配置，仍可烧录"
    : headerStale ? "待重新读取" : !header ? "读取中…"
      : header.sii_status === "blank" ? "EEPROM 未烧录，可直接烧录"
        : header.sii_error ? `EEPROM 内容${header.crc_valid ? "无效" : "校验错误"}，可重新烧录` : undefined;

  // Inert while it fades out, so the flash button cannot be hit any more.
  return <Dialog open={open} onClose={handleClose} fullWidth maxWidth="lg" disableEscapeKeyDown={sourceLocked}
    onTransitionExited={() => onBatchMode(false)}
    PaperProps={{ inert: !open, sx: { m: "28px", width: 1080, maxWidth: "calc(100vw - 56px)", height: 780, maxHeight: "calc(100vh - 104px)", borderRadius: 1.5, overflow: "hidden", outline: dragOver ? "2px solid var(--bc-action)" : undefined } }}>
    <DialogTitle sx={{ py: 1.35, px: 2 }}><Stack direction="row" alignItems="center" justifyContent="space-between">快速烧录 EEPROM
      {status.slaves.length >= 2 && <ToggleButtonGroup exclusive value={batchMode ? "batch" : "one"} disabled={sourceLocked}
        onChange={(_, value) => { if (value) onBatchMode(value === "batch"); }}>
        <ToggleButton value="one">单个</ToggleButton><ToggleButton value="batch">批量</ToggleButton>
      </ToggleButtonGroup>}
    </Stack></DialogTitle>
    <Divider />
    <DialogContent sx={{ p: 0, overflow: "hidden" }}>
      <Box sx={{ display: "grid", gridTemplateColumns: "314px minmax(0, 1fr)", height: "100%", minHeight: 0 }}>
        <Box sx={{ borderRight: 1, borderColor: "divider", display: "flex", flexDirection: "column", minHeight: 0, bgcolor: "var(--bc-well)" }}>
          <Tabs value={tab} onChange={(_, value: 0 | 1) => { setTab(value); saveQuickFlashTab(value); }} variant="fullWidth" sx={{ m: 1, flexShrink: 0 }}>
            <Tab disableRipple={false} icon={<HistoryIcon sx={{ fontSize: 18 }} />} iconPosition="start" label={`最近烧录 ${visibleHistory.length || ""}`} />
            <Tab disableRipple={false} icon={<StarIcon sx={{ fontSize: 18 }} />} iconPosition="start" label={`收藏列表 ${fixedEntries.length || ""}`} />
          </Tabs>
          <Box sx={{ px: 1, pb: 1 }}><TextField fullWidth size="small" placeholder="搜索文件、设备型号、Product Code" value={query} onChange={(event) => setQuery(event.target.value)} InputProps={{ startAdornment: searchIcon }} sx={{ "& .MuiInputBase-input": { py: 0.8, fontSize: 12.5 } }} /></Box>
          {/* Only the bottom padding fades at the end of the list, so the mask shows just when more rows follow. */}
          <List dense sx={{ px: 1, pb: 2.5, overflow: "auto", flex: 1, maskImage: "linear-gradient(to bottom, #000 calc(100% - 20px), transparent)" }}>
            {sourceRows}
            {tab === 1 && filteredLibrary.length > visibleCount && <Button fullWidth size="small" onClick={() => setVisibleCount(count => count + 50)}>显示更多（{visibleCount} / {filteredLibrary.length}）</Button>}
            {tab === 0 && filteredHistory.length === 0 && <Box sx={{ py: 7, px: 2, textAlign: "center", color: "text.secondary" }}><HistoryIcon sx={{ opacity: 0.3, fontSize: 38 }} /><Typography fontWeight={600}>{search && visibleHistory.length ? "没有匹配的文件" : "暂无最近烧录"}</Typography></Box>}
            {tab === 1 && filteredLibrary.length === 0 && <Box sx={{ py: 7, px: 2, textAlign: "center", color: "text.secondary" }}><StarIcon sx={{ opacity: 0.3, fontSize: 38 }} /><Typography fontWeight={600}>{search && fixedEntries.length ? "没有匹配的文件" : "收藏列表为空"}</Typography><Typography variant="caption">{library.directory || "未找到收藏目录"}</Typography></Box>}
          </List>
          {library.errors.length > 0 && tab === 1 && <Alert severity="warning" sx={{ m: 1, mt: 0 }}>{library.errors.length} 个文件无法加载</Alert>}
          <Box sx={{ p: 1 }}>
            <Stack direction="row" gap={0.5}><Button fullWidth size="small" variant="outlined" disableRipple={false} startIcon={<FolderOpenIcon />} disabled={sourceLocked} onClick={chooseFile}>{batchMode ? "选择 XML" : "选择 XML/BIN"}</Button><Tooltip title="刷新收藏列表"><span><IconButton size="small" sx={{ width: 30, height: 30, border: "1px solid var(--bc-line-strong)", bgcolor: "background.paper" }} aria-label="刷新收藏列表" disabled={sourceLocked} onClick={() => void refreshLibrary()}><RefreshIcon sx={{ fontSize: 17 }} /></IconButton></span></Tooltip></Stack>
            <Typography variant="caption" color={dragOver ? "var(--bc-action)" : "text.secondary"} display="block" textAlign="center" aria-live="polite" sx={{ mt: 0.5 }}>{sourceLocked ? "操作进行中，不可切换文件" : dragOver ? (batchMode ? "松开以加载 XML" : "松开以加载 XML/BIN") : batchMode ? "也可将 XML 拖入此窗口" : ""}</Typography>
          </Box>
        </Box>

        {batchMode ? <div className="quick-flash">
          {batch.content}
          {batch.comparison && <ConfigDataComparison {...batch.comparison} written={writtenConfigData(batch.comparison.xml.bytes ?? [], [])} />}
        </div> : <div className="quick-flash">
          {progress && operationInProgress && <EepromProgress progress={progress} size={flashTarget?.size} autoReset={autoResetEsc} />}
          {notice && <Alert severity={notice.severity}>{notice.text}</Alert>}
          {generationError && <Alert severity="error">{generationError}</Alert>}
          <div className="eeprom-comparison">
            <Card className="eeprom-summary" variant="outlined">
              <div className="eeprom-summary-head">当前从站</div>
              <SummaryRow label="从站">
                <TextField select fullWidth size="small" value={slave?.position ?? ""} disabled={operationInProgress || configSaving || status.slaves.length === 0} onChange={(event) => {
                  setLastFlash(undefined); setResult(undefined); onSelectSlave(Number(event.target.value));
                }} SelectProps={{ displayEmpty: true }} inputProps={{ "aria-label": "选择烧录从站" }}>
                  {status.slaves.length === 0 && <MenuItem value="">未发现从站</MenuItem>}
                  {status.slaves.map((item) => <MenuItem key={item.position} value={item.position}>从站 {item.position} · {slaveDisplayName(item)}</MenuItem>)}
                </TextField>
              </SummaryRow>
              <SummaryRow label="ESC 型号">{slave?.chip_model || "—"}</SummaryRow>
              <SummaryRow label="Vendor ID">{identity ? hex(identity.vendor_id, 8) : "—"}</SummaryRow>
              <SummaryRow label="Product Code">{identity ? hex(identity.product_code, 8) : "—"}</SummaryRow>
              <SummaryRow label="Revision">{identity ? hex(identity.revision, 8) : "—"}</SummaryRow>
            </Card>
            <Card className="eeprom-summary" variant="outlined" sx={dragOver ? { borderColor: "var(--bc-action)", bgcolor: "var(--bc-selected)" } : undefined}>
              <div className="eeprom-summary-head">待烧录目标{target && <span>XML · {target.size} B</span>}</div>
              {path ? <>
                <SummaryRow label="文件"><Typography title={path} fontSize={12.5} fontWeight={600}>{fileName(path)}</Typography></SummaryRow>
                {bin ? <SummaryRow label="大小">{bin.size} B</SummaryRow> : <SummaryRow label="设备型号">
                  {esi && esi.devices.length > 1 ? <TextField select fullWidth size="small" value={ordinal} disabled={operationInProgress || loading || configSaving}
                    inputProps={{ "aria-label": "设备型号" }} SelectProps={{ renderValue: () => currentDevice ? esiDeviceSelectionLabel(currentDevice, esi.devices) : "请选择设备型号" }}
                    onChange={(event) => {
                      const selected = Number(event.target.value);
                      const config = deviceConfigData(esi.devices[selected]);
                      setLastFlash(undefined); setResult(undefined);
                      setOrdinal(selected); setOriginalConfigData(config); setConfigData(config);
                      void generate(esi, selected, config);
                    }}>
                    <MenuItem value={-1} disabled>请选择设备型号</MenuItem>
                    {esi.devices.map((device, index) => <MenuItem key={index} value={index}>{deviceDisplayName(device)}<Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 1 }}>· {hex(device.product_code, 8)} · Rev {hex(Number(device.revision ?? device.revision_number ?? 0), 8)}</Typography></MenuItem>)}
                  </TextField> : <Stack direction="row" alignItems="center" gap={1}><EsiIcon icon={currentDevice?.icon} />{deviceDisplayName(currentDevice)}</Stack>}
                </SummaryRow>}
                <SummaryRow label="Vendor ID">{esi ? <TargetIdentity value={esi.vendor_id} current={identity?.vendor_id} /> : "—"}</SummaryRow>
                <SummaryRow label="Product Code">{currentDevice ? <TargetIdentity value={currentDevice.product_code} current={identity?.product_code} /> : "—"}</SummaryRow>
                <SummaryRow label="Revision">{currentDevice ? <TargetIdentity value={Number(currentDevice.revision ?? currentDevice.revision_number ?? 0)} current={identity?.revision} /> : "—"}</SummaryRow>
              </> : <Stack alignItems="center" justifyContent="center" gap={1} aria-live="polite" sx={{ gridRow: "span 5", px: 2, textAlign: "center", color: "text.secondary" }}>
                <Typography fontWeight={600} color={dragOver ? "var(--bc-action)" : undefined}>{dragOver ? "松开以加载 XML/BIN" : sourcePath ? fileName(sourcePath) : "在左侧选择文件"}</Typography>
                <Typography variant="body2">{!slave ? "请先连接网卡并扫描从站" : sourcePath && loading ? "正在加载烧录文件…" : "也可将 XML/BIN 拖入此窗口"}</Typography>
                {(loading || initialSource) && <CircularProgress size={22} />}
              </Stack>}
            </Card>
          </div>

          {bin && headerNotice && <Typography variant="caption" color="text.secondary">{headerNotice}</Typography>}
          {bin ? <Card className="eeprom-summary" variant="outlined">
            <div className="eeprom-summary-head">BIN 信息</div>
            <Box sx={{ px: 2, py: 0.5 }}>
              <SummaryRow label="路径">{bin.path}</SummaryRow>
              <SummaryRow label="SHA-256">{bin.sha256}</SummaryRow>
              <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>按原始字节从地址 0 写入，不修改内容和校验</Typography>
            </Box>
          </Card> : <ConfigDataComparison current={normalizeConfigData(header?.config_data ?? (blockedByOp ? slave?.eeprom_prefix?.trim().split(/\s+/, 14).join(" ") : "") ?? "")} notice={headerNotice}
            xml={currentDevice ? parsedConfig : undefined}
            written={currentDevice && parsedConfig.bytes ? writtenConfigData(parsedConfig.bytes, normalizeConfigData(originalConfigData).bytes ?? []) : undefined}
            unsaved={Boolean(currentDevice && (parsedConfig.formatted ?? configData) !== originalConfigData)}>
            {currentDevice ? <Stack direction="row" gap={0.5} alignItems="flex-start">
              <TextField size="small" fullWidth value={configData} disabled={operationInProgress || configSaving || loading || ordinal < 0}
                error={Boolean(parsedConfig.error)} helperText={parsedConfig.error}
                onChange={(event) => {
                  requestRef.current += 1; generatedConfigRef.current = "";
                  setLastFlash(undefined); setResult(undefined); setConfigData(event.target.value.toUpperCase()); setTarget(undefined);
                }}
                onBlur={() => parsedConfig.formatted && setConfigData(parsedConfig.formatted)}
                inputProps={{ "aria-label": "快速烧录 ConfigData", className: "mono", spellCheck: false }} FormHelperTextProps={{ sx: { fontSize: 12, mt: 0.45 } }} />
              <Button size="small" sx={{ flexShrink: 0, pr: 0 }} startIcon={configSaving ? <CircularProgress size={14} color="inherit" /> : <SaveIcon />} disabled={operationInProgress || configSaving || loading || ordinal < 0 || Boolean(parsedConfig.error) || parsedConfig.formatted === originalConfigData} onClick={() => void saveConfigToFile()}>保存到 XML</Button>
            </Stack> : null}
          </ConfigDataComparison>}
        </div>}
      </Box>
    </DialogContent>
    <Divider />
    {batchMode ? batch.actions : <DialogActions sx={{ px: 2, py: 1, justifyContent: "space-between" }}>
      <Tooltip title={!bin && !esi && !loading ? "请先选择 XML/BIN 文件" : ""}><span>
        <Button className="text-action-start" disabled={(!bin && (!esi || ordinal < 0 || (Boolean(parsedConfig.error) && configData !== originalConfigData))) || operationInProgress || loading || configSaving} onClick={() => onOpenDetails({ bin, esi, ordinal, configData })}>进入 EEPROM 详情</Button>
      </span></Tooltip>
      <Stack direction="row" gap={1} alignItems="center">
        <Typography variant="caption" color="text.secondary" className={stateError && "failed-text"} role={stateError ? "alert" : undefined} sx={{ maxWidth: 420, textAlign: "right" }}>{stateError || footerHint}</Typography>
        {switchToSafeOp && <Button size="small" variant="outlined" className="quick-flash-safeop" disabled={stateRequestBlocked || operationInProgress || configSaving} onClick={switchToSafeOp}>切换到 SAFEOP</Button>}
        {flashed ? <>
          <Button disabled={Boolean(blocker)} onClick={flash}>再烧录一次</Button>
          <Button variant="contained" disabled={sourceLocked} onClick={handleClose}>关闭</Button>
        </> : <>
          <Button disabled={operationInProgress || configSaving} onClick={handleClose}>取消</Button>
          <Button variant="contained" disableRipple={false} startIcon={operationInProgress ? <CircularProgress size={16} color="inherit" /> : <ChipIcon />} disabled={Boolean(blocker)} onClick={flash}>烧录</Button>
        </>}
      </Stack>
    </DialogActions>}
  </Dialog>;
}

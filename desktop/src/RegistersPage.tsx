import { Fragment, lazy, memo, Suspense, useCallback, useDeferredValue, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Accordion, AccordionDetails, AccordionSummary, Alert, Box, Button, Card,
  CircularProgress, Collapse, Dialog, DialogActions, DialogContent, DialogTitle, Divider,
  FormControl, IconButton, MenuItem, Select, Stack,
  Link, Tab, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tabs,
  TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from "@mui/material";
import { createTheme, ThemeProvider, useTheme } from "@mui/material/styles";
import {
  CheckIcon, ChevronRightIcon, CloseIcon, CopyIcon, ChevronDownIcon,
  RefreshIcon, StarIcon, StarFilledIcon,
} from "./lineIcons";
import { BridgeRequestError, bridgeRequest } from "./api";
import { escResetText } from "./bridgeHistory";
import { rememberRegister } from "./diagnosticCache";
import { registerProfiles } from "./escHardware";
import { messageHistory, type MessageInput } from "./messageHistory";
import type { ManualTarget } from "./PdfManualViewer";
import { operationStore } from "./operationStore";
import { RegisterDetailsPanel, searchIcon } from "./pageShared";
import { isSlaveUnanswered } from "./slaveState";
import { tokens } from "./theme";
import { hex, type RegisterDefinition, type RegisterManualReference, type SlaveInfo } from "./types";
import {
  decodeRegisterFields, definitionKey, displayAddressRanges, editRegisterField, encodeRegisterInput, formatRawValue, formatRegisterBinary, formatRegisterValue,
  rawWriteProblem, registerReadbackDifference,
  requiresManualRead, isCommonRegister, matchesRegisterSearch, registerSearchRank, registerSearchText, parseRegisterAddress, registerDisplayName, registerMeaning,
  registerAccessDescription, registerAccessLabel, registerAccessShort, counterPort, registerManuals, registerNumber, registerWidth, type RegisterValue, type ValueFormat,
} from "./registerValues";

type Run = <T>(operation: () => Promise<T>, success?: string) => Promise<T | undefined>;
type CatalogView = "common" | "all";
type RegisterTab = CatalogView | "favorites";
interface RegisterView { view: CatalogView; watch: "off" | "idle" | "paused" | "running" }

// Favorites keep the last catalog tab, and continuous reading needs an explicit start on every visit.
export function registerView(state: RegisterView, action: RegisterTab | "start" | "pause"): RegisterView {
  if (action === "favorites") return { view: state.view, watch: "idle" };
  if (action === "start" || action === "pause") {
    return state.watch === "off" ? state : { ...state, watch: action === "start" ? "running" : state.watch === "running" ? "paused" : state.watch };
  }
  return { view: action, watch: "off" };
}

interface Props { slave?: SlaveInfo; ports?: { type: string }[]; actionsHost: HTMLElement | null; run: Run; onError: (text: string) => void; registerProfile: string; onOfflineProfileChange: (profile: string) => void; deviceOperationsBlocked: boolean; busy: boolean; cycleRunning: boolean; sessionContext: string }
interface WriteContext { definition?: RegisterDefinition; address: number; width: number; access: string; name: string; current?: string; conflict?: boolean }
interface ValueChange { previous: string; timestamp: number }
interface ReadJob { definition: RegisterDefinition; automatic: boolean; context: string }
interface RegisterSnapshot {
  values: RegisterValue[]; errors: Record<string, string>; skipped: Record<string, string>;
  cancelled: boolean; frame_count: number; duration_ms: number; timestamp: number;
  catalog?: RegisterDefinition[]; catalog_version?: string; error?: string;
}
interface RegisterCatalog { catalog: RegisterDefinition[] | null; catalog_version: string }
interface CachedRegisters { catalog: RegisterDefinition[]; catalogVersion: string; details: Map<string, RegisterDefinition>; values: Record<string, RegisterValue>; errors: Record<string, string>; snapshot?: RegisterSnapshot; alState: string }
const alStateKey = (slave?: SlaveInfo) => slave ? `${slave.state}:${slave.raw_state ?? slave.state}:${slave.al_status}` : "";
const snapshots = new Map<string, CachedRegisters>();
interface RegisterNavigation { view: CatalogView; group: string; query: string; showReservedAddresses: boolean; selectedKey: string; scrollTop: number }
const navigation = new Map<string, RegisterNavigation>();
let cachedSession = "";
// Load the PDF engine only when the user opens a reference manual.
const PdfManualViewer = lazy(() => import("./PdfManualViewer"));

/** Restore user choices without storing live values across connection sessions. */
function registerPreferences(profile: string): { favorites: string[]; intervalMs: number; format: ValueFormat } {
  try {
    const saved = JSON.parse(window.localStorage.getItem(`benchcat-registers:${profile}`) ?? "{}");
    // 1.4.0 kept a separate monitor list in "pinned"; both are favorites now.
    return { favorites: [...new Set<string>([saved.favorites, saved.pinned].flatMap(keys => Array.isArray(keys) ? keys : []))],
      intervalMs: [500, 1000, 2000, 5000].includes(saved.intervalMs) ? saved.intervalMs : 1000,
      format: ["hex", "decimal"].includes(saved.format) ? saved.format : "hex" };
  } catch { return { favorites: [], intervalMs: 1000, format: "hex" }; }
}
interface WriteResult { readback: string | null; fpwr_wkc: number; verified?: boolean | null; conclusion?: string }
interface RawWriteResult { write_wkc: number | null; readback: RegisterValue | null; write_error: string | null; read_error: string | null }
type RawFormat = "hex" | "decimal";

/** Preserve byte grouping only for large raw ranges. */
function spaceHexValue(value: string): string {
  return value.startsWith("0x") && value.length > 18 ? `0x${value.slice(2).replace(/(..)(?=.)/g, "$1\u2009")}` : value;
}

const groupLabels: Record<string, string> = {
  "AL State Machine": "AL 状态机", "Data Link Layer / Port Status": "链路与端口",
  "Error Counters / Diagnostics": "错误计数与诊断", "ESC Identification / Capability": "ESC 信息",
  "Station Address": "站地址", "Watchdog": "看门狗", "Event / Interrupt": "事件与中断",
  "PDI / ESC Configuration": "PDI 配置", "SII EEPROM Interface": "EEPROM 接口",
  "PHY Management / Port Status": "PHY 管理", "Distributed Clocks": "分布式时钟",
  "Write Protection / Reset": "写保护与复位", "Digital I/O / General Purpose I/O": "数字 I/O",
  "FMMU": "FMMU 映射", "SyncManager": "SyncManager 通道",
  "User RAM": "用户 RAM", "Process Data RAM": "PRAM", "Process Data RAM / PRAM": "PRAM",
  "phy": "PHY 寄存器", "lan925x_system_csr": "CSR 寄存器", "hbi_local": "HBI 寄存器",
};
const referenceGroups = ["phy", "lan925x_system_csr", "hbi_local"];
const disclosureSx = {
  borderTop: 1, borderColor: "divider", "&:before": { display: "none" },
  "& .MuiAccordionSummary-root, & .MuiAccordionSummary-root.Mui-expanded": { px: 0, minHeight: 40 },
  "& .MuiAccordionSummary-expandIconWrapper": { mr: "-4px", transitionDuration: "240ms" },
  "& .MuiAccordionDetails-root": { px: 0, pt: 0, pb: 1.5 },
};

/** Shorten display labels without changing catalog names or register identities. */
function registerLabel(name = ""): string {
  return displayAddressRanges(name.replace(/\s+Register\s*$/i, ""));
}

/** Group local references by address space, keeping CSR bridge entries together. */
function functionGroup(definition: RegisterDefinition): string {
  return referenceGroups.includes(definition.address_space ?? "") ? definition.address_space! : definition.group;
}

/** Directly readable or writable entries belong to the ordinary ECAT catalog. */
function ecatAccessible(definition: RegisterDefinition): boolean {
  return definition.direct_read_allowed === true || definition.direct_write_allowed === true;
}

/** RAM overviews are navigation rows and never device transactions. */
function isMemoryOverview(definition: RegisterDefinition): boolean {
  return definition.address_space === "process_ram_overview" || definition.address_space === "user_ram_overview";
}

/** Explain the missing direct ECAT path without implying that indirect access is impossible. */
function unavailableReason(definition: RegisterDefinition): string {
  if (definition.address_space === "phy") return "不能通过 EtherCAT 直接访问，须经 PHY 管理接口访问";
  if (definition.address_space === "lan925x_system_csr") return "CSR 寄存器属于芯片本地地址空间，需要通过 HBI 或 SPI/SQI 接口访问";
  if (definition.address_space === "hbi_local") return "HBI 寄存器属于本地主机接口窗口，需要通过对应 HBI 模式访问";
  return documentationText(definition.hardware_condition) || "当前芯片不支持或主站不可直接访问";
}

/** What reading the register may change in the slave. */
function readEffect(definition: RegisterDefinition): string {
  if (definition.address_space === "process_ram") return "读取已配置的 SyncManager 缓冲区可能影响事件或缓冲区状态";
  if (definition.address_space !== "esc_core") return "";
  if (definition.address === 0x0440) return "读取会清除过程数据看门狗事件";
  return [0x09B0, 0x09B8, 0x09C0, 0x09C8].includes(definition.address) ? "读取可能确认对应 LATCH 事件，取决于锁存单元控制权配置" : "";
}

/** Manual acquisition policy is distinct from event acknowledgement and buffer access. */
function readDescription(definition: RegisterDefinition): string {
  if (isMemoryOverview(definition)) return `进入 ${groupLabels[definition.group] ?? definition.group} 分类`;
  if (!ecatAccessible(definition)) return unavailableReason(definition);
  if (!requiresManualRead(definition)) return "";
  if (definition.address_space === "user_ram") return "不自动刷新";
  if (definition.address_space === "process_ram") return `不自动刷新，${readEffect(definition)}`;
  return readEffect(definition) || definition.read_side_effects?.map(documentationText).filter(Boolean).join(" ") || "不自动刷新，具体读取行为见操作说明";
}

/** Read hints are shared by the value cell, refresh control, and detail panel. */
function readHint(definition: RegisterDefinition): string {
  const description = readDescription(definition);
  return canRead(definition) && requiresManualRead(definition) ? `${description.replace(/。$/, "")}，在详情中点刷新图标读取` : description;
}

/** Translate reference text and omit metadata that the document does not specify. */
function documentationText(text?: string): string {
  if (!text?.trim() || /^(?:not documented|文档未注明)$/i.test(text.trim())) return "";
  return displayAddressRanges(text).replace(/not documented/gi, "文档未注明").replace(/not applicable/gi, "不适用")
    .replace(/undefined/gi, "未定义").replace(/LSB is stored at the lowest EtherCAT Core CSR address; MSB at the highest address/gi, "小端字节序：低地址存放低字节，高地址存放高字节。")
    .replace(/reserved fields must be written 0; reserved read values are not guaranteed/gi, "除字段另有说明外，保留位写入为 0。")
    .replace(/读出值不保证。/g, "")
    .replace(/Read clears the EEE wake error counter\./gi, "读取会清除 EEE 唤醒错误计数器。")
    .replace(/write 0 unless the register-specific description explicitly requires another behavior; ignore reserved read values/gi, "除字段另有说明外，保留位写入为 0；不解释读出值。")
    .replace(/LSB at lower ESC address for multi-byte ESC registers; coherent\/latch behavior is register-specific/gi, "小端字节序：低地址存放低字节。多字节一致性 / 锁存条件见具体寄存器说明。")
    .replace(/System CSRs are DWORD-oriented; HBI\/SPI bridge performs documented byte\/word assembly\/disassembly/gi, "本地系统 CSR 按 DWORD 定义；HBI / SPI 的字节 / 字访问按接口规则组装")
    .replace(/16-bit PHY register semantics; access through MII\/MMD management path/gi, "16 位 PHY 寄存器，通过 MII / MMD 管理路径访问")
    .replace(/LSB at lower ESC address; multi-byte transaction ordering is register-specific/gi, "低地址存放低字节；多字节访问顺序见具体寄存器说明")
    .replace(/LSB at lower (?:ESC|EtherCAT Core) address/gi, "低地址存放低字节")
    .replace(/Read low byte\/low part first; this latches upper bits for a consistent 64-bit snapshot\./gi, "先读取低字节 / 低半部，锁存高位以取得一致的 64 位快照")
    .replace(/for registers with snapshot-latch semantics, read the low byte\/low part first\./gi, "对具有快照锁存语义的寄存器，先读取低字节 / 低半部")
    .replace(/byte-addressed memory; (?:EtherCAT\/PDI application endianness is protocol-specific|application data endianness is protocol\/application-defined)/gi, "按字节寻址；应用数据字节序由协议 / 应用定义")
    .replace(/^field-defined$/i, "按各字段定义").replace(/^EEPROM-configurable$/i, "可由 EEPROM 配置")
    .replace(/Configuration registers with r\/\(w\) are writable only while this SyncManager is disabled \(\+0x6\[0\]=0\)\./gi, "仅在对应 SyncManager 通道禁用（激活寄存器 bit0=0）时允许修改配置。");
}

/** Only readable EtherCAT master ranges can create device reads. */
function canRead(definition: RegisterDefinition): boolean {
  return definition.direct_read_allowed === true && definition.access !== "WO" && !definition.is_reserved;
}

/** Use actionable messages for failed register operations. */
function failureText(error: unknown): string {
  return error instanceof BridgeRequestError ? error.message : "操作未完成，请检查连接后重试";
}

/** Secondary information stays available without filling the default workspace. */
function Disclosure({ title, children, defaultExpanded = false }: { title: string; children: ReactNode; defaultExpanded?: boolean }) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  return <Accordion square expanded={expanded} onChange={(_, value) => setExpanded(value)} disableGutters elevation={0} sx={disclosureSx}
    slotProps={{ transition: { timeout: 240, unmountOnExit: true } }}>
    <AccordionSummary expandIcon={<ChevronDownIcon sx={{ fontSize: 17 }} />}><Typography fontSize={12}>{title}</Typography></AccordionSummary>
    <AccordionDetails>{children}</AccordionDetails>
  </Accordion>;
}

/** Separate reference sections with consistent headings and readable field rows. */
function DocumentationSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return <Stack spacing={0.75}>
    <Typography fontSize={12} fontWeight={600}>{title}</Typography>
    {children}
  </Stack>;
}

/** Use the same English permission codes and hover explanations throughout the page. */
function RegisterAccess({ access, short }: { access?: string; short?: boolean }) {
  return <Tooltip title={registerAccessDescription(access)}>
    <Typography component="span" sx={{ fontSize: "inherit", color: "inherit" }}>{(short ? registerAccessShort : registerAccessLabel)(access)}</Typography>
  </Tooltip>;
}

/** Field permissions and meanings remain together within each separated row. */
function DocumentationFields({ fields }: { fields: NonNullable<RegisterDefinition["fields"]> }) {
  return <Stack divider={<Divider />} spacing={1}>
    {fields.filter(field => !field.reserved).map((field, index) => {
      const accesses = [["ECAT", field.ecat_access], ["PDI", field.pdi_access]]
        .filter(([, access]) => documentationText(registerAccessLabel(access)));
      const description = documentationText(field.description);
      return <Box key={`${field.bits}-${index}`} sx={{ lineHeight: 1.7 }}>
        <Typography fontSize={11} fontWeight={600}>{field.bits} · {field.name}</Typography>
        {accesses.length > 0 && <Stack direction="row" spacing={0.75} divider={<Typography fontSize={11} color="text.secondary">·</Typography>}>
          {accesses.map(([label, access]) => <Typography key={label} fontSize={11} color="text.secondary">{label}：<RegisterAccess access={access} /></Typography>)}
        </Stack>}
        {description && <Typography fontSize={11} sx={{ mt: 0.25, lineHeight: 1.7, whiteSpace: "pre-line" }}>{description}</Typography>}
      </Box>;
    })}
  </Stack>;
}

interface RegisterRowProps {
  definition: RegisterDefinition; index: number; value?: string; change?: ValueChange; error?: string;
  format: ValueFormat; offline: boolean; monitor: boolean; selected: boolean; writing: boolean; reading: boolean;
  detailsVisible: boolean; favorite: boolean; favoriteFeedback: boolean;
  onSelect: (definition: RegisterDefinition) => void;
  onFavorite: (definition: RegisterDefinition) => void;
}

const registerRowHeight = 30;

/** Unchanged rows stay idle when selection, editor state, or another value changes. */
const RegisterTableRow = memo(function RegisterTableRow({ definition, index, value, change, error, format, offline, monitor, selected,
  writing, reading, detailsVisible, favorite, favoriteFeedback, onSelect, onFavorite }: RegisterRowProps) {
  const key = definitionKey(definition), name = registerDisplayName(definition), meaning = registerMeaning(definition, value);
  const formattedValue = value ? formatRegisterValue(value, format) : undefined;
  const valueHint = monitor && change && formattedValue ? `${formatRegisterValue(change.previous, format)} → ${formattedValue}` : formattedValue;
  const hasValue = Boolean(value) && !isMemoryOverview(definition) && ecatAccessible(definition);
  const valueTooltip = [valueHint, error || readHint(definition)].filter(Boolean).join("\n");
  return <TableRow className="data-row" key={key} data-register-key={key} data-register-index={index} aria-rowindex={index + 2} hover selected={selected} tabIndex={writing ? -1 : 0}
    onClick={() => onSelect(definition)} onKeyDown={(event) => { if (event.target === event.currentTarget && event.key === "Enter") onSelect(definition); }}
    sx={{ cursor: "pointer", height: registerRowHeight, "&:hover .register-favorite, &:focus-within .register-favorite": { visibility: "visible" }, "&.Mui-selected": { bgcolor: "var(--bc-selected)" } }}>
    <TableCell className="mono register-address">{isMemoryOverview(definition) ? definition.address_text?.replace("-", "–\n") : hex(definition.address)}</TableCell>
    {/* Show bilingual register names only after a deliberate hover. */}
    <TableCell className="data-name" title={name}><Tooltip title={<Stack spacing={0.25} sx={{ overflowWrap: "anywhere" }}><span>{name}</span>{name !== (definition.official_name ?? definition.name) && <span>{definition.official_name ?? definition.name}</span>}</Stack>}><Typography fontSize="inherit" noWrap>{name}</Typography></Tooltip></TableCell>
    {!offline && <TableCell className={detailsVisible ? "register-current" : undefined}><Tooltip title={valueTooltip ? <Box sx={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>{valueTooltip}</Box> : ""}>
      <Typography className={hasValue ? "mono" : undefined} fontSize={hasValue ? 13 : 12.5} color={hasValue ? "text.primary" : "text.secondary"} noWrap>
        {isMemoryOverview(definition) ? readDescription(definition) : !ecatAccessible(definition) ? "ECAT 不可访问" : value ? formattedValue : error ? <span className="failed-text">读取失败</span> : definition.is_reserved ? "保留地址" : definition.access === "WO" ? "只写" : requiresManualRead(definition) ? "需手动读取" : definition.automatic_read_allowed === false ? "不适用" : reading ? "读取中…" : "未读取"}
        {value && meaning && <Box component="span" className="value-description" sx={{ ml: 0.75, fontFamily: "fontFamily" }}>{meaning}</Box>}
        {value && error && <Box component="span" className="failed-text" sx={{ ml: 0.75, fontFamily: "fontFamily", fontSize: 11 }}>旧值 · 读取失败</Box>}
        {monitor && change && <Box component="span" sx={{ color: "warning.main", ml: 0.75, fontFamily: "fontFamily", fontSize: 11 }}>变化</Box>}
      </Typography>
    </Tooltip></TableCell>}
    <TableCell className="register-access">{isMemoryOverview(definition) ? "—" : <RegisterAccess short access={definition.master_access ?? definition.access} />}</TableCell>
    {!detailsVisible && <TableCell className="data-number">{isMemoryOverview(definition) ? "—" : `${registerWidth(definition)} B`}</TableCell>}
    <TableCell className="register-row-action">{!isMemoryOverview(definition) && <IconButton size="small" className="register-favorite" aria-label={`${favorite ? "取消收藏" : "收藏"} ${registerLabel(definition.name)}`}
      sx={{ p: 0.5, visibility: favorite ? "visible" : "hidden" }} onClick={(event) => {
        event.stopPropagation();
        onFavorite(definition);
      }}>{favorite ? <StarFilledIcon className={favoriteFeedback ? "register-star-selected" : undefined} sx={{ fontSize: 16 }} /> : <StarIcon sx={{ fontSize: 16 }} />}</IconButton>}</TableCell>
  </TableRow>;
});

interface RegisterTableProps {
  ref: React.Ref<() => void>;
  definitions: RegisterDefinition[]; values: Record<string, RegisterValue>; changes: Record<string, ValueChange>;
  errors: Record<string, string>; favorites: Set<string>; selectedKey: string; favoriteFeedback?: string;
  format: ValueFormat; offline: boolean; monitor: boolean; writing: boolean; reading: boolean; scope: string;
  loading: boolean; emptyText: string; detailsVisible: boolean;
  initialScrollTop: number; onScrollPosition: (top: number) => void;
  onSelect: RegisterRowProps["onSelect"]; onFavorite: RegisterRowProps["onFavorite"];
}
const registerHeaderHeight = 32;
const registerOverscan = 8;

/** Keep only viewport rows mounted while spacer rows preserve the full scroll range. */
const VirtualRegisterTable = memo(function VirtualRegisterTable({ ref, definitions, values, changes, errors, favorites, selectedKey,
  favoriteFeedback, format, offline, monitor, writing, reading, scope, loading, emptyText, detailsVisible, initialScrollTop, onScrollPosition, onSelect, onFavorite }: RegisterTableProps) {
  const container = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef(initialScrollTop);
  const previousScope = useRef(scope);
  const [viewport, setViewport] = useState({ top: 0, height: 0 });
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const resize = () => setViewport((current) => current.height === element.clientHeight ? current : { ...current, height: element.clientHeight });
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // Filters reset the scroll position; selecting or favoriting a row does not.
  useLayoutEffect(() => {
    if (previousScope.current !== scope) { pendingScroll.current = 0; previousScope.current = scope; }
    if (!definitions.length || !container.current) return;
    container.current.scrollTop = pendingScroll.current;
    const top = container.current.scrollTop;
    setViewport((current) => current.top === top ? current : { ...current, top });
    onScrollPosition(top);
  }, [scope, definitions.length, onScrollPosition]);
  const firstVisible = Math.floor(Math.max(0, viewport.top - registerHeaderHeight) / registerRowHeight);
  const columnCount = (offline ? 5 : 6) - (detailsVisible ? 1 : 0);
  const start = Math.max(0, Math.min(firstVisible - registerOverscan, definitions.length - 1));
  const end = Math.min(definitions.length, Math.ceil((viewport.top + viewport.height) / registerRowHeight) + registerOverscan);

  // A virtual row may need to be mounted before it can receive focus.
  const focusRow = (target: number) => {
    if (!container.current || target < 0 || target >= definitions.length) return;
    const element = container.current, top = target * registerRowHeight + registerHeaderHeight;
    if (top < element.scrollTop + registerHeaderHeight) element.scrollTop = top - registerHeaderHeight;
    else if (top + registerRowHeight > element.scrollTop + element.clientHeight) element.scrollTop = top + registerRowHeight - element.clientHeight;
    setViewport((current) => ({ ...current, top: element.scrollTop }));
    requestAnimationFrame(() => element.querySelector<HTMLTableRowElement>(`tr[data-register-index="${target}"]`)?.focus({ preventScroll: true }));
  };
  useImperativeHandle(ref, () => () => focusRow(definitions.findIndex(item => definitionKey(item) === selectedKey)));
  const navigate = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const row = event.target as HTMLElement;
    if (!row.dataset.registerIndex || writing) return;
    const index = Number(row.dataset.registerIndex);
    const target = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1
      : event.key === "Home" ? 0 : event.key === "End" ? definitions.length - 1 : undefined;
    if (target === undefined || target < 0 || target >= definitions.length) return;
    event.preventDefault();
    focusRow(target);
  };
  return <TableContainer ref={container} onKeyDown={navigate} onScroll={(event) => {
    const top = event.currentTarget.scrollTop;
    pendingScroll.current = top;
    onScrollPosition(top);
    setViewport((current) => current.top === top ? current : { ...current, top });
  }} sx={{ flex: 1, minHeight: 0, overflowAnchor: "none" }}>
    {/* Keep values beside register names as the detail panel opens. */}
    <Table className="data-table register-table" size="small" aria-rowcount={definitions.length + 1}>
      <TableHead><TableRow aria-rowindex={1}>
        <TableCell sx={{ width: 88 }}>地址</TableCell><TableCell>寄存器</TableCell>{!offline && <TableCell sx={{ width: detailsVisible ? 200 : "42%" }}>当前值</TableCell>}
        <TableCell className="register-access" sx={{ width: 80 }}>权限</TableCell>{!detailsVisible && <TableCell className="data-number" sx={{ width: 56 }}>宽度</TableCell>}<TableCell sx={{ width: 32 }} />
      </TableRow></TableHead>
      <TableBody>
        {start > 0 && <TableRow aria-hidden><TableCell colSpan={columnCount} style={{ padding: 0, border: 0, height: start * registerRowHeight }} /></TableRow>}
        {definitions.slice(start, end).map((definition, offset) => {
          const key = definitionKey(definition);
          return <RegisterTableRow key={key} definition={definition} index={start + offset} value={values[key]?.data} change={changes[key]} error={errors[key]}
            format={format} offline={offline} detailsVisible={detailsVisible} monitor={monitor} selected={key === selectedKey} writing={writing} reading={reading && !values[key]}
            favorite={favorites.has(key)} favoriteFeedback={favoriteFeedback === key} onSelect={onSelect} onFavorite={onFavorite} />;
        })}
        {end < definitions.length && <TableRow aria-hidden><TableCell colSpan={columnCount} style={{ padding: 0, border: 0, height: (definitions.length - end) * registerRowHeight }} /></TableRow>}
        {!definitions.length && <TableRow><TableCell colSpan={columnCount} className="pdo-empty">
          {loading ? <Box className="register-loading"><CircularProgress size={22} /></Box> : emptyText}
        </TableCell></TableRow>}
      </TableBody>
    </Table>
  </TableContainer>;
});

/** A session snapshot serves all list views; only continuous reading of the favorites repeats reads. */
export const RegistersPage = memo(function RegistersPage({ slave, ports, actionsHost, run, onError, registerProfile, onOfflineProfileChange, deviceOperationsBlocked, busy, cycleRunning, sessionContext }: Props) {
  const offline = !slave;
  const identity = slave ? `${slave.position}:${slave.configured_address}:${Object.values(slave.identity).join(":")}` : "none";
  const context = `${sessionContext}:${identity}:${registerProfile}`;
  const alState = alStateKey(slave);
  const lastAlState = useRef(snapshots.get(context)?.alState ?? alState);
  const savedNavigation = useRef(cachedSession === sessionContext ? navigation.get(context) : undefined);
  const scrollPosition = useRef(savedNavigation.current?.scrollTop ?? 0);
  // 只有用户自己点开详情才播动画，程序自动选中时直接显示。
  const [animateDetails, setAnimateDetails] = useState(false);
  const outerTheme = useTheme();
  // The nested theme also reaches portal menus and dialogs, without affecting other pages.
  const registerTheme = useMemo(() => createTheme(outerTheme, {
    components: {
      MuiButtonBase: {
        defaultProps: { disableRipple: true },
        styleOverrides: { root: {
          transition: "background-color 120ms ease-out, color 120ms ease-out, box-shadow 120ms ease-out",
          "&.Mui-focusVisible": { outline: `2px solid ${tokens.accent}`, outlineOffset: 2 },
        } },
      },
      MuiButton: { styleOverrides: { root: {
        transition: "background-color 120ms ease-out, color 120ms ease-out, border-color 120ms ease-out, box-shadow 120ms ease-out",
        "&:active:not(.Mui-disabled)": { backgroundColor: tokens.pressed },
        "&.MuiButton-contained:active:not(.Mui-disabled)": { backgroundColor: tokens.actionPressed, boxShadow: "inset 0 2px 3px #10121630" },
        "&.MuiButton-containedError:active:not(.Mui-disabled)": { backgroundColor: "#963025" },
      } } },
      MuiIconButton: { styleOverrides: { root: {
        transition: "background-color 120ms ease-out, color 120ms ease-out",
        "&:active:not(.Mui-disabled)": { backgroundColor: tokens.pressed },
      } } },
    },
  }), [outerTheme]);
  const [catalog, setCatalog] = useState<RegisterDefinition[]>([]);
  const catalogVersion = useRef("");
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [pageError, setPageError] = useState("");
  const [{ view, watch }, changeView] = useReducer(registerView, { view: savedNavigation.current?.view ?? (offline ? "all" : "common"), watch: "off" });
  const monitor = watch !== "off", watching = watch === "running";
  const [group, setGroup] = useState(savedNavigation.current?.group ?? "");
  const [query, setQuery] = useState(savedNavigation.current?.query ?? "");
  const [monitorQuery, setMonitorQuery] = useState("");
  const [selected, setSelected] = useState<RegisterDefinition>();
  const [expandedField, setExpandedField] = useState<string>();
  const [fieldVariant, setFieldVariant] = useState("");
  const [detailError, setDetailError] = useState("");
  const preferences = useMemo(() => registerPreferences(registerProfile), [registerProfile]);
  const [favorites, setFavorites] = useState<RegisterDefinition[]>([]);
  const [values, setValues] = useState<Record<string, RegisterValue>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [changes, setChanges] = useState<Record<string, ValueChange>>({});
  const [snapshotInfo, setSnapshotInfo] = useState<RegisterSnapshot>();
  const [showReservedAddresses, setShowReservedAddresses] = useState(savedNavigation.current?.showReservedAddresses ?? false);
  const [format, setFormat] = useState<ValueFormat>(preferences.format);
  const [reading, setReading] = useState(false);
  // A click made during a monitor read waits for it, so the buttons do not blink on every round.
  const monitorRead = useRef<Promise<void>>(undefined);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [intervalMs, setIntervalMs] = useState(preferences.intervalMs);
  const [manualTarget, setManualTarget] = useState<ManualTarget>();
  const [manualOpen, setManualOpen] = useState(false);
  // A stable callback lets the PDF viewer ignore register acquisition updates.
  const closeManual = useCallback(() => setManualOpen(false), []);
  const [watchConfirmOpen, setWatchConfirmOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [rawAddress, setRawAddress] = useState("0x0000");
  const [rawSize, setRawSize] = useState(1);
  const [rawFormat, setRawFormat] = useState<RawFormat>("hex");
  const [rawWriteInput, setRawWriteInput] = useState("");
  const [rawWriteWkc, setRawWriteWkc] = useState<number | null>();
  const [rawReadWkc, setRawReadWkc] = useState<number | null>();
  const clearRaw = () => { setRawWriteInput(""); setRawResult(undefined); setRawError(""); setRawWriteWkc(undefined); setRawReadWkc(undefined); };
  const [rawResult, setRawResult] = useState<RegisterValue>();
  const [rawError, setRawError] = useState("");
  // A slave that stopped answering may have restarted: its last raw reading no longer describes it.
  const lost = Boolean(slave && isSlaveUnanswered(slave));
  useEffect(() => { if (lost) { setRawResult(undefined); setRawReadWkc(undefined); setRawWriteWkc(undefined); } }, [lost]);
  const [writeContext, setWriteContext] = useState<WriteContext>();
  const [writeInput, setWriteInput] = useState("");
  const [writeFormat, setWriteFormat] = useState<ValueFormat>("hex");
  const [writeError, setWriteError] = useState("");
  const [writeMessage, setWriteMessage] = useState("");
  const [writeTone, setWriteTone] = useState<"success" | "warning" | "error" | "neutral">("success");
  const [readbackKeys, setReadbackKeys] = useState<Set<string>>(new Set());
  const reportedErrors = useRef<string[]>([]);
  useEffect(() => {
    // Raw writes already produce a single history notice, including readback failures.
    const current = [pageError, detailError, rawWriteWkc === undefined ? rawError : ""];
    const changed = current.filter((text, index) => text && text !== reportedErrors.current[index]);
    if (changed.length) onError([...new Set(changed)].join("；"));
    reportedErrors.current = current;
  }, [pageError, detailError, rawError, rawWriteWkc, onError]);
  const [writing, setWriting] = useState(false);
  const [resetConfirm, setResetConfirm] = useState(false);
  const [copied, setCopied] = useState(false);
  const [favoriteFeedback, setFavoriteFeedback] = useState<string>();
  const cache = useRef(new Map<string, Promise<RegisterDefinition>>());
  const resolvedDefinitions = useRef(new Map<string, RegisterDefinition>());
  const valuesRef = useRef(values);
  const selectedRef = useRef(selected);
  const dirtyRef = useRef(false);
  const attempted = useRef(new Set<string>());
  const queue = useRef<ReadJob[]>([]);
  const queued = useRef(new Set<string>());
  const automaticPaused = useRef(false);
  const fullReadQueued = useRef(false);
  const fullReadNotify = useRef(false);
  const initialReadDone = useRef(false);
  const defaultSelectionDone = useRef(false);
  const snapshotRequest = useRef<string | undefined>(undefined);
  const persistedFavorites = useRef(preferences.favorites);
  const requestSequence = useRef(0);
  const pendingKey = useRef("");
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const drainRef = useRef<() => Promise<void>>(async () => {});
  const blockedRef = useRef(deviceOperationsBlocked);
  const contextRef = useRef(context);
  contextRef.current = context;
  valuesRef.current = values;
  selectedRef.current = selected;
  blockedRef.current = deviceOperationsBlocked;

  // Clear transient copy feedback when it expires or the displayed value changes.
  useEffect(() => {
    setCopied(false);
  }, [selected, format, selected ? values[definitionKey(selected)]?.data : undefined]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);
  // Animate only a newly added favorite, rather than every remount of a saved star.
  useEffect(() => {
    if (!favoriteFeedback) return;
    const timer = window.setTimeout(() => setFavoriteFeedback(undefined), 160);
    return () => window.clearTimeout(timer);
  }, [favoriteFeedback]);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = operationStore.subscribe(() => { void drainRef.current(); });
    return () => {
      mounted.current = false; queue.current = []; queued.current.clear(); unsubscribe();
      if (snapshotRequest.current) void bridgeRequest("register_cancel", { request_id: snapshotRequest.current }).catch(() => {});
    };
  }, []);
  useEffect(() => {
    let active = true;
    if (cachedSession !== sessionContext) { snapshots.clear(); navigation.clear(); cachedSession = sessionContext; }
    // Another model of the same slave is read again when it is chosen, not shown from an earlier read.
    for (const key of snapshots.keys()) if (key !== context && key.startsWith(`${sessionContext}:${identity}:`)) snapshots.delete(key);
    const saved = snapshots.get(context);
    cache.current = new Map(); resolvedDefinitions.current = saved?.details ?? new Map();
    catalogVersion.current = saved?.catalogVersion ?? ""; queue.current = []; queued.current.clear(); attempted.current.clear();
    automaticPaused.current = false; fullReadQueued.current = false; fullReadNotify.current = false; initialReadDone.current = Boolean(saved?.snapshot);
    defaultSelectionDone.current = false;
    dirtyRef.current = false; cancelSelection();
    const favoriteIds = new Set(persistedFavorites.current);
    setCatalog(saved?.catalog ?? []); setSelected(undefined); setFavorites((saved?.catalog ?? []).filter(item => favoriteIds.has(definitionKey(item))));
    setValues(saved?.values ?? {}); valuesRef.current = saved?.values ?? {}; setErrors(saved?.errors ?? {});
    setChanges({}); setSnapshotInfo(saved?.snapshot); setReadbackKeys(new Set());
    setReading(false);
    setPageError(""); setDetailError(""); setManualOpen(false); setWriteContext(undefined); setWatchConfirmOpen(false);
    setRawOpen(false); clearRaw(); setResetConfirm(false); changeView(view);
    setCatalogLoading(true);
    bridgeRequest<RegisterCatalog>("register_catalog", { position: slave?.position, profile: registerProfile, catalog_version: catalogVersion.current })
      .then((data) => { if (active) acceptCatalog(data.catalog, data.catalog_version); })
      .catch((error) => { if (active) setPageError(failureText(error)); })
      .finally(() => { if (active) setCatalogLoading(false); });
    return () => { active = false; };
  }, [context]);

  // Persist UI choices; runtime snapshots are scoped to the current connection.
  useEffect(() => {
    if (!catalog.length) return;
    const ids = new Set([...persistedFavorites.current, ...favorites.map(definitionKey)]);
    setFavorites(catalog.filter((item) => ids.has(definitionKey(item))));
  }, [catalog]);
  useEffect(() => {
    if (!catalog.length) return;
    const available = new Set(catalog.map(definitionKey));
    persistedFavorites.current = [...persistedFavorites.current.filter((id) => !available.has(id)), ...favorites.map(definitionKey)];
    window.localStorage.setItem(`benchcat-registers:${registerProfile}`, JSON.stringify({ favorites: persistedFavorites.current, intervalMs, format }));
  }, [favorites, intervalMs, format, registerProfile]);
  useEffect(() => {
    if (catalog.length) snapshots.set(context, { catalog, catalogVersion: catalogVersion.current, details: resolvedDefinitions.current, values, errors, snapshot: snapshotInfo, alState: lastAlState.current });
  }, [catalog, values, errors, snapshotInfo, context]);

  // Reference-only groups are explicit choices and always appear at the end of the menu.
  const groups = useMemo(() => {
    const available = new Set(catalog.filter((item) => ecatAccessible(item) || referenceGroups.includes(functionGroup(item))).map(functionGroup));
    return [...available].filter((item) => !referenceGroups.includes(item)).concat(referenceGroups.filter((item) => available.has(item)));
  }, [catalog]);
  // Collapse RAM in the all-functions view; each category retains its individual read windows.
  const listCatalog = useMemo(() => {
    if (view !== "all" || group || query.trim()) return catalog;
    const memorySpaces = ["user_ram", "process_ram"];
    const overviews = memorySpaces.flatMap((space): RegisterDefinition[] => {
      const windows = catalog.filter((item) => item.address_space === space);
      if (!windows.length) return [];
      const first = windows[0], processRam = space === "process_ram";
      const start = processRam ? 0x1000 : first.address;
      const end = processRam ? 0x1FFF : Math.max(...windows.map((item) => item.address + registerWidth(item) - 1));
      const name = processRam ? "PRAM" : "用户 RAM";
      return [{
        ...first, definition_id: `${registerProfile}|${space}_overview`, address_space: `${space}_overview`,
        address: start, address_text: `${hex(start)}-${hex(end)}`, width: end - start + 1, width_bits: (end - start + 1) * 8,
        name, official_name: processRam ? "Process Data RAM" : "User RAM", description: `进入 ${name} 分类`,
        direct_read_allowed: false, direct_write_allowed: false, automatic_read_allowed: false,
      }];
    });
    return [...catalog.filter((item) => !memorySpaces.includes(item.address_space ?? "")), ...overviews];
  }, [catalog, view, group, query, registerProfile]);
  const deferredQuery = useDeferredValue(query);
  const searchCatalog = useMemo(() => listCatalog.map(item => ({ item, itemGroup: functionGroup(item), searchText: registerSearchText(item) })), [listCatalog]);
  // Keep typing urgent while list filtering and ranking use cached search text.
  const filtered = useMemo(() => {
    const text = deferredQuery.trim().toLowerCase();
    return searchCatalog.flatMap(({ item, itemGroup, searchText }) => {
      if (!ecatAccessible(item) && !isMemoryOverview(item) && !(referenceGroups.includes(group) && itemGroup === group)) return [];
      if (!showReservedAddresses && item.is_reserved) return [];
      if (!text && view === "common" && !isCommonRegister(item)) return [];
      const port = counterPort(item.address);
      if (!text && view === "common" && port !== undefined && ["none", "unconfigured"].includes(ports?.[port]?.type ?? "")) return [];
      if (group && itemGroup !== group) return [];
      const addressRank = registerSearchRank(item, text, searchText);
      const rank = Number.isFinite(addressRank) ? addressRank : text && (groupLabels[itemGroup] ?? "").includes(text) ? 3 : Infinity;
      return Number.isFinite(rank) ? [{ definition: item, rank }] : [];
    }).sort((left, right) => left.rank - right.rank || left.definition.address - right.definition.address).map((item) => item.definition);
  }, [searchCatalog, view, group, deferredQuery, showReservedAddresses, ports]);
  const favoriteKeys = useMemo(() => new Set(favorites.map(definitionKey)), [favorites]);
  const visibleFavorites = useMemo(() => monitorQuery ? favorites.filter(item => matchesRegisterSearch(item, monitorQuery)) : favorites, [favorites, monitorQuery]);
  const displayed = monitor ? visibleFavorites : filtered;
  const selectedKey = selected ? definitionKey(selected) : "";
  // Keep browsing state within the connection, without keeping hardware monitoring active off-page.
  useEffect(() => {
    if (!catalog.length) return;
    navigation.set(context, { view, group, query, showReservedAddresses, selectedKey, scrollTop: scrollPosition.current });
  }, [context, catalog, view, group, query, showReservedAddresses, selectedKey]);
  const rememberScroll = useCallback((top: number) => {
    if (monitor) return;
    scrollPosition.current = top;
    const saved = navigation.get(context);
    if (saved) saved.scrollTop = top;
  }, [context, monitor]);
  // Reset conditional tables on selection; reset status is the normal read interpretation.
  useEffect(() => setExpandedField(undefined), [selectedKey, fieldVariant]);
  useEffect(() => { setFieldVariant(selected?.field_variants?.[0]?.name === "读取状态" ? "读取状态" : ""); }, [selectedKey, selected?.field_variants]);
  const variantFields = selected?.field_variants?.find((variant) => variant.name === fieldVariant)?.fields;
  const parsedDefinition = selected && variantFields ? { ...selected, fields: variantFields, bit_fields: [] } : selected;
  const selectedValue = values[selectedKey];
  // Keep documented metadata only, excluding the routine little-endian explanation.
  const documentationItems: [string, string | undefined][] = selected ? [
    ["主站权限", registerAccessLabel(selected.master_access ?? selected.access)],
    ["PDI 权限", registerAccessLabel(selected.pdi_access)],
    ["复位 / 默认值", selected.reset_value],
    ["上电值", selected.power_on_default !== selected.reset_value ? selected.power_on_default : undefined],
    ["AL 状态限制", selected.state_restriction],
    ["硬件 / 访问条件", selected.hardware_condition],
    ["保留位规则", selected.fields?.some((field) => field.reserved) || selected.field_variants?.some((variant) => variant.fields.some((field) => field.reserved)) ? selected.reserved_bits_rule : undefined],
    ["字节序", selected.byte_order],
  ] : [];
  const visibleDocumentationItems = documentationItems.map(([label, text]) => [label, documentationText(text)])
    .filter(([label, text]) => text && !(label === "字节序" && text === "小端字节序：低地址存放低字节，高地址存放高字节。"));
  const readAcknowledgementEvents: Partial<Record<number, string>> = {
    0x0110: "链路状态事件", 0x0111: "链路状态事件",
    0x0130: " AL 状态事件", 0x0131: " AL 状态事件",
  };
  const readAcknowledgementEvent = selected?.address_space === "esc_core" ? readAcknowledgementEvents[selected.address] : undefined;
  const readNotes: [string, string][] = readAcknowledgementEvent
    ? [["读取确认", `读取会确认${readAcknowledgementEvent}（0x0210），BenchCAT 不使用该事件，可自动刷新。`]]
    : (selected?.read_side_effects ?? []).map(text => [selected?.address_space === "user_ram" || selected?.address_space === "process_ram" ? "读取说明" : /Read clears.*counter/i.test(text) ? "读取清除" : "读取确认", text]);
  const operationNotes: [string, string | undefined][] = selected ? [
    ...readNotes,
    ...(selected.write_side_effects ?? []).map((text): [string, string] => ["写入副作用", text]),
    ["写入顺序", selected.write_sequence],
    ...(selected.documentation_notes ?? []).map((text): [string, string] => ["", text]),
  ] : [];
  const visibleOperationNotes = operationNotes.map(([label, text]) => [label, documentationText(text)]).filter(([, text]) => text);
  const rawNumericAddress = parseRegisterAddress(rawAddress);
  const rawDefinition = catalog.find((item) => ["esc_core", "user_ram", "process_ram"].includes(item.address_space ?? "") && item.address === rawNumericAddress && registerWidth(item) === rawSize);
  // Catalog matches are informational; raw access always uses the user's byte length.
  const rawSizeError = !Number.isInteger(rawSize) || rawSize < 1 || rawSize > 256 ? "1–256 B"
    : rawNumericAddress !== undefined && rawNumericAddress + rawSize > 0x10000 ? "越界" : "";
  const rawValid = rawNumericAddress !== undefined && !rawSizeError;
  // Any register inside the range counts, whatever length the user typed.
  const rawEffect = rawOpen && rawValid ? catalog.filter(item => item.address < rawNumericAddress + rawSize && item.address + registerWidth(item) > rawNumericAddress)
    .map(readEffect).find(Boolean) : undefined;
  const rawLabel = rawDefinition ? registerDisplayName(rawDefinition) : "ESC 直接读写";
  const rawWriteBytes = encodeRegisterInput(rawWriteInput, rawSize, rawFormat);
  const rawReadback = rawWriteWkc === 1 && rawResult && rawWriteBytes && !rawError
    ? registerReadbackDifference(rawWriteBytes, rawResult.data) ?? "已写入并回读" : "";
  const rawInputError = rawWriteInput && !rawWriteBytes && !rawSizeError
    ? `${rawSize} B ${rawFormat === "hex" ? "十六" : "十"}进制无符号整数` : "";
  const writeBytes = writeContext ? encodeRegisterInput(writeInput, writeContext.width, writeFormat) : undefined;
  const controlsBlocked = deviceOperationsBlocked || reading || writing;
  const accessBlocked = controlsBlocked || busy || !slave;
  const busyHint = accessBlocked ? "请等当前操作完成" : "";
  const detailBlocked = accessBlocked || loadingDetail;
  const detailHint = detailBlocked ? "请等当前操作完成" : "";
  const resetHint = cycleRunning ? "请先停止周期通信，再复位 ESC" : detailHint;
  const resetBlocked = detailBlocked || cycleRunning;
  const rawReadBlocked = accessBlocked || !rawValid;
  const rawWriteBlocked = lost || rawReadBlocked || !rawWriteBytes;
  const rawHint = deviceOperationsBlocked ? "当前不可操作从站" : lost ? "从站没有应答，不能写入" : writing ? "正在写入" : reading ? "正在读取" : "";
  const writable = Boolean(selected?.direct_write_allowed && selected.access !== "RO");
  const editorVisible = Boolean(selected && (offline || writable) && !rawOpen);
  const fieldEditing = editorVisible && selected?.access !== "WAC" && Boolean(selected && registerWidth(selected) <= 8);
  const targetData = writeBytes?.match(/../g)?.join(" ") ?? (!writeInput && writeContext
    ? !offline && writeContext.access === "RW" && writeContext.current ? writeContext.current : Array(writeContext.width).fill("00").join(" ")
    : undefined);
  const fieldData = fieldEditing || offline ? targetData : selectedValue?.data;
  const selectedFields = parsedDefinition && fieldData && (!selected?.field_variants?.length || variantFields) ? decodeRegisterFields(parsedDefinition, fieldData) : [];
  const editorBlocked = (!offline && controlsBlocked) || Boolean(detailError) || !writeContext || writeContext.conflict === true;
  const writeBlocked = lost || detailBlocked || editorBlocked || !writeBytes;
  const needsCurrent = !offline && fieldEditing && selected && canRead(selected) && !["W1C", "W1S"].includes(selected.access)
    && (!writeContext?.current || selectedValue?.wkc !== 1 || Boolean(errors[selectedKey]));
  const fieldsBlocked = editorBlocked || needsCurrent;
  const writeDisabledReason = deviceOperationsBlocked ? "当前不可操作从站" : lost ? "从站没有应答" : writing ? "正在写入" : reading ? "正在读取" : detailError ? "寄存器详情加载失败" : !writeContext ? "正在加载寄存器" : !writeInput ? "请输入写入值" : "";

  /** Replace catalogs only when capabilities change, invalidating stale detail requests. */
  const acceptCatalog = (definitions: RegisterDefinition[] | null | undefined, version?: string) => {
    if (!definitions) return;
    if (version !== catalogVersion.current) {
      cache.current = new Map(); resolvedDefinitions.current = new Map();
      // 首次读取可能按实际通道数换目录；选中的寄存器还在就保留，否则详情会自己关掉。
      const current = selectedRef.current && definitionKey(selectedRef.current);
      const keys = new Set(definitions.map(definitionKey));
      if (pendingKey.current && !keys.has(pendingKey.current)) cancelSelection();
      if (current && !keys.has(current)) { setSelected(undefined); setWriteContext(undefined); }
    }
    catalogVersion.current = version ?? "";
    setCatalog(definitions);
  };

  /** Detailed permissions and read side effects are resolved before automatic reads. */
  const loadDefinition = (definition: RegisterDefinition): Promise<RegisterDefinition> => {
    const key = definitionKey(definition);
    const resolved = resolvedDefinitions.current.get(key);
    if (resolved) return Promise.resolve(resolved);
    let pending = cache.current.get(key);
    if (!pending) {
      const resolvedCache = resolvedDefinitions.current;
      pending = bridgeRequest<RegisterDefinition>("register_definition", { position: slave?.position, profile: registerProfile, definition_id: definition.definition_id })
        .then((detail) => { resolvedCache.set(key, detail); return detail; });
      const currentCache = cache.current;
      currentCache.set(key, pending);
      void pending.catch(() => { if (currentCache.get(key) === pending) currentCache.delete(key); });
    }
    return pending;
  };

  /** Manual, automatic and watched values update the same cached rows. */
  const acceptValues = (definitions: RegisterDefinition[], results: RegisterValue[], requestedContext: string) => {
    if (!mounted.current || contextRef.current !== requestedContext) return;
    const next = { ...valuesRef.current }, nextChanges: Record<string, ValueChange> = {};
    const keys: string[] = [];
    // Index acquired ranges once instead of scanning every result for every catalog entry.
    const ranges = new Map(results.map((item) => [`${item.address}:${item.data.trim().split(/\s+/).length}`, item]));
    for (const definition of definitions) {
      // Local/PHY offsets must never acquire values from a same-address ESC transaction.
      if (!canRead(definition)) continue;
      const value = ranges.get(`${definition.address}:${registerWidth(definition)}`);
      if (!value) continue;
      const key = definitionKey(definition), previous = next[key];
      rememberRegister(sessionContext, registerDisplayName(definition), value);
      if (previous && previous.data !== value.data) nextChanges[key] = { previous: previous.data, timestamp: value.timestamp };
      next[key] = value; keys.push(key);
    }
    valuesRef.current = next; setValues(next); setChanges((current) => ({ ...current, ...nextChanges }));
    setReadbackKeys((current) => new Set([...current].filter((key) => !keys.includes(key))));
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !keys.includes(key))));
  };

  /** One logical snapshot packs all pending reads; rows update after the batch returns. */
  drainRef.current = async () => {
    if (!slave || !mounted.current || blockedRef.current || busyRef.current || operationStore.activeHardware() || operationStore.active("register_watch") || (!queue.current.length && !fullReadQueued.current)) return;
    const requestedContext = context;
    busyRef.current = true; setReading(true);
    try {
      while ((queue.current.length || fullReadQueued.current) && mounted.current && contextRef.current === requestedContext && !blockedRef.current && !operationStore.activeHardware() && !operationStore.active("register_watch")) {
        const jobs = queue.current.splice(0).filter((job) => job.context === requestedContext && canRead(job.definition));
        const readAll = fullReadQueued.current;
        const notifyPartialFailure = readAll && fullReadNotify.current;
        fullReadQueued.current = false; fullReadNotify.current = false;
        if (!jobs.length && !readAll) break;
        const requestId = `register-${crypto.randomUUID()}`;
        snapshotRequest.current = requestId;
        try {
          const result = await bridgeRequest<RegisterSnapshot>("register_snapshot", {
            request_id: requestId, position: slave.position, profile: registerProfile, all: readAll, catalog_version: catalogVersion.current,
            automatic: jobs.every((job) => job.automatic),
            // Full acquisition is resolved by the backend catalog, without repeating every range in the request.
            requests: readAll ? [] : jobs.map((job) => ({ address: job.definition.address, size: registerWidth(job.definition), definition_id: job.definition.definition_id })),
          }, { history: notifyPartialFailure || jobs.some(job => !job.automatic) });
          if (!mounted.current || contextRef.current !== requestedContext) break;
          acceptCatalog(result.catalog, result.catalog_version);
          acceptValues(result.catalog ?? (readAll ? catalog : jobs.map((job) => job.definition)), result.values, requestedContext);
          setErrors((current) => ({ ...current, ...result.errors })); setSnapshotInfo(result);
          if (result.error || Object.keys(result.errors).length) {
            if (notifyPartialFailure) setPageError("部分寄存器读取失败，请检查连接后点“刷新全部”");
            else if (!readAll && jobs.some((job) => !job.automatic)) setPageError("寄存器读取失败，请检查连接后重试");
          }
          for (const job of jobs) attempted.current.add(definitionKey(job.definition));
          if (result.cancelled) { queue.current = []; fullReadQueued.current = false; fullReadNotify.current = false; break; }
        } catch (error) {
          if (mounted.current && contextRef.current === requestedContext) {
            setErrors((current) => ({ ...current, ...Object.fromEntries(jobs.map((job) => [definitionKey(job.definition), failureText(error)])) }));
            setPageError(failureText(error)); automaticPaused.current = true;
            queue.current = []; fullReadQueued.current = false; fullReadNotify.current = false; queued.current.clear(); break;
          }
        } finally {
          for (const job of jobs) queued.current.delete(definitionKey(job.definition));
          if (snapshotRequest.current === requestId) snapshotRequest.current = undefined;
        }
      }
    } finally {
      busyRef.current = false;
      if (mounted.current && contextRef.current === requestedContext) setReading(false);
    }
  };

  /** Explicit jobs replace a pending automatic job without duplicating its device read. */
  const enqueueReads = (definitions: RegisterDefinition[], automatic = false, all = false, notifyPartialFailure = false) => {
    if (!slave) return;
    if (all) {
      fullReadQueued.current = true;
      fullReadNotify.current ||= notifyPartialFailure;
    }
    const jobs: ReadJob[] = [];
    for (const definition of definitions.filter(canRead)) {
      const key = definitionKey(definition);
      if (queued.current.has(key)) {
        if (!automatic) queue.current.forEach((job) => { if (definitionKey(job.definition) === key) job.automatic = false; });
        continue;
      }
      if (automatic && !all && (attempted.current.has(key) || automaticPaused.current)) continue;
      queued.current.add(key); jobs.push({ definition, automatic, context });
    }
    queue.current = automatic ? [...queue.current, ...jobs] : [...jobs, ...queue.current];
    void drainRef.current();
  };

  // One initial snapshot serves scrolling, search and function filters.
  useEffect(() => {
    if (slave && catalog.length && !initialReadDone.current && !deviceOperationsBlocked && !writing && !rawOpen) {
      initialReadDone.current = true;
      enqueueReads(catalog, true, true);
    }
  }, [catalog, slave, deviceOperationsBlocked, writing, rawOpen]);

  useEffect(() => {
    if (!catalog.length || accessBlocked || lastAlState.current === alState) return;
    lastAlState.current = alState;
    const changed = catalog.filter(item => item.address_space === "esc_core" && [0x0120, 0x0130, 0x0134].includes(item.address)
      && valuesRef.current[definitionKey(item)] && canRead(item));
    for (const item of changed) attempted.current.delete(definitionKey(item));
    enqueueReads(changed, true);
  }, [alState, catalog, accessBlocked]);

  /** Drop a selection whose definition is still loading. */
  const cancelSelection = () => { requestSequence.current += 1; pendingKey.current = ""; setLoadingDetail(false); };

  /** Selecting a register fetches missing values without requiring a second button. */
  const selectDefinition = async (definition: RegisterDefinition) => {
    if (writing || (slave && deviceOperationsBlocked)) return;
    cancelSelection();
    // Open the RAM category without loading a definition or reading memory.
    if (isMemoryOverview(definition)) {
      setGroup(definition.group); setQuery(""); setSelected(undefined); setWriteContext(undefined);
      return;
    }
    // Re-selecting the current row preserves its editor and avoids redundant state updates.
    if (selectedKey === definitionKey(definition) && !detailError) return;
    const sequence = requestSequence.current, requestedContext = context;
    // The definition takes a few ms. Showing the row before it arrives would flash wrong field text and then shift the panel.
    let detail = resolvedDefinitions.current.get(definitionKey(definition)), failure = "";
    if (!detail) {
      pendingKey.current = definitionKey(definition);
      setLoadingDetail(true);
      try { detail = await loadDefinition(definition); }
      catch (error) { failure = failureText(error); }
      if (!mounted.current || contextRef.current !== requestedContext || sequence !== requestSequence.current) return;
      pendingKey.current = "";
      setLoadingDetail(false);
    }
    dirtyRef.current = false; setSelected(detail ?? definition); setWriteContext(undefined); setWriteInput("");
    setWriteError(""); setWriteMessage(""); setDetailError(failure);
    if (detail && !valuesRef.current[definitionKey(detail)] && detail.automatic_read_allowed !== false && !requiresManualRead(detail)) enqueueReads([detail], true);
  };

  /** Preserve user edits while keeping an untouched editor in step with current values. */
  const initializeEditor = (target: WriteContext) => {
    // Wide registers use byte order; narrow ones keep the last HEX/DEC choice.
    const nextFormat = target.width > 8 ? "bytes" : (writeContext ? writeFormat : format) === "decimal" ? "decimal" : "hex";
    dirtyRef.current = false; setWriteFormat(nextFormat); setWriteError("");
    setWriteInput(offline || ["WAC", "W1C", "W1S"].includes(target.access) ? nextFormat === "bytes" ? "00".repeat(target.width) : "0" : target.current ? formatRegisterValue(target.current, nextFormat) : "");
    setWriteContext(target);
  };
  // Before paint, so the write row never shows its empty state first.
  useLayoutEffect(() => {
    if (!selected || !editorVisible || detailError || rawOpen || dirtyRef.current) return;
    initializeEditor({ definition: selected, address: selected.address, width: registerWidth(selected), access: selected.access, name: selected.name, current: selectedValue?.data });
  }, [selected, selectedValue, editorVisible, detailError, rawOpen]);

  /** Refresh all always targets the full safe catalog, regardless of list filters. */
  const refresh = () => {
    automaticPaused.current = false; setPageError(""); setWriteError(""); setWriteMessage("");
    // 保留没写入的输入；只有提示过“当前值已变化”时才重新载入。
    if (writeContext?.conflict) dirtyRef.current = false;
    // Keep safe automatic acquisition rules while reporting this explicit refresh.
    enqueueReads(catalog, true, true, true);
  };

  const watched = useMemo(() => favorites.filter(canRead), [favorites]);
  const pollKey = watched.map(definitionKey).join("|");
  // Reading these once already changes the slave, so repeating it needs a yes.
  const sideEffectReads = watched.filter(requiresManualRead);
  const monitorSession = useRef<{ context: string; signature: string; started: number; input: MessageInput } | undefined>(undefined);
  const stopMonitorHistory = (reason: string, result: MessageInput["result"] = "info", details: string[] = []) => {
    const session = monitorSession.current;
    if (!session) return;
    monitorSession.current = undefined;
    messageHistory.append({ ...session.input, result, text: `寄存器连续读取${result === "error" ? "异常停止" : result === "cancelled" ? "已取消" : "已停止"}；${reason}`,
      durationMs: Math.max(0, Date.now() - session.started), details: [...(session.input.details ?? []), ...details] });
  };
  useEffect(() => {
    const active = monitor && watching && slave && !deviceOperationsBlocked && watched.length > 0;
    if (monitorSession.current && (!active || monitorSession.current.context !== context)) stopMonitorHistory(deviceOperationsBlocked ? "当前不可操作从站" : "手动停止或目标已变化");
    if (active && !monitorSession.current) {
      const input: MessageInput = { operation: "寄存器连续读取", result: "started", text: `从站 ${slave.position}：寄存器连续读取已启动；${watched.length} 项；间隔 ${intervalMs} ms`,
        context: `从站 ${slave.position} · ${slave.name}`, operationId: `M-${crypto.randomUUID().slice(0, 8)}`,
        details: watched.map(item => `地址 ${hex(item.address, 4)}；长度 ${registerWidth(item)} B；${item.name}`) };
      monitorSession.current = { context, signature: `${pollKey}:${intervalMs}`, started: Date.now(), input };
      messageHistory.append(input);
    } else if (active && monitorSession.current && monitorSession.current.signature !== `${pollKey}:${intervalMs}`) {
      monitorSession.current.signature = `${pollKey}:${intervalMs}`;
      monitorSession.current.input = { ...monitorSession.current.input, details: watched.map(item => `地址 ${hex(item.address, 4)}；长度 ${registerWidth(item)} B；${item.name}`) };
      messageHistory.append({ ...monitorSession.current.input, result: "info", text: `从站 ${slave.position}：连续读取已更新；${watched.length} 项；间隔 ${intervalMs} ms` });
    }
  }, [monitor, watching, context, deviceOperationsBlocked, pollKey, intervalMs]);
  useEffect(() => () => stopMonitorHistory("页面或从站已切换"), []);
  useEffect(() => {
    if (!monitor || !watching || !slave || deviceOperationsBlocked || !watched.length) return;
    let active = true, timer: number | undefined, requestId: string | undefined;
    const requestedContext = context;
    /** Only the favorites tab performs repeated hardware transactions. */
    const poll = async () => {
      let acquired = false;
      try {
        if (busyRef.current || operationStore.activeHardware() || operationStore.active("register_watch")) return;
        busyRef.current = true; acquired = true;
        requestId = `watch-${crypto.randomUUID()}`;
        const result = await bridgeRequest<RegisterSnapshot>("register_watch", {
          request_id: requestId, profile: registerProfile,
          position: slave.position, requests: watched.map((item) => ({ address: item.address, size: registerWidth(item), definition_id: item.definition_id, profile: registerProfile })),
        });
        if (active) {
          acceptValues(watched, result.values, requestedContext);
          setErrors((current) => ({ ...current, ...result.errors }));
          setSnapshotInfo(result);
          if (result.error || Object.keys(result.errors).length) {
            stopMonitorHistory(result.error || "部分寄存器读取失败", "error", Object.entries(result.errors).map(([address, error]) => `${address}：${error}`));
            changeView("pause"); setPageError("连续读取已停止，请检查连接后再点“连续读取”");
          } else if (result.cancelled) { stopMonitorHistory("读取已取消", "cancelled"); changeView("pause"); }
        }
      } catch (error) {
        if (active && contextRef.current === requestedContext) {
          stopMonitorHistory(failureText(error), "error");
          changeView("pause"); setPageError(failureText(error));
          setErrors((current) => ({ ...current, ...Object.fromEntries(watched.map((item) => [definitionKey(item), failureText(error)])) }));
        }
      } finally {
        if (acquired) { requestId = undefined; busyRef.current = false; void drainRef.current(); }
        if (active) timer = window.setTimeout(start, intervalMs);
      }
    };
    const start = () => { monitorRead.current = poll(); };
    start();
    return () => {
      active = false; if (timer !== undefined) window.clearTimeout(timer);
      if (requestId) void bridgeRequest("register_cancel", { request_id: requestId }).catch(() => {});
    };
  }, [watching, monitor, pollKey, intervalMs, context, deviceOperationsBlocked]);

  /** Shared HEX/DEC presentation preserves valid input without touching the device. */
  const changeRawFormat = (next: RawFormat | null) => {
    if (!next || next === rawFormat) return;
    if (rawWriteBytes) setRawWriteInput(formatRawValue(rawWriteBytes.match(/../g)!.join(" "), next));
    setRawFormat(next);
  };

  /** Raw writes and their single readback share one session-bound hardware operation. */
  const writeRaw = async () => {
    if (rawWriteBlocked) return;
    await monitorRead.current;
    if (busyRef.current || operationStore.activeHardware()) return;
    const requestedContext = context;
    const address = rawNumericAddress!, size = rawSize;
    busyRef.current = true; setWriting(true); changeView("pause"); setRawResult(undefined); setRawError(""); setRawWriteWkc(undefined); setRawReadWkc(undefined);
    try {
      const result = await bridgeRequest<RawWriteResult>("register_raw_write", { position: slave.position, address, size, data: rawWriteBytes }, { successText: `${hex(address)} 已写入 ${formatRawValue(rawWriteBytes.match(/../g)!.join(" "), "hex")}` });
      if (mounted.current && contextRef.current === requestedContext) {
        setRawWriteWkc(result.write_wkc); setRawReadWkc(result.readback?.wkc ?? null);
        setRawError(rawWriteProblem(result.write_wkc, result.readback?.wkc, result.write_error, result.read_error));
        // Remove overlapping cached values before accepting the new readback.
        const affected = catalog.filter((item) => ecatAccessible(item) && item.address < address + size && item.address + registerWidth(item) > address).map(definitionKey);
        const next = { ...valuesRef.current }; affected.forEach((key) => delete next[key]);
        valuesRef.current = next; setValues(next);
        setReadbackKeys((current) => { const next = new Set(current); affected.forEach((key) => next.delete(key)); return next; });
        if (result.readback?.wkc === 1) {
          setRawResult(result.readback);
          if (rawDefinition && registerWidth(rawDefinition) === size) acceptValues([rawDefinition], [result.readback], requestedContext);
        }
      }
    } catch (error) { if (mounted.current && contextRef.current === requestedContext) { setRawWriteWkc(null); setRawReadWkc(null); setRawError(failureText(error)); } }
    finally {
      busyRef.current = false;
      if (mounted.current && contextRef.current === requestedContext) setWriting(false);
      void drainRef.current();
    }
  };

  /** Writes retain declared semantics and reject a changed editing baseline. */
  const executeWrite = async () => {
    // While another register is loading, the editor still belongs to the previous one.
    if (writeBlocked || !writeContext || pendingKey.current) return;
    await monitorRead.current;
    if (pendingKey.current || busyRef.current || operationStore.activeHardware()) return;
    const target = writeContext, requestedContext = context;
    busyRef.current = true; setWriting(true); changeView("pause"); setWriteError(""); setWriteMessage("");
    try {
      await run(async () => {
        try {
          const prepared = await bridgeRequest<{ plan_id: string; plan: { current: string } }>("register_prepare_write", {
            position: slave.position, address: target.address, size: target.width, data: writeBytes,
            semantics: target.access, known_register: Boolean(target.definition), definition_id: target.definition?.definition_id, profile: registerProfile,
          });
          if (!mounted.current || contextRef.current !== requestedContext) throw new BridgeRequestError({ code: "SESSION_CHANGED", message: "目标从站已变化。", user_message: "目标从站已变化，请重新选择" });
          if (target.access === "RW" && target.current && registerNumber(prepared.plan.current) !== registerNumber(target.current)) throw new BridgeRequestError({ code: "REGISTER_CHANGED", message: "当前值已变化。", user_message: "当前值已变化，请重新载入当前值后再编辑" });
          const result = await bridgeRequest<WriteResult>("register_execute_write", { plan_id: prepared.plan_id }, { position: slave.position, address: target.address, size: target.width, data: writeBytes,
            registerDirect: target.access === "DIRECT", successText: `${target.definition ? registerDisplayName(target.definition) : target.name} 已写入 ${formatRawValue(writeBytes.match(/../g)!.join(" "), "hex")}` });
          if (!mounted.current || contextRef.current !== requestedContext) return;
          // Keep the input after a mismatch, so the same value can be written again.
          const mismatch = result.verified === false;
          dirtyRef.current = mismatch;
          if (result.readback) {
            const value: RegisterValue = { position: slave.position, address: target.address, data: result.readback, wkc: result.fpwr_wkc, duration_ms: 0, timestamp: Date.now() / 1000 };
            if (target.definition) acceptValues([target.definition], [value], requestedContext);
            if (target.definition) setReadbackKeys((current) => new Set(current).add(definitionKey(target.definition!)));
            setWriteContext({ ...target, current: value.data });
            if (!mismatch) setWriteInput(["WAC", "W1C", "W1S"].includes(target.access) ? writeFormat === "bytes" ? "00".repeat(target.width) : "0" : formatRegisterValue(value.data, writeFormat));
          } else if (target.access !== "DIRECT" && target.definition && canRead(target.definition)) {
            enqueueReads([target.definition]);
          }
          const directReadback = target.access === "DIRECT" && result.fpwr_wkc === 1 && result.readback !== null;
          const difference = result.readback && registerReadbackDifference(writeBytes, result.readback);
          if (result.verified === true || directReadback) {
            setWriteTone(difference ? "neutral" : "success");
            setWriteMessage(difference || "已写入并回读");
          } else {
            setWriteTone(result.verified === false ? "error" : "warning");
            setWriteMessage(result.conclusion || (result.verified === false ? "写入值与回读值不一致" : "写入已返回，动作结果尚未确认"));
          }
        } catch (error) {
          if (mounted.current && contextRef.current === requestedContext) {
            if (error instanceof BridgeRequestError && (error.code === "REGISTER_CHANGED" || error.failure.message.includes("寄存器当前值已变化"))) {
              setWriteContext({ ...target, conflict: true });
              setWriteError("当前值已变化，请重新载入当前值后再编辑");
            } else if (error instanceof BridgeRequestError && error.severity === "warning") {
              setWriteTone("warning"); setWriteMessage(failureText(error));
            } else setWriteError(failureText(error));
          }
          throw error;
        }
      });
    } finally {
      busyRef.current = false;
      if (mounted.current && contextRef.current === requestedContext) setWriting(false);
      void drainRef.current();
    }
  };

  /** Explicit reads bypass catalog permissions and preserve the requested byte range. */
  const readRaw = async () => {
    if (rawReadBlocked) return;
    await monitorRead.current;
    if (busyRef.current || operationStore.activeHardware()) return;
    const requestedContext = context;
    busyRef.current = true; setReading(true); changeView("pause"); setRawResult(undefined); setRawError(""); setRawWriteWkc(undefined); setRawReadWkc(undefined);
    try {
      const result = await bridgeRequest<RegisterValue>("register_raw_read", { position: slave.position, address: rawNumericAddress, size: rawSize });
      if (mounted.current && contextRef.current === requestedContext) {
        setRawReadWkc(result.wkc);
        if (result.wkc === 1) {
          setRawResult(result);
          if (rawDefinition && registerWidth(rawDefinition) === rawSize) acceptValues([rawDefinition], [result], requestedContext);
          else rememberRegister(sessionContext, "原始读取", result);
        } else setRawError("读取寄存器失败，请检查连接后重试");
      }
    } catch (error) { if (contextRef.current === requestedContext) { setRawReadWkc(null); setRawError(failureText(error)); } }
    finally { busyRef.current = false; if (mounted.current && contextRef.current === requestedContext) setReading(false); void drainRef.current(); }
  };

  /** Field edits modify only the documented field bits, preserving the other bits. */
  const editField = (shift: number, width: number, value: bigint) => {
    if (!writeContext || !targetData || fieldsBlocked) return;
    const updated = editRegisterField(targetData, shift, width, value, writeFormat);
    if (updated === undefined) return;
    dirtyRef.current = true; changeView("pause"); setWriteMessage(""); setWriteError("");
    setWriteInput(updated);
  };

  /** Copy the displayed value without any device operation. */
  const copyValue = async () => {
    if (!selectedValue) return;
    const requestedContext = context;
    const requestedSequence = requestSequence.current;
    try {
      await navigator.clipboard.writeText(formatRegisterValue(selectedValue.data, format));
      if (mounted.current && contextRef.current === requestedContext && requestSequence.current === requestedSequence) setCopied(true);
    } catch { onError("复制失败，请手动选中复制"); }
  };

  /** Keep invalid drafts intact when changing numeric presentation. */
  const changeWriteFormat = (next: ValueFormat) => {
    if (writeBytes) setWriteInput(formatRegisterValue(writeBytes.match(/../g)!.join(" "), next));
    setWriteFormat(next);
  };

  /** Pass the selected definition's document and physical destination to the local viewer. */
  const openManual = (manual: RegisterManualReference) => {
    if (!selected) return;
    setManualTarget({ manual, name: displayAddressRanges(selected.official_name || selected.name), address: displayAddressRanges(selected.address_text || hex(selected.address)) });
    setManualOpen(true);
  };

  /** Edit catalog registers with their documented write semantics. */
  const clearCounter = !offline && writeContext?.access === "WAC";
  const renderEditorInput = () => <Stack spacing={0.75} useFlexGap sx={{ mb: 1.75 }}>
    <Stack direction="row" alignItems="center" spacing={1}>
      {clearCounter ? <Typography fontSize={12} color="text.secondary" sx={{ flex: 1 }}>写入后清零此计数器</Typography> : <>
        <TextField fullWidth className="label-left" size="small" label={offline ? "解析值" : writeContext?.access === "W1C" ? "清除位掩码" : writeContext?.access === "W1S" ? "置位掩码" : undefined} value={writeInput}
          onChange={(event) => { dirtyRef.current = true; changeView("pause"); setWriteInput(event.target.value); setWriteMessage(""); setWriteError(""); }}
          disabled={editorBlocked} error={Boolean(writeInput && !writeBytes)} inputProps={{ className: "mono", "aria-label": offline ? "解析值" : "写入值", style: { fontSize: 13 } }} />
        {writeFormat === "bytes" ? <Typography fontSize={12} color="text.secondary">HEX</Typography> : <FormControl size="small" sx={{ width: 87, flexShrink: 0 }}><Select value={writeFormat} inputProps={{ "aria-label": offline ? "解析值格式" : "写入值格式" }} disabled={editorBlocked} onChange={(event) => changeWriteFormat(event.target.value as ValueFormat)} sx={{ fontSize: 12 }}>
          <MenuItem value="hex">HEX</MenuItem><MenuItem value="decimal">DEC</MenuItem>
        </Select></FormControl>}
      </>}
      {!offline && <Tooltip title={lost ? "从站没有应答" : detailHint}><span><Button variant="contained" size="small" sx={{ width: 64, height: 30, px: 0, flexShrink: 0 }} disabled={writeBlocked} onClick={() => void executeWrite()}>
        {writing ? "写入中…" : clearCounter ? "清零" : "写入"}
      </Button></span></Tooltip>}
    </Stack>
    {writeFormat === "bytes" && !clearCounter && <Typography fontSize={11} color="text.secondary">按低地址在前输入 {writeContext?.width} B 十六进制数据</Typography>}
    {writeInput && !writeBytes && <Typography fontSize={11} color="error.main">数值格式不正确或超出寄存器范围</Typography>}
    {needsCurrent ? <Typography fontSize={11} color="text.secondary">先读取当前值，才能按位修改</Typography>
      : !offline && writeContext && !writeContext.current && <Typography fontSize={11} color="text.secondary">{fieldEditing && selectedFields.some(field => !/^R(?:O|$)/.test(field.access)) ? "未读取当前值，未改动的位按 0 写入" : "未读取当前值"}</Typography>}
    {offline && targetData && selected && registerMeaning(selected, targetData) && <Typography fontSize={12} color="text.secondary">{registerMeaning(selected, targetData)}</Typography>}
    {!offline && <>
      {writeContext && (writeContext.conflict || (needsCurrent && writeInput)) && selected && <Tooltip title={detailHint}><span><Button size="small" variant="outlined" disabled={detailBlocked} onClick={() => {
        changeView("pause");
        initializeEditor({ ...writeContext, current: undefined, conflict: false });
        enqueueReads([selected]);
      }}>重新载入当前值</Button></span></Tooltip>}
      {writeError ? <Typography fontSize={12} color="error.main" role="alert">{writeError}</Typography>
        : writeDisabledReason && <Typography fontSize={11} color="text.secondary">{writeDisabledReason}</Typography>}
      {writeMessage && <Typography fontSize={12} color={writeTone === "neutral" ? "var(--bc-ink-2)" : `${writeTone}.main`}>{writeMessage}</Typography>}
    </>}
  </Stack>;

  const renderWriteDetails = () => <Disclosure title="写入细节"><Stack spacing={0.75}>
    {writeBytes && <>
      <Typography variant="caption" className="mono">目标值：{formatRegisterValue(writeBytes.match(/../g)!.join(" "))}</Typography>
      {writeContext?.access === "RW" && writeContext.current && <Typography variant="caption" className="mono">变化掩码：{`0x${(registerNumber(writeContext.current) ^ registerNumber(writeBytes.match(/../g)!.join(" "))).toString(16).toUpperCase()}`}</Typography>}
      <Typography variant="caption" className="mono" sx={{ overflowWrap: "anywhere" }}>发送字节：{writeBytes.match(/../g)!.join(" ")}</Typography>
    </>}
  </Stack></Disclosure>;

  /** Compact rows keep timing and raw communication information out of the default table. */
  // Stable row callbacks dispatch to the current page logic without stale session state.
  const rowActions = useRef({ select: selectDefinition });
  rowActions.current = { select: selectDefinition };
  const selectRow = useCallback((definition: RegisterDefinition) => { setAnimateDetails(true); void rowActions.current.select(definition); }, []);
  const focusSelectedRow = useRef<() => void>(null);
  const dismissDetails = () => { focusSelectedRow.current?.(); closeDetails(); };
  const closeDetails = () => { cancelSelection(); setSelected(undefined); setWriteContext(undefined); };
  // 和过程数据、CoE 一样：Esc 先还原没写入的输入，再按一次才关闭详情。
  useEffect(() => {
    if (!selected || writing) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (dirtyRef.current && writeContext) initializeEditor({ ...writeContext, current: selectedValue?.data, conflict: false });
      else dismissDetails();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [selected, selectedValue, writing, writeContext, writeFormat, format]);
  // Select before paint on re-entry.
  useLayoutEffect(() => {
    if (defaultSelectionDone.current || monitor || writing || (!offline && deviceOperationsBlocked) || !displayed.length) return;
    defaultSelectionDone.current = true;
    const savedKey = savedNavigation.current?.selectedKey;
    const target = savedKey ? displayed.find(item => definitionKey(item) === savedKey) ?? displayed[0]
      : savedNavigation.current || !offline ? undefined : displayed[0];
    if (!selected && target) void rowActions.current.select(target);
  }, [context, displayed, monitor, writing, deviceOperationsBlocked, selected, selectRow]);
  const toggleFavorite = useCallback((definition: RegisterDefinition) => {
    const key = definitionKey(definition);
    setFavoriteFeedback(key);
    setFavorites(current => current.some(item => definitionKey(item) === key) ? current.filter(item => definitionKey(item) !== key)
      : [...current, definition].sort((left, right) => left.address - right.address));
  }, []);

  const selectedFavorite = favoriteKeys.has(selectedKey);
  // The favorites tab only shows favorites, so nothing joins a running read without the confirmation.
  useEffect(() => {
    if (monitor && selected && !selectedFavorite) closeDetails();
    if (watching && !watched.length) changeView("pause");
  }, [monitor, selectedFavorite, watching, watched.length]);
  const selectTab = (next: RegisterTab) => {
    if (writing || (monitor && next === "favorites")) return;
    // A search covers the whole catalog; "常用" leaves it.
    if (next === "common" && query) { closeDetails(); setQuery(""); }
    if (next !== "favorites" && next !== view) {
      closeDetails();
      setGroup("");
      scrollPosition.current = 0;
    }
    setMonitorQuery("");
    changeView(next);
  };

  return <ThemeProvider theme={registerTheme}><Stack className="register-workspace" sx={{ height: "100%", minHeight: 0 }}>
    {!offline && actionsHost && createPortal(<>
      <Tooltip title="刷新整个目录中可自动读取的寄存器"><span><Button size="small" variant="outlined" disabled={controlsBlocked || !catalog.length} onClick={refresh}>刷新全部</Button></span></Tooltip>
      <Button size="small" variant="outlined" disabled={writing} onClick={() => { setRawOpen(true); changeView("pause"); }}>原始地址访问</Button>
    </>, actionsHost)}
    <div className="coe-toolbar">
      <TextField className="register-search" size="small" placeholder="搜索名称、地址或地址范围" inputProps={{ "aria-label": "搜索寄存器" }} value={monitor ? monitorQuery : query} disabled={writing}
        onChange={(event) => {
          if (monitor) setMonitorQuery(event.target.value);
          else setQuery(event.target.value);
          closeDetails();
        }}
        InputProps={{ startAdornment: searchIcon }} />
      <Tabs className="register-view-tabs" data-offline={offline} value={monitor ? "favorites" : view === "common" && query.trim() ? "all" : view} onChange={(_, next: RegisterTab) => selectTab(next)} aria-label="寄存器列表范围">
        <Tab value="common" label="常用" disabled={writing} /><Tab value="all" label="全部" disabled={writing} />
        <Tab value="favorites" label={favorites.length ? `收藏 ${favorites.length}` : "收藏"} disabled={writing} />
      </Tabs>
      {!monitor && view === "all" && <FormControl size="small" sx={{ width: 108, flexShrink: 0 }}><Select value={group} displayEmpty disabled={writing} inputProps={{ "aria-label": "功能分组" }} onChange={(event) => { setGroup(event.target.value); closeDetails(); }} sx={{ fontSize: 12, height: 30 }} MenuProps={{ slotProps: { paper: { sx: { "& .MuiMenuItem-root": { fontSize: 12, minHeight: 30, py: 0.5 }, "& .MuiList-root": { py: 0.5 } } } } }}><MenuItem value="">全部功能</MenuItem>{groups.map((item) => <MenuItem key={item} value={item}>{groupLabels[item] ?? item}</MenuItem>)}</Select></FormControl>}
      {offline && <FormControl size="small" sx={{ width: 112, flexShrink: 0 }}><Select value={registerProfile} inputProps={{ "aria-label": "ESC 型号" }} onChange={event => onOfflineProfileChange(event.target.value)} sx={{ height: 30, fontSize: 12 }}>
        {registerProfiles.map(profile => <MenuItem key={profile} value={profile}>{profile}</MenuItem>)}
      </Select></FormControl>}
      <div className="coe-tools">
        {monitor && !offline && favorites.length > 0 && <>
          <Button size="small" variant={watching ? "outlined" : "contained"} disabled={controlsBlocked || !watched.length} onClick={() => {
            setPageError("");
            if (!watching && sideEffectReads.length) setWatchConfirmOpen(true);
            else changeView(watching ? "pause" : "start");
          }}>{watching ? "停止读取" : "连续读取"}</Button>
          <FormControl size="small" sx={{ width: 84 }}><Select inputProps={{ "aria-label": "读取间隔" }} value={intervalMs} onChange={(event) => setIntervalMs(Number(event.target.value))} sx={{ fontSize: 12 }}>{[500, 1000, 2000, 5000].map((value) => <MenuItem key={value} value={value}>{value / 1000} 秒</MenuItem>)}</Select></FormControl>
        </>}
        {monitor && favorites.length > 0 && <Button size="small" variant="outlined" disabled={writing} onClick={() => { setFavorites([]); changeView("pause"); }}>清空</Button>}
        {!monitor && view === "all" && <Button size="small" variant="outlined" aria-pressed={showReservedAddresses} disabled={writing} onClick={() => setShowReservedAddresses(!showReservedAddresses)}>保留地址</Button>}
        <ToggleButtonGroup size="small" exclusive value={format} onChange={(_, next: ValueFormat | null) => { if (next) setFormat(next); }} aria-label="值显示格式">
          <ToggleButton value="hex">HEX</ToggleButton><ToggleButton value="decimal">DEC</ToggleButton>
        </ToggleButtonGroup>
      </div>
    </div>
    <Box className="data-workspace">
      <Card className="data-list" variant="outlined">
        {monitor && !favorites.length ? <div className="data-scroll"><div className="pdo-empty">将鼠标移到寄存器行，点击星标收藏</div></div> : <VirtualRegisterTable ref={focusSelectedRow} key={monitor ? "favorites" : "catalog"} definitions={displayed} values={values} changes={changes} errors={errors} favorites={favoriteKeys}
          selectedKey={selectedKey} favoriteFeedback={favoriteFeedback} format={format} offline={offline} monitor={monitor} writing={writing} reading={reading} detailsVisible={Boolean(selected)}
          scope={monitor ? monitorQuery : `${view}:${group}:${deferredQuery}:${showReservedAddresses}`} loading={catalogLoading}
          initialScrollTop={monitor ? 0 : scrollPosition.current} onScrollPosition={rememberScroll}
          emptyText="没有匹配的寄存器" onSelect={selectRow} onFavorite={toggleFavorite} />}
        <footer className="data-footer">
          <span>{displayed.length}{monitor && displayed.length < favorites.length && ` / ${favorites.length}`} 项</span>
          {!offline && (!monitor || favorites.length > 0 || pageError) && <Typography fontSize={11} color="text.secondary" className={pageError && "failed-text"} title={pageError}>
            {watch === "running" ? "连续读取中 · " : watch === "paused" ? "已停止 · " : ""}
            {reading ? "正在读取…" : snapshotInfo ? `${snapshotInfo.cancelled ? "读取已取消 · " : ""}${new Date(snapshotInfo.timestamp * 1000).toLocaleTimeString("zh-CN", { hour12: false })} · ${snapshotInfo.duration_ms.toFixed(1)} ms` : "尚未读取"}
          </Typography>}
        </footer>
      </Card>
      <RegisterDetailsPanel open={Boolean(selected)} animate={animateDetails}>{selected && <Card variant="outlined" sx={{ height: "100%", minWidth: 0, overflow: "auto", scrollbarGutter: "stable", p: "16px 6px 16px 16px" }}>
        <Box className="data-details">
          <IconButton className="details-close" size="small" aria-label="关闭寄存器详情" disabled={writing} onClick={dismissDetails}><CloseIcon /></IconButton>
          <Box>
            <Typography fontSize={14} fontWeight={600} sx={{ overflowWrap: "anywhere" }}>{registerDisplayName(selected)}</Typography>
            {registerDisplayName(selected) !== registerLabel(selected.name) && <Typography fontSize={11} color="text.secondary" sx={{ mt: 0.25 }}>{registerLabel(selected.name)}</Typography>}
            <Typography fontSize={12} color="text.secondary" sx={{ mt: 0.5 }}><Box component="span" className="mono" sx={{ fontWeight: 600, color: "text.primary" }}>{displayAddressRanges(selected.address_text ?? hex(selected.address))}</Box> · {registerWidth(selected)} B · <RegisterAccess access={selected.master_access ?? selected.access} /></Typography>
            {(!ecatAccessible(selected) || selected.address_space !== "esc_core") && <Typography fontSize={11} color="text.secondary">{groupLabels[functionGroup(selected)] ?? selected.address_space_label}{!ecatAccessible(selected) ? <Tooltip title={unavailableReason(selected)}><Box component="span"> · ECAT 不可访问</Box></Tooltip> : offline ? "" : " · 手动读取"}</Typography>}
          </Box>
          {!offline && <Box className="register-value-well">
            <div className="data-value-actions">
              <Box sx={{ flex: 1 }}>{errors[selectedKey] || lost ? "上次读取值" : "当前值"}</Box>
              <button className="value-action" disabled={writing} onClick={() => toggleFavorite(selected)}>{selectedFavorite ? "取消收藏" : "收藏"}</button>
              <Tooltip title={detailHint || readHint(selected) || "刷新此寄存器"}><span><IconButton size="small" aria-label="刷新此寄存器" disabled={detailBlocked || !canRead(selected) || Boolean(detailError)} onClick={() => { changeView("pause"); setWriteError(""); setWriteMessage(""); enqueueReads([selected]); }}><RefreshIcon /></IconButton></span></Tooltip>
              <Tooltip title={copied ? "已复制" : "复制值"}><span><IconButton size="small" aria-label="复制寄存器值" disabled={!selectedValue} onClick={() => void copyValue()}>{copied ? <CheckIcon className="register-copy-confirmed" color="success" /> : <CopyIcon />}</IconButton></span></Tooltip>
            </div>
            <Typography className="mono" fontSize={20} sx={{ overflowWrap: "anywhere", mt: 0.25 }}>{selectedValue ? formatRegisterValue(selectedValue.data, format) : reading ? "…" : "—"}</Typography>
            {registerWidth(selected) <= 8 && <div className="data-meta-grid">
              <span>BIN</span><div className="mono value-binary">{selectedValue ? formatRegisterBinary(selectedValue.data, registerWidth(selected)) : "—"}</div>
            </div>}
            {selectedValue && registerMeaning(selected, selectedValue.data) && <Typography fontSize={12} color="text.secondary" sx={{ mt: 0.5 }}>{registerMeaning(selected, selectedValue.data)}</Typography>}
            {readHint(selected) && <Typography fontSize={11} color="text.secondary" sx={{ mt: 0.5 }}>{readHint(selected)}</Typography>}
            {selectedValue && <Typography fontSize={12} color="text.secondary" sx={{ mt: 0.75 }}>{readbackKeys.has(selectedKey) ? "写入回读于" : "读取于"} {new Date(selectedValue.timestamp * 1000).toLocaleTimeString("zh-CN", { hour12: false })}{!readbackKeys.has(selectedKey) && ` · ${selectedValue.duration_ms.toFixed(2)} ms`} · WKC {selectedValue.wkc}</Typography>}
          </Box>}
        </Box>
        <Box sx={{ mt: offline ? 2.25 : 1.5 }}>
          {editorVisible && renderEditorInput()}
          {/* Registers without documented fields (e.g. RAM windows) show no empty field section. */}
          {(selected.fields?.length || selected.field_variants?.length) ? <Disclosure key={`${selectedKey}-fields`} title="位字段解析" defaultExpanded={offline || writable || [0x0110, 0x0130, 0x0134, 0x0440].includes(selected.address)}><Stack spacing={1}>
            {Boolean(selected.field_variants?.length) && <TextField select className="label-left" size="small" label="字段适用条件" value={fieldVariant} onChange={(event) => setFieldVariant(event.target.value)}>
              <MenuItem value="">请选择实际 PDI 模式 / 操作</MenuItem>
              {selected.field_variants?.map((variant) => <MenuItem key={variant.name} value={variant.name}>{variant.name}</MenuItem>)}
            </TextField>}
            {selectedFields.length ? <Table size="small" className="register-bits" sx={{ tableLayout: "fixed", "& td": { px: 0.5, py: 0.75, fontSize: 11, verticalAlign: "top", borderColor: "var(--bc-line-soft)", overflowWrap: "anywhere" } }}><TableBody>{selectedFields.map((field, index) => {
              const editable = fieldEditing && !/^(?:RO|R$|NO_ACCESS|not applicable)/i.test(field.access);
              const current = selectedValue ? (registerNumber(selectedValue.data) >> BigInt(field.shift)) & ((1n << BigInt(field.width)) - 1n) : undefined;
              const changed = fieldEditing && current !== undefined && current !== field.value;
              const radix = (fieldEditing || offline ? writeFormat : format) === "decimal" ? 10 : 16;
              const valueText = field.value.toString(radix).toUpperCase();
              const id = `${field.bits}-${index}`;
              const expanded = expandedField === id;
              const toggle = () => setExpandedField(expanded ? undefined : id);
              const activeValue = current ?? field.value;
              const entries = field.enumValues.some(entry => entry.value === activeValue) ? field.enumValues
                : [...field.enumValues, { value: activeValue, meaning: activeValue === field.value && field.meaning || "—" }];
              return <Fragment key={id}><TableRow hover onClick={toggle} sx={{ cursor: "pointer", bgcolor: changed ? "var(--bc-selected)" : undefined }}>
                <TableCell sx={{ width: 40, whiteSpace: "nowrap" }} className="mono">{field.bits}</TableCell>
                <TableCell className="register-bit-name"><button type="button" aria-expanded={expanded}><ChevronRightIcon />{field.name}</button><Typography fontSize={11} color="text.secondary">{field.meaning}</Typography></TableCell>
                <TableCell onClick={editable ? event => event.stopPropagation() : undefined} align="right" className="mono" sx={{ width: fieldEditing ? 78 : 56 }}>
                  {!editable ? valueText : field.width === 1 ? <input type="checkbox" checked={field.value === 1n} disabled={fieldsBlocked} aria-label={field.name} onChange={event => editField(field.shift, field.width, event.target.checked ? 1n : 0n)} /> : field.enumValues.length ?
                    <Select size="small" fullWidth value={field.value.toString()} disabled={fieldsBlocked} inputProps={{ "aria-label": field.name }} renderValue={() => valueText} onChange={event => editField(field.shift, field.width, BigInt(event.target.value))} sx={{ fontSize: 11, "& .MuiSelect-select": { py: 0.5, pl: 0.75 } }}>
                      {!field.enumValues.some(entry => entry.value === field.value) && <MenuItem value={field.value.toString()}>{valueText}</MenuItem>}
                      {field.enumValues.map(entry => <MenuItem key={entry.value.toString()} value={entry.value.toString()} sx={{ fontSize: 12, whiteSpace: "normal", maxWidth: 300 }}>{entry.value.toString(radix).toUpperCase()} · {entry.meaning}</MenuItem>)}
                    </Select> : <TextField size="small" fullWidth value={valueText} disabled={fieldsBlocked} inputProps={{ "aria-label": field.name, className: "mono", style: { fontSize: 11, padding: "5px 6px", textAlign: "right" } }} onChange={event => {
                      const input = event.target.value.trim();
                      if (!input) editField(field.shift, field.width, 0n);
                      else if ((radix === 16 ? /^(?:0x)?[\da-f]+$/i : /^\d+$/).test(input)) editField(field.shift, field.width, BigInt(radix === 16 ? `0x${input.replace(/^0x/i, "")}` : input));
                    }} />}
                </TableCell>
              </TableRow>
              <TableRow className="register-bit-values"><TableCell colSpan={3}><Collapse in={expanded} unmountOnExit><div className="register-bit-values-body">
                <Table size="small" aria-label={field.name} sx={{ "& th": { fontSize: 11, p: 0.5 } }}>
                  <TableHead><TableRow><TableCell sx={{ width: 48 }}>值</TableCell><TableCell>含义</TableCell></TableRow></TableHead>
                  <TableBody>{entries.map(entry => <TableRow key={entry.value.toString()} sx={entry.value === activeValue ? { bgcolor: "var(--bc-selected)", "& td": { color: "var(--bc-action)", fontWeight: 600 } } : undefined}>
                    <TableCell className="mono">{entry.value.toString(radix).toUpperCase()}</TableCell>
                    <TableCell>{entry.meaning}</TableCell>
                  </TableRow>)}</TableBody>
                </Table>
              </div></Collapse></TableCell></TableRow>
              </Fragment>;
            })}</TableBody></Table> : <Typography fontSize={11} color="text.secondary">{selected.field_variants?.length && !fieldVariant ? "请先选择字段适用条件" : fieldData ? "此寄存器没有位字段定义" : editorVisible ? "请输入有效数值" : "获取当前值后显示字段解析"}</Typography>}
          </Stack></Disclosure> : null}
          {!offline && editorVisible && renderWriteDetails()}
          {!offline && selected.address_space === "esc_core" && selected.address === 0x0040 && <Tooltip title={resetHint}><span><Button size="small" variant="outlined" disabled={resetBlocked} onClick={() => setResetConfirm(true)}>复位 ESC</Button></span></Tooltip>}
          <Disclosure title="完整说明"><Stack spacing={1.5} divider={<Divider />} sx={{ "& p": { lineHeight: 1.7 } }}>
            {(documentationText(selected.description) || visibleDocumentationItems.length > 0) && <DocumentationSection title="基本信息">
              {documentationText(selected.description) && <Typography fontSize={12} color="text.secondary" sx={{ whiteSpace: "pre-line" }}>{documentationText(selected.description)}</Typography>}
              <Box component="dl" sx={{ m: 0, display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", gap: "4px 12px", fontSize: 11, lineHeight: 1.7 }}>
                {visibleDocumentationItems.map(([label, text]) => <Box key={label} sx={{ display: "contents" }}>
                  <Box component="dt" sx={{ color: "text.secondary" }}>{label}</Box>
                  <Box component="dd" sx={{ m: 0, overflowWrap: "anywhere", whiteSpace: "pre-line" }}>{label === "主站权限" ? <RegisterAccess access={selected.master_access ?? selected.access} /> : label === "PDI 权限" ? <RegisterAccess access={selected.pdi_access} /> : text}</Box>
                </Box>)}
              </Box>
            </DocumentationSection>}
            {visibleOperationNotes.length > 0 && <DocumentationSection title="操作说明">
              {visibleOperationNotes.map(([label, text], index) => <Typography key={index} fontSize={11} sx={{ whiteSpace: "pre-line" }}>{label && <b>{label}：</b>}{text}</Typography>)}
            </DocumentationSection>}
            {Boolean(selected.fields?.length) && <DocumentationSection title="位字段说明"><DocumentationFields fields={selected.fields!} /></DocumentationSection>}
            {selected.field_variants?.map((variant) => <DocumentationSection key={variant.name} title={`位字段说明 · ${variant.name}`}><DocumentationFields fields={variant.fields} /></DocumentationSection>)}
          </Stack></Disclosure>
          <Box sx={{ borderTop: 1, borderColor: "divider", py: 1.5 }}>
            {/* Selectable filenames preserve document names when copying the reference text. */}
            <DocumentationSection title="参考手册">
              {registerManuals(selected).map((manual) => <Link key={manual.filename} component="button" type="button" title={`${manual.title}${manual.section ? ` · 章节 ${manual.section}` : ""}`}
                  disabled={Boolean(detailError)}
                  sx={{ display: "block", alignSelf: "flex-start", maxWidth: "100%", color: "primary.main", fontSize: 11, lineHeight: 1.7, textAlign: "left", overflowWrap: "anywhere", userSelect: "text", "&:disabled": { color: "text.disabled", cursor: "default" } }}
                  onClick={() => openManual(manual)}>{manual.filename}{manual.pdf_page ? ` · PDF 第 ${manual.pdf_page} 页` : ""}</Link>)}
            </DocumentationSection>
          </Box>
        </Box>
      </Card>}</RegisterDetailsPanel>
    </Box>
    <Dialog open={rawOpen} aria-labelledby="raw-register-title" onClose={() => { if (!controlsBlocked) setRawOpen(false); }} fullWidth maxWidth="sm" slotProps={{ paper: { sx: { maxWidth: 540, borderRadius: 1.5 } }, transition: { onExited: clearRaw } }}>
      <DialogTitle id="raw-register-header" sx={{ px: 2.5, pt: 2, pb: 1.5 }}><Stack direction="row" alignItems="center" justifyContent="space-between" spacing={2}>
        <Typography id="raw-register-title" component="span" fontSize={15} fontWeight={600}>原始地址访问{slave && ` · 从站 ${slave.position}`}</Typography>
        <Stack direction="row" alignItems="center" spacing={1}>
          <ToggleButtonGroup size="small" exclusive value={rawFormat} disabled={controlsBlocked} onChange={(_, next: RawFormat | null) => changeRawFormat(next)} aria-label="原始读写数值格式">
            <ToggleButton value="hex">HEX</ToggleButton><ToggleButton value="decimal">DEC</ToggleButton>
          </ToggleButtonGroup>
          <IconButton className="close-end" size="small" aria-label="关闭原始地址访问" disabled={controlsBlocked} onClick={() => setRawOpen(false)}><CloseIcon fontSize="small" /></IconButton>
        </Stack>
      </Stack></DialogTitle>
      <DialogContent sx={{ px: 2.5, pb: 2.5 }}><Stack spacing={1.75} sx={{ pt: 1.25, "& .label-left:first-child > label": { minWidth: 74 } }}>
        <Stack direction="row" useFlexGap spacing={1} alignItems="flex-start">
          <TextField className="label-left" label="地址（HEX）" size="small" value={rawAddress} disabled={controlsBlocked} error={rawNumericAddress === undefined}
            slotProps={{ input: { endAdornment: rawNumericAddress === undefined && <span className="field-error">请输入 0000–FFFF</span> } }}
            onChange={(event) => { setRawAddress(event.target.value); clearRaw(); }}
            onKeyDown={(event) => { if (event.key === "Enter") void readRaw(); }} inputProps={{ className: "mono" }} sx={{ flex: 1 }} />
          <TextField className="label-left" label="长度（B）" size="small" type="number" value={rawSize || ""} disabled={controlsBlocked} error={Boolean(rawSizeError)}
            slotProps={{ input: { endAdornment: rawSizeError && <span className="field-error" title="须为 1–256 B，地址不能越界">{rawSizeError}</span> } }}
            onChange={(event) => { setRawSize(Number(event.target.value)); clearRaw(); }} inputProps={{ min: 1, max: 256, step: 1 }} sx={{ width: 164, "& .MuiInputBase-adornedEnd": { pr: 0.75 }, "& input": { pr: 0.5 } }} />
        </Stack>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ minHeight: 28 }}>
          <Typography noWrap fontSize={13} title={rawEffect}><Box component="span" sx={{ display: "inline-block", width: 82, fontSize: 12, color: "text.secondary" }}>寄存器</Box>{rawLabel}{rawEffect && <Box component="span" sx={{ color: "var(--bc-warn)" }}> · {rawEffect}</Box>}</Typography>
          {rawDefinition && <button type="button" className="data-link raw-register-link" disabled={controlsBlocked} onClick={() => {
            setRawOpen(false); changeView("all"); setGroup(referenceGroups.includes(functionGroup(rawDefinition)) ? functionGroup(rawDefinition) : ""); setQuery(hex(rawDefinition.address));
            if (rawDefinition.is_reserved) setShowReservedAddresses(true);
            setAnimateDetails(true); void selectDefinition(rawDefinition);
          }}>打开此寄存器</button>}
        </Stack>
        <Stack direction="row" spacing={1.25} alignItems="flex-start">
          <TextField className="label-left" label="读取值" size="small" multiline maxRows={4} value={rawResult ? spaceHexValue(formatRawValue(rawResult.data, rawFormat)) : ""} placeholder="—" InputLabelProps={{ shrink: true }}
            InputProps={{ readOnly: true }} inputProps={{ className: "mono", style: { fontSize: 13 } }} sx={{ flex: 1, "& .MuiInputBase-root": { bgcolor: "var(--bc-well)" } }} />
          <Tooltip title={busyHint}><span><Button variant="outlined" sx={{ minWidth: 76, height: 30, flexShrink: 0 }} disabled={rawReadBlocked} onClick={() => void readRaw()}>{reading ? "读取中…" : "读取"}</Button></span></Tooltip>
        </Stack>
        <Stack direction="row" spacing={1.25} alignItems="flex-start">
          <TextField className="label-left" label="写入值" size="small" multiline maxRows={4} value={rawWriteInput} disabled={controlsBlocked} placeholder={rawFormat === "hex" ? "例如：0x12" : "例如：18"}
            error={Boolean(rawInputError)} slotProps={{ input: { endAdornment: rawInputError && <span className="field-error" title={`请输入 ${rawInputError}`}>{rawInputError}</span> } }}
            onChange={(event) => { setRawWriteInput(event.target.value); setRawError(""); setRawWriteWkc(undefined); }}
            onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); if (!event.repeat) void writeRaw(); } }}
            inputProps={{ className: "mono", style: { fontSize: 13 } }} sx={{ flex: 1 }} />
          <Tooltip title={busyHint}><span><Button variant="contained" sx={{ minWidth: 76, height: 30, flexShrink: 0 }} disabled={rawWriteBlocked} onClick={() => void writeRaw()}>{writing ? "写入中…" : "写入"}</Button></span></Tooltip>
        </Stack>
        <Box sx={{ display: "grid", minHeight: 17 }}>
          {rawWriteBytes && <Typography fontSize={11} color={rawReadback ? "var(--bc-ink-2)" : "text.secondary"} className={rawReadback ? undefined : "mono"} sx={{ gridArea: "1 / 1", overflowWrap: "anywhere", maxHeight: 64, overflowY: "auto", visibility: rawError || rawHint ? "hidden" : "visible" }}>{rawReadback || `发送字节：${rawWriteBytes.match(/../g)!.join(" ")}`}</Typography>}
          {(rawError || rawHint) && <Typography noWrap role={rawError ? "alert" : undefined} title={rawError} fontSize={11} color={rawError ? "error.main" : "text.secondary"} sx={{ gridArea: "1 / 1" }}>{rawError || rawHint}</Typography>}
        </Box>
        <Stack direction="row" justifyContent="flex-end" alignItems="center" spacing={1} sx={{ "&:empty": { display: "none" } }}>
          {(rawWriteWkc !== undefined || rawReadWkc !== undefined) && <Typography fontSize={11} color="text.secondary" className="mono">{rawWriteWkc !== undefined ? `写入 WKC：${rawWriteWkc ?? "—"} · ` : ""}读取 WKC：{rawReadWkc ?? "—"}</Typography>}
        </Stack>
      </Stack></DialogContent>
    </Dialog>
    <Dialog open={watchConfirmOpen} onClose={() => setWatchConfirmOpen(false)} fullWidth maxWidth="xs"><DialogTitle>连续读取</DialogTitle><DialogContent>
      <Typography fontSize={13}>下面的寄存器平时不自动读取，连续读取会按间隔反复读</Typography>
      <Box className="register-side-effects">{sideEffectReads.map(item => <Fragment key={definitionKey(item)}>
        <span className="mono">{hex(item.address)}</span><div>{registerDisplayName(item)}<small>{readDescription(item).replace(/[。.]+$/, "")}</small></div>
      </Fragment>)}</Box>
    </DialogContent><DialogActions><Button onClick={() => setWatchConfirmOpen(false)}>取消</Button><Button variant="contained" onClick={() => { setWatchConfirmOpen(false); changeView("start"); }}>连续读取</Button></DialogActions></Dialog>
    <Dialog open={resetConfirm} onClose={() => { if (!writing) setResetConfirm(false); }}><DialogTitle>复位 ESC · 从站 {slave?.position}</DialogTitle><DialogContent><Alert severity="warning">复位会中断该从站及其后从站的通信，完成后自动重新扫描。从站程序的 ESC 设置会被清除，之后进不了 OP 时请重启从站</Alert></DialogContent><DialogActions><Button disabled={writing} onClick={() => setResetConfirm(false)}>取消</Button><Tooltip title={resetHint}><span><Button color="error" variant="contained" disabled={resetBlocked} onClick={async () => {
      if (resetBlocked || !slave) return;
      const requestedContext = context; setWriting(true); changeView("pause");
      try { const value = await run(() => bridgeRequest("register_reset", { position: slave.position, profile: registerProfile }), escResetText); if (value && mounted.current && contextRef.current === requestedContext) setResetConfirm(false); }
      finally { if (mounted.current && contextRef.current === requestedContext) setWriting(false); }
    }}>复位</Button></span></Tooltip></DialogActions></Dialog>
    {manualTarget && <Suspense fallback={null}>
      <PdfManualViewer target={manualTarget} open={manualOpen} onClose={closeManual} />
    </Suspense>}
  </Stack></ThemeProvider>;
}, (previous, next) => {
  // Ignore unrelated bus-state changes while preserving identity, session, and control changes.
  const left = previous.slave, right = next.slave;
  return previous.ports === next.ports && Boolean(left && isSlaveUnanswered(left)) === Boolean(right && isSlaveUnanswered(right))
    && previous.actionsHost === next.actionsHost && previous.run === next.run && previous.onError === next.onError && previous.registerProfile === next.registerProfile
    && previous.deviceOperationsBlocked === next.deviceOperationsBlocked && previous.sessionContext === next.sessionContext
    && previous.busy === next.busy && previous.cycleRunning === next.cycleRunning && alStateKey(left) === alStateKey(right)
    && left?.position === right?.position && left?.configured_address === right?.configured_address && left?.chip_model === right?.chip_model
    && left?.identity.vendor_id === right?.identity.vendor_id && left?.identity.product_code === right?.identity.product_code
    && left?.identity.revision === right?.identity.revision && left?.identity.serial_number === right?.identity.serial_number;
});

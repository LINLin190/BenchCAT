import { useEffect, useState, type ReactNode } from "react";
import { Box, Button, Dialog, DialogContent, DialogTitle, IconButton, Stack, Tooltip, Typography } from "@mui/material";
import { CloseRounded, DescriptionOutlined, DeveloperBoardRounded, DriveFolderUploadRounded, MenuBookRounded, PauseRounded, PlayArrowRounded, ReplayRounded } from "@mui/icons-material";
import "./featureGuide.css";

type GuideTopic = "slave" | "xml" | "drop" | "manual";
const guides = {
  slave: {
    title: "从站右键烧录",
    subtitle: "在 BenchCAT 中直接打开快速烧录窗口",
    steps: [
      ["右键目标从站", "在左侧从站列表中，找到并右键需要烧录的从站。"],
      ["选择“烧录 EEPROM”", "点击右键菜单中的“烧录 EEPROM”，打开快速烧录窗口。"],
      ["选择烧录文件", "点击“选择 XML/BIN”，也可以将文件拖入快速烧录窗口。"],
      ["确认从站与设备型号", "对照当前从站和待烧录目标；XML 包含多个设备型号时，选择所需型号。"],
      ["准备好后点击“烧录”", "确认目标和配置后点击“烧录”。也可以点击左下角的“进入 EEPROM 详情”查看数据。"],
    ],
  },
  xml: {
    title: "XML 右键烧录",
    subtitle: "从 Windows 资源管理器把 XML 交给 BenchCAT",
    steps: [
      ["找到设备 XML", "在 Windows 资源管理器中找到准备使用的 EtherCAT ESI XML 文件。"],
      ["右键 XML 文件", "安装 BenchCAT 后，XML 右键菜单会增加“烧录EEPROM”。Windows 11 中若未看到，可展开“显示更多选项”。"],
      ["选择“烧录EEPROM”", "菜单会打开 BenchCAT 并带入该 XML；软件已运行时，会交给现有窗口。"],
      ["确认目标从站与设备型号", "文件已自动带入。连接并扫描从站后，确认要烧录的从站和设备型号。"],
      ["准备好后点击“烧录”", "确认目标和配置后点击“烧录”。XML 右键入口只带入文件，不会自动烧录。"],
    ],
  },
  drop: {
    title: "拖入 XML/BIN",
    subtitle: "EEPROM 页面和快速烧录窗口都支持拖入 XML/BIN",
    steps: [
      ["进入 EEPROM 页面", "选择目标从站，点击左侧“EEPROM”。XML 和 BIN 都可直接拖入此页面，也可拖入快速烧录窗口。"],
      ["按住 XML 文件", "在资源管理器中，用鼠标左键按住 XML 文件。"],
      ["拖到 EEPROM 页面", "按住鼠标，将 XML 文件拖入 EEPROM 页面；待烧录目标区会提示“松开以加载 XML/BIN”。"],
      ["松开鼠标，加载 XML", "EEPROM 页面会显示待烧录目标和 XML 配置。确认当前从站，并选择需要烧录的设备型号。"],
      ["快速烧录窗口同样支持拖入", "右键从站，点击“烧录 EEPROM”，将 XML 或 BIN 拖入快速烧录窗口。下面以 BIN 为例。"],
      ["将 BIN 拖入快速烧录窗口", "按住 BIN 文件，将它拖入快速烧录窗口，再松开鼠标。"],
      ["查看 BIN 原始数据目标", "松开后显示 BIN 文件信息。BIN 按文件原始内容写入，确认目标后再点击“烧录”。"],
    ],
  },
  manual: {
    title: "寄存器参考手册",
    subtitle: "从寄存器详情直接打开对应参考手册",
    steps: [
      ["打开寄存器页面", "选择从站后，点击左侧“寄存器”入口。"],
      ["选择需要了解的寄存器", "可按名称或地址搜索，点击寄存器行，在右侧查看详情。"],
      ["点击“参考手册”中的文件链接", "向下滚动寄存器详情，找到“参考手册”，点击所需文档的文件名。"],
      ["在软件内阅读对应内容", "手册在内置阅读窗口中打开；有页码索引时，会定位到对应寄存器页面。"],
      ["使用目录、页码和搜索", "可以展开目录、调整 PDF 页码和缩放，也可以搜索寄存器名称或地址。"],
    ],
  },
};

function DemoCursor({ x, y, label, pulseKey }: { x: number; y: number; label?: string; pulseKey: string }) {
  return <g className="guide-cursor" style={{ transform: `translate(${x}px, ${y}px)` }}>
    <circle key={pulseKey} className="guide-click" r="19" fill="none" stroke="var(--bc-accent)" strokeWidth="2" />
    <path d="M0 0L0 26L7 20L13 32L18 29L12 18L22 17Z" fill="var(--bc-ink)" stroke="#fff" strokeWidth="2" strokeLinejoin="round" />
    {label && <g><rect x="24" y="10" width="50" height="25" rx="12" fill="var(--bc-accent)" /><text x="49" y="27" textAnchor="middle" fill="#fff" fontSize="12">{label}</text></g>}
  </g>;
}

function cursorPosition(topic: GuideTopic, step: number) {
  if (topic === "drop") return [[273, 231], [126, 148], [764, 229], [836, 198], [126, 194], [749, 164], [860, 483]][step];
  if (topic === "manual") return [[32, 183], [428, 218], [768, 390], [560, 240], [648, 103]][step];
  const explorer = topic === "xml";
  if (step >= (explorer ? 3 : 2)) return step === 2 ? [164, 412] : step === 3 ? [766, 151] : [793, 467];
  return explorer ? step === 2 ? [436, 277] : [356, 176] : step === 1 ? [196, 158] : [178, 111];
}

type NavId = "bus" | "coe" | "overview" | "registers" | "eeprom" | "process";

function EsiBadge({ x, y }: { x: number; y: number }) {
  return <g transform={`translate(${x}, ${y})`}>
    <rect width="16" height="14" rx="2" fill="var(--bc-err)" />
    <text x="8" y="9.5" textAnchor="middle" fontSize="6" fontWeight="600" fill="var(--bc-surface)">SSC</text>
  </g>;
}

function RailGlyph({ kind, x, y, color }: { kind: NavId | "guide" | "settings"; x: number; y: number; color: string }) {
  return <g transform={`translate(${x}, ${y})`} fill="none" stroke={color} strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    {kind === "bus" && <><rect x="6" y="2" width="4" height="4" rx=".8" /><rect x="2" y="10" width="4" height="4" rx=".8" /><rect x="10" y="10" width="4" height="4" rx=".8" /><path d="M8 6V8M4 10V8H12V10" /></>}
    {kind === "coe" && <path d="M6 3C4 3 5 7 3 8C5 9 4 13 6 13M10 3C12 3 11 7 13 8C11 9 12 13 10 13" />}
    {kind === "overview" && <><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="2" width="5" height="5" rx="1" /><rect x="2" y="9" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" /></>}
    {kind === "registers" && <><path d="M2 4H14M2 8H14M2 12H14" /><circle cx="6" cy="4" r="1.5" fill="var(--bc-surface)" /><circle cx="11" cy="8" r="1.5" fill="var(--bc-surface)" /><circle cx="5" cy="12" r="1.5" fill="var(--bc-surface)" /></>}
    {kind === "eeprom" && <><rect x="4" y="4" width="8" height="8" rx="1.2" /><rect x="6.5" y="6.5" width="3" height="3" /><path d="M6 2V4M10 2V4M6 12V14M10 12V14M2 6H4M2 10H4M12 6H14M12 10H14" /></>}
    {kind === "process" && <><path d="M2.5 5.5H13.5M10.8 3L13.5 5.5L10.8 8" /><path d="M13.5 10.5H2.5M5.2 8L2.5 10.5L5.2 13" /></>}
    {kind === "guide" && <><path d="M2 3.5C4.4 3 6.4 3.4 8 4.7C9.6 3.4 11.6 3 14 3.5V12.5C11.6 12 9.6 12.4 8 13.5C6.4 12.4 4.4 12 2 12.5Z" /><path d="M8 4.7V13.5" /></>}
    {kind === "settings" && <><circle cx="8" cy="8" r="2.2" /><path d="M8 2V3.6M8 12.4V14M2 8H3.6M12.4 8H14M3.8 3.8L4.9 4.9M11.1 11.1L12.2 12.2M12.2 3.8L11.1 4.9M4.9 11.1L3.8 12.2" /></>}
  </g>;
}

// Shared BenchCAT chrome (left rail, toolbar, slave list, page header, status bar).
function WorkbenchShell({
  x = 0,
  y = 0,
  width = 960,
  height = 520,
  activeNav,
  pageTitle,
  showStateTag = false,
  headerAction,
  compact = false,
  children,
}: {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  activeNav: NavId;
  pageTitle: string;
  showStateTag?: boolean;
  headerAction?: string;
  compact?: boolean;
  children: ReactNode;
}) {
  const railW = compact ? 50 : 64;
  const toolbarH = compact ? 38 : 48;
  const listW = compact ? 162 : 228;
  const headerH = compact ? 36 : 46;
  const statusH = compact ? 24 : 28;
  const listX = x + railW;
  const contentX = listX + listW;
  const bodyY = y + toolbarH + headerH;
  const statusY = y + height - statusH;
  const toolCy = y + toolbarH / 2;
  const segX = listX + (compact ? 163 : 186);
  const segW = compact ? 156 : 196;
  const segH = compact ? 22 : 26;
  const segY = toolCy - segH / 2;
  const btnW = compact ? 44 : 54;
  const btnH = compact ? 22 : 26;
  const scanX = x + width - 12 - btnW;
  const discX = scanX - 6 - btnW;
  const navItems: [NavId, string][] = [["bus", "总线"], ["overview", "概览"], ["registers", "寄存器"], ["eeprom", "EEPROM"], ["process", "过程数据"], ["coe", "CoE"]];
  const navStart = y + toolbarH + (compact ? 6 : 8);
  const navStep = compact ? 42 : 52;
  const bottomDivY = y + height - (compact ? 78 : 94);
  const titleW = pageTitle.length * (compact ? 12 : 14) + (pageTitle === "EEPROM" ? -14 : 6);

  return <g>
    <rect x={x} y={y} width={width} height={height} rx={compact ? 6 : 0} fill="var(--bc-canvas)" />
    <rect x={x} y={y} width={railW} height={height} fill="var(--bc-surface)" />
    <rect x={listX} y={y} width={width - railW} height={toolbarH} fill="var(--bc-surface)" />
    <rect x={listX} y={y + toolbarH} width={listW} height={height - toolbarH - statusH} fill="var(--bc-surface)" />
    <rect x={contentX} y={y + toolbarH} width={width - railW - listW} height={headerH} fill="var(--bc-surface)" />
    <rect x={listX} y={statusY} width={width - railW} height={statusH} fill="var(--bc-surface)" />
    <path d={`M${listX} ${y}V${y + height}M${x} ${y + toolbarH}H${x + width}M${contentX} ${y + toolbarH}V${statusY}M${listX} ${bodyY}H${x + width}M${listX} ${statusY}H${x + width}${compact ? "" : `M${x} ${y + height - 0.5}H${x + width}`}`} stroke="var(--bc-line)" />

    {/* Brand logo */}
    <rect x={x + (railW - 22) / 2} y={y + (toolbarH - 22) / 2} width="22" height="22" rx="5" fill="var(--bc-accent)" />
    <path d={`M${x + railW / 2 - 5} ${toolCy - 5}H${x + railW / 2 + 2}C${x + railW / 2 + 5} ${toolCy - 5} ${x + railW / 2 + 5} ${toolCy} ${x + railW / 2 + 2} ${toolCy}H${x + railW / 2 - 5}M${x + railW / 2 - 5} ${toolCy}H${x + railW / 2 + 3}C${x + railW / 2 + 6} ${toolCy} ${x + railW / 2 + 6} ${toolCy + 5} ${x + railW / 2 + 3} ${toolCy + 5}H${x + railW / 2 - 5}`} fill="none" stroke="var(--bc-surface)" strokeWidth="2.1" strokeLinecap="round" />

    {/* Primary rail navigation */}
    {navItems.map(([id, label], i) => {
      const iy = navStart + i * navStep;
      const ih = compact ? 38 : 46;
      const selected = activeNav === id;
      return <g key={id}>
        {selected && <>
          <rect x={x + 5} y={iy} width={railW - 10} height={ih} rx="4" fill="var(--bc-accent-soft)" />
          <rect x={x + 5} y={iy + (compact ? 6 : 8)} width="3" height={compact ? 14 : 16} rx="1.5" fill="var(--bc-accent)" />
        </>}
        <RailGlyph kind={id} x={x + railW / 2 - 8} y={iy + (compact ? 4 : 6)} color={selected ? "var(--bc-accent)" : "var(--bc-ink-3)"} />
        <text x={x + railW / 2} y={iy + ih - (compact ? 5 : 7)} textAnchor="middle" fontSize={compact ? (id === "eeprom" ? 7.8 : 8.5) : 10} fontWeight={selected ? "600" : undefined} fill={selected ? "var(--bc-ink)" : "var(--bc-ink-3)"}>{label}</text>
      </g>;
    })}

    {/* Bottom rail actions */}
    <path d={`M${x} ${bottomDivY}H${listX}`} stroke="var(--bc-line-soft)" />
    {([["guide", "导览"], ["settings", "设置"]] as const).map(([id, label], i) => {
      const iy = bottomDivY + (compact ? 4 : 6) + i * (compact ? 36 : 42);
      return <g key={id}>
        <RailGlyph kind={id} x={x + railW / 2 - 8} y={iy + 2} color="var(--bc-ink-3)" />
        <text x={x + railW / 2} y={iy + (compact ? 29 : 33)} textAnchor="middle" fontSize={compact ? 8.5 : 10} fill="var(--bc-ink-3)">{label}</text>
      </g>;
    })}

    {/* Top toolbar */}
    <circle cx={listX + 14} cy={toolCy} r="3.8" fill="var(--bc-ok-led)" />
    <text x={listX + 24} y={toolCy + 4} fontSize={compact ? 10.5 : 12} fontWeight="600">网卡已连接</text>
    <path d={`M${listX + (compact ? 86 : 96)} ${toolCy - 8}V${toolCy + 8}`} stroke="var(--bc-line)" />
    <text x={listX + (compact ? 94 : 106)} y={toolCy + 4} fontSize={compact ? 9.5 : 11} fontWeight="600" fill="var(--bc-ink)">全部从站（2）</text>
    <rect x={segX} y={segY} width={segW} height={segH} rx="4" fill="var(--bc-well)" stroke="var(--bc-line)" />
    <rect x={segX + 2} y={segY + 2} width={segW / 4 - 3} height={segH - 4} rx="3" fill="var(--bc-surface)" stroke="var(--bc-line)" />
    {["INIT", "PREOP", "SAFEOP", "OP"].map((state, i) => <text key={state} className="guide-mono" x={segX + segW * (i + 0.5) / 4} y={toolCy + 3.5} textAnchor="middle" fontSize={compact ? 8 : 9.8} fontWeight={i === 0 ? "600" : undefined} fill={i === 0 ? "var(--bc-ink)" : "var(--bc-ink-3)"}>{state}</text>)}
    <text x={discX - 10} y={toolCy + 4} textAnchor="end" fontSize={compact ? 9.5 : 11} fill="var(--bc-ink-2)">{compact ? "Realtek PCIe GbE" : "Realtek PCIe GbE Family Controller"}</text>
    <rect x={discX} y={toolCy - btnH / 2} width={btnW} height={btnH} rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
    <text x={discX + btnW / 2} y={toolCy + 4} textAnchor="middle" fontSize={compact ? 9.5 : 11}>断开</text>
    <rect x={scanX} y={toolCy - btnH / 2} width={btnW} height={btnH} rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
    <text x={scanX + btnW / 2} y={toolCy + 4} textAnchor="middle" fontSize={compact ? 9.5 : 11}>扫描</text>

    {/* Slave list */}
    <text x={listX + (compact ? 10 : 16)} y={y + toolbarH + headerH / 2 + 4} fontSize={compact ? 10 : 11.5} fontWeight="600" fill="var(--bc-ink-3)">从站 · 2</text>
    {[1, 2].map((pos, idx) => {
      const itemH = compact ? 28 : 32;
      const iy = bodyY + 6 + idx * (itemH + 4);
      return <g key={pos}>
        {idx === 0 && <rect x={listX + 6} y={iy} width={listW - 12} height={itemH} rx="4" fill="var(--bc-accent-soft)" />}
        <circle cx={listX + (compact ? 14 : 17)} cy={iy + (compact ? 14 : 16)} r={compact ? 3.2 : 3.8} fill="none" stroke="var(--bc-ink-4)" strokeWidth="1.4" />
        <EsiBadge x={listX + (compact ? 21 : 26)} y={iy + (compact ? 8 : 9)} />
        <text x={listX + (compact ? 41 : 48)} y={iy + (compact ? 18 : 20)} fontSize={compact ? 10 : 12} fontWeight={idx === 0 ? 600 : 400}>{pos}　示例从站</text>
        <text className="guide-mono" x={contentX - 14} textAnchor="end" y={iy + (compact ? 18 : 20)} fontSize={compact ? 8 : 10} fill="var(--bc-ink-3)">INIT</text>
      </g>;
    })}

    {/* Page header */}
    <text x={contentX + (compact ? 12 : 16)} y={y + toolbarH + headerH / 2 + 5} fontSize={compact ? 12 : 14} fontWeight="600">{pageTitle}</text>
    <path d={`M${contentX + (compact ? 18 : 24) + titleW} ${y + toolbarH + 10}V${bodyY - 10}`} stroke="var(--bc-line)" />
    <EsiBadge x={contentX + (compact ? 26 : 34) + titleW} y={y + toolbarH + headerH / 2 - 7} />
    <text x={contentX + (compact ? 47 : 56) + titleW} y={y + toolbarH + headerH / 2 + 4} fontSize={compact ? 10 : 12} fill="var(--bc-ink-2)">从站 1 · 示例从站</text>
    {showStateTag && <g transform={`translate(${contentX + (compact ? 142 : 170) + titleW}, ${y + toolbarH + headerH / 2 - 9})`}>
      <rect width="46" height="18" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <circle cx="9" cy="9" r="2.8" fill="none" stroke="var(--bc-ink-4)" strokeWidth="1.3" />
      <text className="guide-mono" x="17" y="13" fontSize="9.5" fontWeight="600" fill="var(--bc-ink-2)">INIT</text>
    </g>}
    {headerAction && <g>
      <rect x={x + width - 84} y={y + toolbarH + headerH / 2 - 13} width="68" height="26" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <text x={x + width - 50} y={y + toolbarH + headerH / 2 + 4} textAnchor="middle" fontSize="11" fill="var(--bc-ink-2)">{headerAction}</text>
    </g>}

    {/* Content canvas */}
    {children}

    {/* Bottom status bar */}
    <circle cx={listX + (compact ? 12 : 16)} cy={statusY + statusH / 2} r="3.2" fill="none" stroke="var(--bc-ink-4)" strokeWidth="1.3" />
    <text x={listX + (compact ? 21 : 26)} y={statusY + statusH / 2 + 4} fontSize={compact ? 9.5 : 11} fill="var(--bc-ink-2)">周期通信未运行</text>
    <g transform={`translate(${x + width - (compact ? 68 : 78)}, ${statusY + statusH / 2 - 6})`}>
      <path d="M6 1.5C4.1 1.5 2.8 2.8 2.8 4.7V7.6L1.6 9H10.4L9.2 7.6V4.7C9.2 2.8 7.9 1.5 6 1.5ZM4.8 9.2C4.9 10 5.4 10.5 6 10.5C6.6 10.5 7.1 10 7.2 9.2" fill="none" stroke="var(--bc-ink-3)" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
      <text x="15" y="10" fontSize={compact ? 9.5 : 11} fill="var(--bc-ink-2)">消息历史</text>
    </g>
    {compact && <rect x={x} y={y} width={width} height={height} rx="6" fill="none" stroke="var(--bc-line)" />}
  </g>;
}

// Shared Quick Flash EEPROM dialog schematic used across slave, xml, and drop topics.
function QuickFlashModal({
  x,
  y,
  width,
  height,
  mode,
  dragOver = false,
  highlightSelectFile = false,
  highlightDevice = false,
  highlightFlash = false,
}: {
  x: number;
  y: number;
  width: number;
  height: number;
  mode: "empty" | "xml" | "bin";
  dragOver?: boolean;
  highlightSelectFile?: boolean;
  highlightDevice?: boolean;
  highlightFlash?: boolean;
}) {
  const headH = 34;
  const footH = 42;
  const leftW = width > 720 ? 224 : 192;
  const footY = y + height - footH;
  const pickerY = footY - 54;
  const rightX = x + leftW;
  const boxX = rightX + 14;
  const boxW = width - leftW - 28;
  const cardY = y + headH + 12;
  const cardH = 138;
  const cardW = (boxW - 10) / 2;
  const targetX = boxX + cardW + 10;
  const compareY = cardY + cardH + 10;
  const selectY = cardY + 61;
  const flashW = 86;
  const flashX = x + width - 14 - flashW;
  const loaded = mode !== "empty";
  const xml = mode === "xml";
  const currentRows = [
    ["从站", "从站 1 · 示例从站"],
    ["ESC 型号", "LAN9252"],
    ["Vendor ID", "0x00000009"],
    ["Product Code", "0x26483052"],
    ["Revision", "0x00020111"],
  ];
  const targetRows = xml ? [
    ["文件", "Device.xml"],
    ["设备型号", "示例设备"],
    ...currentRows.slice(2),
  ] : [["文件", "Device-backup.bin"], ["大小", "2048 B"], ["Vendor ID", "—"], ["Product Code", "—"], ["Revision", "—"]];
  const compareRows = [
    ["PDI 控制 0x0140", "0x80", "SPI-LAN9252 Compat"],
    ["ESC 配置 0x0141", "0x0E", ""],
    ["PDI 配置 0x0150", "0x00", ""],
    ["SYNC / LATCH 配置 0x0151", "0xCC", ""],
  ];
  const compareCols = [boxX + 12, boxX + boxW * 0.36, boxX + boxW * 0.56, boxX + boxW * 0.73];
  const files = xml ? [
    ["Device.xml", "示例设备 · 0x26483052", "0x80 · SPI-LAN9252 Compat"],
    ["Device-alt.xml", "示例设备 · 0x26483052", "0x05 · Beckhoff SPI"],
  ] : [["Device-backup.bin", "BIN · 2048 B", "原始数据"]];

  return <g>
    <rect x={x} y={y} width={width} height={height} rx="8" fill="var(--bc-surface)" stroke={dragOver ? "var(--bc-accent)" : "var(--bc-line)"} strokeWidth={dragOver ? 2 : 1} />
    <text x={x + 16} y={y + 22} fontSize="14" fontWeight="600">快速烧录 EEPROM</text>

    {/* Left source browser */}
    <rect x={x + 1} y={y + headH} width={leftW - 1} height={height - headH - footH} fill="var(--bc-well)" />
    <rect x={rightX} y={y + headH} width={width - leftW - 1} height={height - headH - footH} fill="var(--bc-canvas)" />
    <rect x={x + 1} y={y + headH} width={leftW - 1} height="34" fill="var(--bc-surface)" />
    {["最近烧录", "收藏列表 2"].map((label, i) => {
      const selected = i === Number(xml);
      return <g key={label}>
        <text x={x + leftW * (i + 0.5) / 2} y={y + headH + 21} textAnchor="middle" fontSize="11" fontWeight={selected ? 600 : undefined} fill={selected ? "var(--bc-ink)" : "var(--bc-ink-3)"}>{label}</text>
        {selected && <rect x={x + 1 + i * leftW / 2} y={y + headH + 32} width={leftW / 2 - 2} height="2" fill="var(--bc-accent)" />}
      </g>;
    })}
    <path d={`M${x} ${y + headH + 34}H${rightX}`} stroke="var(--bc-line)" />

    <rect x={x + 10} y={y + headH + 42} width={leftW - 20} height="26" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
    <circle cx={x + 21} cy={y + headH + 54} r="3.8" fill="none" stroke="var(--bc-ink-4)" strokeWidth="1.2" />
    <path d={`M${x + 24} ${y + headH + 57}L${x + 27} ${y + headH + 60}`} stroke="var(--bc-ink-4)" strokeWidth="1.2" strokeLinecap="round" />
    <text x={x + 33} y={y + headH + 59} fontSize="10.5" fill="var(--bc-ink-4)">搜索文件、设备型号、Product</text>

    {loaded ? files.map(([name, metadata, pdi], i) => {
      const rowY = y + headH + 76 + i * 62;
      return <g className="guide-appear" key={name}>
        {i === 0 && <rect x={x + 10} y={rowY} width={leftW - 20} height="58" rx="4" fill="var(--bc-accent-soft)" stroke="var(--bc-accent)" />}
        {xml ? <EsiBadge x={x + 18} y={rowY + 9} /> : <rect x={x + 18} y={rowY + 9} width="14" height="14" rx="2" fill="none" stroke="var(--bc-ink-3)" />}
        <text x={x + 40} y={rowY + 20} fontSize="11" fontWeight="600">{name}</text>
        <text x={x + 40} y={rowY + 36} fontSize="9.5" fill="var(--bc-ink-3)">{metadata}</text>
        <text x={x + 40} y={rowY + 50} fontSize="9.5" fill="var(--bc-ink-3)">{pdi}</text>
        {xml && <text x={rightX - 22} y={rowY + 20} textAnchor="middle" fontSize="13" fill="var(--bc-ink-2)">★</text>}
      </g>;
    }) : <text x={x + leftW / 2} y={y + headH + 156} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--bc-ink-3)">暂无最近烧录</text>}

    <rect x={x + 1} y={pickerY} width={leftW - 1} height="54" fill={dragOver ? "var(--bc-accent-soft)" : "var(--bc-surface)"} />
    <path d={`M${x} ${pickerY}H${rightX}`} stroke="var(--bc-line)" />
    <rect x={x + 12} y={pickerY + 8} width={leftW - 52} height="26" rx="4" fill={highlightSelectFile ? "var(--bc-accent-soft)" : "var(--bc-surface)"} stroke={highlightSelectFile ? "var(--bc-accent)" : "var(--bc-line-strong)"} strokeWidth={highlightSelectFile ? 1.8 : 1} />
    <text x={x + 12 + (leftW - 52) / 2} y={pickerY + 25} textAnchor="middle" fontSize="11" fontWeight="600">选择 XML/BIN</text>
    <text x={rightX - 22} y={pickerY + 25} textAnchor="middle" fontSize="14" fill="var(--bc-ink-3)">↻</text>
    <text x={x + leftW / 2} y={pickerY + 47} textAnchor="middle" fontSize="9.5" fill={dragOver ? "var(--bc-accent)" : "var(--bc-ink-3)"}>{dragOver ? "松开以加载 XML/BIN" : "也可将 XML/BIN 拖入此窗口"}</text>
    <path d={`M${x} ${y + headH}H${x + width}M${rightX} ${y + headH}V${footY}M${x} ${footY}H${x + width}`} stroke="var(--bc-line)" />

    {/* Aligned current and target rows */}
    {[boxX, targetX].map((cardX, side) => {
      const target = side === 1;
      const valueX = cardX + 93;
      return <g key={side}>
        <rect x={cardX} y={cardY} width={cardW} height={cardH} rx="5" fill={target && dragOver ? "var(--bc-accent-soft)" : "var(--bc-surface)"} stroke={target && dragOver ? "var(--bc-accent)" : "var(--bc-line)"} strokeDasharray={target && dragOver ? "6 5" : undefined} />
        <text x={cardX + 12} y={cardY + 18} fontSize="11.5" fontWeight="600">{target ? "待烧录目标" : "当前从站"}</text>
        {target && xml && <text x={cardX + cardW - 12} y={cardY + 18} textAnchor="end" fontSize="9.5" fill="var(--bc-ink-3)">XML · 2048 B</text>}
        <path d={`M${cardX} ${cardY + 27}h${cardW}`} stroke="var(--bc-line-soft)" />
        {target && !loaded ? <g>
          <rect x={cardX + (cardW - 148) / 2} y={selectY} width="148" height="27" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
          <text x={cardX + cardW / 2} y={selectY + 17} textAnchor="middle" fontSize="10.5" fontWeight="600">选择 XML/BIN</text>
          <text x={cardX + cardW / 2} y={selectY + 45} textAnchor="middle" fontSize="10" fontWeight="600" fill={dragOver ? "var(--bc-accent)" : "var(--bc-ink-3)"}>{dragOver ? "松开以加载 XML/BIN" : "选择文件，或将 XML/BIN 拖入此窗口"}</text>
        </g> : (target ? targetRows : currentRows).map(([label, value], i, rows) => {
          const rowY = cardY + 44 + i * 21;
          const select = target ? xml && i === 1 : i === 0;
          const highlighted = target && highlightDevice && select;
          return <g key={label}>
            <text x={cardX + 12} y={rowY} fontSize="10" fill="var(--bc-ink-3)">{label}</text>
            {select && <rect x={valueX - 5} y={rowY - 13} width={cardW - 100} height="18" rx="3" fill="var(--bc-surface)" stroke={highlighted ? "var(--bc-accent)" : "var(--bc-line-strong)"} strokeWidth={highlighted ? 1.8 : 1} />}
            {select && <text x={cardX + cardW - 18} y={rowY} textAnchor="end" fontSize="10" fill="var(--bc-ink-3)">▾</text>}
            <text x={valueX} y={rowY} className={i >= 2 || label === "大小" ? "guide-mono" : undefined} fontSize="10" fontWeight={target && i === 0 ? 600 : undefined}>{value}</text>
            {i < rows.length - 1 && <path d={`M${cardX + 12} ${rowY + 7}h${cardW - 24}`} stroke="var(--bc-line-soft)" />}
          </g>;
        })}
      </g>;
    })}

    {mode === "bin" ? <g className="guide-appear">
      <rect x={boxX} y={compareY} width={boxW} height="100" rx="5" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <text x={boxX + 12} y={compareY + 18} fontSize="11.5" fontWeight="600">BIN 信息</text>
      <path d={`M${boxX} ${compareY + 26}h${boxW}M${boxX + 12} ${compareY + 51}h${boxW - 24}M${boxX + 12} ${compareY + 72}h${boxW - 24}`} stroke="var(--bc-line-soft)" />
      <text x={boxX + 12} y={compareY + 44} fontSize="10" fill="var(--bc-ink-3)">路径</text>
      <text className="guide-mono" x={boxX + 93} y={compareY + 44} fontSize="10">D:\EtherCAT\ESI\Device-backup.bin</text>
      <text x={boxX + 12} y={compareY + 65} fontSize="10" fill="var(--bc-ink-3)">SHA-256</text>
      <text className="guide-mono" x={boxX + 93} y={compareY + 65} fontSize="10">a4d3f9c023b8e1ab…c0826d552b4a19ef</text>
      <text x={boxX + 12} y={compareY + 89} fontSize="10" fill="var(--bc-ink-3)">按原始字节从地址 0 写入，不修改内容和校验</text>
    </g> : <g>
      <rect x={boxX} y={compareY} width={boxW} height="174" rx="5" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <text x={boxX + 12} y={compareY + 18} fontSize="11.5" fontWeight="600">ConfigData 对照</text>
      {xml && <text x={boxX + boxW - 12} y={compareY + 18} textAnchor="end" fontSize="9.5" fill="var(--bc-ink-3)">一致</text>}
      <path d={`M${boxX} ${compareY + 26}h${boxW}M${boxX} ${compareY + 76}h${boxW}`} stroke="var(--bc-line-soft)" />
      <text x={boxX + 12} y={compareY + 43} fontSize="9.5" fill="var(--bc-ink-3)">从站当前 · 14 B</text>
      <text className="guide-mono" x={boxX + 113} y={compareY + 43} fontSize="10">80 0E 00 CC 88 13 F0 00 00 00 00 00 00 00</text>
      <text x={boxX + 12} y={compareY + 66} fontSize="9.5" fill="var(--bc-ink-3)">{xml ? "XML · 10 B" : "XML"}</text>
      {xml && <>
        <rect x={boxX + 106} y={compareY + 50} width={boxW - 196} height="22" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
        <text x={boxX + boxW - 12} y={compareY + 65} textAnchor="end" fontSize="9.5" fill="var(--bc-ink-4)">保存到 XML</text>
      </>}
      <text className="guide-mono" x={boxX + 113} y={compareY + 65} fontSize="10">{xml ? "80 0E 00 CC 88 13 F0 00 00 00" : "—"}</text>
      {["配置", "从站当前", "XML", "说明"].map((label, i) => <text key={label} x={compareCols[i]} y={compareY + 89} fontSize="9.5" fill="var(--bc-ink-3)">{label}</text>)}
      {compareRows.map(([label, value, note], i) => {
        const rowY = compareY + 95 + i * 19;
        return <g key={label}>
          <path d={`M${boxX} ${rowY}h${boxW}`} stroke="var(--bc-line-soft)" />
          <text x={compareCols[0]} y={rowY + 13} fontSize="9.5" fill="var(--bc-ink-3)">{label}</text>
          <text className="guide-mono" x={compareCols[1]} y={rowY + 13} fontSize="9.5">{value}</text>
          <text className="guide-mono" x={compareCols[2]} y={rowY + 13} fontSize="9.5">{xml ? value : "—"}</text>
          <text x={compareCols[3]} y={rowY + 13} fontSize="9" fill="var(--bc-ink-3)">{note}</text>
        </g>;
      })}
    </g>}

    {/* Footer actions */}
    <text x={x + 16} y={footY + 25} fontSize="11.5" fill={loaded ? "var(--bc-ink-2)" : "var(--bc-ink-4)"}>进入 EEPROM 详情</text>
    <text x={flashX - 58} y={footY + 25} textAnchor="end" fontSize="10" fill="var(--bc-ink-3)">{loaded ? "烧录后不复位 ESC" : "请选择 XML/BIN"}</text>
    <text x={flashX - 24} y={footY + 25} textAnchor="middle" fontSize="11.5" fill="var(--bc-ink-2)">取消</text>
    {highlightFlash && <rect x={flashX - 4} y={footY + 4} width={flashW + 8} height="34" rx="6" fill="none" stroke="var(--bc-accent)" strokeWidth="2" />}
    <rect x={flashX} y={footY + 8} width={flashW} height="26" rx="4" fill={loaded ? "var(--bc-accent)" : "var(--bc-line)"} />
    <text x={flashX + flashW / 2} y={footY + 25} textAnchor="middle" fontSize="11.5" fontWeight="600" fill="var(--bc-surface)">烧录</text>
  </g>;
}

function OverviewContent() {
  return <g>
    {/* Top Status card */}
    <rect x="304" y="106" width="644" height="146" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
    <text x="320" y="129" fontSize="12.5" fontWeight="600">从站 1 状态</text>
    <path d="M304 142H948M320 177H932M320 215H932" stroke="var(--bc-line-soft)" />

    <text x="320" y="164" fontSize="11" fill="var(--bc-ink-3)">当前状态</text>
    <rect x="378" y="150" width="50" height="20" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
    <circle cx="388" cy="160" r="3" fill="none" stroke="var(--bc-ink-4)" strokeWidth="1.3" />
    <text className="guide-mono" x="396" y="164" fontSize="10" fontWeight="600" fill="var(--bc-ink-2)">INIT</text>
    <path d="M442 151V169M782 151V169" stroke="var(--bc-line-soft)" />
    <text x="454" y="164" fontSize="11" fill="var(--bc-ink-3)">AL 状态码</text>
    <text className="guide-mono" x="514" y="164" fontSize="11.5">0x0000</text>
    <text x="562" y="164" fontSize="11.5">· 无错误</text>
    <text x="762" y="164" fontSize="10.5" fill="var(--bc-ink-3)">过程数据 输入</text>
    <text className="guide-mono" x="836" y="164" fontSize="11" fontWeight="600">0 B</text>
    <text x="862" y="164" fontSize="10.5" fill="var(--bc-ink-3)">· 输出</text>
    <text className="guide-mono" x="898" y="164" fontSize="11" fontWeight="600">0 B</text>

    <text x="320" y="200" fontSize="11" fill="var(--bc-ink-3)">状态请求</text>
    <rect x="378" y="184" width="212" height="24" rx="4" fill="var(--bc-well)" stroke="var(--bc-line)" />
    <rect x="380" y="186" width="50" height="20" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line)" />
    {["INIT", "PREOP", "SAFEOP", "OP"].map((s, i) => <text key={s} className="guide-mono" x={378 + 212 * (i + 0.5) / 4} y="200" textAnchor="middle" fontSize="10" fontWeight={i === 0 ? "600" : undefined} fill={i === 0 ? "var(--bc-ink)" : "var(--bc-ink-3)"}>{s}</text>)}
    <rect x="600" y="184" width="76" height="24" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
    <text x="638" y="200" textAnchor="middle" fontSize="10.5">清除错误</text>

    <text x="320" y="237" fontSize="11" fill="var(--bc-ink-3)">同步方式</text>
    <rect x="378" y="222" width="112" height="22" rx="4" fill="var(--bc-well)" stroke="var(--bc-line)" />
    <rect x="380" y="224" width="54" height="18" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line)" />
    <text x="407" y="237" textAnchor="middle" fontSize="10" fontWeight="600">SM 同步</text>
    <text x="462" y="237" textAnchor="middle" fontSize="10" fill="var(--bc-ink-3)">DC 同步</text>

    {/* Bottom-left: Device & Hardware card */}
    <rect x="304" y="262" width="270" height="220" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
    <text x="320" y="285" fontSize="12.5" fontWeight="600">设备与硬件</text>
    <path d="M304 298H574" stroke="var(--bc-line-soft)" />
    {([
      ["站地址", "0x1001"],
      ["Vendor ID", "0x00000009"],
      ["Product Code", "0x26483052"],
      ["类型", "示例从站"],
      ["ESC 型号", "LAN9252"],
    ] as const).map(([k, v], i) => {
      const ry = 320 + i * 28;
      return <g key={k}>
        <text x="320" y={ry} fontSize="10.5" fill="var(--bc-ink-3)">{k}</text>
        {k === "ESC 型号" ? <g>
          <rect x="412" y={ry - 14} width="96" height="20" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
          <text x="420" y={ry} fontSize="10.5">{v}</text>
          <text x="500" y={ry} textAnchor="end" fontSize="10" fill="var(--bc-ink-3)">▾</text>
        </g> : <text className={k === "类型" ? undefined : "guide-mono"} x="412" y={ry} fontSize="10.5">{v}</text>}
        {i < 4 && <path d={`M320 ${ry + 9}H558`} stroke="var(--bc-line-soft)" />}
      </g>;
    })}
    <text x="320" y="470" fontSize="10.5" fontWeight="600" fill="var(--bc-accent)">展开详情 ⌄</text>

    {/* Bottom-right: EEPROM Diagnostics card */}
    <rect x="584" y="262" width="364" height="220" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
    <text x="600" y="285" fontSize="12.5" fontWeight="600">EEPROM 诊断</text>
    <path d="M584 298H948" stroke="var(--bc-line-soft)" />
    <rect x="686" y="271" width="58" height="19" rx="3" fill="#F0F8F3" stroke="#A8D5BA" />
    <circle cx="696" cy="280.5" r="3.2" fill="var(--bc-ok-led)" />
    <text x="703" y="284.5" fontSize="10.5" fontWeight="600" fill="var(--bc-ok)">已加载</text>
    {[
      ["读取", "已读取", "0x0502 = 0x0081"],
      ["校验", "正确", "CRC 0x9D"],
      ["加载", "已加载", "0x0110 = 0x5A37"],
      ["配置", "一致", "4 项一致"],
    ].map(([name, result, detail], i) => {
      const ry = 321 + i * 27.6;
      return <g key={name}>
        <text x="600" y={ry} fontSize="11" fill="var(--bc-ink-3)">{name}</text>
        <circle cx="758" cy={ry - 4} r="3.2" fill="var(--bc-ok-led)" />
        <text x="767" y={ry} fontSize="11">{result}</text>
        <text className={i === 3 ? undefined : "guide-mono"} x="834" y={ry} fontSize="10" fill="var(--bc-ink-3)">{detail}</text>
        {i < 3 && <path d={`M600 ${ry + 9.5}H932`} stroke="var(--bc-line-soft)" />}
      </g>;
    })}
    <text x="600" y="469" fontSize="11" fontWeight="600" fill="var(--bc-accent)">展开详情</text>
  </g>;
}

function FileDropScene({ step }: { step: number }) {
  const quickFlash = step >= 4;
  const loaded = step === 3 || step === 6;
  const dragging = step === 1 || step === 2 || step === 5;
  const cursor = cursorPosition("drop", step);
  return <svg className="guide-scene" viewBox="0 0 960 520" preserveAspectRatio="xMidYMin meet" role="img" aria-label={`拖入 XML/BIN：${guides.drop.steps[step][0]}`}>
    <rect width="960" height="520" fill="var(--bc-canvas)" />
    <text x="18" y="27" fontSize="14" fontWeight="600">从资源管理器拖入 BenchCAT</text>

    {/* Left: Windows File Explorer */}
    <rect x="16" y="42" width="220" height="462" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
    <text x="30" y="68" fontSize="13" fontWeight="600">文件资源管理器</text>
    <rect x="28" y="80" width="196" height="26" rx="4" fill="var(--bc-well)" stroke="var(--bc-line)" />
    <text x="38" y="97" fontSize="10.5" fill="var(--bc-ink-3)">此电脑 › EtherCAT › ESI</text>
    <rect x="28" y={quickFlash ? 174 : 128} width="196" height="40" rx="4" fill="var(--bc-accent-soft)" stroke="var(--bc-accent)" />
    <path d="M40 138H52L58 144V158H40ZM40 184H52L58 190V204H40Z" fill="var(--bc-surface)" stroke="var(--bc-accent)" />
    <text x="68" y="152" fontSize="12" fontWeight="600">Device.xml</text>
    <text x="68" y="198" fontSize="12" fontWeight="600">Device-backup.bin</text>
    <text x="30" y="486" fontSize="11" fill="var(--bc-ink-3)">XML / BIN 文件</text>

    {/* Right: Quick Flash modal (steps 4-6) or BenchCAT EEPROM page (steps 0-3) */}
    {quickFlash ? <QuickFlashModal x={248} y={42} width={696} height={462} mode={loaded ? "bin" : "empty"} dragOver={step === 5} highlightFlash={step === 6} /> : <WorkbenchShell x={248} y={42} width={696} height={462} compact activeNav="eeprom" pageTitle="EEPROM" showStateTag>
      {/* Current device card */}
      <rect x="470" y="126" width="214" height="222" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <text x="482" y="147" fontSize="11.5" fontWeight="600">当前从站</text>
      <rect x="590" y="134" width="82" height="17" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <circle cx="599" cy="142.5" r="2.6" fill="var(--bc-ok-led)" />
      <text x="606" y="145.5" fontSize="9" fill="var(--bc-ink-2)">EEPROM 已加载</text>
      <path d="M470 158H684" stroke="var(--bc-line-soft)" />
      {([
        ["从站", "从站 1 · 示例从站"],
        ["类型", "SSC_Device"],
        ["Vendor ID", "0x00000009"],
        ["Product Code", "0x26483052"],
        ["声明容量", "2048 B"],
      ] as const).map(([k, v], i) => {
        const ry = 177 + i * 20;
        return <g key={k}>
          <text x="482" y={ry} fontSize="9.5" fill="var(--bc-ink-3)">{k}</text>
          <text className={i === 0 ? undefined : "guide-mono"} x="556" y={ry} fontSize="9.5">{v}</text>
          {i < 4 && <path d={`M482 ${ry + 8}H672`} stroke="var(--bc-line-soft)" />}
        </g>;
      })}
      <rect x="471" y="268" width="212" height="79" rx="5" fill="var(--bc-well)" />
      <path d="M470 268H684" stroke="var(--bc-line-soft)" />
      <text x="482" y="286" fontSize="9.5" fill="var(--bc-ink-3)">ConfigData · 前 14 B</text>
      <text className="guide-mono" x="482" y="304" fontSize="9.5">80 0E 00 CC 88 13 F0 00 00 00</text>
      <text className="guide-mono" x="482" y="318" fontSize="9.5">00 00 00 00</text>
      <text x="482" y="334" fontSize="9" fill="var(--bc-ink-3)">PDI 0x80 · SPI-LAN9252 Compat</text>

      {/* Target write card */}
      <rect x="694" y="126" width="240" height="222" rx="6" fill={step === 2 ? "var(--bc-accent-soft)" : "var(--bc-surface)"} stroke={step >= 2 ? "var(--bc-accent)" : "var(--bc-line)"} />
      <text x="706" y="147" fontSize="11.5" fontWeight="600">待烧录目标</text>
      <rect x="850" y="132" width="76" height="20" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <text x="888" y="146" textAnchor="middle" fontSize="9">XML/BIN 列表 ▾</text>
      <path d="M694 158H934" stroke="var(--bc-line-soft)" />

      {step === 2 && <rect x="700" y="164" width="228" height="144" rx="5" fill="none" stroke="var(--bc-accent)" strokeWidth="1.8" strokeDasharray="6 5" />}
      {loaded ? <g className="guide-appear">
        <text x="706" y="177" fontSize="9.5" fill="var(--bc-ink-3)">文件</text>
        <text x="778" y="177" fontSize="9.5" fontWeight="600">Device.xml</text>
        <path d="M909 171H914L916 173H923V180H909Z" fill="none" stroke="var(--bc-ink-3)" strokeLinejoin="round" />
        <text x="706" y="197" fontSize="9.5" fill="var(--bc-ink-3)">设备型号</text>
        <rect x="778" y="184" width="146" height="18" rx="3" fill="var(--bc-surface)" stroke="var(--bc-accent)" strokeWidth="1.5" />
        <EsiBadge x={784} y={186} />
        <text x="805" y="197" fontSize="9.5" fontWeight="600">示例设备</text>
        <text x="918" y="197" textAnchor="end" fontSize="9.5" fill="var(--bc-ink-3)">▾</text>
        <path d="M706 182H922M706 205H922M706 225H922M706 245H922M694 268H934" stroke="var(--bc-line-soft)" />
        {[
          ["Vendor ID", "0x00000009"],
          ["Product Code", "0x26483052"],
          ["目标镜像长度", "2048 B"],
        ].map(([label, value], i) => <g key={label}>
          <text x="706" y={217 + i * 20} fontSize="9.5" fill="var(--bc-ink-3)">{label}</text>
          <text className="guide-mono" x="778" y={217 + i * 20} fontSize="9.5">{value}</text>
        </g>)}
        <rect x="695" y="269" width="238" height="45" fill="var(--bc-well)" />
        <text x="706" y="286" fontSize="9" fill="var(--bc-ink-3)">ConfigData · 10 B</text>
        <text className="guide-mono" x="706" y="304" fontSize="9.5">80 0E 00 CC 88 13 F0 00 00 00</text>
        <text x="922" y="304" textAnchor="end" fontSize="9" fill="var(--bc-ink-2)">编辑</text>
      </g> : <g>
        {step === 2 ? <text x="814" y="226" textAnchor="middle" fontSize="11.5" fontWeight="600" fill="var(--bc-accent)">松开以加载 XML/BIN</text> : <>
          <rect x="758" y="206" width="112" height="24" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
          <text x="814" y="222" textAnchor="middle" fontSize="9.5" fontWeight="600">选择 XML/BIN</text>
          <text x="814" y="248" textAnchor="middle" fontSize="9.5" fill="var(--bc-ink-3)">选择或拖入 XML/BIN 文件</text>
        </>}
      </g>}

      {/* Target write card bottom bar: ESC reset switch + Flash EEPROM button */}
      <path d="M694 314H934" stroke="var(--bc-line-soft)" />
      <rect x="706" y="325" width="22" height="12" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <circle cx="712" cy="331" r="3.8" fill="var(--bc-ink-3)" />
      <text x="734" y="335" fontSize="9.5">写入后复位 ESC</text>
      <rect x="844" y="320" width="80" height="22" rx="4" fill={loaded ? "var(--bc-accent)" : "var(--bc-line)"} />
      <text x="884" y="334" textAnchor="middle" fontSize="9.5" fontWeight="600" fill={loaded ? "var(--bc-surface)" : "var(--bc-ink-3)"}>烧录 EEPROM</text>

      {/* Bottom Hex Data card */}
      <rect x="470" y="356" width="464" height="116" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <text x="482" y="377" fontSize="11.5" fontWeight="600">HEX 数据</text>
      <rect x="536" y="363" width="92" height="20" rx="4" fill="var(--bc-well)" stroke="var(--bc-line)" />
      <rect x="538" y="365" width="44" height="16" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <text x="560" y="376" textAnchor="middle" fontSize="8.5" fontWeight="600">从站读取</text>
      <text x="605" y="376" textAnchor="middle" fontSize="8.5" fill="var(--bc-ink-3)">目标镜像</text>
      <text x="690" y="377" fontSize="9" fill="var(--bc-ink-3)">读取范围</text>
      <rect x="730" y="363" width="74" height="20" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <text x="767" y="376" textAnchor="middle" fontSize="8.5">声明容量 ▾</text>
      <text className="guide-mono" x="812" y="376" fontSize="8.5">2048 B</text>
      <rect x="848" y="363" width="34" height="20" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <text x="865" y="376" textAnchor="middle" fontSize="8.5">读取</text>
      <rect x="886" y="363" width="40" height="20" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <text x="906" y="376" textAnchor="middle" fontSize="8.5">导出 BIN</text>
      <path d="M470 389H934" stroke="var(--bc-line-soft)" />
      <text x="702" y="424" textAnchor="middle" fontSize="10.5" fontWeight="600">尚未读取 EEPROM 数据</text>
      <text x="702" y="444" textAnchor="middle" fontSize="9.5" fill="var(--bc-ink-3)">选择上方读取范围，点“读取”查看数据</text>
    </WorkbenchShell>}

    {/* Keep the preview mounted so it follows the cursor; reveal it after the XML pickup movement. */}
    <g className="guide-drag-file" style={{ transform: `translate(${cursor[0] + 25}px, ${cursor[1] + 20}px)`, opacity: dragging ? 1 : 0, transitionDelay: step === 1 ? "0ms, 550ms" : "0ms" }}>
      <rect width={quickFlash ? 132 : 88} height="32" rx="4" fill="var(--bc-accent-soft)" stroke="var(--bc-accent)" opacity=".96" />
      <text x="10" y="20" fontSize="11.5" fontWeight="600" fill="var(--bc-accent)">{quickFlash ? "Device-backup.bin" : "Device.xml"}</text>
    </g>
  </svg>;
}

function RegisterManualScene({ step }: { step: number }) {
  const details = step >= 1;
  const reader = step >= 3;
  const tableW = details ? 336 : 644;
  const rows: [string, string, string, string, string][] = details ? [
    ["0x0500", "EEPROM 控制权", "0x0000", "RW", "2 B"],
    ["0x0502", "EEPROM 控制 / 状态", "0x0080", "按位", "2 B"],
    ["0x0504", "EEPROM 地址", "0x00000000", "RW", "4 B"],
  ] : [
    ["0x0004", "FMMU 数量", "0x03", "RO", "1 B"],
    ["0x0120", "AL 控制", "0x0001", "RW (条件)", "2 B"],
    ["0x0134", "AL 状态码", "0x0000 无错误", "RO", "2 B"],
    ["0x0140", "PDI 控制", "0x80", "RO", "1 B"],
    ["0x0502", "EEPROM 控制 / 状态", "0x0080", "按位", "2 B"],
    ["0x0805", "SyncManager 0 状态", "0x30", "RO", "1 B"],
    ["0x0981", "SYNC 激活", "0x00", "RW", "1 B"],
  ];

  return <svg className="guide-scene" viewBox="0 0 960 520" preserveAspectRatio="xMidYMin meet" role="img" aria-label={`寄存器参考手册：${guides.manual.steps[step][0]}`}>
    <WorkbenchShell activeNav="registers" pageTitle="寄存器" showStateTag>
      <rect x="782" y="58" width="68" height="26" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <text x="816" y="75" textAnchor="middle" fontSize="11">刷新全部</text>
      <text x="940" y="75" textAnchor="end" fontSize="11">原始地址访问</text>
      {/* Filter and search toolbar */}
      <rect x="304" y="104" width="176" height="26" rx="4" fill="var(--bc-well)" stroke="var(--bc-line)" />
      <rect x="306" y="106" width="42" height="22" rx="3" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      {["常用", "全部", "收藏", "监视"].map((label, i) => <text key={label} x={327 + i * 44} y="121" textAnchor="middle" fontSize="10.5" fontWeight={i === 0 ? 600 : undefined} fill={i === 0 ? undefined : "var(--bc-ink-3)"}>{label}</text>)}

      <rect x="488" y="104" width="204" height="26" rx="4" fill="var(--bc-surface)" stroke={step === 1 ? "var(--bc-accent)" : "var(--bc-line-strong)"} />
      <circle cx="500" cy="116" r="3.8" fill="none" stroke="var(--bc-ink-4)" strokeWidth="1.2" />
      <path d="M503 119L506 122" stroke="var(--bc-ink-4)" strokeWidth="1.2" strokeLinecap="round" />
      <text className={details ? "guide-mono" : undefined} x="513" y="121" fontSize="10.5" fill={details ? "var(--bc-ink)" : "var(--bc-ink-4)"}>{details ? "0x05" : "搜索名称、地址或地址范围"}</text>
      <text x="926" y="121" fontSize="12" fill="var(--bc-ink-2)">⋯</text>

      {/* Register table card */}
      <rect x="304" y="138" width={tableW} height="344" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <rect x="305" y="139" width={tableW - 2} height="28" rx="5" fill="var(--bc-well)" />
      <path d={`M304 167H${304 + tableW}M304 456H${304 + tableW}`} stroke="var(--bc-line-soft)" />
      <text x="318" y="157" fontSize="10.5" fill="var(--bc-ink-3)">地址</text>
      <text x="374" y="157" fontSize="10.5" fill="var(--bc-ink-3)">寄存器</text>
      <text x={details ? 492 : 536} y="157" fontSize="10.5" fill="var(--bc-ink-3)">当前值</text>
      <text x={details ? 592 : 782} y="157" fontSize="10.5" fill="var(--bc-ink-3)">权限</text>
      {!details && <text x="866" y="157" fontSize="10.5" fill="var(--bc-ink-3)">宽度</text>}

      {rows.map(([addr, name, val, perm, width], i) => {
        const ry = 168 + i * 30;
        const selected = details && addr === "0x0502";
        return <g key={addr}>
          {selected && <rect x="305" y={ry} width={tableW - 2} height="30" fill="var(--bc-accent-soft)" />}
          <text className="guide-mono" x="318" y={ry + 19} fontSize="10.5">{addr}</text>
          <text x="374" y={ry + 19} fontSize="10.5">{name}</text>
          <text className="guide-mono" x={details ? 492 : 536} y={ry + 19} fontSize="10.5">{val}</text>
          <text className="guide-mono" x={details ? 592 : 782} y={ry + 19} fontSize="9.5" fill="var(--bc-ink-3)">{perm}</text>
          {!details && <text className="guide-mono" x="866" y={ry + 19} fontSize="10" fill="var(--bc-ink-3)">{width}</text>}
          <path d={`M304 ${ry + 30}H${304 + tableW}`} stroke="var(--bc-line-soft)" />
        </g>;
      })}
      <text x="318" y="473" fontSize="10" fill="var(--bc-ink-3)">{details ? "3 项" : "23 项"}</text>
      <text className="guide-mono" x={304 + tableW - 14} y="473" textAnchor="end" fontSize="10" fill="var(--bc-ink-3)">14:16:31 · 0.4 ms</text>

      {/* Right register detail panel */}
      {details && <g className="guide-appear">
        <rect x="650" y="138" width="298" height="344" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
        <text x="666" y="162" fontSize="13" fontWeight="600">EEPROM 控制 / 状态</text>
        <text x="932" y="162" textAnchor="end" fontSize="13" fill="var(--bc-ink-3)">×</text>
        <text x="666" y="179" fontSize="10.5" fill="var(--bc-ink-3)">EEPROM Control/Status</text>
        <text className="guide-mono" x="666" y="196" fontSize="10.5">0x0502–0x0503</text>
        <text x="757" y="196" fontSize="10.5" fill="var(--bc-ink-3)">· 2 B · 按位</text>

        <rect x="666" y="208" width="266" height="64" rx="4" fill="var(--bc-well)" stroke="var(--bc-line-soft)" />
        <text x="678" y="225" fontSize="10" fill="var(--bc-ink-3)">当前值</text>
        <g fill="none" stroke="var(--bc-ink-2)" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
          <path d="M866 219H873M866 222H873M866 225H870M875 222V228M872 225H878"><title>加入监视</title></path>
          <path d="M897 221A4 4 0 1 0 897 225M897 218V222H893"><title>刷新</title></path>
          <path d="M911 220H909V228H916V226M912 218H919V225H912Z"><title>复制</title></path>
        </g>
        <text className="guide-mono" x="678" y="246" fontSize="14" fontWeight="600">0x0080</text>
        <text className="guide-mono" x="678" y="263" fontSize="9.5" fill="var(--bc-ink-3)">BIN  0000 0000 1000 0000</text>

        <text x="666" y="294" fontSize="11" fontWeight="600">位字段解析</text>
        <text x="932" y="294" textAnchor="end" fontSize="11" fill="var(--bc-ink-3)">⌄</text>
        <path d="M666 304H932M666 334H932" stroke="var(--bc-line-soft)" />
        <text x="666" y="324" fontSize="11" fontWeight="600">完整说明</text>
        <text x="932" y="324" textAnchor="end" fontSize="11" fill="var(--bc-ink-3)">⌄</text>

        <rect x="662" y="346" width="274" height="90" rx="5" fill={step === 2 ? "var(--bc-accent-soft)" : "var(--bc-surface)"} stroke={step === 2 ? "var(--bc-accent)" : "transparent"} />
        <text x="670" y="366" fontSize="11" fontWeight="600">参考手册</text>
        <text x="720" y="366" fontSize="9.5" fill="var(--bc-ink-3)">（点击打开文档）</text>
        <text x="670" y="392" fontSize="9.8" fill="var(--bc-accent)" textDecoration={step === 2 ? "underline" : undefined}>microchip_lan9252_register_zh.pdf · PDF 第 261 页</text>
        <text x="670" y="418" fontSize="9.8" fill="var(--bc-accent)">microchip_lan9252_register_en.pdf · PDF 第 261 页</text>

        <text x="666" y="463" fontSize="9.5" fill="var(--bc-ink-3)">读取时间：14:16:31 · 耗时：0.40 ms · WKC 1</text>
      </g>}
    </WorkbenchShell>

    {/* Built-in PDF manual reader modal */}
    {reader && <g className="guide-appear">
      <rect width="960" height="520" fill="var(--bc-ink)" opacity=".18" />
      <rect x="44" y="32" width="872" height="456" rx="8" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <text x="60" y="56" fontSize="14" fontWeight="600">LAN9252 参考手册</text>
      <text x="60" y="73" fontSize="10.5" fill="var(--bc-ink-3)">EEPROM 控制 / 状态 · 0x0502–0x0503 · 章节 12.14.49</text>
      <text x="896" y="56" textAnchor="end" fontSize="14" fill="var(--bc-ink-3)">×</text>
      <path d="M44 84H916M44 122H916" stroke="var(--bc-line)" />

      <rect x="58" y="90" width="56" height="26" rx="4" fill={step === 4 ? "var(--bc-accent-soft)" : "var(--bc-surface)"} stroke={step === 4 ? "var(--bc-accent)" : "var(--bc-line-strong)"} />
      <text x="86" y="107" textAnchor="middle" fontSize="11" fontWeight="600" fill={step === 4 ? "var(--bc-accent)" : "var(--bc-ink)"}>目录</text>
      <text x="130" y="107" fontSize="12" fill="var(--bc-ink-3)">‹</text>
      <rect x="146" y="90" width="58" height="26" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <text className="guide-mono" x="175" y="107" textAnchor="middle" fontSize="11">261</text>
      <text x="214" y="107" fontSize="11" fill="var(--bc-ink-3)">/ 332　›</text>
      <rect x="284" y="90" width="96" height="26" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      <text x="332" y="107" textAnchor="middle" fontSize="11">适合宽度 ▾</text>

      <rect x="556" y="90" width="204" height="26" rx="4" fill="var(--bc-surface)" stroke={step === 4 ? "var(--bc-accent)" : "var(--bc-line-strong)"} strokeWidth={step === 4 ? 1.8 : 1} />
      <text x="568" y="107" fontSize="11" fill={step === 4 ? "var(--bc-ink)" : "var(--bc-ink-4)"}>{step === 4 ? "EEPROM" : "搜索名称或地址"}</text>
      <text x="778" y="107" fontSize="11" fill={step === 4 ? "var(--bc-ink)" : "var(--bc-ink-4)"}>上一个　下一个</text>

      <rect x="45" y="123" width="870" height="364" fill="#525659" />
      {step === 4 && <g>
        <rect x="45" y="123" width="220" height="364" fill="var(--bc-surface)" />
        <path d="M265 123V487" stroke="var(--bc-line)" />
        <text x="60" y="148" fontSize="12" fontWeight="600">目录</text>
        <text x="60" y="178" fontSize="11" fill="var(--bc-ink-3)">⌄ EtherCAT 寄存器</text>
        <text className="guide-mono" x="76" y="206" fontSize="10" fill="var(--bc-ink-3)">12.14.48  EEPROM Config</text>
        <rect x="54" y="218" width="202" height="44" rx="4" fill="var(--bc-accent-soft)" />
        <text x="66" y="236" fontSize="10.5" fontWeight="600" fill="var(--bc-accent)">12.14.49  EEPROM Control/Status</text>
        <text className="guide-mono" x="66" y="252" fontSize="10" fill="var(--bc-accent)">0x0502–0x0503</text>
      </g>}

      <g transform={`translate(${step === 4 ? 336 : 244}, 140)`}>
        <rect width="472" height="332" fill="var(--bc-surface)" />
        <text x="28" y="34" fontSize="17" fontWeight="600">LAN9252</text>
        <path d="M28 46H444" stroke="var(--bc-line)" />
        {step === 4 && <rect x="90" y="61" width="61" height="18" fill="#FFE9C2" />}
        <text x="28" y="75" fontSize="13" fontWeight="600">12.14.49　EEPROM CONTROL/STATUS</text>
        <text className="guide-mono" x="28" y="97" fontSize="11" fill="var(--bc-ink-3)">Offset: 0502h–0503h · Size: 16 bits</text>
        <rect x="28" y="114" width="416" height="26" fill="var(--bc-well)" stroke="var(--bc-line-soft)" />
        <text x="40" y="131" fontSize="11" fontWeight="600">位字段与寄存器说明</text>
        {[168, 200, 232, 264, 296].map((ry) => <g key={ry}>
          <path d={`M28 ${ry}H444`} stroke="var(--bc-line-soft)" />
          <rect x="40" y={ry - 15} width="68" height="5" rx="2" fill="var(--bc-line)" />
          <rect x="132" y={ry - 15} width="276" height="5" rx="2" fill="var(--bc-line)" />
        </g>)}
      </g>
    </g>}
  </svg>;
}

function DemoScene({ topic, step }: { topic: GuideTopic; step: number }) {
  if (topic === "drop") return <FileDropScene step={step} />;
  if (topic === "manual") return <RegisterManualScene step={step} />;
  const explorer = topic === "xml";
  const flashOpen = step >= (explorer ? 3 : 2);
  const fileLoaded = explorer || step >= 3;
  const menuOpen = explorer ? step === 1 || step === 2 : step === 1;

  return <svg className="guide-scene" viewBox="0 0 960 520" preserveAspectRatio="xMidYMin meet" role="img" aria-label={`${guides[topic].title}：${guides[topic].steps[step][0]}`}>
    {explorer && !flashOpen ? <g>
      <rect width="960" height="520" fill="var(--bc-canvas)" />
      <rect width="960" height="44" fill="var(--bc-surface)" />
      <path d="M0 44H960M0 519.5H960" stroke="var(--bc-line)" />
      <text x="20" y="28" fontSize="14" fontWeight="600">文件资源管理器</text>
      <text x="892" y="27" fontSize="13" fill="var(--bc-ink-3)">−　□　×</text>
      <rect x="16" y="56" width="928" height="34" rx="4" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <text x="32" y="78" fontSize="12" fill="var(--bc-ink-3)">‹　›　↑　　此电脑 › EtherCAT › ESI</text>
      <rect x="16" y="102" width="176" height="402" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      {["主页", "桌面", "下载", "文档", "此电脑"].map((label, i) => <text key={label} x="38" y={136 + i * 38} fontSize="12.5" fill="var(--bc-ink-2)">{label}</text>)}
      <rect x="204" y="102" width="740" height="402" rx="6" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <text x="224" y="129" fontSize="11.5" fill="var(--bc-ink-3)">名称</text>
      <text x="648" y="129" fontSize="11.5" fill="var(--bc-ink-3)">类型</text>
      <path d="M204 140H944" stroke="var(--bc-line-soft)" />
      <rect x="212" y="156" width="724" height="44" rx="4" fill="var(--bc-accent-soft)" stroke="var(--bc-accent)" />
      <path d="M232 166H246L253 173V190H232Z" fill="var(--bc-surface)" stroke="var(--bc-accent)" />
      <text x="268" y="183" fontSize="13" fontWeight="600">Device.xml</text>
      <text x="648" y="183" fontSize="12" fill="var(--bc-ink-3)">XML 文档</text>
      <text x="268" y="232" fontSize="13" fill="var(--bc-ink-2)">Device-backup.bin</text>
      <text x="648" y="232" fontSize="12" fill="var(--bc-ink-3)">BIN 文件</text>
      <text x="224" y="484" fontSize="11.5" fill="var(--bc-ink-3)">2 个项目　·　已选择 1 个项目</text>
    </g> : <WorkbenchShell activeNav="overview" pageTitle="概览" headerAction="刷新状态">
      <OverviewContent />
    </WorkbenchShell>}

    {menuOpen && <g className="guide-appear" key={`${topic}-menu`}>
      <rect x={explorer ? 340 : 116} y={explorer ? 214 : 136} width={explorer ? 220 : 176} height={explorer ? 164 : 44} rx="6" fill="var(--bc-surface)" stroke="var(--bc-line-strong)" />
      {explorer && <>
        <text x="358" y="238" fontSize="12.5" fill="var(--bc-ink-2)">打开</text>
        <path d="M348 250H552M348 304H552" stroke="var(--bc-line-soft)" />
        <text x="358" y="328" fontSize="12.5" fill="var(--bc-ink-2)">复制</text>
        <text x="358" y="358" fontSize="12.5" fill="var(--bc-ink-2)">属性</text>
      </>}
      <rect x={explorer ? 346 : 122} y={explorer ? 260 : 142} width={explorer ? 208 : 164} height="32" rx="4" fill="var(--bc-accent-soft)" />
      <RailGlyph kind="eeprom" x={explorer ? 354 : 130} y={explorer ? 268 : 150} color="var(--bc-accent)" />
      <text x={explorer ? 378 : 154} y={explorer ? 281 : 163} fontSize="12.5" fontWeight="600" fill="var(--bc-accent)">{explorer ? "烧录EEPROM" : "烧录 EEPROM"}</text>
    </g>}

    {flashOpen && <g className="guide-appear" key={`${topic}-flash`}>
      <rect width="960" height="520" fill="var(--bc-ink)" opacity=".18" />
      <QuickFlashModal x={84} y={44} width={792} height={444} mode={fileLoaded ? "xml" : "empty"} highlightSelectFile={!explorer && step === 2} highlightDevice={step === 3} highlightFlash={step === 4} />
    </g>}
  </svg>;
}

export function FeatureGuideDialog({ onClose }: { onClose: () => void }) {
  const [topic, setTopic] = useState<GuideTopic>("slave");
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(true);
  const guide = guides[topic];
  const cursor = cursorPosition(topic, step);

  // The guide owns only presentation state; it never opens the live programming dialog.
  useEffect(() => {
    if (!playing) return;
    const lastStep = step === guide.steps.length - 1;
    // Hold the final step for its normal duration plus a four-second replay pause.
    const timer = window.setTimeout(() => {
      setStep(lastStep ? 0 : step + 1);
    }, 2600 + (lastStep ? 4000 : 0));
    return () => window.clearTimeout(timer);
  }, [playing, step, guide]);

  const selectTopic = (value: GuideTopic) => { setTopic(value); setStep(0); setPlaying(true); };
  const replay = () => { setStep(0); setPlaying(true); };

  return <Dialog open onClose={onClose} fullWidth maxWidth="lg" aria-labelledby="feature-guide-title" PaperProps={{ sx: { width: "calc(100% - 32px)", maxWidth: 1200, height: 940, maxHeight: "calc(100% - 32px)", m: 2, borderRadius: 2 } }}>
    <DialogTitle id="feature-guide-title" sx={{ px: 2.5, py: 1 }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between">
        <Typography component="span" fontSize={15} fontWeight={600}>功能导览</Typography>
        <IconButton aria-label="关闭功能导览" onClick={onClose}><CloseRounded /></IconButton>
      </Stack>
    </DialogTitle>
    <DialogContent sx={{ display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden", gap: 1, px: 2.5, pt: "0 !important", pb: 1 }}>
      <Stack direction="row" useFlexGap flexWrap="wrap" spacing={1} sx={{ flexShrink: 0 }}>
        {(["slave", "xml", "drop", "manual"] as const).map(value => <Button key={value} variant={topic === value ? "contained" : "outlined"} aria-pressed={topic === value} onClick={() => selectTopic(value)} startIcon={value === "slave" ? <DeveloperBoardRounded /> : value === "xml" ? <DescriptionOutlined /> : value === "drop" ? <DriveFolderUploadRounded /> : <MenuBookRounded />}>{guides[value].title}</Button>)}
      </Stack>
      <Typography fontWeight={600} sx={{ flexShrink: 0 }}>{guide.subtitle}</Typography>
      <Box className={`guide-stage${playing ? "" : " guide-paused"}`}>
        <DemoScene topic={topic} step={step} />
        {/* A shared cursor layer preserves movement across all guide topics. */}
        <svg className="guide-scene guide-cursor-layer" viewBox="0 0 960 520" preserveAspectRatio="xMidYMin meet" aria-hidden="true">
          <DemoCursor x={cursor[0]} y={cursor[1]} pulseKey={`${topic}-${step}`} label={topic === "slave" && step === 0 || topic === "xml" && step === 1 ? "右键" : topic === "xml" && step === 0 ? "XML" : undefined} />
        </svg>
      </Box>
      <Box sx={{ flexShrink: 0 }} aria-live={playing ? "off" : "polite"}>
        <Typography fontWeight={600}><Box component="span" sx={{ color: "primary.main", mr: 1 }}>{step + 1} / {guide.steps.length}</Box>{guide.steps[step][0]}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>{guide.steps[step][1]}</Typography>
      </Box>
      <Stack direction="row" alignItems="center" spacing={1} sx={{ flexShrink: 0 }}>
        <Button variant="outlined" startIcon={playing ? <PauseRounded /> : <PlayArrowRounded />} onClick={() => playing ? setPlaying(false) : step === guide.steps.length - 1 ? replay() : setPlaying(true)}>{playing ? "暂停" : step === guide.steps.length - 1 ? "再次播放" : "播放"}</Button>
        <Tooltip title="从头重播"><IconButton aria-label="从头重播" onClick={replay}><ReplayRounded /></IconButton></Tooltip>
        <Box sx={{ display: "flex", flex: 1, gap: 0.75, ml: "12px !important" }}>
          {guide.steps.map(([title], index) => <button key={index} className={`guide-progress${index <= step ? " guide-progress-filled" : ""}`} aria-label={`第 ${index + 1} 步：${title}`} aria-current={index === step ? "step" : undefined} title={title} onClick={() => { setPlaying(false); setStep(index); }} />)}
        </Box>
      </Stack>
    </DialogContent>
  </Dialog>;
}

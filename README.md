<p align="center"><img src="desktop/src/assets/BenchCAT.png" alt="BenchCAT" width="160" height="160"></p>

<h1 align="center">BenchCAT</h1>

<p align="center"><strong>面向 Windows 的 EtherCAT 从站调试与诊断工作台</strong></p>

<p align="center">从总线发现、状态切换，到 ESC 寄存器与 EEPROM，提供安全、可追踪的统一桌面工具。</p>

<p align="center">
  <a href="https://www.microsoft.com/windows/"><img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows"></a>
  <a href="https://www.python.org/"><img alt="Python 3.11+" src="https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white"></a>
  <a href="https://v2.tauri.app/"><img alt="Tauri 2" src="https://img.shields.io/badge/Desktop-Tauri%202-24C8DB?logo=tauri&logoColor=white"></a>
  <a href="LICENSE.md"><img alt="PolyForm Noncommercial" src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-orange"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> ·
  <a href="README.en.md">English</a> ·
  <a href="#功能概览">功能概览</a> ·
  <a href="#使用者指南">使用指南</a> ·
  <a href="#写入安全机制">安全说明</a> ·
  <a href="#参与贡献">参与贡献</a>
</p>

---

> [!IMPORTANT]
> 应用启动会枚举网卡并自动尝试连接、扫描从站。扫描使用 EtherCAT 读帧和必要的 EEPROM 读取控制，并像 TwinCAT 一样给每个从站写入站地址（0x0010，从 0x1001 起）；不请求 PREOP、不映射 PDO，也不会自动进入 OP 或启动周期通信。状态切换、ESC 寄存器和 EEPROM 写入可能影响机械设备或使从站暂时不可用，请只在隔离、安全的测试环境使用。

## 为什么使用 BenchCAT

BenchCAT 是一款基于 **Tauri 2、Rust、React、TypeScript、Material UI 和 Emotion** 的桌面 EtherCAT 从站调试工具，支持从站扫描与状态控制、ESC 寄存器、ESI/SII 和 EEPROM 诊断与维护。EtherCAT 主站通信由 Rust 总线进程 benchcat-bus 完成，Python 通过持久 JSON Bridge 调度它，WebView 不直接访问硬件。

它将常见的从站调试任务集中在一个明确的操作动线中，并把硬件请求隔离到唯一的通信 Worker：

| 关注点 | 实现方式 |
| --- | --- |
| 上手安全 | 启动自动扫描读取总线和 SM 信息，只写入站地址；不会请求 PREOP、映射 PDO、进入 OP 或启动周期通信 |
| GUI 响应 | WebView 不直接访问硬件，硬件工作在 Python Bridge 与 benchcat-bus 中异步执行 |
| 请求一致性 | 同一 Master 的硬件请求由唯一 Worker 串行调度 |
| 写入控制 | 目录寄存器使用两阶段计划与回读，原始地址直接发送字节；EEPROM 使用容量、结构、语义和完整镜像校验 |
| 可追踪性 | 状态、AL 状态、超时、错误和写入审计日志始终可见 |

底层 EtherCAT 主站通信由仓库内的 Rust 总线进程 benchcat-bus（`bus/`）完成。Windows 硬件通信依赖 [Npcap](https://npcap.com/)；本仓库和应用均不包含或再分发 Npcap。

## 功能概览

| 模块 | 已实现能力 |
| --- | --- |
| 总线与状态 | 网卡检测与选择、连接/断开、从站扫描、身份信息、AL 状态、INIT/PREOP/SAFEOP/OP 状态请求、清除错误与重新配置 |
| 总线诊断 | 拓扑图、各端口链路状态与错误计数、主站帧统计、WKC 与周期抖动 |
| 过程数据 | 按变量名显示在线值、修改输出、PDO 分配；切换到 OP 后自动运行周期通信，周期可选 2、4、10、20、50 ms |
| CoE | 对象字典浏览与搜索、SDO 读写、持续监视、与保存的基准比较 |
| 同步方式 | 每个从站可选 SM 同步或 DC 同步（SYNC0） |
| 网卡隔离 | 连接时关闭所选网卡上的 Windows 协议，断开或退出时恢复；首次使用需要管理员授权 |
| ESC 寄存器 | ET1100、LAN9252、LAN9253、TI F28P65 目录，搜索、分类、位域、原始地址、固定监视、变化高亮与复制 |
| 寄存器写入 | 目录写入绑定从站身份、写入前自动重读并语义化回读；原始访问不套用目录权限，默认 1B、长度可修改，统一选择 HEX／DEC，写入后自动读取一次；写入记录为 `AUDIT` |
| ESI / SII | XML 选择、拖放、最近文件、多 Device 选择、SII 生成、Smart View 类别/偏移/长度/内容预览与容量检查 |
| EEPROM | 指定长度读取、BIN 备份、差异 Word 写入、全量回读比较、最多三轮重试与 BIN 恢复 |
| 复位与重发现 | `0x0040` 三帧 ESC ECAT 复位；复位后有界轮询重发现并分别报告重发现与重新加载结果 |
| 状态诊断 | 概览显示从站状态、AL 状态、端口与链路、同步与映射和 EEPROM 诊断；在“设置 → 通用 → 显示”中切换 AL 状态码语言 |
| 消息历史 | 点侧栏底部的“消息历史”在页面下方展开，集中记录写入、警告、错误和恢复，可展开详情 |

## 使用者指南

### 安装与启动

当前发布版本使用 Tauri 2 Windows bundle 流程，仅生成简体中文界面的 NSIS（`.exe`）安装包，不再生成或发布 MSI。安装包内含独立的 Python Bridge、Python 运行时、Rust 总线进程 `benchcat-bus.exe` 和网卡隔离服务 `benchcat-nethelper.exe`，目标电脑无需另装 Python。Npcap 不随安装包捆绑，硬件通信仍要求单独安装 Npcap 并启用 WinPcap API-compatible Mode。

在 PowerShell 中执行：

```powershell
git clone https://github.com/LINLin190/BenchCAT.git
Set-Location "BenchCAT"
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -e ".[dev]"
.\start-desktop.ps1
```

也可以双击 `Start-BenchCAT.cmd`。启动器会优先使用全局 pnpm、本机缓存的 Corepack 版本或 Corepack，并只清理项目所属的旧 Vite 进程。Vite 使用端口 `1420`；若被无关进程占用，启动器会报告冲突而不会终止该进程。

仅预览浏览器界面：

```powershell
Set-Location desktop
pnpm install
pnpm dev
```

### 系统与 Npcap 要求

| 项目 | 要求 |
| --- | --- |
| 操作系统 | Windows 10/11 x64 |
| Node.js | 20 或更新版本，配合 pnpm 或 Corepack |
| Python | 3.11 或更新版本 |
| Rust | MSVC 工具链；打包还需要 32 位目标：`rustup target add i686-pc-windows-msvc` |
| WebView | Windows WebView2 |
| Npcap | 1.88 或更新版本，并启用 **WinPcap API-compatible Mode** |
| 网卡建议 | 使用不承载普通网络业务的独立 EtherCAT 网卡 |

Npcap/wpcap 缺失、权限不足或网卡无法打开时，界面会显示可操作的错误提示。Npcap 免费版由用户从官方网站单独下载和安装。

### 界面与操作动线

默认窗口为 `1400 × 1050`，屏幕较小时自动缩小：

```text
┌──────────────────┬────────────────────────────────────────────────────┐
│ 页面导航         │ 页面名称 · 当前从站                       页面操作 │
│                  ├────────────────────────────────────────────────────┤
│ 全部从站 · 扫描  │                                                    │
│ 切换全部从站状态 │ 当前页面                                           │
│ 从站列表         │                                                    │
│                  │                                                    │
│ 周期通信 · 停止  ├────────────────────────────────────────────────────┤
│ 网卡 · 连接/断开 │ 消息历史（打开时页面自动变短）                     │
│ 设置·导览·消息   │                                                    │
└──────────────────┴────────────────────────────────────────────────────┘
```

| 页面 | 用途 |
| --- | --- |
| 总线 | 拓扑、链路、错误计数和主站统计 |
| 概览 | 身份、状态、端口与链路、同步与映射、EEPROM 诊断和硬件信息 |
| 寄存器 | 标准目录、原始地址、位域、读取/写入与监视列表 |
| EEPROM | 读取、查看、备份、生成、烧录、验证和恢复 |
| 过程数据 | 在线值、输出写入和 PDO 分配 |
| CoE | 对象字典、SDO 读写、监视和基准比较 |
| 设置 → 通用 | 通信周期、网卡隔离、AL 状态码语言、检查更新和自动检查更新 |
| 设置 → 关于 | 软件版本、六个页面的用途、GitHub 项目、问题反馈和许可证 |

#### 推荐流程

1. 启动时会尝试连接并扫描，应用会保留发现从站的连接。
2. 若自动扫描未发现从站，可在网卡下拉框中选择适配器后手动“连接”和“扫描”。扫描不会改变从站状态或映射 PDO，并缓存身份、PDI、SM IN/SM OUT 长度。
3. 先读取概览中的实际状态和 AL 状态。状态按钮可直接请求目标状态，后端会补齐必要的中间状态；从 OP 降级时，该从站会先退出周期通信。
4. 在寄存器页核对从站、目录、地址和目标值；目录写入前自动重读，当前值变化时直接报告写入失败。“原始地址访问”按指定地址和长度直接读取或写入字节。
5. EEPROM 操作前，先把目标从站切换到 SAFEOP 或更低，其他从站可以继续周期通信；选择 XML/Device、查看 Smart View 和目标镜像长度后执行烧录或恢复；无需预先切换 INIT，也不强制备份。容量未知时，可指定长度读取原始 BIN。

从站报错时，先“清除错误”，再请求目标状态；从站掉线或重新上电后，重新扫描。

## AL 状态码

概览从 ESC 标准 AL 状态寄存器 `0x0134` 读取状态码，并显示代码、中文/English 名称、详情和排查建议。在“设置 → 通用 → 显示”中切换“AL 状态码语言”，选择会保存在本地。

| 范围/代码 | 含义 |
| --- | --- |
| `0x0000` | 无错误 |
| `0x0001`-`0x0083`、`0x00F0` | 内置常见目录，覆盖固件/SII、状态切换、Mailbox、SyncManager、PDO、看门狗、同步、DC、电源、温度和应用控制器条件 |
| `0x8000`-`0xFFFF` | 厂商自定义；界面不猜测含义，应查设备手册、ESI 和厂商诊断对象 |
| 其他值 | 未列出、保留或新扩展候选；重新读取 `0x0134` 并查阅设备资料 |

常见排查方向：

| 分组 | 示例代码 | 首要检查 |
| --- | --- | --- |
| 状态/配置 | `0x0011`、`0x0016`、`0x0017`、`0x0021`-`0x0026` | 当前/请求状态、Mailbox、SyncManager、RxPDO/TxPDO、ESI/SII |
| 看门狗/同步 | `0x001A`、`0x001B`、`0x002A`、`0x002C`-`0x0037` | 周期时间、WKC、Sync0/Sync1、DC 和固件任务负载 |
| Mailbox | `0x0041`-`0x0045`、`0x004F` | 协议、Mailbox 大小、对象字典和诊断日志 |
| EEPROM | `0x0050`、`0x0051` | EEPROM 控制/状态/错误寄存器和 SII 镜像 |
| 电源/环境 | `0x0080`-`0x0083` | 供电、散热、环境和外部就绪信号 |

完整双语逐码目录位于 [al_status_codes.json](src/ethercat_debug_tool/protocol/al_status_codes.json)，未知码会保留原始十六进制值。

### `0x0050` EEPROM no access

`0x0050` 表示 EEPROM 无法访问。该代码本身不能证明 PDI 已接管或 EEPROM 被锁定；`0x0500 == 0` 也不是充分证据。应联合读取 `0x0500`、`0x0501`、`0x0502`，检查 ECAT/PDI 所有权、Busy/错误位，并结合固件状态机、日志和抓包定位。`0x0051` 更接近 EEPROM 读写、应答或校验失败。状态切换失败时，后端会将从站名、实际状态和 `0x0134` 码带入错误信息。

## 写入安全机制

### ESC 寄存器

- 目录写入绑定当前连接、完整从站身份和配置地址；不因等待时间要求重复确认，执行前自动重读，目标或当前值变化时直接报告失败。
- 目录写入前重新读取当前值，并显示目标、地址、当前值、目标值、变化掩码和最终字节。
- 目录中的 RW、W1C、W1S、WO、自清零和易变寄存器使用语义化回读。
- “原始地址访问”使用 ESC 字节地址 `0x0000–0xFFFF`，长度可修改为 1–256B，默认 1B。已收录、只读、只写及保留地址均不套用目录权限或固定宽度；顶部 HEX／DEC 切换同时控制读取显示和写入输入。写入值为整个长度对应的无符号整数，按小端字节序发送，高位不足补零，超出范围会被拒绝；例如 2B 的 `0x1234` 或十进制 `4660` 均发送 `34 12`。地址框 Enter 或“读取”按钮触发读取；写入值框 Enter 或“写入”按钮触发写入，随后无论写入 WKC 为何均自动读取同一范围一次，并分别显示写入与读取 WKC。写入和回读在同一个串行任务中执行，不作整值相等判断；所有写入记录为 `AUDIT`。
- 目录写入不会把 LAN9252 兼容族错误计数器 `0x0300` 当作通用 WAC 写入。
- ESC ECAT 复位 `0x0040` 使用独占、明确确认的 `0x52`、`0x45`、`0x53` 三帧序列。

### EEPROM 工作流

> [!WARNING]
> EEPROM 烧录要求目标从站不在周期通信中，但不以进入 INIT 或有效旧 SII 为前提。空白、CRC 错误或容量字段损坏时仍可按目标长度重烧；写完必须完整回读比较，最终不一致即报告烧录失败。

```text
选择 XML / Device -> 生成完整 SII 目标 -> 查看镜像长度和 Smart View
-> 尝试读取当前内容 -> 差异 Word 写入（无法读取时尝试整段写入）
-> 稳定等待 -> 完整回读比较 -> 不一致重写差异，最多三轮
-> 可选 ESC 复位 -> 有界轮询重发现 -> 重新加载校验
```

烧录或恢复期间，其他硬件命令立即返回 `EEPROM_BUSY`；取消在界面显示为中性的“已取消”。技术详情显示 `first_difference` 偏移，备份完成后显示完整保存路径。复位后的重发现与重新加载分别报告，重发现失败不改变已完成的镜像字节校验结果。

SII 声明容量不是物理容量探测；声明不可信时不据此扩大读取范围，原始读取可指定 2–131072 字节的偶数长度。扫描保留 ESC、AL 和实际 SM 信息，将空白、不可读、损坏的 SII 分别报告，身份未知不会冒充有效的零值。多个 XML Device 无法唯一匹配时须明确选择；切换从站或总线会话后旧烧录目标失效。中途写入失败可直接重新烧录，不要求回滚。

#### ESI → SII 转换边界

| 状态 | 元素 |
| --- | --- |
| 已支持 | ConfigData/CRC-8、Identity、标准 Mailbox、Strings、General、FMMU、SyncManager、RxPDO/TxPDO、DC OpMode、标准基础 CoE 类型、BIT1–BIT8 |
| 未声称支持 | 厂商私有 Category、完整自定义 DataTypes 字典、EoE/FoE 专属数据、任意 ESI Schema 全覆盖 |

未支持内容会出现在生成报告和 UI 限制说明中，不会被静默忽略。Smart View 显示类别、类型、偏移、长度和内容预览。

## ESC Profile 与芯片识别

`chip_model` 与 `register_family` 分开保存。包含 E101、E252、E253、ET1100、LAN9252、LAN9253、TI F28P65 和 Generic ESC；国产型号不会显示成原厂芯片。识别优先使用 ESC 类型寄存器 `0x0000`（`0x11` 为 ET1100，`0x91` 为 F28P65）和芯片识别寄存器 `0x0E02`（LAN9252/LAN9253），随后才使用旧识别值与 FMMU、SyncManager、RAM 特征作 LAN9252 回退推断。E101/E252/E253 的厂商寄存器、准确编码、EEPROM 时序和复位兼容性仍需真机资料验证。

## 开发者指南

### 架构

```mermaid
flowchart LR
    UI[React / Material UI] --> T[Tauri 2 / Rust]
    T --> B[持久 JSON Bridge]
    B --> W[EtherCatWorker]
    W --> R[Backend / benchcat-bus]
    W --> S[Register / EEPROM Services]
    S --> P[ESI / SII Parser 与 ESC Profiles]
```

- React 页面负责展示与交互，Tauri Rust 负责桌面生命周期与桥接；
- Python Bridge 是唯一硬件入口，WebView 不直接访问硬件，EtherCAT 帧由 benchcat-bus 收发；
- Worker 是 Backend 的唯一所有者，同一 Master 的请求串行执行；
- EEPROM 独占期间立即拒绝其他硬件请求；处于 OP 的从站不能重新配置或执行 EEPROM 操作，其他从站不受影响；重新扫描要求没有从站处于 OP。

### 构建 Windows 应用

维护者可在 `desktop` 目录分别检查前端和生成自包含的 Python Bridge：

```powershell
Set-Location desktop
pnpm install
pnpm build
pnpm build:bridge
```

确认开发版和冻结 Bridge 均通过验证后，才执行 `pnpm tauri:build` 生成简体中文 NSIS Windows 安装器。Tauri 会把 `desktop/src-tauri/resources/bridge` 中的完整 `onedir` 目录复制到安装资源目录，Release 主程序不会调用系统 Python 或开发机源码路径。

正式打包前仍需在 Windows x64 上验证 WebView2、Python Bridge、benchcat-bus 和 Npcap 的部署边界；Npcap 不会被打入应用包。

### 日志与数据位置

| 内容 | 位置 |
| --- | --- |
| UI 日志与进度 | 应用窗口内 |
| Bridge JSONL 日志 | `%LOCALAPPDATA%\BenchCAT\logs` |
| 写入审计 | 同一日志目录，标记为 `AUDIT` |
| EEPROM BIN 备份 | EEPROM 页面显示完整路径 |
| Bridge 异常退出 | 页面显示 stderr 与 `log_path`，可打开日志位置 |

### 测试与构建检查

```powershell
python -m ruff check src tests
python -m pytest -q
Set-Location desktop
pnpm build
pnpm test
```

## 当前限制与真实硬件验证状态

> [!CAUTION]
> Mock 测试通过不等于真实 EtherCAT 硬件验证通过。

- 已在 3 个 LAN9252 从站的直线拓扑上运行 OP 周期通信和 DC 同步；分支拓扑、不同 ESC 混用和 32 位 DC 还没有真机记录；
- INIT → PREOP 的 `0x0050`/`0x0051` 固件/PDI 路径需设备资料或抓包；
- E101/E252/E253 的厂商位域、私有寄存器和准确芯片编码需数据手册或硬件捕获；
- 厂商私有 SII Category 和任意完整 ESI Schema 转换不在当前支持范围；
- 标准寄存器目录不代表覆盖每个厂商扩展。

首次接触真机建议执行：枚举网卡 → 自动连接与被动扫描（不改变状态、不映射 PDO）→ 读取状态/AL → 读取寄存器 → 读取并离线保存 EEPROM BIN。确认备份可解析且设备处于安全状态后，再在隔离测试从站上验证写入。

## 许可证

BenchCAT 按 [PolyForm Noncommercial License 1.0.0](LICENSE.md) 发布，属于**源代码可用软件**，不属于 OSI 定义的开源软件。个人、教育、研究及其他非商业用途可按许可证使用、修改和分发；商业产品、收费服务、商业内部运营和付费支持需另行书面许可。分发时请保留完整许可证、Required Notice、版权声明、项目链接并说明修改内容。第三方组件遵循各自许可证，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 参与贡献

欢迎通过 [GitHub Issues](https://github.com/LINLin190/BenchCAT/issues) 报告缺陷、提出建议或补充明确标注的真机只读验证结果。请提供复现步骤、期望/实际行为、从站与 ESC 型号、ESI 文件、系统环境和验证方式；不要提交会自动写入真实 EEPROM、PDO 输出或寄存器的测试，也不要公开设备序列号、生产配置或私有 ESI。

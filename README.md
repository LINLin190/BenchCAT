<p align="center"><img src="desktop/src/assets/BenchCAT.png" alt="BenchCAT" width="160" height="160"></p>

<h1 align="center">BenchCAT</h1>

<p align="center"><strong>面向 Windows 的 EtherCAT 从站调试与诊断工作台</strong></p>

<p align="center">扫描从站、切换状态、读写寄存器和 CoE、查看过程数据、烧录 EEPROM，都在一个窗口里完成。</p>

<p align="center">
  <a href="https://github.com/LINLin190/BenchCAT/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/LINLin190/BenchCAT?label=release&color=2EA043"></a>
  <a href="https://www.microsoft.com/windows/"><img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows"></a>
  <a href="https://v2.tauri.app/"><img alt="Tauri 2" src="https://img.shields.io/badge/Desktop-Tauri%202-24C8DB?logo=tauri&logoColor=white"></a>
  <a href="https://www.rust-lang.org/"><img alt="Rust" src="https://img.shields.io/badge/EtherCAT-Rust-B7410E?logo=rust&logoColor=white"></a>
  <a href="LICENSE.md"><img alt="PolyForm Noncommercial" src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-orange"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> ·
  <a href="README.en.md">English</a> ·
  <a href="#功能概览">功能概览</a> ·
  <a href="#下载和安装">下载安装</a> ·
  <a href="#使用指南">使用指南</a> ·
  <a href="#安全说明">安全说明</a> ·
  <a href="#参与贡献">参与贡献</a>
</p>

---

> [!IMPORTANT]
> 打开软件时会自动连接上次用的网卡并扫描从站。扫描会给每个从站写入站地址（`0x0010`，从 `0x1001` 开始，和 TwinCAT 一样），不会切换从站状态，也不会启动周期通信。切换状态、写寄存器、修改输出和烧录 EEPROM 可能让设备动作或无法工作，请在安全的测试环境中使用。

<p align="center"><img src="docs/images/bus.png" alt="总线页面" width="880"></p>

## 功能概览

| 页面 | 能做什么 |
| --- | --- |
| **总线** | 查看拓扑图、每个端口的链路和错误计数、发送和丢帧统计；批量烧录 XML |
| **概览** | 切换从站状态，选择 SM 同步或 DC 同步；查看 AL 状态码、端口与链路、同步与映射、EEPROM 诊断和 ESC 硬件信息 |
| **寄存器** | 查看寄存器的值和每一位的含义，按位修改，收藏常用的并连续读取，直接打开参考手册的对应页；也可以按地址直接读写 |
| **EEPROM** | 读取、导出 BIN、和 XML 对照、修改 ConfigData、烧录 XML 或 BIN |
| **过程数据** | 查看每个变量的在线值，修改输出，画曲线，更换 PDO 分配；直接显示 CiA402 状态字、控制字和运行模式的含义 |
| **CoE** | 搜索和读写对象字典，收藏常看的对象并连续读取 |

- **周期通信**：切换到 OP 后自动运行，周期可选 2、4、10、20、50 ms。
- **快速烧录**：右键从站、在 Windows 里右键 XML 文件，或者把 XML/BIN 拖进窗口，都能直接烧录。
- **网卡隔离**：连接时关闭这张网卡的 IPv4、IPv6 等 Windows 协议，减少干扰，断开后恢复。
- **诊断信息**：在“消息”里导出 ZIP 或复制摘要，反馈问题时附上。
- **没有从站也能用**：寄存器说明和参考手册可以离线查看。

<table>
  <tr>
    <td align="center" valign="top"><b>概览</b><br><img src="docs/images/overview.png" alt="概览" width="430"></td>
    <td align="center" valign="top"><b>寄存器</b><br><img src="docs/images/registers.png" alt="寄存器" width="430"></td>
  </tr>
  <tr>
    <td align="center" valign="top"><b>过程数据</b><br><img src="docs/images/process.png" alt="过程数据" width="430"></td>
    <td align="center" valign="top"><b>批量烧录</b><br><img src="docs/images/batch.png" alt="批量烧录" width="430"></td>
  </tr>
</table>

<sub>截图使用模拟数据</sub>

## 下载和安装

1. 安装 [Npcap](https://npcap.com/) 1.88 或更新版本，安装时勾选 **WinPcap API-compatible Mode**。
2. 到 [Releases](https://github.com/LINLin190/BenchCAT/releases/latest) 下载 `BenchCAT_版本号_x64-setup.exe`，双击安装。

支持 Windows 10 和 11（64 位），不需要另外安装 Python。建议准备一张单独的网卡接 EtherCAT，不要和上网共用。

以后有新版本，可以在“设置 → 通用”里直接更新，设置会保留。

## 使用指南

### 第一次使用

1. **连接**：在左下角选择接从站的网卡，点“连接”。连接后自动扫描，从站会出现在左侧列表里。
2. **隔离网卡**：如果提示 Windows 协议会干扰 EtherCAT，点“自动隔离”。第一次需要管理员授权，隔离期间这张网卡不能上网。
3. **看状态**：在“概览”里看从站状态和 AL 状态码。有错误时先点“清除错误”，再切换状态。
4. **运行**：切换到 OP，周期通信会自动开始，在“过程数据”里查看和修改数据。
5. **烧录**：先把从站切到 SAFEOP 或更低，右键从站选“烧录 XML”，核对 ConfigData 后点“烧录”。其他从站可以继续运行。

### 遇到问题

| 现象 | 可以这样查 |
| --- | --- |
| 找不到网卡 | 检查 Npcap 是否已安装，并且勾选了 WinPcap API-compatible Mode |
| 扫描不到从站 | 检查从站电源、网线和所选的网卡，网线要接从站的 IN 口 |
| 状态切换失败 | 在“概览”看 AL 状态码的说明，再看“同步与映射”里的长度是否一致 |
| AL 状态码 `0x0050` | 从站的应用程序访问不了 EEPROM，先看“EEPROM 诊断”，再查从站固件 |
| 丢帧或 WKC 错误增加 | 在“总线”看哪段线标红，检查那段网线和接口，并打开网卡隔离 |
| 不能选 DC 同步 | 先退到 PREOP；DC 同步的通信周期至少 4 ms，在“设置 → 通用”里修改 |
| 烧录后配置没有变化 | 复位 ESC 或重新上电，新配置才会生效 |

还是解决不了，可以点左下角的“消息”查看详情，或者打开日志文件夹 `%LOCALAPPDATA%\BenchCAT\logs`。

## 支持的芯片

| 芯片 | 支持情况 |
| --- | --- |
| ET1100、LAN9252、LAN9253、TI F28P65 | 内置寄存器说明 |
| E101、E252、E253 | 分别使用 ET1100、LAN9252、LAN9253 的说明，厂商自己的寄存器没有收录 |
| 其他 ESC | 可以在“概览”里手动选一个型号来查看标准寄存器 |

## 安全说明

- **写寄存器**：写入前先重新读取，当前值变了就不写；写入后回读核对。按地址直接读写时不检查权限，请自己确认地址和数值。
- **改过程数据**：输出会立即发给从站，电机等设备可能马上动作。应用新的 PDO 分配时，从站会短暂退出 OP，输出清零。
- **烧录 EEPROM**：整片写入，再完整读回来逐字节比较，不一致就报告失败，可以重新烧录。烧录前建议先在 EEPROM 页导出 BIN 备份。
- **站别名和序列号**：单个烧录会用 XML 里的值覆盖；批量烧录会保留每个从站原来的，原内容校验不对时才用 XML 里的。
- **写入记录**：写寄存器和烧录 EEPROM 都会记到 `%LOCALAPPDATA%\BenchCAT\logs\audit.jsonl`。

## 已知限制

- 已经在 3 个 LAN9252 串联的总线上运行过 OP 和 DC 同步；有分支的拓扑、不同芯片混用和 32 位 DC 还没有在真机上试过。
- 由 XML 生成 EEPROM 内容时，不支持厂商私有的 SII 类别、EoE/FoE 数据和完整的自定义数据类型，遇到时会在软件里列出来。

## 许可证

BenchCAT 按 [PolyForm Noncommercial License 1.0.0](LICENSE.md) 发布，源代码公开，但不是 OSI 定义的开源软件。个人、教育、研究等非商业用途可以免费使用、修改和分发，分发时请保留许可证、Required Notice、版权声明和项目链接，并说明改了什么。用于商业产品、收费服务或公司内部经营，需要另外取得书面许可。第三方组件的许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 参与贡献

遇到问题或有新想法，欢迎到 [GitHub Issues](https://github.com/LINLin190/BenchCAT/issues) 提出来。报告问题时，请写明操作步骤、实际现象、从站和 ESC 型号、软件版本，能附上日志更好。请不要公开设备序列号、生产配置和不能公开的 XML。

从源码运行见 [desktop/README.md](desktop/README.md)。

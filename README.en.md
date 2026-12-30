<p align="center"><img src="desktop/src/assets/BenchCAT.png" alt="BenchCAT" width="160" height="160"></p>

<h1 align="center">BenchCAT</h1>

<p align="center"><strong>An EtherCAT slave debugging and diagnostics workbench for Windows</strong></p>

<p align="center">Scan slaves, switch states, read and write registers and CoE objects, watch process data, and program EEPROMs in one window.</p>

<p align="center">
  <a href="https://github.com/LINLin190/BenchCAT/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/LINLin190/BenchCAT?label=release&color=2EA043"></a>
  <a href="https://www.microsoft.com/windows/"><img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows"></a>
  <a href="https://v2.tauri.app/"><img alt="Tauri 2" src="https://img.shields.io/badge/Desktop-Tauri%202-24C8DB?logo=tauri&logoColor=white"></a>
  <a href="https://www.rust-lang.org/"><img alt="Rust" src="https://img.shields.io/badge/EtherCAT-Rust-B7410E?logo=rust&logoColor=white"></a>
  <a href="LICENSE.md"><img alt="PolyForm Noncommercial" src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-orange"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> ·
  <a href="README.en.md">English</a> ·
  <a href="#features">Features</a> ·
  <a href="#download-and-install">Download</a> ·
  <a href="#user-guide">User guide</a> ·
  <a href="#safety">Safety</a> ·
  <a href="#contributing">Contributing</a>
</p>

---

> [!IMPORTANT]
> On startup BenchCAT connects to the network adapter used last time and scans for slaves. A scan writes a station address to every slave (`0x0010`, from `0x1001`, as TwinCAT does). It does not switch slave states or start cyclic communication. Switching states, writing registers, changing outputs, and programming EEPROMs can move equipment or stop it from working, so use a safe test setup.

<p align="center"><img src="docs/images/bus.png" alt="Bus page" width="880"></p>

The interface is in Chinese. The Chinese labels are given below where you need to find a button or page.

## Features

| Page | What it does |
| --- | --- |
| **Bus** (总线) | Topology, link state and error counters of every port, sent and lost frames; programs XML files into several slaves |
| **Overview** (概览) | Switches slave states and selects SM or DC synchronization; shows the AL status code, ports and links, sync and mapping, EEPROM diagnosis, and ESC hardware information |
| **Registers** (寄存器) | Shows register values and the meaning of each bit, edits single bits, keeps favorites and reads them continuously, and opens the matching page of the reference manual; also reads and writes by address |
| **EEPROM** | Reads, exports to BIN, compares with an XML file, edits ConfigData, and programs XML or BIN files |
| **Process data** (过程数据) | Shows the online value of each variable, plots curves, changes outputs, and changes the PDO assignment; decodes the CiA402 status word, control word, and operation mode |
| **CoE** | Searches, reads, and writes the object dictionary, and reads favorite objects continuously |

- **Cyclic communication** starts when a slave is switched to OP. The cycle can be 2, 4, 10, 20, or 50 ms.
- **Quick programming**: right-click a slave, right-click an XML file in Windows, or drop an XML/BIN file onto the window.
- **Network isolation** turns off Windows protocols such as IPv4 and IPv6 on the adapter while connected, which reduces interference, and restores them on disconnect.
- **Diagnostic information**: export a ZIP or copy a summary from the message panel (消息) and attach it when you report a problem.
- **Works without a slave**: register descriptions and reference manuals can be read offline.

<table>
  <tr>
    <td align="center" valign="top"><b>Overview</b><br><img src="docs/images/overview.png" alt="Overview" width="430"></td>
    <td align="center" valign="top"><b>Registers</b><br><img src="docs/images/registers.png" alt="Registers" width="430"></td>
  </tr>
  <tr>
    <td align="center" valign="top"><b>Process data</b><br><img src="docs/images/process.png" alt="Process data" width="430"></td>
    <td align="center" valign="top"><b>Batch programming</b><br><img src="docs/images/batch.png" alt="Batch programming" width="430"></td>
  </tr>
</table>

<sub>The screenshots use simulated data.</sub>

## Download and install

1. Install [Npcap](https://npcap.com/) 1.88 or newer and select **WinPcap API-compatible Mode** during setup.
2. Download `BenchCAT_<version>_x64-setup.exe` from [Releases](https://github.com/LINLin190/BenchCAT/releases/latest) and run it.

BenchCAT runs on 64-bit Windows 10 and 11 and does not need a separate Python installation. Use a dedicated adapter for EtherCAT rather than the one that carries your normal network traffic.

Later versions can be installed from **设置 → 通用** (Settings → General). Your settings are kept.

## User guide

### First use

1. **Connect**: choose the adapter at the bottom left and click **连接** (Connect). BenchCAT then scans, and the slaves appear in the list on the left.
2. **Isolate the adapter**: if a notice says that Windows protocols interfere with EtherCAT, click **自动隔离** (Isolate). The first time needs administrator approval. The adapter has no normal network access while it is isolated.
3. **Check the state**: look at the slave state and the AL status code on the Overview page. If there is an error, click **清除错误** (Clear error) before switching the state.
4. **Run**: switch to OP. Cyclic communication starts by itself, and you can watch and change data on the Process data page.
5. **Program**: switch the slave to SAFEOP or lower, right-click it, choose **烧录 XML** (Program XML), check the ConfigData, and click **烧录** (Program). Other slaves can keep running.

### Troubleshooting

| Problem | What to check |
| --- | --- |
| No adapter is listed | Npcap is installed with WinPcap API-compatible Mode |
| No slave is found | Slave power, the cable, and the selected adapter; the cable must go to the IN port of the slave |
| A state change fails | The AL status code on the Overview page, then the lengths under 同步与映射 (sync and mapping) |
| AL status code `0x0050` | The slave application cannot access the EEPROM; check the EEPROM diagnosis first, then the slave firmware |
| Lost frames or WKC errors increase | The red connection on the Bus page, its cable and connectors; turn on network isolation |
| DC synchronization cannot be selected | Go back to PREOP first; DC needs a cycle of at least 4 ms, set in 设置 → 通用 (Settings → General) |
| The configuration did not change after programming | Reset the ESC or power-cycle the slave to load it |

If this does not help, open **消息** (Messages) at the bottom left for details, or look in the log folder `%LOCALAPPDATA%\BenchCAT\logs`.

## Supported chips

| Chip | Support |
| --- | --- |
| ET1100, LAN9252, LAN9253, TI F28P65 | Built-in register descriptions |
| E101, E252, E253 | Use the descriptions of ET1100, LAN9252, and LAN9253; vendor-specific registers are not included |
| Other ESCs | Choose a model on the Overview page to see the standard registers |

## Safety

- **Register writes**: BenchCAT reads the register again before writing and does not write if the value has changed, then reads it back. Access by address does not check permissions, so check the address and value yourself.
- **Process data**: outputs are sent to the slave at once, and motors or other equipment may move. Applying a new PDO assignment takes the slave out of OP for a moment and sets its outputs to zero.
- **EEPROM programming**: the whole image is written, read back, and compared byte by byte. A difference is reported as a failure, and you can program again. Export a BIN backup on the EEPROM page first.
- **Station alias and serial number**: programming one slave overwrites them with the values from the XML file. Batch programming keeps the values of each slave and uses the XML values only if the checksum of the old contents is wrong.
- **Write log**: register writes and EEPROM programming are recorded in `%LOCALAPPDATA%\BenchCAT\logs\audit.jsonl`.

## Known limitations

- OP and DC synchronization have run on a line of three LAN9252 slaves. Branched topologies, mixed chips, and 32-bit DC have not been tried on real hardware.
- When an EEPROM image is built from XML, vendor-specific SII categories, EoE/FoE data, and complete custom data types are not supported. BenchCAT lists them when it finds them.

## License

BenchCAT is released under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). The source code is public, but this is not open-source software as defined by the OSI. You may use, change, and distribute it free of charge for personal, educational, research, and other noncommercial purposes; keep the license, the Required Notice, the copyright notice, and the project link, and describe your changes. Commercial products, paid services, and internal business use need separate written permission. For third-party components, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Contributing

Please report problems and ideas in [GitHub Issues](https://github.com/LINLin190/BenchCAT/issues). Include the steps, what happened, the slave and ESC model, and the BenchCAT version, and attach the log if you can. Do not publish serial numbers, production configurations, or confidential XML files.

To run from source, see [desktop/README.md](desktop/README.md).

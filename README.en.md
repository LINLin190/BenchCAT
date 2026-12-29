<p align="center"><img src="desktop/src/assets/BenchCAT.png" alt="BenchCAT" width="160" height="160"></p>

# BenchCAT

[简体中文](README.md) | [English](README.en.md)

An EtherCAT slave debugging and diagnostics workbench for Windows. The desktop application uses **Tauri 2, Rust, React, TypeScript, Material UI, and Emotion**. EtherCAT master communication runs in the Rust bus process benchcat-bus, scheduled by Python behind a persistent local JSON bridge; the WebView never accesses hardware directly.

EtherCAT master communication is implemented by the in-repository Rust bus process benchcat-bus (`bus/`). Hardware communication on Windows depends on the official [Npcap](https://npcap.com/) driver; Npcap is not included in this repository or application.

> [!WARNING]
> Startup enumerates adapters and attempts connection and bus scanning. Discovery uses EtherCAT read frames and the EEPROM controller writes required for an EEPROM read, and assigns each slave a station address (0x0010, from 0x1001) as TwinCAT does; it does not request PREOP, map PDOs, enter OP, or start cyclic communication. State transitions, register writes, and EEPROM operations can affect machinery or make a slave temporarily unavailable. Use an isolated, recoverable test setup.

## Why BenchCAT

BenchCAT brings bus discovery, state diagnostics, ESC register inspection, and EEPROM maintenance into one desktop workflow while isolating hardware requests in one communication Worker. Its six pages are Bus, Overview, Registers, EEPROM, Process data, and CoE.

Open **Settings → General** to configure communication and display preferences or check for updates. **Settings → About** shows the version, page descriptions, GitHub project and feedback links, and license information.

| Concern | Implementation |
| --- | --- |
| Safe first contact | Startup performs passive register/SM discovery; it does not request PREOP, map PDOs, enter OP, or start cyclic communication |
| Responsive UI | The WebView never accesses hardware; hardware work runs asynchronously in the Python bridge and benchcat-bus |
| Request consistency | One Worker serializes requests for one Master |
| Write control | Registers use two-stage plans and readback; EEPROM uses capacity, structure, semantic, and full-image verification |
| Traceability | UI progress, JSONL logs, and `AUDIT` write records retain diagnostic context |

## User guide

### Windows and Npcap requirements

Hardware communication requires:

- Windows 10/11 x64;
- Node.js 22.13 or newer, pnpm/Corepack, Rust MSVC (packaging also needs `rustup target add i686-pc-windows-msvc`), and WebView2 for source builds;
- Python 3.11 or newer;
- Npcap 1.88 or newer with **WinPcap API-compatible Mode** enabled;
- administrator/raw-packet access to the selected adapter;
- preferably, a dedicated EtherCAT adapter that carries no ordinary network traffic.

The application reports actionable errors when Npcap/wpcap is missing, permissions are insufficient, or an adapter cannot be opened.

### Install and run

Release builds use the Tauri 2 Windows bundle flow and produce only an NSIS (`.exe`) installer with a Simplified Chinese installer and uninstaller UI; MSI packages are no longer built or published. The installer includes a standalone Python bridge, the Python runtime, the Rust bus process `benchcat-bus.exe`, and the network isolation service `benchcat-nethelper.exe`, so target computers do not need a separate Python installation. Npcap is not bundled; hardware communication still requires a separate Npcap installation with WinPcap API-compatible Mode enabled. Run in PowerShell:

```powershell
git clone https://github.com/LINLin190/BenchCAT.git
Set-Location "BenchCAT"
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -e ".[dev]"
.\start-desktop.ps1
```

You can also double-click `Start-BenchCAT.cmd`. The launcher prefers global pnpm, a locally cached Corepack version, or Corepack, and removes only project-owned stale Vite processes before startup. Vite uses port `1420`; an unrelated process holding it is reported and left untouched.

Browser-only layout preview:

```powershell
Set-Location desktop
pnpm install
pnpm dev
```

### Recommended workflow

The public workflow is `1. Automatic or manual scan -> 2. Select slave -> 3. Read state and AL -> 4. Register, process data, CoE, or EEPROM diagnostics`.

1. Startup attempts connection and scanning; use the scan button in the slave list to run it again.
2. If automatic scanning finds no slave, select an adapter, click **Connect**, then **Scan**, and select the target in the slave tree. Discovery does not change state or map PDOs; it caches identity, PDI, and SM IN/SM OUT widths.
3. Read actual state and AL status first. State buttons may request a target directly; the backend performs required intermediate transitions and takes the slave out of cyclic communication before downgrading it. PDO mapping is an explicit operational action; passive discovery only reports SM IN/SM OUT widths.
4. In Registers, confirm the slave, catalog, address, and target value. Catalog writes reread first; a changed current value fails the operation without performing the write. Waiting alone does not require another confirmation. Raw address access reads or writes bytes directly at the specified ESC address and length.
5. For EEPROM, switch the target slave to SAFEOP or lower first; other slaves can stay in cyclic communication. Select XML/Device, inspect Smart View and target image length, then program or restore. INIT and backups are not prerequisites. Use an explicit raw-read length when capacity is unknown.

### Implemented functionality

- adapter detection and selection, manual connect/disconnect, scan, identities, AL status, direct state requests, error acknowledgement, and reconfigure;
- bus page with topology, per-port link state and error counters, master frame statistics, WKC, and cycle jitter;
- process data by variable name, output writes, and PDO assignment; cyclic communication starts after switching to OP, with a 2, 4, 10, 20, or 50 ms cycle;
- CoE object dictionary browsing and search, SDO read/write, and continuous monitoring;
- SM or DC (SYNC0) synchronization for each slave;
- network isolation that disables the Windows protocols on the selected adapter while connected and restores them on disconnect or exit; the first use requires administrator authorization;
- ESC register catalogs for ET1100, LAN9252, LAN9253, and TI F28P65 with search, categories, bit fields, raw access, monitoring, change highlighting, and copy;
- two-stage catalog register writes bound to slave identity, with semantic readback and `AUDIT` logging;
- raw address access with editable 1–256B length (default 1B) across ESC addresses `0x0000–0xFFFF`; catalog permissions and widths do not restrict raw access. One HEX/DEC selector controls read display and write input. Unsigned values are sent little-endian with zero padding and overflow rejection: 2B HEX `0x1234` and DEC `4660` both send `34 12`. Enter in the write field or the Write button sends one write followed by one read of the same range regardless of write WKC, inside one serial worker task. Both counters are displayed without requiring readback equality; raw writes are logged as `AUDIT`;
- ESI XML selection, drag and drop, five recent files, multiple Device entries, SII generation, Smart View, and capacity checks;
- explicit-length EEPROM reads, BIN backups, full-target writes followed by a full-image comparison, BIN restore, and programming XML files into several slaves one after another while each keeps its station alias and serial number;
- exclusive three-frame ESC ECAT reset using `0x0040 <- 0x52/0x45/0x53`, bounded rediscovery polling, and separate rediscovery/reload results;
- persistent JSONL logs under `%LOCALAPPDATA%\BenchCAT\logs`; every write operation is recorded as `AUDIT`.

## AL status codes

Overview reads the AL status code from ESC register `0x0134` and shows the code, name, and description. Under **Settings → General → Display**, use **AL status language** to switch between Chinese and English. BenchCAT saves your choice locally.

| Range/code | Meaning |
| --- | --- |
| `0x0000` | No error |
| `0x0001`-`0x0083`, `0x00F0` | Built-in common catalog covering firmware/SII, state transitions, mailbox, SyncManager, PDO, watchdog, synchronization, DC, power, temperature, and application-controller conditions |
| `0x8000`-`0xFFFF` | Vendor-specific; the UI does not guess its meaning. Consult the device manual, ESI, and vendor diagnostic objects |
| Other values | Unlisted, reserved, or newer extension candidates; reread `0x0134` and consult device documentation |

`0x0050` means **EEPROM no access**. This code alone does not prove PDI ownership or an EEPROM lock, and `0x0500 == 0` is not positive proof. Read `0x0500`, `0x0501`, and `0x0502` together and correlate ownership, Busy/error bits, firmware state, logs, and captures. `0x0051` is more consistent with an EEPROM read/write, acknowledgement, or verification failure. State-transition errors include the slave name, actual state, and AL code.

## EEPROM safety rules

EEPROM programming requires the target slave to be out of cyclic communication, but not INIT or a valid existing SII. Blank contents, bad CRCs, and corrupt size declarations can be repaired using the target image length. Backups are optional. The selected XML/Device fully defines the target image; XML text is never written directly, and old Serial Number, Station Alias, or private data is not silently merged.

Programming writes the whole target once, then reads the full image back and compares it. A mismatch or unreadable result is reported as programming failure and is not rewritten automatically. A partial write may be followed by reprogramming, without rollback. Reset/reload outcomes are reported separately from the completed image comparison. During programming or restore, other hardware commands immediately return `EEPROM_BUSY`.

The SII size declaration is not a physical-capacity measurement. When it is untrustworthy, raw reads accept an explicit even length of 2–131072 bytes. Discovery retains ESC, AL, and live SM information even with blank, unreadable, or corrupt SII; unknown identity fields are not displayed as valid zeros. Ambiguous multi-Device XML requires an explicit selection, and old programming targets expire when the selected slave or bus session changes.

`image_success` is true only when complete readback is byte-for-byte identical to the target, both SHA-256 values match, SII structure is valid, and XML semantic validation passes. Reset rediscovery and reload failures are reported separately and do not alter completed image verification.

### ESI-to-SII conversion boundary

Supported: ConfigData/CRC-8, Identity, standard Mailbox, Strings, General, FMMU, SyncManager, RxPDO/TxPDO, DC OpMode, standard primitive CoE types, and BIT1-BIT8. Vendor-private Categories, a complete custom DataTypes dictionary, EoE/FoE-specific data, and arbitrary complete ESI Schema coverage are not claimed; omissions are reported rather than silently ignored. Smart View shows category, type, offset, length, and content preview.

## ESC profiles and identification

`chip_model` and `register_family` are stored separately. Profiles include E101, E252, E253, ET1100, LAN9252, LAN9253, TI F28P65, and Generic ESC; domestic models are not displayed as original vendor chips. Identification first uses ESC type register `0x0000` (`0x11` for ET1100, `0x91` for F28P65) and chip identification register `0x0E02` (LAN9252/LAN9253), then uses legacy identifiers and FMMU, SyncManager, and RAM traits only as a LAN9252 fallback. Vendor-specific registers, exact encodings, EEPROM timing, and reset compatibility for E101/E252/E253 remain unverified on physical hardware.

## Developer guide

### Architecture principles

- React pages handle presentation and interaction; Tauri Rust handles desktop lifecycle and bridging.
- The Python bridge is the only hardware entry point; the WebView never accesses hardware directly, and benchcat-bus sends and receives EtherCAT frames.
- EtherCatWorker is the sole Backend owner and serializes hardware requests for one Master.
- EEPROM exclusivity, state checks, confirmations, and verification are enforced in the service/backend layers.

### Build the Windows application

Maintainers can validate the frontend and create the self-contained Python bridge separately from the `desktop` directory:

```powershell
Set-Location desktop
pnpm install
pnpm build
pnpm build:bridge
```

Run `pnpm tauri:build` only after the development application and frozen bridge have been verified. Tauri copies the complete `onedir` output under `desktop/src-tauri/resources/bridge` into the installed resource directory; the Release host does not invoke system Python or a build-machine source path.

Before distributing an application bundle, verify WebView2, the Python bridge, benchcat-bus, and Npcap deployment boundaries on Windows x64. Npcap is never bundled.

### Tests and build checks

Automated tests use Mock backends and versioned ESI/BIN fixtures. A local LYW ESI regression test is skipped when its optional external fixture is absent. They do not open a physical adapter or write real PDO outputs, EEPROM, or registers.

```powershell
python -m ruff check src tests
python -m pytest -q
Set-Location desktop
pnpm build
pnpm test
```

The default window is `1400 x 1050` and shrinks to fit smaller screens.

## Current limitations and physical verification

> [!CAUTION]
> Passing Mock tests does not establish physical EtherCAT hardware verification.

- OP cyclic communication and DC synchronization have run on a line of three LAN9252 slaves; branched topologies, mixed ESC types, and 32-bit DC have no hardware record yet;
- the firmware/PDI paths behind INIT-to-PREOP `0x0050`/`0x0051` require device documentation or captures;
- vendor bit fields, private registers, and exact chip encodings for E101/E252/E253 require datasheets or hardware captures;
- vendor-private SII Categories and arbitrary complete ESI Schema conversion are outside the current support claim;
- the standard register catalog does not claim complete coverage of every vendor extension.

For first physical contact, enumerate adapters, connect and perform passive discovery, read state/AL, read registers, and read and store an EEPROM BIN offline. Confirm that the backup parses and that the equipment is safe before validating writes on an isolated test slave.

## Safety notice

EtherCAT state, register, and EEPROM writes can affect machinery or make a slave temporarily unavailable. Verify the selected slave and address before each write, keep a known-good EEPROM backup, and ensure connected equipment is in a safe state.

## License

BenchCAT is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). It is **source-available software**, not open-source software as defined by the OSI. Personal, educational, research, and other noncommercial use is permitted; commercial products, paid services, commercial internal operations, and paid support require separate written permission. Distributions must retain the complete license, Required Notice, copyright notice, project URL, and a clear description of modifications. Third-party components remain under their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Contributing

[GitHub Issues](https://github.com/LINLin190/BenchCAT/issues) are welcome for bug reports, feature requests, and clearly labeled physical-hardware read-only validation results. Include reproduction steps, expected/actual behavior, the slave and ESC model, ESI file, environment, and verification method. Do not submit tests that automatically write real EEPROM, PDO outputs, or registers, and do not publish serial numbers, production configuration, or private ESI files.

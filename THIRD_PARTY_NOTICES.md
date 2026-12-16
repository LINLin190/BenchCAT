# Third-Party Notices

BenchCAT depends on third-party software whose own licenses continue to apply.

| Component | Project | License |
| --- | --- | --- |
| Tauri 2 | https://tauri.app/ | Apache-2.0 / MIT |
| React | https://react.dev/ | MIT |
| Material UI | https://mui.com/ | MIT |
| Emotion | https://emotion.sh/ | MIT |
| Vite | https://vite.dev/ | MIT |
| pySOEM 1.1.13 | https://github.com/bnjmnp/pysoem | MIT |
| SOEM (compiled into pySOEM) | https://github.com/bnjmnp/SOEM (fork of https://github.com/OpenEtherCATsociety/SOEM) | GPL-2.0 with special linking exception |
| Python | https://www.python.org/ | PSF License |
| PyInstaller bootloader | https://pyinstaller.org/ | GPL-2.0-or-later with bootloader exception |
| serde, serde_core 1.0.230 | https://github.com/serde-rs/serde | MIT OR Apache-2.0 |
| serde_json 1.0.157 | https://github.com/serde-rs/json | MIT OR Apache-2.0 |
| itoa 1.0.19 | https://github.com/dtolnay/itoa | MIT OR Apache-2.0 |
| memchr 2.8.4 | https://github.com/BurntSushi/memchr | Unlicense OR MIT |
| zmij 1.0.23 | https://github.com/dtolnay/zmij | MIT |
| windows-sys 0.59.0 | https://github.com/microsoft/windows-rs | MIT OR Apache-2.0 |
| windows-targets 0.52.6 | https://github.com/microsoft/windows-rs | MIT OR Apache-2.0 |
| windows_x86_64_msvc 0.52.6 | https://github.com/microsoft/windows-rs | MIT OR Apache-2.0 |

The dependency lockfiles are the authoritative component/version inventory for a build. Distribution tooling must collect the corresponding license texts when producing a bundle.

## SOEM

The pySOEM extension module statically includes the SOEM C library. SOEM is licensed under GPL-2.0 with a special exception: linking SOEM with other works does not by itself make those works subject to the GPL, but the SOEM source code must remain available under the GPL. The SOEM source is available from the repositories listed above. The SOEM license also notes that EtherCAT is a registered trademark of Beckhoff Automation GmbH and that creating, using or selling an EtherCAT master requires an EtherCAT Master License from Beckhoff.

## Npcap

Npcap is a separately installed system dependency for EtherCAT hardware communication. It is not included or redistributed by this repository. Users obtain it from https://npcap.com/ and accept its license separately.

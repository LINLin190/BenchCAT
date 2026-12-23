# Third-Party Notices

BenchCAT depends on third-party software whose own licenses continue to apply.

| Component | Project | License |
| --- | --- | --- |
| Tauri 2 | https://tauri.app/ | Apache-2.0 / MIT |
| React | https://react.dev/ | MIT |
| Material UI | https://mui.com/ | MIT |
| Emotion | https://emotion.sh/ | MIT |
| Lucide (icon outlines in `desktop/src/lineIcons.tsx`) | https://lucide.dev/ | ISC and MIT (Feather-derived icons) |
| Vite | https://vite.dev/ | MIT |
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

## Lucide

ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

The following icons used in `desktop/src/lineIcons.tsx` are derived from Feather, as listed in the [Lucide license](https://unpkg.com/lucide-static@1.96.0/LICENSE).

alert-circle, alert-triangle, arrow-up, check, chevron-down, chevron-left, chevron-right, chevron-up, download, external-link, info, more-horizontal, search, trash-2, x

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Npcap

Npcap is a separately installed system dependency for EtherCAT hardware communication. It is not included or redistributed by this repository. Users obtain it from https://npcap.com/ and accept its license separately.

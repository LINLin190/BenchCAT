# Third-Party Notices

BenchCAT depends on third-party software whose own licenses continue to apply.

| Component | Project | License |
| --- | --- | --- |
| Tauri 2 (including wry, tao, muda and the dialog, process and updater plugins) | https://tauri.app/ | Apache-2.0 / MIT |
| React | https://react.dev/ | MIT |
| Material UI | https://mui.com/ | MIT |
| Emotion | https://emotion.sh/ | MIT |
| Lucide (icon outlines in `desktop/src/lineIcons.tsx`) | https://lucide.dev/ | ISC and MIT (Feather-derived icons) |
| PDF.js (`pdfjs-dist`) | https://mozilla.github.io/pdf.js/ | Apache-2.0 |
| Vite | https://vite.dev/ | MIT |
| Python | https://www.python.org/ | PSF License |
| PyInstaller bootloader | https://pyinstaller.org/ | GPL-2.0-or-later with bootloader exception |
| serde, serde_json, itoa | https://github.com/serde-rs, https://github.com/dtolnay/itoa | MIT OR Apache-2.0 |
| memchr | https://github.com/BurntSushi/memchr | Unlicense OR MIT |
| zmij | https://github.com/dtolnay/zmij | MIT |
| windows, windows-sys, windows-targets | https://github.com/microsoft/windows-rs | MIT OR Apache-2.0 |
| reqwest, tokio | https://github.com/seanmonstar/reqwest, https://github.com/tokio-rs/tokio | MIT OR Apache-2.0, MIT |
| rustls, rustls-webpki, ring | https://github.com/rustls, https://github.com/briansmith/ring | Apache-2.0 OR ISC OR MIT, ISC, Apache-2.0 AND ISC |
| minisign-verify, webview2-com, rfd, zip | https://github.com/jedisct1/rust-minisign-verify, https://github.com/wravery/webview2-rs, https://github.com/PolyMeilex/rfd, https://github.com/zip-rs/zip2 | MIT |
| cssparser, selectors, dtoa-short, option-ext | https://github.com/servo, https://github.com/upsuper/dtoa-short, https://github.com/soc/option-ext | MPL-2.0 |
| ICU4X crates | https://github.com/unicode-org/icu4x | Unicode-3.0 |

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

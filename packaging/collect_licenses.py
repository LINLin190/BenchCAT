"""Run with the bridge Python after pnpm build, with the locked crates in Cargo's cache."""

import argparse
import html
import json
import os
import re
import subprocess
import sys
from importlib.metadata import distribution
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "desktop"
groups = {}


def read(path):
    return path.read_text(encoding="utf-8-sig")


def add(component, text, credit=""):
    text = "\n".join(line.rstrip() for line in text.strip().splitlines())
    # Group rewrapped MIT copies, keeping each author's notice with the package.
    header, permission, body = text.partition("Permission is hereby granted, free of charge")
    if permission and all(re.fullmatch(r"(?i)(?:the )?MIT License(?: \(MIT\))?|Copyright .*|", line)
                          for line in header.splitlines()):
        credits = [line for line in header.splitlines() if line.lower().startswith("copyright ")]
        credit = " ".join(filter(None, [credit, *credits]))
        text = "MIT License\n\n" + permission + body
    if text.startswith("Apache License") and text.endswith("limitations under the License."):
        credits = re.findall(r"(?m)^ *(Copyright (?!.*yyyy).+)$", text)
        text = "\n".join(line for line in text.splitlines() if line.strip() not in credits)
        credit = " ".join(filter(None, [credit, *credits]))
    key = " ".join(text.split())
    _, components = groups.setdefault(key, (text, set()))
    components.add(f"{component} — {credit}" if credit else component)


def collect(component, folder):
    spdx = folder / "LICENSE.spdx"
    credit = ""
    if spdx.exists():
        credit = next((line for line in read(spdx).splitlines() if line.startswith("PackageCopyrightText:")), "")
    files = [p for p in sorted(folder.iterdir()) if p.is_file() and p != spdx
             and re.match(r"(?i)^(?:unlicen[cs]e|licen[cs]e|copying|notice)(?:[_.-]|$)", p.name)]
    for path in files:
        add(component, read(path), credit)
    if not files:
        raise ValueError(f"No license found for {component}")


def rust():
    cache = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "registry/src"
    packages = {}
    for project in ("desktop/src-tauri", "bus", "nethelper", "installer-ui"):
        arch = "i686" if project == "installer-ui" else "x86_64"
        tree = subprocess.check_output(
            ["cargo", "tree", "--locked", "--offline", "--target", f"{arch}-pc-windows-msvc",
             "--edges", "normal,no-proc-macro", "--prefix", "none", "--format", "{p}|{l}"],
            cwd=ROOT / project, encoding="utf-8",
        )
        for name, version, license_id in re.findall(r"(?m)^(\S+) v(\S+?)\|(.+)$", tree):
            packages[name, version] = license_id.removesuffix(" (*)")
    registry = next(cache.glob("index.crates.io-*"))
    crates = {(name, version): registry / f"{name}-{version}" for name, version in packages}
    by_name = {name: path for (name, _), path in crates.items()}
    for (name, version), folder in sorted(crates.items()):
        label = f"{name} {version} ({packages[name, version]})"
        if name.startswith("unic-") and not (folder / "LICENSE").exists():
            credit = read(folder / "src/lib.rs").splitlines()[0].removeprefix("// ")
            add(label, read(by_name["tao"] / "LICENSE"), credit)
        elif name == "alloc-stdlib":
            collect(label, by_name["alloc-no-stdlib"])
        elif name in ("webview2-com", "webview2-com-sys"):
            # These crates declare MIT but omit their own license files.
            add(label, read(by_name["serde"] / "LICENSE-MIT"))
        else:
            collect(label, folder)
        if name == "ring":
            collect(label + " / once_cell", folder / "src/polyfill/once_cell")
        if name == "siphasher":
            add(label, read(by_name["serde"] / "LICENSE-APACHE"))
    return crates


def frontend(modules, assets, crates):
    # Source maps distinguish browser code from Node-only and build dependencies.
    lock = read(DESKTOP / "pnpm-lock.yaml")
    folders = {modules / name for name in json.loads(read(DESKTOP / "package.json"))["dependencies"]}
    maps = sorted(assets.glob("*.js.map"))
    if not maps:
        raise ValueError("Build the frontend with source maps first")
    for source_map in maps:
        for source in json.loads(read(source_map))["sources"]:
            match = re.search(r"node_modules/(\.pnpm/[^/]+/node_modules/(?:@[^/]+/)?[^/]+)", source)
            if match:
                folders.add(modules / match[1])
    for folder in sorted(folders):
        package = json.loads(read(folder / "package.json"))
        name, version = package["name"], package["version"]
        if f"{name}@{version}" not in lock:
            raise ValueError(f"{name}@{version} missing from pnpm-lock.yaml")
        label = f"npm {name} {version}"
        if name.startswith("@tauri-apps/plugin-"):
            # The npm archives only carry SPDX metadata. Use the matching Rust package.
            plugin = crates[name.replace("@tauri-apps/", "tauri-"), version]
            collect(label, plugin)
        else:
            collect(label, folder)
        if name == "pdfjs-dist":
            for directory in ("cmaps", "standard_fonts", "wasm", "iccs"):
                for file in sorted((folder / directory).glob("LICENSE*")):
                    add(f"{label} / {directory}/{file.name}", read(file))


def runtime():
    python = Path(sys.base_prefix)
    add(f"CPython {sys.version.split()[0]} (Windows runtime, bzip2, libffi, OpenSSL)", read(python / "LICENSE.txt"))
    docs = read(python / "Doc/html/license.html")
    for section in ("mersenne-twister", "sockets", "siphash24", "strtod-and-dtoa", "expat", "zlib", "libmpdec"):
        block = docs.split(f'<section id="{section}">')[1].split("</section>")[0]
        notice = block.split("<pre>")[1].split("</pre>")[0]
        add(f"CPython / {section}", html.unescape(re.sub("<[^>]*>", "", notice)))
    boot = distribution("pyinstaller")
    license_file = next(f for f in boot.files if f.name == "COPYING.txt")
    add(f"PyInstaller {boot.version} bootloader", read(boot.locate_file(license_file)))
    nsis = Path(os.environ["LOCALAPPDATA"]) / "tauri/NSIS"
    add("NSIS installer and plug-ins", read(nsis / "COPYING"))
    add("NSISdl", read(nsis / "Docs/NSISdl/License.txt"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--modules", type=Path, default=DESKTOP / "node_modules")
    parser.add_argument("--assets", type=Path, default=DESKTOP / "dist/assets")
    args = parser.parse_args()
    frontend(args.modules, args.assets, rust())
    runtime()
    with (ROOT / "THIRD_PARTY_LICENSES.txt").open("w", encoding="utf-8", newline="\r\n") as output:
        print("BenchCAT third-party licenses\nSee also THIRD_PARTY_NOTICES.md for Lucide and Feather.", file=output)
        for text, components in groups.values():
            print("\n" + "=" * 78 + "\n\n" + text + "\n\nApplies to", file=output)
            for component in sorted(components):
                print("  " + component, file=output)

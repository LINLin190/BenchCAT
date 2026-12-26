import definitions from "../../src/ethercat_debug_tool/esc_profiles/data/esc_hardware_fields.json";

export const registerProfiles = ["ET1100", "LAN9252", "LAN9253", "F28P65"];

export const hardwareFamily = (profile: string) => ({ E101: "ET1100", E252: "LAN9252", E253: "LAN9253" }[profile] ?? profile);

export function defaultRegisterProfile(chipModel: string | undefined): string {
  const family = hardwareFamily(chipModel ?? "");
  return registerProfiles.includes(family) ? family : "ET1100";
}

export interface HardwareField {
  location: string;
  name: string;
  value: string;
  meaning: string;
  reserved: boolean;
}

/** ESC information 0x0000–0x0009, read at scan. Sources: Beckhoff Section II §2.1; Microchip DS00001909C §12.14.1–8. */
export function decodeEscInfo(raw: string | null | undefined): HardwareField[] {
  const bytes = raw?.trim().split(/\s+/).map(part => parseInt(part, 16)) ?? [];
  if (bytes.length !== 10 || bytes.some(Number.isNaN)) return [];
  const hex = (value: number, digits = 2) => `0x${value.toString(16).toUpperCase().padStart(digits, "0")}`;
  const [type, revision, , , fmmus, sms, ram, descriptor] = bytes;
  const features = bytes[8] | (bytes[9] << 8);
  const has = (bit: number) => Boolean(features & (1 << bit));
  const ports = ["未实现", "未配置", "EBUS", "MII"].map((name, kind) => {
    const list = [0, 1, 2, 3].filter(port => ((descriptor >> (port * 2)) & 3) === kind);
    return list.length ? `端口 ${list.join(" · ")}：${name}` : "";
  }).filter(Boolean).reverse().join("；");
  const supported = [has(2) ? `${has(3) ? 64 : 32} 位 DC` : "无 DC", has(5) && "EBUS 增强链路检测", has(6) && "MII 增强链路检测",
    has(7) && "FCS 错误单独计数", has(8) && "增强 SYNC 激活", has(9) && "不支持 LRW", has(10) && "不支持 BRW / APRW / FPRW",
    has(11) && "FMMU / SM 固定配置"].filter(Boolean).join(" · ");
  return [
    ["0x0000", "Type", hex(type), ({ 0x11: "ET1100", 0x91: "F28P65 内置 ESC", 0xC0: "Microchip LAN925x" } as Record<number, string>)[type] ?? "ESC 类型"],
    ["0x0001", "Revision", hex(revision), "修订版本"],
    ["0x0002–0x0003", "Build", hex(bytes[2] | (bytes[3] << 8), 4), "构建版本"],
    ["0x0004", "FMMUs supported", `${fmmus}`, "FMMU 数量"],
    ["0x0005", "SyncManagers supported", `${sms}`, "SM 数量"],
    ["0x0006", "RAM Size", `${ram}`, `过程数据 RAM ${ram} KB`],
    ["0x0007", "Port Descriptor", hex(descriptor), ports],
    ["0x0008–0x0009", "ESC Features", hex(features, 4), supported],
  ].map(([location, name, value, meaning]) => ({ location, name, value, meaning, reserved: false }));
}

/** Shared with ProfileRegistry. Sources: Beckhoff Section II §2.50.2;
 * Microchip DS00001909C §7.1/12.14.94, DS00003421B §3.2/11.16.95.
 * CHIPMODE selects ports, not the PDI. Never coerce the whole ID to Number. */
export function decodeEscHardware(profile: string, raw: string) {
  const family = hardwareFamily(profile);
  if (family !== "ET1100" && family !== "LAN9252" && family !== "LAN9253" && family !== "F28P65") return undefined;
  const parts = raw.trim().split(/\s+/);
  const size = 8;
  if (parts.length !== size || parts.some((part) => !/^[\da-f]{2}$/i.test(part))) return undefined;
  const value = `0x${parts.slice(0, family === "ET1100" ? 2 : size).reverse().join("").toUpperCase()}`;
  // Beckhoff Section II §2.16.4.1 defines one 64-bit ID, without revision or strap subfields.
  if (family === "F28P65") {
    const field = definitions.F28P65[0];
    const id = `0x${value.slice(2).replace(/^0+/, "").padStart(4, "0")}`;
    return { family, bytes: parts.map(part => part.toUpperCase()), value: id, mismatch: false,
      fields: [{ location: "0x0E00–0x0E07", name: field.name, value: id, meaning: field.description, reserved: field.reserved }] };
  }
  const bytes = parts.map((part) => parseInt(part, 16));
  const numeric = BigInt(value);
  const hex = (value: number, digits = 4) => `0x${value.toString(16).toUpperCase().padStart(digits, "0")}`;
  const fields: HardwareField[] = definitions[family].map((field) => {
    const [high, low = high] = field.bits.split(":").map(Number);
    const width = high - low + 1;
    const current = Number((numeric >> BigInt(low)) & ((1n << BigInt(width)) - 1n));
    const first = Math.floor(low / 8), last = Math.floor(high / 8);
    const location = first === last
      ? `0x0E0${first}[${width === 1 ? low % 8 : `${high % 8}:${low % 8}`}]`
      : `0x0E0${first}–0x0E0${last}`;
    return { location, name: field.name, reserved: field.reserved,
      value: width > 8 ? hex(current, Math.ceil(width / 4)) : `${current.toString(2).padStart(width, "0")}b`,
      meaning: field.enum_values[current] ?? field.description };
  });
  if (family === "ET1100") {
    const ports = [[0, 1], [0, 1, 2], [0, 1, 3], [0, 1, 2, 3]];
    const mode = bytes[0] & 3;
    for (let bit = 2; bit <= 5; bit++) {
      const port = bit === 4 && mode === 2 ? 3 : bit - 2;
      const active = bit === 5 ? mode === 3 : ports[mode].includes(port);
      const field = fields.find((field) => field.name === `P_CONF[${bit - 2}]`)!;
      field.meaning = active ? `端口 ${port} · ${field.meaning}` : "端口未启用";
    }
  }
  const chip = bytes[2] | (bytes[3] << 8);
  const revision = bytes[0] | (bytes[1] << 8);
  const strap = family === "ET1100" ? bytes[0] : bytes[4] | (bytes[5] << 8);
  return { family, bytes: parts.slice(0, size).map((part) => part.toUpperCase()), fields, value,
    revision: hex(revision), chipId: hex(chip), strap: hex(strap),
    mismatch: profile === family && family !== "ET1100" && chip !== (family === "LAN9252" ? 0x9252 : 0x9253) };
}

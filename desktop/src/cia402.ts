export function isCia402(deviceType?: number | null, entries: readonly { index: number; subindex: number; bit_length: number }[] = []) {
  if (deviceType != null && (deviceType & 0xFFFF) === 402) return true;
  return [0x6040, 0x6041].every(index => entries.some(entry =>
    entry.index === index && entry.subindex === 0 && entry.bit_length === 16));
}

export function cia402Index(index: number, subindex: number, enabled: boolean) {
  return enabled && subindex === 0 && index >= 0x6000 && index <= 0x9FFF
    ? 0x6000 + (index - 0x6000) % 0x800 : undefined;
}

export const cia402Modes = [
  { value: 0, short: "无", name: "无" },
  { value: 1, short: "PP", name: "PP 轮廓位置" },
  { value: 2, short: "VL", name: "VL 速度" },
  { value: 3, short: "PV", name: "PV 轮廓速度" },
  { value: 4, short: "PT", name: "PT 轮廓转矩" },
  { value: 6, short: "HM", name: "HM 回零" },
  { value: 7, short: "IP", name: "IP 插补位置" },
  { value: 8, short: "CSP", name: "CSP 周期同步位置" },
  { value: 9, short: "CSV", name: "CSV 周期同步速度" },
  { value: 10, short: "CST", name: "CST 周期同步转矩" },
];

export function cia402Description(index: number | undefined, raw: bigint) {
  const value = Number(raw);
  if (index === 0x6041) {
    const states: [number, number, string][] = [
      [0x4F, 0x00, "未准备好开启"], [0x4F, 0x40, "开启禁止"],
      [0x6F, 0x21, "准备开启"], [0x6F, 0x23, "已开启"],
      [0x6F, 0x27, "运行使能"], [0x6F, 0x07, "快速停止"],
      [0x4F, 0x0F, "故障响应"], [0x4F, 0x08, "故障"],
    ];
    return states.find(([mask, state]) => (value & mask) === state)?.[2];
  }
  if (index === 0x6040) {
    const commands: [number, number, string][] = [
      [0x80, 0x80, "故障复位"], [0x87, 0x06, "关闭"],
      [0x8F, 0x0F, "使能运行"], [0x8F, 0x07, "开启"],
      [0x82, 0x00, "禁止电压"], [0x86, 0x02, "快速停止"],
    ];
    return commands.find(([mask, command]) => (value & mask) === command)?.[2];
  }
  if (index === 0x6060 || index === 0x6061) {
    return cia402Modes.find(mode => mode.value === value)?.short;
  }
}

export function cia402BitNames(index?: number, mode?: number): string[] | undefined {
  if (index === 0x6040) {
    const names = ["开启", "允许电压", "快速停止（0 有效）", "使能运行",
      "模式相关", "模式相关", "模式相关", "故障复位", "暂停", "模式相关", "保留",
      "厂商定义", "厂商定义", "厂商定义", "厂商定义", "厂商定义"];
    if (mode === 1) names.splice(4, 3, "新设定点", "立即更新", "相对");
    if (mode === 6) names[4] = "开始回零";
    return names;
  }
  if (index === 0x6041) {
    const names = ["准备开启", "已开启", "运行使能", "故障", "电压使能", "快速停止（0 有效）",
      "开启禁止", "警告", "厂商定义", "远程", "目标到达", "内部限位",
      "模式相关", "模式相关", "厂商定义", "厂商定义"];
    if (mode === 1) names.splice(12, 2, "设定点确认", "跟随误差");
    if (mode === 8 || mode === 9) names[12] = "跟随目标值";
    if (mode === 8) names[13] = "跟随误差";
    if (mode === 6) names.splice(12, 2, "回零完成", "回零错误");
    return names;
  }
}

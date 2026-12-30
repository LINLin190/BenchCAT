import type { MessageInput } from "./messageHistory";
import { hex } from "./types";

export interface CoeEmergency { position: number; code: number; register: number; data: number[] }

// CiA 301 table 25, by the high byte of the code.
const classes: Record<number, string> = {
  0x00: "错误复位", 0x10: "一般错误",
  0x20: "电流", 0x21: "输入侧电流", 0x22: "内部电流", 0x23: "输出侧电流",
  0x30: "电压", 0x31: "电源电压", 0x32: "内部电压", 0x33: "输出电压",
  0x40: "温度", 0x41: "环境温度", 0x42: "设备温度",
  0x50: "设备硬件", 0x60: "设备软件", 0x61: "内部软件", 0x62: "用户软件", 0x63: "数据集",
  0x70: "附加模块", 0x80: "监控", 0x81: "通信", 0x82: "协议错误",
  0x90: "外部错误", 0xF0: "附加功能", 0xFF: "厂商自定义",
};

// Error codes of the CiA 402 drive profile, as listed in the Beckhoff SSC.
const drive: Record<number, string> = {
  0x2110: "输入侧短路或接地", 0x2120: "输入侧接地", 0x2121: "L1 相接地", 0x2122: "L2 相接地", 0x2123: "L3 相接地",
  0x2130: "输入侧短路", 0x2131: "L1-L2 相短路", 0x2132: "L2-L3 相短路", 0x2133: "L3-L1 相短路",
  0x2211: "内部电流 1", 0x2212: "内部电流 2", 0x2213: "斜坡过程中过流", 0x2214: "时序过程中过流",
  0x2220: "内部持续过流", 0x2221: "内部持续过流 1", 0x2222: "内部持续过流 2",
  0x2230: "内部短路或接地", 0x2240: "内部接地", 0x2250: "内部短路",
  0x2310: "持续过流", 0x2311: "持续过流 1", 0x2312: "持续过流 2",
  0x2320: "电机侧短路或接地", 0x2330: "电机侧接地", 0x2331: "U 相接地", 0x2332: "V 相接地", 0x2333: "W 相接地",
  0x2340: "电机侧短路", 0x2341: "U-V 相短路", 0x2350: "过载故障（I²t）", 0x2351: "过载警告（I²t）",
  0x3110: "电源过压", 0x3111: "L1 相过压", 0x3112: "L2 相过压", 0x3113: "L3 相过压",
  0x3120: "电源欠压", 0x3121: "L1 相欠压", 0x3122: "L2 相欠压", 0x3123: "L3 相欠压",
  0x3130: "缺相", 0x3131: "L1 缺相", 0x3132: "L2 缺相", 0x3133: "L3 缺相", 0x3134: "相序错误",
  0x3140: "电源频率", 0x3141: "电源频率过高", 0x3142: "电源频率过低",
  0x3210: "直流母线过压", 0x3211: "过压 1", 0x3212: "过压 2", 0x3220: "直流母线欠压", 0x3221: "欠压 1", 0x3222: "欠压 2", 0x3230: "负载错误",
  0x3310: "输出过压", 0x3311: "U 相输出过压", 0x3312: "V 相输出过压", 0x3313: "W 相输出过压",
  0x3320: "电枢回路", 0x3321: "电枢回路断开", 0x3330: "励磁回路", 0x3331: "励磁回路断开",
  0x4110: "环境温度过高", 0x4120: "环境温度过低", 0x4130: "进风温度", 0x4140: "出风温度",
  0x4210: "设备过温", 0x4220: "设备温度过低", 0x4300: "驱动温度", 0x4310: "驱动过温", 0x4320: "驱动温度过低",
  0x4400: "供电部分温度", 0x4410: "供电部分过温", 0x4420: "供电部分温度过低",
  0x5100: "供电错误", 0x5110: "供电电压过低", 0x5111: "±15 V 供电", 0x5112: "+24 V 供电", 0x5113: "+5 V 供电", 0x5120: "中间回路供电",
  0x5210: "测量电路", 0x5220: "计算电路", 0x5300: "操作单元", 0x5400: "功率部分",
  0x5410: "输出级", 0x5420: "斩波器", 0x5430: "输入级", 0x5440: "接触器", 0x5450: "熔断器",
  0x5500: "硬件存储器", 0x5510: "RAM", 0x5520: "ROM / EPROM", 0x5530: "EEPROM",
  0x6010: "软件复位（看门狗）", 0x6310: "参数丢失", 0x6320: "参数错误",
  0x7100: "电源错误", 0x7110: "制动斩波器", 0x7111: "制动斩波器故障", 0x7112: "制动斩波器过流", 0x7113: "制动斩波器保护电路",
  0x7120: "电机错误", 0x7121: "电机堵转", 0x7122: "电机错误或换相异常", 0x7123: "电机倾斜",
  0x7200: "测量电路", 0x7300: "传感器错误", 0x7301: "测速机故障", 0x7302: "测速机极性错误",
  0x7303: "旋转变压器 1 故障", 0x7304: "旋转变压器 2 故障", 0x7305: "增量式传感器 1 故障", 0x7306: "增量式传感器 2 故障", 0x7307: "增量式传感器 3 故障",
  0x7310: "速度错误", 0x7320: "位置错误", 0x7400: "计算电路", 0x7500: "通信错误", 0x7510: "串口 1", 0x7520: "串口 2", 0x7600: "外部数据存储",
  0x8300: "转矩控制", 0x8311: "转矩过大", 0x8312: "启动困难", 0x8313: "静止转矩", 0x8321: "转矩不足", 0x8331: "转矩故障",
  0x8400: "速度控制器", 0x8500: "位置控制器", 0x8600: "定位控制器", 0x8611: "跟随误差", 0x8612: "超出给定限制",
  0x8700: "同步控制器", 0x8800: "卷绕控制器", 0x8900: "过程数据监控",
  0xF001: "减速错误", 0xF002: "次同步运行", 0xF003: "冲程操作",
};

const etherCat: Record<number, string> = { 0xA000: "PREOP → SAFEOP 切换失败", 0xA001: "SAFEOP → OP 切换失败" };

const registerBits = ["一般错误", "电流", "电压", "温度", "通信", "设备行规", "", "厂商自定义"];

function meaning(code: number) {
  if (etherCat[code]) return { text: etherCat[code] };
  if (drive[code]) return { text: drive[code], source: "CiA402" };
  const text = classes[code >> 8];
  return text ? { text, source: "CiA301" } : undefined;
}

export function emergencyHistory({ position, code, register, data }: CoeEmergency): MessageInput {
  const known = meaning(code);
  const reset = code >> 8 === 0;
  const bits = registerBits.filter((name, bit) => name && register & 1 << bit);
  return {
    operation: "紧急报文",
    result: !reset ? "error" : register ? "warning" : "recovered",
    text: `紧急报文 ${hex(code)}${known ? ` · ${known.text}` : ""}`,
    context: `从站 ${position}`,
    reason: `错误寄存器 ${hex(register, 2)}${reset && register ? "，仍有错误" : ""}`,
    details: [
      ...(bits.length ? [`错误寄存器：${bits.join("、")}`] : []),
      `附加数据：${data.map(byte => hex(byte, 2).slice(2)).join(" ")}`,
      ...(known?.source && !reset ? [`错误码的含义来自 ${known.source}`] : []),
      "读写 CoE 或切换状态时才会收到，从站可能更早就发出了",
    ],
    historyOnly: reset,
    // Only an unbroken run of the same report is merged.
    repeatKey: `emergency:${position}`,
  };
}

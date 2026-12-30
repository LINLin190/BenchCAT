import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EscHardwareCard } from "./EscHardwareCard";
import * as disclosure from "./OverviewDisclosure";
import type { SlaveInfo } from "./types";

const slave: SlaveInfo = {
  position: 1, name: "test", identity: { vendor_id: 1, product_code: 2, revision: 3, serial_number: 4 },
  state: 2, al_status: 0, input_size: 0, output_size: 0, chip_model: "LAN9253", register_family: "LAN9253",
  esc_hardware: "02 00 53 92 2D 68 00 00",
};

describe("hardware scan snapshot card", () => {
  // The collapsed card unmounts its details, so render that state explicitly for field assertions.
  function expandDetails() {
    vi.spyOn(disclosure, "useDisclosure").mockReturnValueOnce({ expanded: true, controls: "esc-hardware-details", button: <span /> });
  }

  it("shows F28P65 capabilities without decoding ET1100 pins", () => {
    expandDetails();
    const html = renderToStaticMarkup(<EscHardwareCard slave={{ ...slave, chip_model: "F28P65", esc_info: "91 00 00 00 08 08 10 0F CC 01", esc_hardware: "01 00 00 00 00 00 00 00" }} profile="F28P65" />);
    expect(html).toContain("0x0001");
    expect(html).not.toContain("0x0000000000000001");
    for (const value of ["F28P65 内置 ESC", "过程数据 RAM 16 KB", "端口 0 · 1：MII；端口 2 · 3：未实现", "0x01CC"]) expect(html).toContain(value);
    expect(html).toContain("ESC IP 核产品标识");
    expect(html).toContain("16 位异步 · 64 位");
    expandDetails();
    const unread = renderToStaticMarkup(<EscHardwareCard slave={{ ...slave, chip_model: "F28P65", esc_hardware: "01 00 00 00 00 00 00 00" }} profile="F28P65" />);
    for (const value of ["端口 0 · 1", "MII", "16 位异步 · 64 位", "8 · 8 · 16 KB"]) expect(unread).toContain(value);
    expect(html).not.toMatch(/芯片版本|Strap|EEPROM 容量引脚|Chip ID/);
  });
  it("shows a cached value without refresh controls or a timestamp", () => {
    const html = renderToStaticMarkup(<EscHardwareCard slave={slave} profile="LAN9253" modelControl={<span />} />);
    expect(html).not.toContain("Product ID：");
    expect(html).not.toContain("0x0000682D92530002");
    expect(html).toMatch(/版本.*0x0002/);
    expect(html).not.toContain("0x0E00–0x0E07");
    expect(html).not.toContain("刷新");
    expect(html).not.toContain("最近读取");
    expect(html).not.toContain("非实测");
    expect(html).not.toContain("不作状态判断");
    expect(html).not.toContain("不是 EEPROM Revision");
    expect(html).toContain("展开详情");
    expandDetails();
    const details = renderToStaticMarkup(<EscHardwareCard slave={slave} profile="LAN9253" />);
    expect(details).toContain("地址");
    expect(details).toContain("0x0E00–0x0E07");
    expect(details).toContain("02 00 53 92 2D 68 00 00");
    expect(details).toContain("ChipMode");
    expect(details).toMatch(/Strap.*0x682D/);
  });
  it("uses the requested LAN9252 field names", () => {
    expandDetails();
    const html = renderToStaticMarkup(<EscHardwareCard slave={{ ...slave, esc_hardware: "01 00 52 92 3C 00 00 00" }} profile="LAN9252" />);
    expect(html).toContain("ChipMode");
    expect(html).toContain("EEPROM Size");
    expect(html).toContain("TX_Shift");
    expect(html).toContain("MII_LinkPOL");
  });
  it.each([
    ["LAN9252", "01 00 52 92 3C 00 00 00", "32 Kbit–4 Mbit"],
    ["LAN9252", "01 00 52 92 00 00 00 00", "1 Kbit–16 Kbit"],
    ["LAN9253", "01 00 53 92 08 00 00 00", "32 Kbit–4 Mbit"],
    ["LAN9253", "01 00 53 92 00 00 00 00", "1 Kbit–16 Kbit"],
  ])("shows the scanned %s EEPROM capacity range", (profile, raw, capacity) => {
    expandDetails();
    const html = renderToStaticMarkup(<EscHardwareCard slave={{ ...slave, esc_hardware: raw }} profile={profile} />);
    expect(html).toContain(capacity);
    expect(html).toContain(profile === "LAN9252" ? "0x9252" : "0x9253");
  });

  it("still lists the ESC information when the hardware ID could not be read", () => {
    expandDetails();
    const html = renderToStaticMarkup(<EscHardwareCard slave={{ ...slave, esc_info: "C0 02 00 00 03 04 04 0F CC 01", esc_hardware: null, esc_hardware_error: "timeout" }} profile="LAN9253" />);
    expect(html).toContain("无法读取硬件信息");
    expect(html).toContain("Microchip LAN925x");
    expect(html).toContain("过程数据 RAM 4 KB");
  });
  it("keeps failures and unavailable scan data distinct from zero", () => {
    const html = renderToStaticMarkup(<EscHardwareCard slave={{ ...slave, esc_hardware: null, esc_hardware_error: "timeout" }} profile="LAN9253" />);
    expect(html).toContain("无法读取硬件信息");
    expect(html).not.toContain("timeout");
    expect(html).not.toContain("0x0000000000000000");
    expect(html).not.toContain("Product ID：");
  });
  it("does not invent unscanned ET1100 bytes or fetch after a profile change", () => {
    const et = { ...slave, chip_model: "ET1100", esc_hardware: "4C 24 00 00 00 00 00 00" };
    expandDetails();
    const etHtml = renderToStaticMarkup(<EscHardwareCard slave={et} profile="ET1100" />);
    expect(etHtml).toContain("0x0E00–0x0E07");
    expect(etHtml).toContain("4C 24");
    expect(etHtml).not.toContain("Reserved");
    expect(etHtml).not.toMatch(/版本 <b|Strap/);
    expect(etHtml).not.toContain("EEPROM 容量引脚");
    expect(renderToStaticMarkup(<EscHardwareCard slave={{ ...et, esc_hardware: "4C 24" }} profile="LAN9253" />)).toContain("无硬件信息");
    expect(renderToStaticMarkup(<EscHardwareCard slave={{ ...et, esc_hardware: null }} profile="ET1100" />)).toContain("无硬件信息");
  });
});

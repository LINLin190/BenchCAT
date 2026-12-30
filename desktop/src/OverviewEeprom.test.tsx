import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import * as disclosure from "./OverviewDisclosure";
import { OverviewEeprom } from "./OverviewEeprom";
import type { SlaveInfo } from "./types";

const slave: SlaveInfo = {
  position: 1, name: "test", identity: { vendor_id: 1, product_code: 2, revision: 3, serial_number: 4 },
  state: 2, al_status: 0, input_size: 0, output_size: 0, chip_model: "LAN9252", register_family: "LAN9252",
  eeprom_status: 0x00C0, dl_status: 1, pdi_type: 0x8d, esc_config: 2, pdi_config: 0, sync_latch_config: 0x44,
  eeprom_prefix: "8D 0E 03 44 88 13 00 00 00 00 00 00 00 00 E4 00",
};

describe("overview EEPROM card", () => {
  // The collapsed card unmounts its details, so render that state explicitly for field assertions.
  function expandDetails() {
    vi.spyOn(disclosure, "useDisclosure").mockReturnValueOnce({ expanded: true, controls: "eeprom-details", button: <span /> });
  }

  it("compares the four configuration bytes in the details", () => {
    expandDetails();
    const html = renderToStaticMarkup(<OverviewEeprom slave={slave} profile="LAN9252" />);
    expect(html).toContain("PDI 控制");
    expect(html).toContain("0x0140");
    expect(html).toContain("0x8D");
    expect(html).toContain("HBI Index 16bit");
    expect(html).toContain("PDI 配置");
    expect(html).toContain("0x0150");
    expect(html).toContain("0x03");
  });

  it("names the only difference on the comparison row and lists several by address", () => {
    const row = (changes: Partial<SlaveInfo>) => {
      const html = renderToStaticMarkup(<OverviewEeprom slave={{ ...slave, pdi_type: 5, esc_config: 0x0E, pdi_config: 3, eeprom_prefix: "05 0E 03 44 10 27 00 00 00 00 00 00 00 00 3C 00", ...changes }} profile="ET1100" />);
      return html.slice(html.indexOf("配置对照"));
    };
    expect(row({})).toContain(">一致<");
    expect(row({ esc_config: 0x0C })).toContain("0x0141：EEPROM 0x0E，寄存器 0x0C");
    const several = row({ esc_config: 0x0C, sync_latch_config: 0 });
    expect(several).toContain("0x0141、0x0151");
    expect(several).not.toContain("寄存器 0x0C");
    // Nothing is called equal until every value has been read.
    expect(row({ esc_config: null })).not.toContain("一致");
  });

  it("shows the checks, comparison and byte range together", () => {
    expandDetails();
    const html = renderToStaticMarkup(<OverviewEeprom slave={{ ...slave, sii_status: "header_valid", eeprom_capacity: 2048 }} profile="LAN9252" />);
    for (const value of ["EEPROM 类型", "2 B 地址（32 Kbit–4 Mbit）", "EEPROM 读取", "CRC 校验", "0xE4", "EEPROM 加载", "XML 设备信息", "声明容量 2048 B",
      "寄存器值", "0x0000–0x000F", "0x0141", "0x0151"]) expect(html).toContain(value);
  });

  it("puts a summary in the header only when something is wrong", () => {
    expect(renderToStaticMarkup(<OverviewEeprom slave={slave} profile="LAN9252" />).match(/已加载/g)).toHaveLength(1);
    // A mismatch is on the comparison row already, and there is nothing to press for it.
    expect(renderToStaticMarkup(<OverviewEeprom slave={{ ...slave, sync_latch_config: 0 }} profile="LAN9252" />)).not.toContain("配置不一致");
    expect(renderToStaticMarkup(<OverviewEeprom slave={{ ...slave, sync_latch_config: 0, eeprom_written: true }} profile="LAN9252" />)).toMatch(/待复位.*复位 ESC/);
  });

  it("renders collapsed by default with a single card-level disclosure", () => {
    const html = renderToStaticMarkup(<OverviewEeprom slave={slave} profile="LAN9252" />);
    expect(html).toContain("展开详情");
    expect(html).not.toContain("16-bit 值");
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
  });

  it("keeps failures distinct from a zero prefix", () => {
    expandDetails();
    const html = renderToStaticMarkup(<OverviewEeprom slave={{ ...slave, eeprom_prefix: null, eeprom_prefix_error: "timeout" }} profile="LAN9252" />);
    expect(html).toContain("读取失败");
    expect(html).not.toContain("timeout");
    expect(html.match(/0x8D/g)).toHaveLength(1); // The live register is still available.
    const statusHtml = renderToStaticMarkup(<OverviewEeprom slave={{ ...slave, eeprom_status: null, eeprom_status_error: "busy" }} profile="LAN9252" />);
    expect(statusHtml).toContain("未确认");
    expect(statusHtml).not.toContain("busy");
    expect(statusHtml).not.toContain("0000 0000 1100 0000");
  });

  it("keeps the ESC-specific link ports out of the ET1100 decode", () => {
    const html = renderToStaticMarkup(<OverviewEeprom slave={{ ...slave, register_family: "ET1100", chip_model: "ET1100" }} profile="ET1100" />);
    expect(html).not.toContain("Enhanced Link Port 1");
  });

  it("keeps a readable blank image distinct from a read failure", () => {
    const html = renderToStaticMarkup(<OverviewEeprom slave={{ ...slave, sii_status: "blank", sii_error: "EEPROM 配置区空白", eeprom_prefix: "00 ".repeat(16).trim() }} profile="ET1100" />);
    expect(html).toContain("配置区空白");
    expect(html).not.toContain("role=\"alert\"");
    expect(html).toContain("去烧录");
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { normalizeConfigData } from "./eepromConfig";
import { ConfigDataComparison, EepromProgress, writtenConfigData } from "./QuickEepromFlashDialog";

vi.mock("./api", () => ({}));

const current = normalizeConfigData("05 0E 03 44 10 27 00 00 00 00 00 00 00 00");
const written = (draft: string, original = draft) => writtenConfigData(normalizeConfigData(draft).bytes!, normalizeConfigData(original).bytes!);

it("shows byte progress and a power warning only for programming", () => {
  const progress = { operation: "eeprom-flash", phase: "write-verify", stage: "正在写入…", completed: 3, total: 10, percent: 22, detail: "" };
  const flash = renderToStaticMarkup(<EepromProgress progress={progress} size={20} autoReset={false} />);
  expect(flash).toContain("6 / 20 B");
  expect(flash).toContain("烧录时不要断开从站电源");
  const read = renderToStaticMarkup(<EepromProgress progress={{ ...progress, operation: "eeprom-read", stage: "正在读取…" }}
    autoReset={false} onCancel={() => {}} />);
  expect(read).toContain("正在读取…");
  expect(read).toContain("取消");
  expect(read).not.toContain("断开从站电源");
});

describe("quick flash ConfigData comparison", () => {
  it("uses the retained station alias instead of the XML value, including alias zero", () => {
    const xml = normalizeConfigData("05 0E 03 44 10 27 00 00 11 00");
    const html = renderToStaticMarkup(<ConfigDataComparison current={current} xml={xml} written={written(xml.formatted!)} alias={0} />);
    expect(html).toContain("保留从站原来的");
    expect(html).toContain("一致");
    expect(html).not.toContain("0x0011");
  });

  it("compares seven fields while showing each source's original length", () => {
    const xml = normalizeConfigData("05 0E 03 44 10 27 00 00 00 00");
    const html = renderToStaticMarkup(<ConfigDataComparison current={current} xml={xml} written={written("05 0E 03 44 10 27 00 00 00 00")} />);
    expect(html).toContain("从站当前 · 14 B");
    expect(html).toContain("XML · 10 B");
    expect(html).toContain("一致");
    expect(html.match(/<tr>/g)).toHaveLength(8);
    expect(html).not.toContain("value-different");
  });

  it("highlights changed draft fields once per word, in the XML column", () => {
    const xml = normalizeConfigData("80 0E 03 44 88 13 00 00 34 12");
    const html = renderToStaticMarkup(<ConfigDataComparison current={current} xml={xml} written={written("80 0E 03 44 88 13 00 00 34 12")} unsaved />);
    expect(html).toContain("未保存");
    expect(html).toContain("3 项不同");
    expect(html).toContain("50 µs");
    expect(html.match(/<span class="value-different">[^<]+/g)).toEqual(["0x80", "0x1388", "0x1234"].map(value => `<span class="value-different">${value}`));
  });

  it("compares what a short draft would write: the XML's remaining bytes, then zeroes", () => {
    expect(written("05 0E", "80 0E 00 CC 88 13")).toEqual([0x05, 0x0E, 0x00, 0xCC, 0x88, 0x13, 0, 0, 0, 0, 0, 0, 0, 0]);
    const xml = normalizeConfigData("05 0E 03 44");
    const html = renderToStaticMarkup(<ConfigDataComparison current={current} xml={xml} written={written("05 0E 03 44", "05 0E 03 44 10 27 00 00 34 12")} />);
    expect(html).toContain("XML · 4 B");
    expect(html).toContain("1 项不同");
    expect(html).toContain("<span class=\"value-different\">0x1234");
  });

  it("does not call the data identical when only reserved bytes differ", () => {
    const xml = "05 0E 03 44 10 27 00 00 00 00 00 00 01 00";
    const html = renderToStaticMarkup(<ConfigDataComparison current={current} xml={normalizeConfigData(xml)} written={written(xml)} />);
    expect(html).toContain("1 项不同");
    expect(html).toContain('保留字节 <span class="mono">12–13</span>');
    expect(html).not.toContain("10–11");
  });

  it("leaves unread and unselected sources out of the comparison", () => {
    const xml = normalizeConfigData("05 0E 03 44 10 27");
    const unread = renderToStaticMarkup(<ConfigDataComparison current={normalizeConfigData("")} xml={xml} written={written("05 0E 03 44 10 27")} />);
    expect(unread).not.toMatch(/一致|项不同|value-different/);
    expect(unread).toContain("—</td><td class=\"mono\">0x05");
    const empty = renderToStaticMarkup(<ConfigDataComparison current={current} />);
    expect(empty).toContain("0x05</td><td class=\"mono\">—");
    expect(empty).not.toMatch(/一致|项不同|<input/);
  });
});

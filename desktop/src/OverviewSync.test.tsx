import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SyncMappingCard } from "./OverviewSync";

vi.mock("./api", () => ({}));

const sm = { index: 2, kind: 3, length: 6, expected: 5, start: 0x1200, active: true, watchdog: true };
const data = { fmmus: [], watchdog_ns: 100000000, timeouts: 3, dc_control: 1, dc_activation: 0 };

describe("sync mapping", () => {
  it("flags only comparable lengths and reports the watchdog count without inferring a sync mode", () => {
    const html = renderToStaticMarkup(<SyncMappingCard data={{ ...data, sms: [sm] }} />);
    expect(html).toContain("SM2 长度不一致");
    expect(html).toContain("100 ms · 超时 3 次");
    expect(html).not.toContain("正常");
    expect(html).not.toContain("SM 同步");
    const neutral = renderToStaticMarkup(<SyncMappingCard data={{ ...data, sms: [{ ...sm, active: false }, { ...sm, index: 3, expected: null }] }} />);
    expect(neutral).toContain("未配置");
    expect(neutral).toContain("尚未对照");
    expect(neutral).not.toContain("长度一致");
    const partial = renderToStaticMarkup(<SyncMappingCard data={{ ...data, sms: [{ ...sm, expected: sm.length }, { ...sm, index: 3, expected: null }] }} />);
    expect(partial).toContain("一致");
    expect(partial).not.toContain("长度一致");
    const inactive = (expected: number | null) => renderToStaticMarkup(<SyncMappingCard data={{ ...data,
      sms: [{ ...sm, expected: sm.length }, { ...sm, index: 3, active: false, start: 0, length: 0, expected }] }} />);
    expect(inactive(6)).not.toContain("SM 长度一致");
    expect(inactive(null)).toContain("SM 长度一致");
  });
  it("decodes DC activation and the owner of each output", () => {
    const html = renderToStaticMarkup(<SyncMappingCard data={{ ...data, sms: [{ ...sm, expected: 6 }], dc_control: 3, dc_activation: 7 }} />);
    expect(html).toContain("SM 长度一致");
    expect(html).toContain("SYNC0（PDI） · SYNC1（ECAT）");
  });
});

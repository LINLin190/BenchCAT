import { describe, expect, it } from "vitest";

import { alStatusInfo, standardAlStatusCodeCount } from "./alStatus";
import { englishAlStatusNames } from "./alStatusEnglish";

describe("AL status catalog", () => {
  it("uses the complete shared standard catalog", () => {
    expect(standardAlStatusCodeCount).toBe(63);
    expect(alStatusInfo(0x0050)).toMatchObject({
      name: "EEPROM 无访问权",
      known: true,
    });
    expect(alStatusInfo(0x001A).detail).toBe("从站与主站失去同步");
  });

  it("distinguishes vendor-specific and unknown standard values", () => {
    expect(alStatusInfo(0x8001).name).toBe("厂商自定义 AL 状态码");
    expect(alStatusInfo(0x0005).name).toBe("未知 AL 状态码");
  });

  it("provides English display text for standard and vendor codes", () => {
    expect(alStatusInfo(0x0050, "en")).toMatchObject({ name: "EEPROM no access", known: true });
    expect(alStatusInfo(0x0004, "en").name).toBe("Invalid revision");
    expect(Object.keys(englishAlStatusNames)).toHaveLength(standardAlStatusCodeCount);
    expect(alStatusInfo(0x8001, "en").name).toBe("Vendor-specific AL status code");
    expect(alStatusInfo(0x0022, "en").name).toBe("Slave needs PREOP");
    expect(alStatusInfo(0x0022, "zh").name).toBe("从站需要 PREOP");
  });
});

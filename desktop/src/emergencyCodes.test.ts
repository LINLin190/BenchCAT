import { describe, expect, it } from "vitest";
import { emergencyHistory } from "./emergencyCodes";
import { createMessageHistory } from "./messageHistory";

const report = (code: number, register = 0, position = 2) => emergencyHistory({ position, code, register, data: [1, 2, 3, 4, 5] });

describe("emergency reports", () => {
  it("explains only codes with a published meaning", () => {
    expect(report(0x4310, 0x09)).toMatchObject({ result: "error", text: "紧急报文 0x4310 · 驱动过温", context: "从站 2", reason: "错误寄存器 0x09" });
    expect(report(0x4310, 0x09).details).toEqual(expect.arrayContaining(["错误寄存器：一般错误、温度", "附加数据：01 02 03 04 05", "错误码的含义来自 CiA402"]));
    expect(report(0x8199).text).toBe("紧急报文 0x8199 · 通信");
    expect(report(0xA001).text).toBe("紧急报文 0xA001 · SAFEOP → OP 切换失败");
    expect(report(0x4399).text).toBe("紧急报文 0x4399");
  });

  it("reports a reset as recovered only when no error is left", () => {
    expect(report(0, 0).result).toBe("recovered");
    expect(report(0, 1)).toMatchObject({ result: "warning", reason: "错误寄存器 0x01，仍有错误" });
  });

  it("merges an unbroken run of the same report per slave", () => {
    const history = createMessageHistory();
    for (const [code, position] of [[0x4310, 2], [0x4310, 2], [0x4310, 3], [0, 2], [0x4310, 2]]) history.append(report(code, 0, position));
    expect(history.snapshot().entries.map(entry => [entry.context, entry.text.slice(5, 11), entry.repeatCount])).toEqual([
      ["从站 2", "0x4310", 1], ["从站 2", "0x0000", 1], ["从站 3", "0x4310", 1], ["从站 2", "0x4310", 2],
    ]);
  });
});

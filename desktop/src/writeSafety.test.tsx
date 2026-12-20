import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { changedCoeValues, type CoeCache, isPdoMappingIndex, parseCoeAddress, planCoeRead, validCoeData } from "./CoePage";
import type { CoeDictionary } from "./types";
import { booleanWriteValue, ValueEditor } from "./ValueEditor";

vi.mock("./api", () => ({}));

it("parses both CoE fields as hex and requires complete bytes", () => {
  expect(parseCoeAddress("6040", "10")).toEqual({ index: 0x6040, subindex: 0x10 });
  expect(parseCoeAddress("a", "F")).toEqual({ index: 10, subindex: 15 });
  for (const bad of ["", "12345", "-1", "gg"]) {
    expect(parseCoeAddress(bad, bad)).toEqual({ index: undefined, subindex: undefined });
  }
  expect(parseCoeAddress("ffff", "100").subindex).toBeUndefined();
  expect(validCoeData("ff00 0A")).toBe(true);
  for (const bad of ["", "a b", "112", "01 xx"]) expect(validCoeData(bad)).toBe(false);
});

it("invalidates only PDO mapping and assignment indices", () => {
  for (const index of [0x1600, 0x17FF, 0x1A00, 0x1BFF, 0x1C12, 0x1C13]) expect(isPdoMappingIndex(index)).toBe(true);
  for (const index of [0x15FF, 0x1800, 0x19FF, 0x1C00, 0x1C11, 0x1C14]) expect(isPdoMappingIndex(index)).toBe(false);
});

it("resumes only unfinished readable addresses and compares both sides of a page change", () => {
  const dictionary: CoeDictionary = { source: "sdo_info", objects: [{
    name: "Inputs", index: 123, object_code: 9, max_subindex: 34,
    entries: Array.from({ length: 35 }, (_, subindex) => ({
      subindex, name: "", bit_length: 8, data_type: subindex === 34 ? 15 : 5,
      access: subindex === 0 ? 1 : subindex === 33 ? 4 : 7,
    })),
  }] };
  const first = planCoeRead(dictionary, 0, {});
  expect(first.batch).toHaveLength(32);
  const round: NonNullable<CoeCache["round"]> = Object.fromEntries(first.batch.map(item => [`123:${item.subindex}`, { data: "01" }]));
  round["123:2"] = { error: "对象不存在" };
  expect(planCoeRead(dictionary, 0, round)).toMatchObject({ done: 32, total: 33, batch: [{ index: 123, subindex: 32 }] });
  const resumed = planCoeRead(dictionary, 2, round);
  expect(resumed).toMatchObject({ done: 31, total: 33, batch: [{ index: 123, subindex: 32 }, { index: 123, subindex: 33 }] });
  expect(resumed.completed).not.toHaveProperty("123:0");
  const before = { "123:1": { data: "02" }, "123:2": { data: "02" }, "123:32": { data: "02" } };
  expect(changedCoeValues(before, { ...resumed.completed, "123:32": { data: "01" } })).toEqual(["123:1", "123:32"]);
});

it("shows a short read failure and keeps the complete reason on hover", () => {
  const html = renderToStaticMarkup(<ValueEditor id="x" label="x" before={null}
    readReason="对象不存在" readError="SDO 中止 0x06020000：对象不存在" edit={undefined} setEdit={() => {}} />);
  expect(html).toContain("读取失败：对象不存在");
  expect(html).toContain('title="SDO 中止 0x06020000：对象不存在"');
});

it("requires an explicit choice for unknown switches and toggles known values", () => {
  expect(booleanWriteValue(undefined, "click")).toBeUndefined();
  expect(booleanWriteValue(undefined, " ")).toBeUndefined();
  for (const key of ["F2", "Enter", ""]) expect(booleanWriteValue(true, key)).toBeUndefined();
  expect(booleanWriteValue(undefined, "0")).toBe("0");
  expect(booleanWriteValue(undefined, "1")).toBe("1");
  expect(booleanWriteValue(false, "click")).toBe("1");
  expect(booleanWriteValue(true, " ")).toBe("0");
  const html = renderToStaticMarkup(<ValueEditor id="bit" label="写入开关" toggle before={null}
    spec={{ bit_length: 1, data_type: "BOOL" }} readError="读取失败" raw={0n}
    edit={undefined} setEdit={() => {}} write={async () => undefined} />);
  expect(html).toContain("当前值未知，点击开关或按空格选择写 0 或写 1");
  expect(html).toContain("F2 / Enter 选择，按 0 / 1 直接写入");
  expect(html).not.toContain("aria-checked");
});

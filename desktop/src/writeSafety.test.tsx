import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { parseCoeAddress, validCoeData } from "./CoePage";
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

it("requires an explicit choice for unknown switches and toggles known values", () => {
  expect(booleanWriteValue(undefined)).toBeUndefined();
  expect(booleanWriteValue(undefined, "0")).toBe("0");
  expect(booleanWriteValue(undefined, "1")).toBe("1");
  expect(booleanWriteValue(false)).toBe("1");
  expect(booleanWriteValue(true)).toBe("0");
  const html = renderToStaticMarkup(<ValueEditor id="bit" label="写入开关" toggle before={null}
    spec={{ bit_length: 1, data_type: "BOOL" }} readError="读取失败" raw={0n}
    edit={undefined} setEdit={() => {}} write={async () => undefined} />);
  expect(html).toContain("当前值未知，点击选择写 0 或写 1");
  expect(html).not.toContain("aria-checked");
});

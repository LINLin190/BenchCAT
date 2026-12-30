import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  changedCoeValues, type CoeCache, coeTable, coeWatchItems,
  decodeMapping, isPdoMappingIndex, parseCoeAddress, planCoeRead, validCoeData,
} from "./CoePage";
import { matchesEntry } from "./dataView";
import { pdoRows } from "./ProcessDataPage";
import { registerView } from "./RegistersPage";
import type { CoeDictionary, PdoEntry } from "./types";
import { bitDraft, booleanWriteValue, ValueEditor } from "./ValueEditor";

vi.mock("./api", () => ({}));

it("starts continuous register reading only when asked and stops it on every catalog tab", () => {
  const favorites = registerView({ view: "all", watch: "off" }, "favorites");
  expect(favorites).toEqual({ view: "all", watch: "idle" });
  expect(registerView(favorites, "pause")).toEqual(favorites);
  const active = registerView(favorites, "start");
  expect(active.watch).toBe("running");
  expect(registerView(active, "pause").watch).toBe("paused");
  for (const view of ["common", "all"] as const) {
    const catalog = registerView(active, view);
    expect(catalog).toEqual({ view, watch: "off" });
    expect(registerView(catalog, "favorites")).toEqual({ view, watch: "idle" });
  }
});

it("groups continuous channels before filtering without crossing gaps, PDOs or indices", () => {
  const entries: PdoEntry[] = Array.from({ length: 9 }, (_, bit_offset) => ({
    direction: "rx", pdo_index: 0x1600, index: 0x7010, subindex: bit_offset + 1, name: `LED ${bit_offset + 1}`,
    data_type: "BOOL", bit_offset, bit_length: 1,
  }));
  entries[2].subindex = 32;
  expect(pdoRows(entries, "").map(row => row.entries.length)).toEqual([4, 4, 1]);
  expect(pdoRows(entries, "", true).map(row => row.entries.length)).toEqual([2, 2, 2, 2, 1]);
  expect(pdoRows(entries, "led 3")).toEqual([{ channels: true, entries: [entries[2]] }]);
  for (const split of [{ index: 0 }, { pdo_index: 0x1601 }, { index: 0x7020 }, { bit_length: 2 }, { bit_offset: 13 }]) {
    const changed = entries.slice(0, 7);
    changed[3] = { ...changed[3], ...split };
    const rows = pdoRows(changed, "");
    expect(rows.every(row => !row.channels)).toBe(true);
    expect(rows).toHaveLength(7);
  }
});

it("lists padding as its own row and leaves it out of a search", () => {
  const entry: PdoEntry = { direction: "tx", pdo_index: 0x1A00, index: 0x6061, subindex: 0, name: "Mode", data_type: "SINT", bit_offset: 80, bit_length: 8 };
  const padding: PdoEntry = { ...entry, index: 0, name: "", data_type: "", bit_offset: 88 };
  expect(pdoRows([entry, padding], "")).toEqual([{ entries: [entry], channels: false }, { entries: [padding], channels: false }]);
  expect(pdoRows([entry, padding], "mode")).toEqual([{ entries: [entry], channels: false }]);
  expect(pdoRows([padding], "0")).toEqual([]);
});

it("decodes the index, subindex and length including zero and padding", () => {
  expect(decodeMapping(0x60400010n)).toEqual({ index: 0x6040, subindex: 0, bits: 16 });
  expect(decodeMapping(0xFE018020n)).toEqual({ index: 0xFE01, subindex: 0x80, bits: 32 });
  expect(decodeMapping(8n)).toEqual({ index: 0, subindex: 0, bits: 8 });
  expect(decodeMapping(0n)).toEqual({ index: 0, subindex: 0, bits: 0 });
});

it("matches names, types and prefixed indices with optional subindices", () => {
  for (const query of ["6041", "x6041", "0x6041", "6041:00", "x6041:0x00", "uint", "status"]) {
    expect(matchesEntry(0x6041, 0, "Status Word", "UINT", query)).toBe(true);
  }
  expect(matchesEntry(0x6041, 0, "Status Word", "UINT", "6041:01")).toBe(false);
});

it("retains the bit draft while the online word changes", () => {
  const spec = { data_type: "UINT", bit_length: 16 };
  const edit = { id: "control", draft: bitDraft(15n, 7, spec, "15") };
  const html = renderToStaticMarkup(<ValueEditor id="control" label="写入" spec={spec} raw={1n} ciaIndex={0x6040}
    edit={edit} setEdit={vi.fn()} write={vi.fn()} details={{ name: "Control Word", address: "0x6040:00", meta: "", close: vi.fn() }} />);
  expect(html).toContain('value="143"');
  expect(html).toContain("0x0001");
  expect(html).toContain("0x008F");
});

it("selects the channel on a name click without invoking its switch", () => {
  const write = vi.fn(), onSelect = vi.fn();
  let clickName: () => void;
  function Channel() {
    const channel = ValueEditor({ id: "led", label: "写入", tile: "LED 1", toggle: true, spec: { bit_length: 1 },
      raw: 0n, edit: undefined, setEdit: vi.fn(), write, onSelect });
    clickName = channel.props.onClick;
    return channel;
  }
  const html = renderToStaticMarkup(<Channel />);
  expect(html).toContain("LED 1");
  clickName!();
  expect(onSelect).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});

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

it("copies all filtered children with values, descriptions and errors as TSV", () => {
  const entries = [2, 6].map(subindex => ({
    subindex, name: subindex === 2 ? "Cycle\tTime" : "Calc\r\nTime", bit_length: 32, data_type: 7, access: 7,
  }));
  const object = { index: 0x1C32, name: "SM Output", object_code: 9, max_subindex: 6, entries };
  const groups = [{ object, entries, group: true }];
  const values = { "7218:2": { data: "40 42 0F 00" }, "7218:6": { error: "中止", reason: "对象不存在" } };
  const objects = new Map([[object.index, object]]);
  expect(coeTable(groups, values, objects, false)).toEqual({ count: 2, text: [
    "索引\t名称\t类型\t权限\t值\tHEX\t说明",
    "0x1C32:02\tSM Output · Cycle Time\tUDINT\tRO\t1000000\t0x000F4240\t1 ms",
    "0x1C32:06\tSM Output · Calc Time\tUDINT\tRO\t读取失败：对象不存在\t\t",
  ].join("\r\n") });
});

it("keeps unavailable watch addresses stored but excludes missing, domain and write-only entries", () => {
  const ids = ["123:1", "123:2", "123:3", "124:1"];
  const dictionary: CoeDictionary = { source: "esi", objects: [{
    index: 123, object_code: 9, name: "Parameters", max_subindex: 3,
    entries: [7, 0x0F, 7].map((data_type, i) => ({
      data_type, bit_length: 32, name: "", subindex: i + 1, access: i === 2 ? 56 : 7,
    })),
  }] };
  expect(coeWatchItems(dictionary, ids).map(item => item.address)).toEqual([{ index: 123, subindex: 1 }]);
  expect(ids).toEqual(["123:1", "123:2", "123:3", "124:1"]);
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

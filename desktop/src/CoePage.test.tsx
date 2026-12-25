import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { CoePage } from "./CoePage";

vi.mock("./api", () => ({}));
afterEach(() => vi.unstubAllGlobals());

it("offers to show a baseline difference hidden by a category or search", () => {
  const baseline = { savedAt: 1, values: { "24831:0": "00 00 00 00" } };
  vi.stubGlobal("localStorage", { getItem: (key: string) => key.includes("coe-baseline") ? JSON.stringify(baseline) : null });
  const object = { index: 0x60FF, name: "Target Velocity", object_code: 7, max_subindex: 0,
    entries: [{ subindex: 0, name: "Target Velocity", data_type: 4, bit_length: 32, access: 7 }] };
  const render = (category: number, search: string) => renderToStaticMarkup(<CoePage
    slave={{ position: 1, name: "Drive", chip_model: "ET1100", register_family: "ET1100", state: 8, al_status: 0, input_size: 0, output_size: 0,
      identity: { vendor_id: 1, product_code: 1, revision: 1, serial_number: 0 } }}
    cacheKey="drive" cache={{ dictionary: { source: "sdo_info", objects: [object] }, values: { "24831:0": { data: "4C 00 00 00" } } }}
    memory={new Map([["coe:drive", { category, search, differencesOnly: true, expanded: new Set<number>(), collapsed: new Set<number>(), scrollTop: 0 }]])}
    actionsHost={null} busy={false} scanning={false} readAttempts={new Set()} run={vi.fn()} notify={vi.fn()}
    onCache={vi.fn()} onJump={vi.fn()} onMappingChange={vi.fn()} />);
  expect(render(2, "")).toContain("当前筛选下没有差异");
  expect(render(0, "6040")).toContain("查看全部差异");
  expect(render(0, "")).toContain("Target Velocity");
});

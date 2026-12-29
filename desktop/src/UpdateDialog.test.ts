import { describe, expect, it, vi } from "vitest";
import { parseReleaseNotes, updateFailureMessage, updateProgressText } from "./UpdateDialog";

vi.mock("./updater", () => ({}));

describe("release notes", () => {
  it("groups named lines under plain headings", () => {
    expect(parseReleaseNotes("新增页面\r\n- 总线：拓扑图：支持分支\r\n\r\n修复\r\n- 只有一句话")).toEqual([
      { title: "新增页面", items: [{ name: "总线", text: "拓扑图：支持分支" }] },
      { title: "修复", items: [{ name: "", text: "只有一句话" }] },
    ]);
  });

  it("drops the Markdown marks and emoji of notes up to v1.3.4", () => {
    expect(parseReleaseNotes("## BenchCAT v1.3.4\n\n- 🗂️ **消息历史**：精简记录\n\n已安装旧版本的用户可在线升级。")).toEqual([
      { title: "", items: [{ name: "消息历史", text: "精简记录" }] },
      { title: "已安装旧版本的用户可在线升级。", items: [] },
    ]);
  });
});

it("says what failed and what to do", () => {
  expect(updateFailureMessage({ stage: "preparing", message: "通信服务无响应，请重启软件" })).toBe("通信服务无响应，请重启软件");
  expect(updateFailureMessage({ stage: "checking", message: "error sending request for url" })).toBe("检查失败，请检查网络");
  expect(updateFailureMessage({ stage: "downloading", message: "operation timed out" })).toBe("下载失败，请重试");
  expect(updateProgressText("downloading", { downloaded: 10.3 * 1048576, total: 24.6 * 1048576 })).toBe("正在下载 10.3 / 24.6 MB");
  expect(updateProgressText("downloading", { downloaded: 1048576, total: 0 })).toBe("正在下载 1.0 MB");
});

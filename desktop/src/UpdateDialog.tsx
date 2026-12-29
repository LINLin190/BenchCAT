import { Fragment } from "react";
import { Button, Dialog, DialogActions, DialogTitle, IconButton, LinearProgress } from "@mui/material";
import { CloseIcon } from "./lineIcons";
import packageInfo from "../package.json";
import type { AvailableUpdate } from "./updater";

// Set in vite.config.ts from the release notes of this version.
declare const __RELEASE_NOTES__: string;

export type UpdateState = "idle" | "checking" | "available" | "preparing" | "downloading" | "installing" | "latest" | "error";
export type UpdateStage = "checking" | "preparing" | "downloading" | "installing";
export interface UpdateFailure { stage: UpdateStage; message: string }
interface DownloadSize { downloaded: number; total: number }

export function isUpdateInProgress(state: UpdateState) {
  return state === "preparing" || state === "downloading" || state === "installing";
}

export function updateFailureMessage({ stage, message }: UpdateFailure) {
  if (stage === "preparing") return "停止通信失败，请先断开网卡";
  if (stage === "installing") return "安装程序没有启动，请重试";
  return `${stage === "checking" ? "检查" : "下载"}失败，${/error sending request/i.test(message) ? "请检查网络" : "请重试"}`;
}

const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);

export function updateProgressText(state: UpdateState, { downloaded, total }: DownloadSize) {
  if (state === "preparing") return "正在停止通信并断开网卡…";
  if (state === "installing") return "正在启动安装程序…";
  return `正在下载 ${megabytes(downloaded)}${total > 0 ? ` / ${megabytes(total)}` : ""} MB`;
}

export function updatePercent(state: UpdateState, { downloaded, total }: DownloadSize) {
  return state === "downloading" && total > 0 ? Math.min(100, downloaded / total * 100) : undefined;
}

/** Notes are "- name：text" lines under plain headings. Notes up to v1.3.4 also carry Markdown marks and emoji. */
export function parseReleaseNotes(notes: string) {
  const groups: { title: string; items: { name: string; text: string }[] }[] = [];
  for (const raw of notes.split("\n")) {
    const line = raw.replace(/\*\*/g, "").trim();
    if (!line || /^#+ *BenchCAT v/.test(line)) continue;
    if (!line.startsWith("- ")) {
      groups.push({ title: line.replace(/^#+ */, ""), items: [] });
      continue;
    }
    if (!groups.length) groups.push({ title: "", items: [] });
    const [, name = "", text] = /^(?:([^：]{1,16})：)?(.*)$/.exec(line.slice(2).replace(/^[^\p{L}\p{N}]+/u, ""))!;
    groups[groups.length - 1].items.push({ name, text });
  }
  return groups;
}

function ReleaseNotes({ notes }: { notes: string }) {
  const groups = parseReleaseNotes(notes);
  return <div className="update-notes">
    {groups.length ? groups.map(({ title, items }, index) => <Fragment key={index}>
      {title && (items.length ? <h3>{title}</h3> : <p>{title}</p>)}
      {items.length > 0 && <dl>{items.map((item, row) => <Fragment key={row}>
        {item.name && <dt>{item.name}</dt>}<dd data-wide={!item.name}>{item.text}</dd>
      </Fragment>)}</dl>}
    </Fragment>) : <p>此版本没有更新说明</p>}
  </div>;
}

/** What changed in the installed version; the text is built in, so it also opens offline. */
export function ReleaseNotesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm" aria-labelledby="release-notes-title">
    <DialogTitle id="release-notes-title" sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderBottom: "1px solid var(--bc-line-soft)" }}>
      v{packageInfo.version} 更新内容
      <IconButton size="small" className="close-end" aria-label="关闭更新内容" onClick={onClose}><CloseIcon fontSize="small" /></IconButton>
    </DialogTitle>
    <ReleaseNotes notes={__RELEASE_NOTES__} />
  </Dialog>;
}

export function UpdateDialog({ open, state, update, progress, blockedReason, error, onClose, onIgnore, onInstall, onDownloadPage }: {
  open: boolean; state: UpdateState; update?: AvailableUpdate; progress: DownloadSize; blockedReason: string; error?: UpdateFailure;
  onClose: () => void; onIgnore: () => void; onInstall: () => void; onDownloadPage: () => void;
}) {
  if (!update) return null;
  const updating = isUpdateInProgress(state);
  const percent = updatePercent(state, progress);
  const published = new Date(update.date ?? "");
  return <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm" aria-labelledby="update-dialog-title">
    <DialogTitle id="update-dialog-title" sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", pb: 0 }}>
      {updating ? `正在更新到 v${update.version}` : state === "error" ? `v${update.version} 更新失败` : `发现新版本 v${update.version}`}
      <IconButton size="small" className="close-end" aria-label={updating ? "后台运行" : "关闭更新"} onClick={onClose}><CloseIcon fontSize="small" /></IconButton>
    </DialogTitle>
    <div className="update-meta">当前 v{packageInfo.version}{!Number.isNaN(published.getTime()) && ` · ${published.toLocaleDateString("sv-SE")} 发布`}</div>
    <ReleaseNotes notes={update.notes ?? ""} />
    {/* Only this row changes between states, so the window keeps its size and the notes stay readable. */}
    <DialogActions className="update-actions">
      {updating ? <div role="status">
        <div className="update-progress"><span>{updateProgressText(state, progress)}</span>{percent !== undefined && <span className="mono">{Math.round(percent)}%</span>}</div>
        <LinearProgress aria-label="更新进度" variant={percent === undefined ? "indeterminate" : "determinate"} value={percent} />
      </div> : state === "error" && error ? <span className="status-text" data-tone="err" role="alert"><i className="led" data-tone="err" /><span>{updateFailureMessage(error)}</span></span>
        : <span className="update-hint">{blockedReason || "更新时会停止通信并断开网卡，完成后自动重启"}</span>}
      {updating && state !== "installing" && <Button variant="outlined" onClick={onClose}>后台运行</Button>}
      {state === "available" && <Button onClick={onIgnore}>忽略此版本</Button>}
      {state === "error" && <Button onClick={onDownloadPage}>前往 GitHub 下载</Button>}
      {!updating && <Button variant="contained" disabled={Boolean(blockedReason)} title={state === "error" ? blockedReason : undefined} onClick={onInstall}>{state === "error" ? "重试" : "立即更新"}</Button>}
    </DialogActions>
  </Dialog>;
}

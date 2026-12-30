import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, Button, IconButton, LinearProgress, Paper, Portal, Typography, useTheme } from "@mui/material";
import { CloseIcon, ErrorIcon, InfoIcon, SuccessIcon, WarningIcon } from "./lineIcons";
import { tokens } from "./theme";
import { isSuccessfulRetry } from "./bridgeHistory";
import type { HistoryMessage } from "./messageHistory";

type Severity = "success" | "error" | "info" | "warning";
export interface DockMessage { id: number; text: string; severity: Severity; historyId?: number }
export interface DockProgress {
  key: string;
  title: string;
  detail: string;
  severity: Severity;
  percent?: number;
  running: boolean;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}
interface Notice { key: string; title: string; detail: string; severity: Severity; historyId?: number; overtaken?: boolean }
interface ContentFrame extends Notice { width: number; progress?: DockProgress }
const noticeSize = { minWidth: 352, maxWidth: 520, noticeHeight: 64, progressHeight: 72 };
const minimumVisibleTime = 400;
const contentFadeTime = 220;
// Match the .message-dock transition in styles.css.
const enterTime = 160;
const priority = { info: 0, success: 0, warning: 1, error: 2 };
const duration = { info: 3000, success: 3000, warning: 6000, error: 8000 };
const colors = { info: tokens.action, success: tokens.ok, warning: tokens.warn, error: tokens.err };
const icon = { info: InfoIcon, success: SuccessIcon, warning: WarningIcon, error: ErrorIcon };

function fromHistory(entry: HistoryMessage): Notice {
  const diagnostics = entry.wkc?.map(value => `${value.label} ${value.actual} / ${value.expected}`).join(" · ");
  return { key: `history:${entry.id}`, title: entry.text, detail: [entry.context, entry.reason || diagnostics].filter(Boolean).join(" · "),
    severity: entry.result === "error" ? "error" : entry.result === "recovered" || entry.result === "success" ? "success" : "warning", historyId: entry.id };
}

export function MessageDock({ entries, messages, onMessagesConsumed, progress, historyOpen, viewing, onShowRecord }: {
  entries: readonly HistoryMessage[]; messages: readonly DockMessage[]; onMessagesConsumed?: (throughId: number) => void; progress?: DockProgress; historyOpen: boolean;
  /** New records appear in the open history list, so they need no toast of their own. */
  viewing: boolean;
  onShowRecord: (id: number) => void;
}) {
  const theme = useTheme();
  const measure = useRef<CanvasRenderingContext2D | null>(null);
  const [notice, setNotice] = useState<Notice>();
  const [pending, setPending] = useState<Notice[]>([]);
  const [showNotice, setShowNotice] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissedProgress, setDismissedProgress] = useState<string>();
  const consumed = useRef({ event: entries[0]?.lastEvent ?? 0, toast: 0 });
  const announced = useRef(new Set(entries.map(entry => entry.id)));
  const current = useRef({ notice, showing: showNotice, pending });
  current.current = { notice, showing: showNotice, pending };
  const clock = useRef({ key: "", remaining: 0 });
  const latest = entries[0];

  useEffect(() => {
    const previous = current.current;
    const incoming = entries.filter(entry => entry.lastEvent > consumed.current.event);
    const candidates = incoming.filter(entry => !entry.historyOnly && entry.result !== "success" && (!announced.current.has(entry.id) || entry.id === previous.notice?.historyId
      || previous.pending.some(item => item.historyId === entry.id)));
    incoming.forEach(entry => announced.current.add(entry.id));
    const retained = new Set(entries.map(entry => entry.id));
    announced.current.forEach(id => { if (!retained.has(id)) announced.current.delete(id); });
    const newToasts = messages.filter(message => message.id > consumed.current.toast);
    const throughId = newToasts.at(-1)?.id;
    consumed.current = { event: latest?.lastEvent ?? consumed.current.event, toast: throughId ?? consumed.current.toast };
    const next = candidates.sort((left, right) => left.lastEvent - right.lastEvent).map(fromHistory);
    for (const newToast of newToasts) {
      // Use an explicit record link so unrelated notifications never borrow WKC values.
      const related = entries.find(entry => entry.id === newToast.historyId);
      if (related) {
        if (!next.some(item => item.historyId === related.id) && (related.id === previous.notice?.historyId
          || previous.pending.some(item => item.historyId === related.id))) next.push(fromHistory(related));
      } else {
        const [title, ...rest] = newToast.text.split(/[。；\n]/);
        next.push({ key: `toast:${newToast.id}`, title, detail: rest.filter(Boolean).join("；"), severity: newToast.severity });
      }
    }
    if (throughId !== undefined) onMessagesConsumed?.(throughId);
    // The same operation on the same target has succeeded or recovered since: its failure gives way at once.
    const overtaken = (id?: number) => {
      const failed = entries.find(entry => entry.id === id && entry.result === "error");
      return Boolean(failed && incoming.some(entry => isSuccessfulRetry(failed, entry)
        || entry.result === "recovered" && failed === entries.find(item => item.result === "error" && item.operation === entry.operation && item.context === entry.context)));
    };
    if (overtaken(previous.notice?.historyId)) setNotice(current => current && { ...current, overtaken: true });
    setPending(queue => queue.some(item => overtaken(item.historyId)) ? queue.filter(item => !overtaken(item.historyId)) : queue);
    const shown = viewing ? next.filter(item => !item.historyId) : next;
    const update = shown.find(item => item.key === previous.notice?.key);
    if (update && previous.showing) setNotice(update);
    const additions = shown.filter(item => item.key !== previous.notice?.key);
    if (!additions.length) return;
    setPending(queue => {
      const updated = [...queue];
      for (const item of additions) {
        const index = updated.findIndex(queued => queued.key === item.key);
        if (index >= 0) updated[index] = item;
        else updated.push(item);
      }
      // Severity orders waiting messages; it never interrupts the visible message.
      return updated.sort((left, right) => priority[right.severity] - priority[left.severity]);
    });
  }, [entries, latest, messages, onMessagesConsumed, viewing]);

  // Opening the history shows every recorded message, so those toasts are done.
  const dropRecorded = () => {
    if (current.current.notice?.historyId) setShowNotice(false);
    setPending(queue => queue.filter(item => !item.historyId));
  };
  // Raised together with dropping recorded toasts, so those fade out in place.
  const [raised, setRaised] = useState(historyOpen);
  useEffect(() => { if (historyOpen) dropRecorded(); setRaised(historyOpen); }, [historyOpen, viewing]);
  const visibleProgress = progress && dismissedProgress !== progress.key ? progress : undefined;
  // Queued notifications take their turn; progress resumes when they finish.
  const showingProgress = Boolean(visibleProgress && (!showNotice || !notice));
  const expanded = Boolean(showingProgress || showNotice && notice);
  const autoHidePaused = hovered || focused || showingProgress;
  const frame = useMemo<ContentFrame | undefined>(() => {
    const content = showingProgress && visibleProgress
      ? { ...visibleProgress, key: `progress:${visibleProgress.key}`, progress: visibleProgress } : notice;
    if (!content) return undefined;
    const context = measure.current ??= document.createElement("canvas").getContext("2d")!;
    const textWidth = (text: string, size: number, weight: number) => {
      context.font = `${weight} ${size}px ${theme.typography.fontFamily}`;
      return context.measureText(text).width;
    };
    const actionWidth = showingProgress && visibleProgress?.onAction ? textWidth(visibleProgress.actionLabel ?? "", 11, 650) + 14 : 0;
    // Preserve the notice width based on the text and action label.
    const width = Math.ceil(Math.max(textWidth(content.title, 12, 600), textWidth(content.detail, 11, 400)) + 136 + actionWidth);
    return { ...content, width: Math.max(noticeSize.minWidth, Math.min(noticeSize.maxWidth, width)) };
  }, [showingProgress, visibleProgress, notice, theme.typography.fontFamily]);
  const [displayed, setDisplayed] = useState<ContentFrame>();
  const [outgoing, setOutgoing] = useState<ContentFrame>();
  const readClock = useRef({ key: "", notBefore: 0, readyAt: 0 });
  const [settled, setSettled] = useState(false);

  useLayoutEffect(() => {
    setSettled(false);
    if (!expanded) { setHovered(false); setFocused(false); return; }
    const timer = window.setTimeout(() => setSettled(true), enterTime);
    return () => window.clearTimeout(timer);
  }, [expanded]);

  useLayoutEffect(() => {
    if (!expanded) { readClock.current = { key: "", notBefore: 0, readyAt: 0 }; return; }
    if (displayed?.key !== readClock.current.key) return;
    if (!settled) readClock.current.readyAt = 0;
    else if (!readClock.current.readyAt) readClock.current.readyAt = Math.max(performance.now(), readClock.current.notBefore);
  }, [expanded, settled, displayed?.key]);

  useLayoutEffect(() => {
    // Retain the visible frame while the card closes.
    if (!expanded || !frame) return;
    if (displayed?.key === frame.key && readClock.current.key === frame.key) { setDisplayed(frame); return; }
    const replace = () => {
      const crossFade = displayed && readClock.current.key;
      setOutgoing(crossFade ? displayed : undefined);
      readClock.current = { key: frame.key, notBefore: performance.now() + (crossFade ? contentFadeTime : 0), readyAt: 0 };
      setDisplayed(frame);
    };
    if (displayed && readClock.current.key === displayed.key) {
      if (!settled || !readClock.current.readyAt) return;
      const remaining = readClock.current.readyAt + minimumVisibleTime - performance.now();
      if (remaining > 0) {
        const timer = window.setTimeout(replace, remaining);
        return () => window.clearTimeout(timer);
      }
    }
    replace();
  }, [expanded, frame, settled]);
  useEffect(() => {
    if (!outgoing) return;
    const timer = window.setTimeout(() => setOutgoing(undefined), contentFadeTime);
    return () => window.clearTimeout(timer);
  }, [outgoing]);

  useEffect(() => {
    if (!pending.length) return;
    const advance = () => { setNotice(pending[0]); setShowNotice(true); setPending(queue => queue.slice(1)); };
    if (!showNotice) { advance(); return; }
    if (!settled || displayed?.key !== notice?.key || !readClock.current.readyAt) return;
    // Hover and focus pause retraction, never delivery of the next notification.
    const holdTime = notice && !notice.overtaken && priority[pending[0].severity] < priority[notice.severity]
      ? duration[notice.severity] : minimumVisibleTime;
    const remaining = Math.max(0, readClock.current.readyAt + holdTime - performance.now());
    const timer = window.setTimeout(advance, remaining);
    return () => window.clearTimeout(timer);
  }, [pending, showNotice, settled, displayed?.key, notice?.key, notice?.severity, notice?.overtaken]);

  useEffect(() => {
    if (notice && clock.current.key !== notice.key) clock.current = { key: notice.key, remaining: duration[notice.severity] };
    // A waiting message replaces this one; closing at the same moment would drop it.
    if (!showNotice || pending.length || autoHidePaused || !settled || displayed?.key !== notice?.key) return;
    const started = Date.now();
    const timer = window.setTimeout(() => { clock.current.remaining = 0; setShowNotice(false); }, notice?.overtaken ? minimumVisibleTime : clock.current.remaining);
    return () => { window.clearTimeout(timer); clock.current.remaining = Math.max(0, clock.current.remaining - (Date.now() - started)); };
  }, [notice?.key, showNotice, pending.length, autoHidePaused, settled, displayed?.key, notice?.overtaken]);
  useEffect(() => {
    if (!visibleProgress || visibleProgress.running || hovered || focused || !settled || displayed?.key !== `progress:${visibleProgress.key}`) return;
    const timer = window.setTimeout(() => { setDismissedProgress(visibleProgress.key); visibleProgress.onDismiss?.(); }, duration[visibleProgress.severity]);
    return () => window.clearTimeout(timer);
  }, [visibleProgress?.key, visibleProgress?.running, visibleProgress?.severity, hovered, focused, settled, displayed?.key]);
  useEffect(() => { setDismissedProgress(undefined); }, [progress?.key]);

  const dismiss = () => {
    setPending([]);
    if (displayed?.progress) {
      setDismissedProgress(displayed.progress.key);
      if (displayed.progress.key === visibleProgress?.key) displayed.progress.onDismiss?.();
    }
    else setShowNotice(false);
  };
  const renderFrame = (content: ContentFrame, exiting = false) => {
    const Icon = icon[content.severity];
    const frameColor = colors[content.severity];
    const interactive = expanded && !exiting;
    const showRecord = () => { if (interactive && content.historyId) { dropRecorded(); onShowRecord(content.historyId); } };
    return <Box key={`${exiting ? "out" : "in"}:${content.key}`} className={exiting ? "dock-message-out" : outgoing ? "dock-message-in" : undefined}
      role={interactive ? "status" : undefined} aria-hidden={exiting || !expanded} onClick={showRecord}
      sx={{ position: "absolute", left: 0, top: 0, width: content.width - 2, maxWidth: "100%",
        height: (content.progress ? noticeSize.progressHeight : noticeSize.noticeHeight) - 2,
        display: "flex", alignItems: "center", gap: 1.25, pl: 2, pr: content.progress?.running ? 2 : 5, pointerEvents: exiting ? "none" : undefined }}>
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center", width: 28, height: 28, flexShrink: 0, borderRadius: "50%", bgcolor: `${frameColor}12` }}><Icon sx={{ fontSize: 18, color: frameColor }} /></Box>
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography component={content.historyId ? "button" : "div"} tabIndex={interactive && content.historyId ? 0 : -1}
          title={content.title} sx={{ display: "block", width: "100%", fontFamily: "inherit", fontSize: 12, fontWeight: 600, lineHeight: 1.6,
            whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", border: 0, p: 0, bgcolor: "transparent", color: "text.primary", textAlign: "left",
            cursor: content.historyId ? "pointer" : "default", "&:hover": { color: content.historyId ? "primary.main" : "text.primary" } }}>{content.title}</Typography>
        {content.detail && <Typography fontSize={11} color="text.secondary" title={content.detail} sx={{ overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis", lineHeight: 1.6 }}>{content.detail}</Typography>}
        {content.progress && <LinearProgress aria-label="任务进度" variant={content.progress.percent === undefined ? "indeterminate" : "determinate"} value={content.progress.percent} sx={{ mt: 0.5, height: 2, borderRadius: 1, bgcolor: "var(--bc-line-soft)", "& .MuiLinearProgress-bar": { bgcolor: frameColor } }} />}
      </Box>
      {content.progress?.onAction && <Button size="small" tabIndex={interactive ? 0 : -1} onClick={content.progress.onAction} sx={{ minWidth: 0, p: 0.25, mr: -0.25, fontSize: 11, flexShrink: 0 }}>{content.progress.actionLabel}</Button>}
    </Box>;
  };

  return <Portal>
    <Paper className="message-dock" data-open={expanded} data-raised={raised} inert={!expanded} aria-hidden={!expanded} elevation={0}
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
      sx={{ width: displayed?.width ?? noticeSize.minWidth, height: displayed?.progress ? noticeSize.progressHeight : noticeSize.noticeHeight,
        boxShadow: tokens.shadowPop, zIndex: theme.zIndex.drawer + 1 }}>
      {outgoing && renderFrame(outgoing, true)}
      {displayed && renderFrame(displayed)}
      {!displayed?.progress?.running && <IconButton className="dock-dismiss" aria-label="收起提示" tabIndex={expanded ? 0 : -1} onClick={dismiss} sx={{ position: "absolute", top: "50%", transform: "translateY(-50%)", right: 10, width: 24, height: 24, opacity: hovered || focused ? 1 : 0 }}><CloseIcon sx={{ fontSize: 13 }} /></IconButton>}
    </Paper>
  </Portal>;
}

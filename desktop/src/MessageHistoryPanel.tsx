import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Button, Collapse, IconButton, Tooltip, Typography } from "@mui/material";
import { copyMessage, messageHistory, messageTime, resultLabels, type HistoryMessage } from "./messageHistory";
import { MessageDock, type DockMessage, type DockProgress } from "./MessageDock";
import { DiagnosticExport } from "./DiagnosticExport";
import type { collectDiagnostics } from "./diagnostics";
import { ArrowUpIcon, CheckIcon, ChevronDownIcon, CloseIcon, CopyIcon, ErrorIcon, lineIcons, SuccessIcon, WarningIcon } from "./lineIcons";

const filters = [["all", "全部"], ["error", "错误"], ["warning", "警告"], ["success", "成功"]] as const;

/** Docked below the page: opening it shortens the page instead of covering it, and it stays open until closed. */
export const MessageHistoryPanel = memo(function MessageHistoryPanel({ messages, onMessagesConsumed, progress, triggerHost, collect, onExported }: { onExported: (title: string, path: string) => void; triggerHost: HTMLElement | null; messages: readonly DockMessage[]; onMessagesConsumed?: (throughId: number) => void; progress?: DockProgress; collect: () => ReturnType<typeof collectDiagnostics> }) {
  const { entries, unread, unreadErrors } = useSyncExternalStore(messageHistory.subscribe, messageHistory.snapshot);
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState("all");
  const [openDetails, setOpenDetails] = useState<ReadonlySet<number>>(new Set());
  const toggleDetails = (id: number) => setOpenDetails(current => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const [copyResult, setCopyResult] = useState<{ id: number; text: string; error: boolean }>();
  const [highlighted, setHighlighted] = useState<number>();
  const [visible, setVisible] = useState(100);
  const [atLatest, setAtLatest] = useState(true);
  const [seenEvent, setSeenEvent] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const pendingRecord = useRef<number | undefined>(undefined);
  const scroll = useRef<{ top: number; height: number; latest: boolean; anchor?: { id: string; offset: number } }>({ top: 0, height: 0, latest: true });
  const newestEvent = entries[0]?.lastEvent ?? 0;
  const counts = {
    all: entries.length,
    error: entries.filter(entry => entry.result === "error").length,
    warning: entries.filter(entry => entry.result === "warning").length,
    success: entries.filter(entry => entry.result === "success").length,
  };
  const filtered = useMemo(() => entries.filter(entry => result === "all" || entry.result === result), [entries, result]);

  const captureScroll = (element: HTMLDivElement) => {
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll<HTMLElement>("[data-message-id]")].find(row => row.getBoundingClientRect().bottom > top);
    scroll.current = { top: element.scrollTop, height: element.scrollHeight, latest: element.scrollTop <= 12,
      anchor: row ? { id: row.dataset.messageId!, offset: row.getBoundingClientRect().top - top } : undefined };
  };

  useEffect(() => { messageHistory.setViewing(open && atLatest); return () => messageHistory.setViewing(false); }, [open, atLatest]);
  useEffect(() => {
    if (!highlighted) return;
    const timer = window.setTimeout(() => setHighlighted(undefined), 2000);
    return () => window.clearTimeout(timer);
  }, [highlighted]);
  useEffect(() => {
    if (!copyResult) return;
    const timer = window.setTimeout(() => setCopyResult(undefined), 2500);
    return () => window.clearTimeout(timer);
  }, [copyResult]);
  useLayoutEffect(() => {
    scroll.current = { top: 0, height: 0, latest: true };
    if (viewport.current) viewport.current.scrollTop = 0;
    setAtLatest(true); setVisible(100); setSeenEvent(messageHistory.snapshot().entries[0]?.lastEvent ?? 0);
  }, [open, result]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    // Anchor to a visible row even when the oldest retained row is removed.
    const anchor = scroll.current.anchor;
    const row = anchor ? element.querySelector<HTMLElement>(`[data-message-id="${anchor.id}"]`) : null;
    element.scrollTop = scroll.current.latest ? 0 : row && anchor
      ? element.scrollTop + row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset
      : scroll.current.top + element.scrollHeight - scroll.current.height;
    const latest = scroll.current.latest;
    captureScroll(element);
    if (latest) setSeenEvent(newestEvent);
  }, [entries, filtered, open, newestEvent, visible]);
  useLayoutEffect(() => {
    const id = pendingRecord.current, element = viewport.current;
    if (!open || id === undefined || !element) return;
    const index = filtered.findIndex(entry => entry.id === id);
    if (index < 0) { pendingRecord.current = undefined; return; }
    if (index >= visible) { setVisible(Math.ceil((index + 1) / 100) * 100); return; }
    const row = element.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    if (!row) return;
    element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientHeight / 3;
    captureScroll(element); setAtLatest(element.scrollTop <= 12); setHighlighted(id); pendingRecord.current = undefined;
    // The toast that led here is gone, so the focus moves to the list.
    panel.current?.focus();
  }, [open, filtered, visible]);

  const close = () => {
    if (panel.current?.contains(document.activeElement)) trigger.current?.focus();
    setOpen(false); setCopyResult(undefined);
  };
  const showRecord = (id: number) => { pendingRecord.current = id; setResult("all"); setOpen(true); };
  const showLatest = () => {
    if (viewport.current) viewport.current.scrollTop = 0;
    scroll.current.latest = true; scroll.current.top = 0;
    setAtLatest(true); setSeenEvent(newestEvent);
  };
  const copy = async (id: number, text: string) => {
    try { await navigator.clipboard.writeText(text); setCopyResult({ id, text: "已复制", error: false }); }
    catch { setCopyResult({ id, text: "复制失败，请手动选中复制", error: true }); }
  };

  // Records of an earlier day need the date, and then every row gets it so the columns stay aligned.
  const dated = entries.some(entry => new Date(entry.time).toDateString() !== new Date().toDateString());

  const row = (entry: HistoryMessage) => {
    const context = [entry.context && !entry.text.includes(entry.context) && entry.context, entry.reason].filter(Boolean).join(" · ");
    const full = [entry.operation, entry.context, entry.reason].filter(Boolean).join(" · ");
    const expandable = Boolean(entry.details?.length || entry.reason);
    const expanded = expandable && openDetails.has(entry.id);
    const copied = copyResult?.id === entry.id ? copyResult : undefined;
    const Icon = entry.result === "error" ? ErrorIcon : entry.result === "success" || entry.result === "recovered" ? SuccessIcon : WarningIcon;
    return <div className="message-row" key={entry.id} data-message-id={entry.id} data-expanded={expanded} data-highlighted={highlighted === entry.id}>
      <div className="message-line">
        <Tooltip title={resultLabels[entry.result]}><Icon className="message-icon" data-result={entry.result} aria-label={resultLabels[entry.result]} /></Tooltip>
        <span className="mono message-time" title={`${entry.repeatCount > 1 ? "最近发生：" : ""}${messageTime(entry.time, Date.now(), true)}`}>{messageTime(entry.time, Date.now(), dated)}</span>
        <span className="message-text"><span title={entry.text}>{entry.text}</span>{entry.repeatCount > 1 && <i title={`首次发生：${messageTime(entry.firstTime, Date.now(), true)}`}>×{entry.repeatCount}</i>}</span>
        <span className="message-context" title={full}>{context}</span>
        <span className="mono message-wkc">{entry.wkc?.map((value, index) => <span key={index} data-error={value.actual !== value.expected} title={`实际 ${value.actual} / 期望 ${value.expected}`}>{value.label} {value.actual} / {value.expected}</span>)}</span>
        <Tooltip title={copied ? copied.text : "复制此条消息"}><IconButton className="message-copy" data-copied={Boolean(copied)} aria-label="复制此条消息" onClick={() => void copy(entry.id, copyMessage(entry))}>{copied && !copied.error ? <CheckIcon /> : <CopyIcon />}</IconButton></Tooltip>
        {expandable && <Button className="message-details-toggle" aria-label="消息详情" aria-expanded={expanded} endIcon={<ChevronDownIcon />} onClick={() => toggleDetails(entry.id)}>详情</Button>}
      </div>
      {copied?.error && <div className="message-details" role="alert">{copied.text}</div>}
      {expandable && <Collapse in={expanded} unmountOnExit><div className="message-details"><div>{full}</div>{entry.details?.map((detail, index) => <div key={index}>{detail}</div>)}</div></Collapse>}
    </div>;
  };

  return <>
    {triggerHost && createPortal(<Button ref={trigger} className="message-trigger" variant="text" aria-label={unread ? `消息，${unread} 条未读` : undefined} aria-expanded={open} aria-controls="message-history-panel"
      data-unread={!unread ? undefined : unreadErrors ? "error" : "true"} onClick={() => open ? close() : setOpen(true)} onKeyDown={event => { if (open && event.key === "Escape") { event.stopPropagation(); close(); } }}>{lineIcons.bell}消息</Button>, triggerHost)}
    <section id="message-history-panel" className="message-history" ref={panel} data-open={open} inert={!open} aria-labelledby="message-history-title" tabIndex={-1}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
      <div className="message-history-card">
        <div className="message-history-head">
          <Typography component="h2" id="message-history-title" className="panel-head-title">消息</Typography>
          {entries.length > 0 && <div className="message-filter" role="group" aria-label="消息类型">
            {filters.map(([key, label]) => <Button key={key} aria-pressed={result === key} onClick={() => setResult(key)}>{label}<span data-tone={counts[key] ? key : undefined}>{counts[key]}</span></Button>)}
          </div>}
          <DiagnosticExport collect={collect} onSaved={path => onExported("已导出诊断信息", path)} />
          {entries.length > 0 && <Button className="message-clear" size="small" variant="outlined" aria-label="清空消息" disabled={!entries.length} onClick={() => { messageHistory.clear(); setCopyResult(undefined); showLatest(); }}>清空</Button>}
          <Tooltip title="关闭"><IconButton aria-label="关闭消息" onClick={close} className="close-end" size="small"><CloseIcon fontSize="small" /></IconButton></Tooltip>
        </div>
        {!atLatest && newestEvent > seenEvent && <Button className="message-new" size="small" variant="contained" startIcon={<ArrowUpIcon />} onClick={showLatest}>有新消息</Button>}
        <div ref={viewport} className="message-list" data-dated={dated} onScroll={event => {
          const element = event.currentTarget, latest = element.scrollTop <= 12;
          captureScroll(element);
          setAtLatest(latest);
          if (latest) setSeenEvent(newestEvent);
        }}>
          {!filtered.length && <div className="message-empty"><strong>{entries.length ? "没有匹配的记录" : "暂无消息"}</strong>{entries.length > 0 && "可切换消息类型查看"}</div>}
          {filtered.slice(0, visible).map(row)}
          {filtered.length > visible && <Button fullWidth size="small" onClick={() => setVisible(value => value + 100)}>显示更多记录</Button>}
        </div>
      </div>
    </section>
    <MessageDock entries={entries} messages={messages} onMessagesConsumed={onMessagesConsumed} progress={progress} historyOpen={open} viewing={open && result === "all"} onShowRecord={showRecord} />
  </>;
});

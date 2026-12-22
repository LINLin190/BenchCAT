import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Accordion, AccordionDetails, AccordionSummary, Box, Button, IconButton, Stack, Tooltip, Typography } from "@mui/material";
import { ArrowUpwardRounded, CheckCircleOutlineRounded, CloseRounded, ContentCopyRounded, DeleteOutlineRounded, ErrorOutlineRounded, ExpandMoreRounded, NotificationsNoneRounded, WarningAmberRounded } from "@mui/icons-material";
import { copyMessage, messageHistory, messageTime, resultLabels, type HistoryMessage } from "./messageHistory";
import { MessageDock, type DockMessage, type DockProgress } from "./MessageDock";
import { lineIcons } from "./lineIcons";

// Centred on the 20px title line; Stack resets margins, so the offset is positional.
const statusIcon = { fontSize: 15, position: "relative", top: "2.5px" };

export const MessageHistoryPanel = memo(function MessageHistoryPanel({ messages, onMessagesConsumed, progress }: { messages: readonly DockMessage[]; onMessagesConsumed?: (throughId: number) => void; progress?: DockProgress }) {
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
  const restoreFocus = useRef(false);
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
    if (!open) return;
    const clickAway = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panel.current?.contains(target) || trigger.current?.contains(target)) return;
      close();
    };
    document.addEventListener("pointerdown", clickAway, true);
    return () => document.removeEventListener("pointerdown", clickAway, true);
  }, [open]);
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
  }, [open, filtered, visible]);

  const close = () => { restoreFocus.current = true; setOpen(false); setCopyResult(undefined); };
  const historySettled = (isOpen: boolean) => {
    if (isOpen) {
      restoreFocus.current = false;
      if (!panel.current?.contains(document.activeElement)) panel.current?.focus();
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      // Leave focus on the control selected by an outside click.
      if (document.activeElement === document.body || panel.current?.contains(document.activeElement)) trigger.current?.focus();
    }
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


  const isPlain = (entry: HistoryMessage) => entry.result === "success" && !entry.reason && !entry.wkc?.length && entry.repeatCount <= 1
    && (!entry.context || entry.text.includes(entry.context));
  const detailBox = { px: 1.25, py: 1, bgcolor: "var(--bc-well)", border: "1px solid var(--bc-line-soft)", borderRadius: 1, color: "text.secondary" };
  const detailLines = (entry: HistoryMessage) => entry.details?.map((detail, index) => <Typography key={index} fontSize={11} sx={{ py: 0.125, fontFamily: "inherit", whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.6 }}>{detail}</Typography>);
  const summary = (entry: HistoryMessage) => {
    const text = [entry.operation, entry.context, entry.reason].filter(Boolean).join(" · ");
    return <Stack direction="row" alignItems="center" spacing={1} sx={{ flex: 1, minWidth: 0 }}>
      <Tooltip title={text}><Typography fontSize={11} color="text.secondary" noWrap sx={{ flex: 1, minWidth: 0, lineHeight: 1.6 }}>{text}</Typography></Tooltip>
      {entry.wkc?.map((value, index) => <Tooltip key={index} title={`实际 ${value.actual} / 期望 ${value.expected}`}><Typography className="mono" fontSize={11} color={value.actual !== value.expected ? "error.main" : "text.secondary"} sx={{ flexShrink: 0, whiteSpace: "nowrap" }}>{value.label} {value.actual} / {value.expected}</Typography></Tooltip>)}
      {entry.repeatCount > 1 && <Tooltip title={`首次发生：${messageTime(entry.firstTime, Date.now(), true)}`}><Typography fontSize={10} color="text.secondary" sx={{ flexShrink: 0, px: 0.5, bgcolor: "var(--bc-canvas)", borderRadius: 1 }}>重复 ×{entry.repeatCount}</Typography></Tooltip>}
    </Stack>;
  };

  return <>
    <Tooltip title={open ? "" : "消息历史"}><IconButton className="message-bell" ref={trigger} aria-label={unread ? `消息历史，${unread} 条未读` : "消息历史"} aria-expanded={open} aria-controls="message-history-panel"
      data-unread={!unread ? undefined : unreadErrors ? "error" : "true"} onClick={() => open ? close() : setOpen(true)} onKeyDown={event => {
        if (open && event.key === "Escape") { event.stopPropagation(); close(); }
      }}>{lineIcons.bell}</IconButton></Tooltip>
    <MessageDock entries={entries} messages={messages} onMessagesConsumed={onMessagesConsumed} progress={progress} open={open} onShowRecord={showRecord} onHistorySettled={historySettled}>
    <Box id="message-history-panel" ref={panel} role="region" aria-labelledby="message-history-title" tabIndex={open ? -1 : undefined} onKeyDown={event => {
      if (event.key === "Escape") { event.stopPropagation(); close(); }
    }} sx={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", overflow: "hidden", outline: "none" }}>
      <Stack direction="row" alignItems="center" spacing={0.75} sx={{ px: 2, py: 1.5, borderBottom: 1, borderColor: "var(--bc-line-soft)", flexShrink: 0 }}>
        <Typography id="message-history-title" fontSize={13} fontWeight={600} sx={{ flex: 1, whiteSpace: "nowrap", mr: 0.5 }}>消息历史</Typography>
        <Stack direction="row" spacing={0.25} role="group" aria-label="消息类型" sx={{ height: 30, p: "3px", boxSizing: "border-box", borderRadius: 1, bgcolor: "var(--bc-track)", flexShrink: 0 }}>
          {([['all', '全部'], ['error', '错误'], ['warning', '警告'], ['success', '成功']] as const).map(([key, label]) => <Button key={key} aria-pressed={result === key} onClick={() => setResult(key)} sx={{ minWidth: 56, height: 24, minHeight: 24, px: 0.75, py: 0, borderRadius: 0.75, fontSize: 11.5, lineHeight: "18px", fontWeight: result === key ? 600 : 400, color: result === key ? "text.primary" : "text.secondary", bgcolor: result === key ? "background.paper" : "transparent", boxShadow: result === key ? "0 1px 2px rgba(16,18,22,.12)" : "none", "&:hover": { bgcolor: result === key ? "background.paper" : "transparent", color: "text.primary" } }}>{label}<Box component="span" sx={{ ml: 0.625, minWidth: 12, fontSize: 10.5, fontVariantNumeric: "tabular-nums", color: key === "error" && counts[key] ? "error.main" : key === "warning" && counts[key] ? "warning.main" : key === "success" && counts[key] ? "success.main" : "text.secondary" }}>{counts[key]}</Box></Button>)}
        </Stack>
        <Button aria-label="清空消息历史" disabled={!entries.length} onClick={() => { messageHistory.clear(); setCopyResult(undefined); showLatest(); }} startIcon={<DeleteOutlineRounded sx={{ fontSize: "14px !important" }} />} sx={{ height: 30, minHeight: 30, minWidth: 60, px: 1, py: 0, flexShrink: 0, fontSize: 11.5, lineHeight: "18px", borderRadius: 1, color: "text.secondary", "& .MuiButton-startIcon": { mr: 0.5, ml: 0 }, "&:hover": { color: "error.main", bgcolor: "var(--bc-err-soft)" } }}>清空</Button>
        <Tooltip title="关闭"><IconButton aria-label="关闭消息历史" onClick={close} className="close-end" size="small" sx={{ flexShrink: 0 }}><CloseRounded fontSize="small" /></IconButton></Tooltip>
      </Stack>
      <Box sx={{ position: "relative", flex: 1, minHeight: 0 }}>
        {!atLatest && newestEvent > seenEvent && <Button size="small" variant="contained" startIcon={<ArrowUpwardRounded sx={{ fontSize: "13px !important" }} />} onClick={showLatest} sx={{ position: "absolute", top: 8, left: "50%", transform: "translateX(-50%)", height: 26, fontSize: 11, borderRadius: 1, boxShadow: 2, zIndex: 1 }}>有新消息</Button>}
        <Box ref={viewport} onScroll={event => {
          const element = event.currentTarget, latest = element.scrollTop <= 12;
          captureScroll(element);
          setAtLatest(latest);
          if (latest) setSeenEvent(newestEvent);
        }} sx={{ height: "100%", overflowY: "auto", overflowAnchor: "none", px: 2 }}>
          {!filtered.length && <Stack alignItems="center" justifyContent="center" spacing={1} sx={{ height: "100%", minHeight: 140, color: "text.secondary" }}>
            <NotificationsNoneRounded sx={{ fontSize: 28, color: "var(--bc-ink-4)" }} />
            <Typography fontSize={12}>{entries.length ? "没有匹配的记录" : "暂无消息"}</Typography>
            <Typography fontSize={11}>{entries.length ? "可切换消息类型查看" : "写入记录、错误、警告与恢复记录会显示在这里"}</Typography>
          </Stack>}
          {filtered.slice(0, visible).map(entry => <Box key={entry.id} data-message-id={entry.id} sx={{ py: isPlain(entry) ? 1.25 : 1.5, borderBottom: 1, borderColor: "var(--bc-line-soft)", bgcolor: highlighted === entry.id ? "var(--bc-selected)" : "transparent", transition: "background-color 180ms", userSelect: "text", "& .message-copy": { opacity: 0, pointerEvents: "none" }, "&:hover .message-copy, &:focus-within .message-copy": { opacity: 1, pointerEvents: "auto" } }}>
            <Stack direction="row" spacing={1} alignItems="flex-start">
              <Tooltip title={resultLabels[entry.result]}>{entry.result === "error" ? <ErrorOutlineRounded aria-label="错误" sx={{ color: "error.main", ...statusIcon }} /> : entry.result === "recovered" || entry.result === "success" ? <CheckCircleOutlineRounded aria-label={resultLabels[entry.result]} sx={{ color: "success.main", ...statusIcon }} /> : <WarningAmberRounded aria-label="警告" sx={{ color: "warning.main", ...statusIcon }} />}</Tooltip>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Stack direction="row" alignItems="center" spacing={1}>
                  <Typography fontSize={12} fontWeight={600} sx={{ flex: 1, overflowWrap: "anywhere", lineHeight: 1.6 }}>{entry.text}</Typography>
                  <Tooltip title="复制此条消息"><IconButton className="message-copy" aria-label="复制此条消息" onClick={() => void copy(entry.id, copyMessage(entry))} sx={{ width: 20, height: 20, flexShrink: 0, color: "text.secondary" }}><ContentCopyRounded sx={{ fontSize: 12 }} /></IconButton></Tooltip>
                  <Tooltip title={`${entry.repeatCount > 1 ? '最近发生：' : ''}${messageTime(entry.time, Date.now(), true)}`}><Typography className="mono" fontSize={11} color="text.secondary" sx={{ flexShrink: 0, whiteSpace: "nowrap", lineHeight: 1.6 }}>{messageTime(entry.time, Date.now(), true)}</Typography></Tooltip>
                  {isPlain(entry) && <Button className="message-details-toggle" aria-label="展开消息详情" aria-expanded={openDetails.has(entry.id)} disabled={!entry.details?.length} endIcon={<ExpandMoreRounded />} onClick={() => toggleDetails(entry.id)}>详情</Button>}
                </Stack>
                <Box sx={{ mt: 0.375, "&:empty": { display: "none" } }}>
                  {isPlain(entry) ? openDetails.has(entry.id) && <Box sx={{ mt: 0.75, ...detailBox }}>{detailLines(entry)}</Box> : entry.details?.length ? <Accordion disableGutters elevation={0} sx={{ minWidth: 0, bgcolor: "transparent", "&:before": { display: "none" } }}>
                    <AccordionSummary aria-label="展开消息详情" expandIcon={<ExpandMoreRounded sx={{ fontSize: 13, mr: "-3px" }} />} sx={{ p: 0, minHeight: "24px !important", "& .MuiAccordionSummary-content, & .MuiAccordionSummary-content.Mui-expanded": { my: 0.25, minWidth: 0, gap: 1, alignItems: "center", mr: 0.375 } }}>
                      {summary(entry)}
                      <Typography fontSize={11} color="text.secondary" sx={{ flexShrink: 0 }}>详情</Typography>
                    </AccordionSummary>
                    <AccordionDetails sx={{ mt: 0.5, ...detailBox }}>{detailLines(entry)}</AccordionDetails>
                  </Accordion> : summary(entry)}
                  {copyResult?.id === entry.id && <Typography role="status" fontSize={10} color={copyResult.error ? "error.main" : "text.secondary"} sx={{ display: "block", mt: 0.5 }}>{copyResult.text}</Typography>}
                </Box>
              </Box>
            </Stack>
          </Box>)}
          {filtered.length > visible && <Button fullWidth size="small" sx={{ my: 0.75, height: 28, fontSize: 11 }} onClick={() => setVisible(value => value + 100)}>显示更多记录</Button>}
        </Box>
      </Box>
    </Box>
    </MessageDock>
  </>;
});

import { memo, useEffect, useState, type ReactNode } from "react";
import { Alert, Button, Card, CircularProgress, Stack, Typography } from "@mui/material";
import { BridgeRequestError, bridgeRequest } from "./api";
import { EepromHexView } from "./EepromHexView";
import { type ImageSnapshot } from "./eepromViewModel";
import { messageTime } from "./messageHistory";

type ReadSnapshot = ImageSnapshot & { read_at: string; sii_valid: boolean; category_count?: number; sii_error?: string };

// Keep target bytes attached to the frozen image without issuing another device read.
export const EepromDataView = memo(function EepromDataView({ read, targetId, configEditing, fullRead, readBlocker, safeOpButton, stateError, onDetails }: {
  read?: ReadSnapshot; targetId?: string; configEditing: boolean; fullRead: boolean; readBlocker: string;
  safeOpButton?: ReactNode; stateError?: string; onDetails?: () => void;
}) {
  const [picked, setSource] = useState<"read" | "target">();
  // With no device bytes yet the chosen file fills the view.
  const source = !targetId ? "read" : picked ?? (read ? "read" : "target");
  const [snapshot, setSnapshot] = useState<{ id: string; image?: ImageSnapshot; error?: string }>();
  useEffect(() => {
    if (!targetId) return;
    let cancelled = false;
    void bridgeRequest<ImageSnapshot>("eeprom_target_data", { target_id: targetId }).then(image => {
      if (!cancelled) setSnapshot({ id: targetId, image });
    }).catch(error => {
      if (!cancelled) setSnapshot({ id: targetId, error: error instanceof BridgeRequestError ? error.message : "无法读取目标镜像，请重新选择文件" });
    });
    return () => { cancelled = true; };
  }, [targetId]);
  useEffect(() => setSource(undefined), [read]);
  const target = snapshot?.id === targetId ? snapshot?.image : undefined;
  const targetError = snapshot?.id === targetId ? snapshot?.error : undefined;
  const displayed = source === "read" ? read : target;
  const stateNotice = (safeOpButton || stateError) && <div className="eeprom-state-notice">
    <Typography variant="caption" color="text.secondary" className={stateError && "failed-text"} role={stateError ? "alert" : undefined}>{stateError || readBlocker}</Typography>
    {safeOpButton}
  </div>;

  return <Card className={`eeprom-data${displayed?.data ? " eeprom-data-loaded" : ""}`} variant="outlined">
    {/* The heading also carries the byte tools, so the table starts one row earlier. */}
    <EepromHexView heading={<>
      <Typography component="h2" sx={{ flexShrink: 0 }}>HEX 数据</Typography>
      <Stack direction="row" className="eeprom-data-switch" role="group" aria-label="HEX 数据来源" sx={{ flexShrink: 0 }}>
        <Button size="small" color="inherit" aria-pressed={source === "read"} onClick={() => setSource("read")}>从站读取</Button>
        <Button size="small" color="inherit" aria-pressed={source === "target"} disabled={!target} onClick={() => setSource("target")}>目标镜像</Button>
      </Stack>
      {targetId && !target && !targetError && <CircularProgress size={14} />}
      {displayed && <Typography variant="caption" color="text.secondary" noWrap sx={{ ml: 0.5 }}>{source === "read" && read
        ? `${read.size} B · 读取于 ${messageTime(Date.parse(read.read_at))} · ${read.sii_valid ? `${read.category_count ?? 0} 个 SII 类别` : fullRead ? "SII 无法解析" : "SII 在当前范围内未解析"}`
        : `${target?.size} B · ${configEditing ? "编辑前的镜像" : "当前待写入镜像"}`}</Typography>}
      {source === "read" && read && onDetails && <Button size="small" className="eeprom-read-details" onClick={onDetails}>详情</Button>}
    </>} error={targetError ?? (displayed?.data ? stateError : undefined)} data={displayed?.data} readBlocker={readBlocker} readNotice={stateNotice} comparisonData={source === "target" ? read?.data : target?.data} target={source === "target"} />
  </Card>;
});

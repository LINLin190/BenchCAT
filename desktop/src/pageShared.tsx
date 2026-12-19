import type { ReactNode } from "react";
import { Box, Stack, Typography } from "@mui/material";
import { DeveloperBoardRounded } from "@mui/icons-material";
import { hex, type EsiDevice, type SlaveInfo } from "./types";

export function slaveIdentityKey(slave?: SlaveInfo): string {
  if (!slave) return "none";
  const identity = slave.identity;
  return [slave.position, identity.vendor_id, identity.product_code, identity.revision, identity.serial_number, slave.configured_address ?? ""].join(":");
}

export function slaveDisplayName(slave: SlaveInfo): string {
  return slave.product_model || slave.name;
}

export function esiDeviceDisplayName(device: EsiDevice): string {
  return device.type_name || device.name;
}

export function esiDeviceSelectionLabel(device: EsiDevice, devices: EsiDevice[]): string {
  const name = esiDeviceDisplayName(device) || "—";
  const duplicate = devices.filter(item => (esiDeviceDisplayName(item) || "—") === name).length > 1;
  return duplicate ? `${name} · Rev ${hex(Number(device.revision ?? device.revision_number ?? 0), 8)}` : name;
}

export function PageTitle({ title, subtitle, actions }: { title: string; subtitle: string; actions?: ReactNode }) {
  return (
    <Stack direction="row" alignItems="center" justifyContent="space-between" gap={2} sx={{ mb: 1.25 }}>
      <Box>
        <Typography variant="h5" fontWeight={750}>{title}</Typography>
        {subtitle && <Typography variant="body2" color="text.secondary" sx={{ mt: 0.2 }}>{subtitle}</Typography>}
      </Box>
      {actions && <Stack direction="row" gap={1}>{actions}</Stack>}
    </Stack>
  );
}

/** 16x14 device image from the ESI file, shown at its native size like the TwinCAT I/O tree.
 *  Without a matching XML a neutral chip glyph keeps names aligned. */
export function EsiIcon({ icon, title }: { icon?: string; title?: string }) {
  return icon
    ? <img className="esi-icon" src={`data:image/bmp;base64,${icon}`} alt="" title={title} width={16} height={14} />
    : <span className="esi-icon esi-icon-empty" title={title}><DeveloperBoardRounded /></span>;
}

export function EmptyState({ text }: { text: string }) {
  return (
    <Box className="empty-state">
      <Stack alignItems="center" spacing={1}>
        <DeveloperBoardRounded />
        <Typography variant="body2" color="text.secondary">{text}</Typography>
      </Stack>
    </Box>
  );
}

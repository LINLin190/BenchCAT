import type { ReactNode } from "react";
import { Alert, Box, Card, CardContent, Collapse, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Typography } from "@mui/material";
import { CardHeading, useDisclosure } from "./OverviewDisclosure";
import { decodeEscHardware, decodeEscInfo, hardwareFamily } from "./escHardware";
import type { SlaveInfo } from "./types";

const DISPLAY_FIELD_NAMES: Record<string, string> = {
  CHIPMODE: "ChipMode",
  EEPROM_SIZE_STRAP: "EEPROM Size",
  TX_SHIFT_STRAP: "TX_Shift",
  LINK_POL_STRAP_MII: "MII_LinkPOL",
};

/** ESC identification from the scanned 0x0000–0x0009 and 0x0E00–0x0E07 snapshot. */
export function EscHardwareCard({ slave, profile, modelControl, modelNote, identity }: { slave: SlaveInfo; profile: string; modelControl?: ReactNode; modelNote?: ReactNode; identity?: ReactNode }) {
  const disclosure = useDisclosure("详情", "esc-hardware-details");
  const decoded = slave.esc_hardware ? decodeEscHardware(profile, slave.esc_hardware) : undefined;
  const info = decodeEscInfo(slave.esc_info);
  const details = [...info, ...(decoded?.fields.filter((field) => !field.reserved) ?? [])];
  const eepromSize = decoded?.fields.find((field) => field.name === "EEPROM_SIZE_STRAP" || field.name === "E2PSIZE");
  return <>
    <Card variant="outlined" className="ov-diagnostic-card">
    <CardContent className="ov-card-body">
      <div className="ov-card-summary">
      <CardHeading title="设备与硬件" />
      {identity}
      <Typography className="ov-section-title">ESC 硬件信息</Typography>
      {hardwareFamily(profile) !== profile && <Typography variant="caption" color="text.secondary">按 {hardwareFamily(profile)} 兼容定义解析</Typography>}
      <Box className="kv-compact">
        {modelControl && <>
          <Typography className="section-label ov-esc-model-label">ESC 型号</Typography>
          <Box className="ov-model-control">{modelControl}</Box>
        </>}
        {/* SPRUIZ1B §26.1.2 and Table 26-2 specify the fixed IP core configuration. */}
        {profile === "F28P65" ? <>
          <Typography className="section-label">Product ID</Typography>
          <Typography variant="body2" className="mono ov-strong">{decoded?.value ?? "—"}</Typography>
          <Typography className="section-label">端口 0 · 1</Typography>
          <Typography variant="body2" className="mono ov-strong">MII</Typography>
          <Typography className="section-label">PDI · DC</Typography>
          <Typography variant="body2" className="mono ov-strong">16 位异步 · 64 位</Typography>
          <Typography className="section-label">FMMU · SM · RAM</Typography>
          <Typography variant="body2" className="mono ov-strong">{info.length ? `${info[3].value} · ${info[4].value} · ${info[5].value} KB` : "8 · 8 · 16 KB"}</Typography>
        </> : decoded && <>
          <Typography className="section-label">{decoded.family === "ET1100" ? "Product ID" : "Chip ID"}</Typography>
          <Typography variant="body2" className="mono ov-strong">{decoded.chipId}</Typography>
          <Typography className="section-label">芯片版本</Typography>
          <Typography variant="body2" className="mono ov-strong">{decoded.revision}</Typography>
          <Typography className="section-label">Strap</Typography>
          <Typography variant="body2" className="mono ov-strong">{decoded.strap}</Typography>
          {eepromSize && <>
            <Typography className="section-label">EEPROM 容量引脚</Typography>
            <Typography variant="body2" className="mono ov-strong">{eepromSize.meaning.replace("EEPROM 容量范围 ", "")}</Typography>
          </>}
        </>}
      </Box>
      {modelNote}
      {!decoded ? <Alert severity={slave.esc_hardware_error ? "warning" : "info"} sx={{ mt: 1 }}>
          {slave.esc_hardware_error ? "无法读取硬件信息，可重新扫描" : "无硬件信息"}
        </Alert> : null}
      </div>
      {details.length > 0 && <div className="ov-card-tail">
        {decoded && <div className="ov-raw-row">
          <Typography variant="caption" className="mono">0x0E00–0x0E07</Typography>
          <Typography variant="body2" className="mono ov-strong ov-hexline">{decoded.bytes.join(" ")}</Typography>
        </div>}
        {disclosure.button}
      </div>}
    </CardContent>
    </Card>
      {details.length > 0 && <Collapse className="ov-details" in={disclosure.expanded} id={disclosure.controls} unmountOnExit>
        <Card variant="outlined"><CardContent>
          <Typography className="ov-section-title">ESC 硬件信息</Typography>
          <TableContainer sx={{ mt: 0.75 }}>
            <Table size="small" className="overview-data-table ov-detail-table">
              <colgroup><col style={{ width: 148 }} /><col style={{ width: 180 }} /><col style={{ width: 148 }} /><col /></colgroup>
              <TableHead><TableRow>{["地址", "名称", "值", "说明"].map((label) => <TableCell key={label} scope="col">{label}</TableCell>)}</TableRow></TableHead>
              <TableBody>
                {details.map((field) => (
                  <TableRow key={`${field.location}-${field.name}`} hover>
                    <TableCell className="mono ov-col-bit ov-nowrap">{field.location}</TableCell>
                    <TableCell>{DISPLAY_FIELD_NAMES[field.name] ?? field.name}</TableCell>
                    <TableCell className="mono ov-col-num">{field.value}</TableCell>
                    <TableCell className="ov-col-text">{field.meaning}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </CardContent></Card>
      </Collapse>}
  </>;
}

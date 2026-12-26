import { Box, Button, Card, CardContent, Collapse, Divider, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Typography } from "@mui/material";
import { useDisclosure } from "./OverviewDisclosure";
import { decodeEepromStatus, eepromDiagnostics } from "./eepromDiagnostics";
import type { SlaveInfo } from "./types";

/** The bit position leads the decoded field; the description column owns the flexible width. */
const BIT_TABLE_COLUMNS = ["位", "名称", "值", "说明"];

function HeadRow({ labels }: { labels: string[] }) {
  return (
    <TableHead>
      <TableRow>{labels.map((label) => <TableCell key={label} scope="col">{label}</TableCell>)}</TableRow>
    </TableHead>
  );
}

export function EepromTag({ slave }: { slave: SlaveInfo }) {
  const { tag } = eepromDiagnostics(slave);
  return <span className="status-text" data-tone={tag.tone}><span className="led" data-tone={tag.tone} />EEPROM {tag.text}</span>;
}

export function OverviewEeprom({ slave, profile, disabled, onFlash, onReset }: {
  slave: SlaveInfo; profile: string; disabled?: boolean; onFlash?: () => void; onReset?: () => void;
}) {
  const { family, prefix, type, read, crc, load, info, rows, tag, action } = eepromDiagnostics(slave, profile);
  const status = decodeEepromStatus(slave.eeprom_status, family);
  const disclosure = useDisclosure("详情", "eeprom-details");
  const checks = { "EEPROM 类型": type, "EEPROM 读取": read, "EEPROM 加载": load, "XML 设备信息": info, "CRC 校验": crc };

  return <>
    <Card variant="outlined" className="ov-diagnostic-card">
      <CardContent className="ov-card-body">
        <div className="ov-card-summary">
          <Box className="panel-head ov-eeprom-head">
            <Typography variant="h6" className="panel-head-title">EEPROM 诊断</Typography>
            {/* The checks below already say so when everything is fine. */}
            {tag.tone !== "ok" && <span className="status-text" data-tone={tag.tone}><span className="led" data-tone={tag.tone} />{tag.text}</span>}
            {action && <Button size="small" variant="outlined" disabled={action === "复位 ESC" && disabled}
              onClick={action === "复位 ESC" ? onReset : onFlash}>{action}</Button>}
          </Box>
          <Typography className="ov-section-title">加载检查</Typography>
          <div>
            {Object.entries(checks).map(([label, check]) => <div className="kv-identity ov-check" key={label}>
              <span className="section-label">{label}</span>
              <span className="ov-result" data-tone={check.tone}>
                {check !== type && check.text !== "—" && <i className="led" data-tone={check.tone} />}{check.text}
              </span>
              <span className={check.note?.startsWith("0x") ? "mono" : undefined} data-tone={check.tone === "ok" ? undefined : check.tone} title={check.note}>{check.note}</span>
            </div>)}
          </div>
          <Divider sx={{ my: 1.5 }} />
          <Typography className="ov-section-title">配置对照</Typography>
          <div>
            <div className="kv-identity ov-config">{["配置", "EEPROM", "寄存器值", "说明"].map(label => <span key={label}>{label}</span>)}</div>
            {rows.map(row => <div className="kv-identity ov-config" key={row.address}>
              <span className="section-label">{row.name} <small className="mono">{row.address}</small></span>
              <span className="mono ov-strong">{row.value}</span>
              <span className="mono ov-strong" data-tone={row.different ? "warn" : undefined}>{row.current}</span>
              <span title={row.note}>{row.note}</span>
            </div>)}
          </div>
        </div>
        <div className="ov-card-tail">
          <Box className="ov-raw-row">
            <Typography variant="caption" className="mono">0x0000–0x000F</Typography>
            <Typography variant="body2" className="mono ov-strong ov-hexline">
              {prefix ? prefix.raw.split(" ").map((byte, index) =>
                <span key={index} data-tone={index === 14 && crc.text === "错误" ? "err" : undefined}>{index ? " " : ""}{byte}</span>) : "—"}
            </Typography>
          </Box>
          {disclosure.button}
        </div>
      </CardContent>
    </Card>
    {/* Detail: the prefix word decode and the control/status bit fields. */}
    <Collapse className="ov-details" in={disclosure.expanded} id={disclosure.controls} unmountOnExit>
      <Card variant="outlined"><CardContent className="ov-eeprom-details">
        {prefix && <section>
          <Typography className="ov-section-title">配置区 · 前 16 B</Typography>
          <TableContainer>
            <Table size="small" className="overview-data-table ov-detail-table">
              <colgroup><col style={{ width: 148 }} /><col style={{ width: 180 }} /><col /></colgroup>
              <HeadRow labels={["字地址", "值", "说明"]} />
              <TableBody>
                {prefix.words.map((row) => (
                  <TableRow key={row.word} hover>
                    <TableCell className="mono ov-nowrap">{row.word}</TableCell>
                    <TableCell className="mono ov-nowrap">{row.value}</TableCell>
                    <TableCell className="ov-col-text">{row.parse}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </section>}
        {status && <section>
          <Typography className="ov-section-title">控制 / 状态 · 0x0502–0x0503 · {status.raw}</Typography>
          <TableContainer>
            <Table size="small" className="overview-data-table ov-detail-table">
              <colgroup><col style={{ width: 148 }} /><col style={{ width: 180 }} /><col style={{ width: 92 }} /><col /></colgroup>
              <HeadRow labels={BIT_TABLE_COLUMNS} />
              <TableBody>
                {status.fields.map((field) => (
                  <TableRow key={field.bits} className={field.error ? "ov-row-error" : undefined}>
                    <TableCell className="mono ov-col-bit">{field.bits}</TableCell>
                    <TableCell>{field.name}</TableCell>
                    <TableCell className="mono ov-col-num">{field.binary}</TableCell>
                    <TableCell className="ov-col-text">
                      {field.description}
                      {field.detail ? <Typography component="span" variant="caption" color="text.secondary">（{field.detail}）</Typography> : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </section>}
      </CardContent></Card>
    </Collapse>
  </>;
}

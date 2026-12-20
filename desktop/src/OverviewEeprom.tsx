import { Alert, Box, Card, CardContent, Collapse, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Typography } from "@mui/material";
import { CardHeading, useDisclosure } from "./OverviewDisclosure";
import { decodeEepromPrefix, decodeEepromStatus, type EepromFamily } from "./eepromDiagnostics";
import { hardwareFamily } from "./escHardware";
import type { SlaveInfo } from "./types";

/** The EEPROM prefix words share the ESC register numbering, so the profile picks them. */
function eepromFamily(profile: string): EepromFamily {
  const family = hardwareFamily(profile);
  return family === "LAN9252" || family === "LAN9253" || family === "F28P65" ? family : "ET1100";
}

/** The bit position leads the decoded field; the description column owns the flexible width. */
const BIT_TABLE_COLUMNS = ["位", "名称", "值", "说明"];

function HeadRow({ labels }: { labels: string[] }) {
  return (
    <TableHead>
      <TableRow>{labels.map((label) => <TableCell key={label} scope="col">{label}</TableCell>)}</TableRow>
    </TableHead>
  );
}

/**
 * EEPROM diagnostics. Collapsed it answers the two questions an operator actually has: what the
 * configuration bytes say (0x0140 / 0x0150) and what the control/status register reports right
 * now. Expanding adds the full sixteen-byte word decode and the control/status bit fields.
 */
export function OverviewEeprom({ slave, profile }: { slave: SlaveInfo; profile: string }) {
  const status = decodeEepromStatus(slave.eeprom_status);
  const prefix = decodeEepromPrefix(slave.eeprom_prefix, eepromFamily(profile), { pdi: slave.pdi_type, pdiConfig: slave.pdi_config });
  const disclosure = useDisclosure("详情", "eeprom-details");

  return (
    <Card variant="outlined" className="ov-diagnostic-card">
      <CardContent className="ov-card-body">
        <div className="ov-card-summary">
        <CardHeading title="EEPROM 诊断" />
        {slave.sii_status === "blank" ? <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>EEPROM 未烧录，可在“EEPROM”页读取或烧录</Typography>
          : slave.sii_error && <Alert severity="warning" sx={{ mb: 1 }}>EEPROM 信息读取不完整，仍可在“EEPROM”页读取原始数据</Alert>}
        <div className="ov-eeprom-pair">
          <section>
            <Typography className="ov-section-title">配置区 · 前 16 字节</Typography>
            {!prefix ? <Alert severity={slave.eeprom_prefix_error ? "warning" : "info"} sx={{ mt: 0.75 }}>{slave.eeprom_prefix_error ? "无法读取 EEPROM 配置区" : "无可用 EEPROM 数据"}</Alert> : <>
              <Box className="ov-raw-row" sx={{ mt: 0.75 }}>
                <Typography variant="caption" color="text.secondary">0000:</Typography>
                <Typography variant="body2" className="mono ov-hexline">{prefix.raw}</Typography>
              </Box>
              <TableContainer sx={{ mt: 0.75 }}>
                <Table size="small" className="overview-data-table ov-pair-table">
                  <TableBody>
                    {prefix.rows.map((row) => (
                      <TableRow key={row.register} hover>
                        <TableCell><span className="ov-pdi-name">{row.name}</span><Typography component="span" variant="caption" color="text.secondary" className="mono">（{row.register}）</Typography></TableCell>
                        <TableCell className="ov-col-text">
                          <Typography component="span" variant="body2" className="mono ov-strong">{row.value}</Typography>
                          {row.headline ? <Typography component="span" variant="body2" color="text.secondary"> · {row.headline}</Typography> : null}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </>}
          </section>
          <section>
            <Typography className="ov-section-title">控制 / 状态 · 0x0502–0x0503</Typography>
            {!status ? <Alert severity={slave.eeprom_status_error ? "warning" : "info"} sx={{ mt: 0.75 }}>{slave.eeprom_status_error ? "无法读取 EEPROM 状态" : "无可用寄存器数据"}</Alert> : <>
              <Box className="ov-raw-row" sx={{ mt: 0.75 }}>
                <Typography variant="caption" color="text.secondary">值</Typography>
                <Typography variant="body2" className="mono ov-strong">{status.raw}</Typography>
                <Typography variant="caption" color="text.secondary">BIN</Typography>
                <Typography variant="body2" className="mono ov-binary">{status.binary}</Typography>
              </Box>
              <TableContainer sx={{ mt: 0.75 }}>
                <Table size="small" className="overview-data-table ov-pair-table">
                  <TableBody>
                    {status.summary.map((field) => (
                      <TableRow key={field.bits} hover className={field.error ? "ov-row-error" : undefined}>
                        <TableCell>{field.name}</TableCell>
                        <TableCell className="ov-col-text">{field.description}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </>}
          </section>
        </div>
        </div>
        <span className="ov-card-tail">{disclosure.button}</span>
        {/* Detail: the prefix word decode and the control/status bit fields. */}
        <Collapse in={disclosure.expanded} id={disclosure.controls} unmountOnExit>
          <div className="ov-eeprom-details">
            {prefix && <section>
              <Typography variant="caption" className="mono ov-group-title">配置区 · 前 16 字节解析</Typography>
              <TableContainer>
                <Table size="small" className="overview-data-table ov-word-table">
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
              <Typography variant="caption" className="mono ov-group-title">控制 / 状态 · 0x0502–0x0503 · <b>{status.raw}</b></Typography>
              <TableContainer>
                <Table size="small" className="overview-data-table">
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
          </div>
        </Collapse>
      </CardContent>
    </Card>
  );
}

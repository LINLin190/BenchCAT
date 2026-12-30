import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Box, Button, Stack, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography } from "@mui/material";
import { hex } from "./types";
import { compareSnapshots, imageBytes } from "./eepromViewModel";

const PAGE_BYTES = 512;

/** Keep large EEPROM images readable without mounting thousands of table rows. */
export const EepromHexView = memo(function EepromHexView({ heading, error, data, comparisonData, target, readBlocker, readNotice }: { heading: ReactNode; error?: string; data?: string; comparisonData?: string; target?: boolean; readBlocker: string; readNotice?: ReactNode }) {
  const bytes = useMemo(() => imageBytes(data), [data]);
  const comparison = useMemo(() => imageBytes(comparisonData), [comparisonData]);
  const [page, setPage] = useState(0);
  const [address, setAddress] = useState("");
  const [addressError, setAddressError] = useState("");
  const [copyMessage, setCopyMessage] = useState("");
  const [highlight, setHighlight] = useState<number>();
  const tableRef = useRef<HTMLDivElement>(null);
  const lastPage = Math.max(0, Math.ceil(bytes.length / PAGE_BYTES) - 1);
  const currentPage = Math.min(page, lastPage);
  const start = currentPage * PAGE_BYTES;
  const end = Math.min(start + PAGE_BYTES, bytes.length);
  const rowOffsets = Array.from({ length: Math.ceil((end - start) / 16) }, (_, index) => start + index * 16);

  // The page and address stay, so both sources can be compared at the same place.
  useEffect(() => { setAddressError(""); setCopyMessage(""); }, [data]);

  // Bring the addressed byte into view even near the bottom of a page.
  useLayoutEffect(() => {
    if (!tableRef.current) return;
    tableRef.current.querySelector(".eeprom-hex-highlight")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    setCopyMessage("");
  }, [currentPage, highlight]);

  /** Addresses are byte offsets; unprefixed input follows the hex column. */
  const jump = () => {
    const input = address.trim();
    const offset = /^(?:0x)?[0-9a-f]+$/i.test(input) ? Number.parseInt(input.replace(/^0x/i, ""), 16) : NaN;
    if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) {
      setAddressError(`请输入 ${hex(0)}–${hex(Math.max(0, bytes.length - 1))} 内的字节地址`);
      return;
    }
    if (highlight === offset && currentPage === Math.floor(offset / PAGE_BYTES)) {
      tableRef.current?.querySelector(".eeprom-hex-highlight")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    setPage(Math.floor(offset / PAGE_BYTES)); setHighlight(offset); setAddressError("");
  };

  const { differing, ranges } = useMemo(() => compareSnapshots(comparison, bytes), [comparison, bytes]);
  const next = ranges.find(range => range.offset >= (highlight === undefined ? start : highlight + 1))?.offset;
  const previous = ranges.filter(range => range.offset < (highlight ?? start)).at(-1)?.offset;
  const turnTo = (to: number) => { setPage(to); setHighlight(undefined); };
  const go = (offset: number) => { setPage(Math.floor(offset / PAGE_BYTES)); setHighlight(offset); setAddress(""); setAddressError(""); };

  /** Copy only the displayed byte range and report clipboard errors locally. */
  const copyPage = async () => {
    try { await navigator.clipboard.writeText(bytes.slice(start, end).join(" ")); setCopyMessage("已复制当前页"); }
    catch { setCopyMessage("复制失败，请手动选中复制"); }
  };

  if (!bytes.length) return <><Stack direction="row" alignItems="center" gap={1} className="eeprom-data-heading">{heading}</Stack>{error && <Alert severity="error">{error}</Alert>}
    <Box className="eeprom-hex-empty"><Typography fontWeight={600}>尚未读取 EEPROM</Typography>{readNotice || (readBlocker && <Typography variant="body2" color="text.secondary">{readBlocker}</Typography>)}</Box></>;

  return <Box className="eeprom-hex-view">
    <Stack direction="row" alignItems="center" gap={1} className="eeprom-data-heading eeprom-hex-tools">
      {heading}
      <Typography variant="caption" color={addressError ? "error" : "text.secondary"} noWrap sx={{ flex: 1, textAlign: "right" }}>{addressError || copyMessage || (highlight !== undefined && highlight >= bytes.length && `${hex(highlight, 5)} 超出当前数据`)}</Typography>
      <TextField size="small" placeholder="字节地址" value={address} error={Boolean(addressError)} onChange={(event) => { setAddress(event.target.value); setAddressError(""); }} onKeyDown={(event) => { if (event.key === "Enter") jump(); }} inputProps={{ className: "mono", "aria-label": "字节地址（HEX）" }} sx={{ width: 92, flexShrink: 0 }} />
      <Button size="small" variant="outlined" className="eeprom-hex-jump" onClick={jump}>跳转</Button>
      <Button size="small" className="text-action-end" onClick={() => void copyPage()}>复制当前页</Button>
    </Stack>
    {error && <Alert severity="error">{error}</Alert>}
    <TableContainer ref={tableRef} className="eeprom-hex-table">
      <Table stickyHeader size="small" aria-label="EEPROM 原始字节">
        {/* Fixed byte columns leave the remaining space to readable ASCII text. */}
        <colgroup><col style={{ width: 88 }} />{Array.from({ length: 16 }, (_, index) => <col key={index} />)}<col style={{ width: 192 }} /></colgroup>
        <TableHead><TableRow><TableCell>字节地址</TableCell>{Array.from({ length: 16 }, (_, index) => <TableCell key={index}>{index.toString(16).toUpperCase().padStart(2, "0")}</TableCell>)}<TableCell>ASCII</TableCell></TableRow></TableHead>
        <TableBody>{rowOffsets.map(offset => {
          const row = bytes.slice(offset, Math.min(offset + 16, end));
          const differs = (column: number) => comparison[offset + column] !== undefined && row[column] !== undefined && comparison[offset + column] !== row[column];
          return <TableRow key={offset} hover><TableCell>{hex(offset, 5)}</TableCell>{Array.from({ length: 16 }, (_, column) => <TableCell key={column} title={differs(column) ? target ? `从站 ${comparison[offset + column]} → 文件 ${row[column]}` : `从站 ${row[column]} → 文件 ${comparison[offset + column]}` : undefined} className={[offset + column === highlight ? "eeprom-hex-highlight" : "", differs(column) ? "value-different" : ""].join(" ")}>{row[column] ?? ""}</TableCell>)}<TableCell>{row.map((byte) => { const value = Number.parseInt(byte, 16); return value >= 0x20 && value <= 0x7E ? String.fromCharCode(value) : "."; }).join("")}</TableCell></TableRow>;
        })}</TableBody>
      </Table>
    </TableContainer>
    <Stack direction="row" alignItems="center" gap={1} className="eeprom-hex-pagination">
      <Typography variant="caption" className="mono" color="text.secondary">{hex(start, 5)}–{hex(end - 1, 5)} · 共 {bytes.length} B</Typography>
      {differing > 0 && <>
        <Typography variant="caption" sx={{ ml: 2 }}>{differing} B 和{target ? "从站" : "文件"}不同</Typography>
        <Button size="small" disabled={previous === undefined} onClick={() => go(previous!)}>上一处</Button>
        <Button size="small" disabled={next === undefined} onClick={() => go(next!)}>下一处</Button>
      </>}
      <Box sx={{ flex: 1 }} />
      <Button size="small" disabled={currentPage === 0} onClick={() => turnTo(currentPage - 1)}>上一页</Button>
      <Typography variant="caption">{currentPage + 1} / {lastPage + 1}</Typography>
      <Button size="small" className="text-action-end" disabled={currentPage === lastPage} onClick={() => turnTo(currentPage + 1)}>下一页</Button>
    </Stack>
  </Box>;
});

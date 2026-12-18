import type { FormEvent } from "react";
import { Button, TextField } from "@mui/material";
import { entryHex, integerKind, parseDraft, type ValueSpec } from "./valueCodec";

export function ValueEditor({ spec, draft, error, writing, label, hint, onChange, onWrite, onCancel }: {
  spec?: ValueSpec;
  draft: string;
  error?: string;
  writing?: boolean;
  label: string;
  hint?: string;
  onChange: (value: string) => void;
  onWrite: (event: FormEvent) => void;
  onCancel: () => void;
}) {
  const bits = spec?.bit_length ?? 0;
  const kind = spec && integerKind(spec);
  const parsed = kind && spec && [8, 16, 32].includes(bits) ? parseDraft(draft, spec) : undefined;
  const raw = parsed && "raw" in parsed ? parsed.raw : undefined;

  return <form className="value-editor-controls" onSubmit={onWrite}
    onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onCancel(); } }}>
    <TextField className="value-editor-input" data-text={!spec || undefined} size="small" autoFocus
      value={draft} error={Boolean(error)} disabled={writing}
      inputProps={{ className: "mono", "aria-label": label }}
      onFocus={(event) => (event.target as HTMLInputElement).select()}
      onChange={(event) => onChange(event.target.value)} />
    <Button type="submit" size="small" variant="contained" disabled={writing}>写入</Button>
    <Button type="button" size="small" variant="text" onClick={onCancel}>取消</Button>
    {/* Edge labels keep the bit boxes vertically aligned with the input. */}
    {parsed && <div className="value-bit-groups">
      <span className="mono value-bit-label">{bits - 1}</span>
      {Array.from({ length: bits / 4 }, (_, group) => {
        const highest = bits - 1 - group * 4;
        return <div className="value-bits" key={highest}>{Array.from({ length: 4 }, (_, offset) => {
          const bit = highest - offset;
          const mask = 1n << BigInt(bit);
          const on = raw !== undefined && Boolean(raw & mask);
          return <button className="mono value-bit" type="button" key={bit} title={`第 ${bit} 位`} aria-label={`第 ${bit} 位`} aria-pressed={on}
            disabled={raw === undefined || writing}
            onClick={() => {
              if (raw === undefined) return;
              const next = raw ^ mask;
              onChange(/^0x/i.test(draft.trim()) ? entryHex(next, bits)
                : (kind === "signed" ? BigInt.asIntN(bits, next) : next).toString());
            }}>{raw === undefined ? "—" : on ? "1" : "0"}</button>;
        })}</div>;
      })}
      <span className="mono value-bit-label">0</span>
    </div>}
    <span className="value-editor-hint" data-error={Boolean(error)} role={error ? "alert" : undefined}>
      {error ?? hint ?? "十进制或 0x 十六进制 · Enter 写入 · Esc 取消"}
    </span>
  </form>;
}

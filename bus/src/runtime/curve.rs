use super::{cycle::Cycle, CycleEvent, REPORT_INTERVAL};
use crate::transport::TransportError;
use serde::Deserialize;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Direction { Rx, Tx }

#[derive(Deserialize)]
pub struct CurveVariable {
    pub position: i64,
    pub direction: Direction,
    pub index: u16,
    pub subindex: u8,
    pub bit_offset: u32,
}

struct Field {
    variable: CurveVariable,
    offset: usize,
    bits: u16,
}

fn read_bits(image: &[u8], offset: usize, bits: u16) -> Option<u64> {
    let bytes = image.get(offset / 8..(offset + usize::from(bits)).div_ceil(8))?;
    // An unaligned 64-bit value can occupy nine bytes.
    let mut raw = [0u8; 16];
    raw[..bytes.len()].copy_from_slice(bytes);
    Some((u128::from_le_bytes(raw) >> (offset % 8)) as u64 & (u64::MAX >> (64 - bits)))
}

pub struct CurveBatch {
    pub revision: u64,
    pub anchor_us: u64,
    pub period_us: u64,
    pub widths: [Option<u16>; 4],
    pub fault: Option<i64>,
    pub fault_us: Option<u64>,
    pub data: Vec<u8>,
    pub head: usize,
    recycle: Sender<Vec<u8>>,
}

impl Drop for CurveBatch {
    fn drop(&mut self) {
        self.data.clear();
        let _ = self.recycle.send(std::mem::take(&mut self.data));
    }
}

pub(super) struct Recorder {
    fields: Vec<Field>,
    start: Instant,
    next_report: Instant,
    batch: CurveBatch,
    spare: Receiver<Vec<u8>>,
    pub(super) gap: bool,
    last_sent: Option<Instant>,
}

impl Recorder {
    pub fn new(revision: u64, variables: Vec<CurveVariable>) -> Result<Option<Box<Self>>, TransportError> {
        if variables.is_empty() { return Ok(None) }
        if variables.len() > 4 || variables.iter().any(|v| v.index == 0) {
            return Err(TransportError::failed("最多选择 4 个有效变量"));
        }
        // Allocate off the bus thread. A stalled writer can hold up to a minute of rows.
        let (recycle, spare) = mpsc::channel();
        let capacity = (9 + 8 * variables.len()) * 60_000;
        for _ in 0..2 { recycle.send(Vec::with_capacity(capacity)).unwrap(); }
        static ORIGIN: OnceLock<(Instant, u64)> = OnceLock::new();
        let (start, anchor_us) = *ORIGIN.get_or_init(|| (
            Instant::now(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_micros() as u64,
        ));
        Ok(Some(Box::new(Self {
            fields: variables.into_iter().map(|variable| Field { variable, offset: 0, bits: 0 }).collect(),
            start, next_report: Instant::now() + REPORT_INTERVAL, gap: true, spare, last_sent: None,
            batch: CurveBatch {
                revision, anchor_us, period_us: 0, widths: [None; 4], fault: None, fault_us: None,
                data: Vec::with_capacity(capacity), head: 0, recycle,
            },
        })))
    }

    pub fn bind(&mut self, cycle: &Cycle) {
        self.batch.period_us = cycle.period.as_micros() as u64;
        for (i, field) in self.fields.iter_mut().enumerate() {
            let v = &field.variable;
            let Some(layout) = cycle.curve_layout(v.position) else { field.bits = 0; continue };
            let direction = match v.direction { Direction::Rx => &layout.output, Direction::Tx => &layout.input };
            let entry = direction.iter().flat_map(|d| &d.entries)
                .filter(|e| e.index == v.index && e.subindex == v.subindex && (1..=64).contains(&e.bit_length))
                .min_by_key(|e| e.bit_offset.abs_diff(v.bit_offset));
            field.bits = entry.map_or(0, |e| e.bit_length);
            field.offset = entry.map_or(0, |e| e.bit_offset as usize);
            self.batch.widths[i] = Some(field.bits);
        }
    }

    pub fn continue_from(&mut self, old: &Self) {
        // A selection edit keeps the same bus rounds, including any pending interruption.
        self.gap = old.gap;
        self.next_report = old.next_report;
    }

    pub fn record(&mut self, cycle: &Cycle, sent: Instant, settled: bool, events: &mut impl FnMut(CycleEvent)) {
        if sent < self.start || !self.fields.iter().any(|f| cycle.contains(f.variable.position)) { return }
        self.last_sent = Some(sent);
        let data = &mut self.batch.data;
        let stride = 9 + 8 * self.fields.len();
        // If the writer is blocked for a full minute, overwrite only the oldest row.
        let offset = if data.len() == 60_000 * stride {
            let oldest = self.batch.head;
            self.batch.head = (oldest + stride) % data.len();
            data[self.batch.head + 8] |= 0x80;
            oldest
        } else {
            let next = data.len();
            data.resize(next + stride, 0);
            next
        };
        let row = &mut data[offset..offset + stride];
        row[..8].copy_from_slice(&((sent - self.start).as_micros() as u64).to_le_bytes());
        row[8] = if self.gap { 0x80 } else { 0 };
        self.gap = false;
        for (i, field) in self.fields.iter().enumerate() {
            let v = &field.variable;
            let value = if settled && field.bits != 0 {
                cycle.curve_image(v.position, v.direction)
                    .and_then(|image| read_bits(image, field.offset, field.bits))
            } else { None };
            if let Some(value) = value {
                row[8] |= 1 << i;
                row[9 + 8 * i..17 + 8 * i].copy_from_slice(&value.to_le_bytes());
            }
        }
        if sent >= self.next_report {
            self.flush(events);
            self.next_report = sent + REPORT_INTERVAL;
        }
    }

    pub fn flush(&mut self, events: &mut impl FnMut(CycleEvent)) {
        if self.batch.data.is_empty() { return }
        let Ok(data) = self.spare.try_recv() else { return };
        let b = &mut self.batch;
        events(CycleEvent::Curve(CurveBatch {
            revision: b.revision, anchor_us: b.anchor_us, period_us: b.period_us,
            widths: b.widths, fault: None, fault_us: None, data: std::mem::replace(&mut b.data, data),
            head: std::mem::take(&mut b.head), recycle: b.recycle.clone(),
        }));
    }

    pub fn interrupt(&mut self, events: &mut impl FnMut(CycleEvent)) {
        self.flush(events);
        self.gap = true;
    }

    pub fn finish(self, fault: Option<i64>, events: &mut impl FnMut(CycleEvent)) {
        let mut batch = self.batch;
        if fault.is_some() || !batch.data.is_empty() {
            batch.fault = fault;
            batch.fault_us = fault.map(|_| batch.anchor_us
                + (self.last_sent.unwrap_or_else(Instant::now) - self.start).as_micros() as u64);
            events(CycleEvent::Curve(batch));
        }
    }

    pub fn watched(&self, mut affected: impl FnMut(i64) -> bool) -> Option<i64> {
        self.fields.iter().map(|f| f.variable.position).find(|&p| affected(p))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_raw_little_endian_fields_without_sign_extension() {
        assert_eq!(read_bits(&[0x80], 7, 1), Some(1));
        assert_eq!(read_bits(&[0xC0, 0xAF], 6, 8), Some(0xBF));
        assert_eq!(read_bits(&[0xFE, 0xFF], 0, 16), Some(65534));
        assert_eq!(read_bits(&[0xFF; 8], 0, 64), Some(u64::MAX));
        assert_eq!(read_bits(&[0, 0, 0, 0, 0, 0, 0, 0, 1], 1, 64), Some(1 << 63));
        assert_eq!(read_bits(&[0; 8], 1, 64), None);
    }
}

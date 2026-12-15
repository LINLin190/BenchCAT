//! Pure process-data layout, SM/FMMU register encoding, FMMU inventory, and
//! logical address allocation.

use crate::sii::{SiiData, SiiPdo};
use serde::Serialize;
use std::collections::BTreeMap;
use std::fmt;

pub const SM_TYPE_OUTPUT: u8 = 3;
pub const SM_TYPE_INPUT: u8 = 4;
pub const FMMU_TYPE_READ: u8 = 1;
pub const FMMU_TYPE_WRITE: u8 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    Output,
    Input,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LayoutSource {
    Coe,
    Sii,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct PdoEntry {
    pub pdo_index: u16,
    pub index: u16,
    pub subindex: u8,
    pub bit_length: u16,
    pub bit_offset: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DirectionLayout {
    pub sm: u8,
    pub sm_start_address: u16,
    pub sm_control: u8,
    pub byte_length: u16,
    pub entries: Vec<PdoEntry>,
    pub source: LayoutSource,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SlaveLayout {
    pub output: Option<DirectionLayout>,
    pub input: Option<DirectionLayout>,
    pub diagnostics: Vec<Diagnostic>,
}

impl SlaveLayout {
    /// LRW work counter: outputs add 2 (write), inputs add 1 (read).
    pub fn expected_wkc(&self) -> u16 {
        u16::from(self.output.is_some()) * 2 + u16::from(self.input.is_some())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Diagnostic {
    /// CoE 0x1C00 disagrees with SII category 41; SII is authoritative.
    SmTypeMismatch { sm: u8, coe: u8, sii: u8 },
    /// CoE mapping disagrees with SII category 50/51; CoE is authoritative.
    PdoMismatch { direction: Direction, sm: u8 },
}

/// One CoE PDO mapping object (0x1600.. or 0x1A00..).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CoePdo {
    pub index: u16,
    /// Raw 32-bit mapping entries as returned by SDO: index in bits 16..31,
    /// subindex in bits 8..15, bit length in bits 0..7.
    pub entries: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CoeAssignment {
    /// 0x1C1n was read successfully; an empty PDO list is a valid empty direction.
    Present(Vec<CoePdo>),
    /// 0x1C1n does not exist on the slave; fall back to SII PDO categories.
    Absent,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CoeSlaveData {
    /// 0x1C00 communication types for SM0..; used for diagnostics only.
    pub sm_types: Vec<u8>,
    /// Assignment objects keyed by SM number (object 0x1C10 + sm).
    pub assignments: BTreeMap<u8, CoeAssignment>,
}

/// PDO assignment object for SM `sm`: 0x1C10 + sm.
pub fn pdo_assignment_index(sm: u8) -> u16 {
    0x1C10 + u16::from(sm)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PdoError {
    MissingCoeData,
    InvalidSyncManagerNumber,
    ByteLengthOverflow,
    TruncatedFmmu { count: usize, available: usize },
    EmptySegment,
    AlreadyAllocated(usize),
    AddressSpaceExhausted,
}

impl fmt::Display for PdoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingCoeData => f.write_str("CoE is supported but CoE data was not provided"),
            Self::InvalidSyncManagerNumber => f.write_str("SII SyncManager number exceeds 255"),
            Self::ByteLengthOverflow => f.write_str("process data byte length exceeds 16 bits"),
            Self::TruncatedFmmu { count, available } => write!(
                f,
                "FMMU registers need {} bytes for {count} FMMUs, only {available} available",
                count * 16
            ),
            Self::EmptySegment => f.write_str("cannot allocate an empty logical segment"),
            Self::AlreadyAllocated(position) => {
                write!(f, "slave position {position} already has a logical segment")
            }
            Self::AddressSpaceExhausted => f.write_str("logical address space is exhausted"),
        }
    }
}

impl std::error::Error for PdoError {}

fn decode_coe_entry(raw: u32) -> (u16, u8, u16) {
    (
        (raw >> 16) as u16,
        ((raw >> 8) & 0xFF) as u8,
        (raw & 0xFF) as u16,
    )
}

fn sii_entries(pdos: &[&SiiPdo]) -> Vec<(u16, (u16, u8, u16))> {
    let mut entries = Vec::new();
    for pdo in pdos {
        for entry in &pdo.entries {
            entries.push((pdo.index, (entry.index, entry.subindex, u16::from(entry.bit_length))));
        }
    }
    entries
}

fn coe_entries(pdos: &[CoePdo]) -> Vec<(u16, (u16, u8, u16))> {
    let mut entries = Vec::new();
    for pdo in pdos {
        entries.extend(pdo.entries.iter().map(|&raw| (pdo.index, decode_coe_entry(raw))));
    }
    entries
}

fn pdo_signature_sii(pdos: &[&SiiPdo]) -> Vec<(u16, Vec<(u16, u8, u16)>)> {
    pdos.iter()
        .map(|pdo| {
            let entries = pdo
                .entries
                .iter()
                .map(|e| (e.index, e.subindex, u16::from(e.bit_length)))
                .collect();
            (pdo.index, entries)
        })
        .collect()
}

fn pdo_signature_coe(pdos: &[CoePdo]) -> Vec<(u16, Vec<(u16, u8, u16)>)> {
    pdos.iter()
        .map(|pdo| {
            let entries = pdo.entries.iter().map(|&raw| decode_coe_entry(raw)).collect();
            (pdo.index, entries)
        })
        .collect()
}

fn with_bit_offsets(
    raw_entries: &[(u16, (u16, u8, u16))],
) -> Result<(Vec<PdoEntry>, u32), PdoError> {
    let mut entries = Vec::with_capacity(raw_entries.len());
    let mut offset = 0u32;
    for &(pdo_index, (index, subindex, bit_length)) in raw_entries {
        entries.push(PdoEntry {
            pdo_index,
            index,
            subindex,
            bit_length,
            bit_offset: offset,
        });
        offset = offset
            .checked_add(u32::from(bit_length))
            .ok_or(PdoError::ByteLengthOverflow)?;
    }
    Ok((entries, offset))
}

fn build_direction(
    sii: &SiiData,
    coe: Option<&CoeSlaveData>,
    direction: Direction,
    diagnostics: &mut Vec<Diagnostic>,
) -> Result<Option<DirectionLayout>, PdoError> {
    let target_type = match direction {
        Direction::Output => SM_TYPE_OUTPUT,
        Direction::Input => SM_TYPE_INPUT,
    };
    let Some((sm_index, sm)) = sii
        .sync_managers
        .iter()
        .enumerate()
        .find(|(_, sm)| sm.sm_type == target_type)
    else {
        return Ok(None);
    };
    let sm_number =
        u8::try_from(sm_index).map_err(|_| PdoError::InvalidSyncManagerNumber)?;

    let sii_pdos: Vec<&SiiPdo> = match direction {
        Direction::Output => &sii.rx_pdos,
        Direction::Input => &sii.tx_pdos,
    }
    .iter()
    .filter(|pdo| pdo.sm == sm_number)
    .collect();
    let sii_raw = sii_entries(&sii_pdos);

    let mut source = LayoutSource::Sii;
    let mut raw_entries = sii_raw;
    if let Some(coe) = coe {
        match coe.assignments.get(&sm_number) {
            Some(CoeAssignment::Present(pdos)) => {
                source = LayoutSource::Coe;
                if !sii_pdos.is_empty()
                    && pdo_signature_sii(&sii_pdos) != pdo_signature_coe(pdos)
                {
                    diagnostics.push(Diagnostic::PdoMismatch {
                        direction,
                        sm: sm_number,
                    });
                }
                raw_entries = coe_entries(pdos);
            }
            // A missing assignment object falls back to SII categories.
            Some(CoeAssignment::Absent) | None => {}
        }
    }

    let (entries, total_bits) = with_bit_offsets(&raw_entries)?;
    if total_bits == 0 {
        return Ok(None);
    }
    let byte_length = (total_bits + 7) / 8;
    let byte_length =
        u16::try_from(byte_length).map_err(|_| PdoError::ByteLengthOverflow)?;
    Ok(Some(DirectionLayout {
        sm: sm_number,
        sm_start_address: sm.start_address,
        sm_control: sm.control,
        byte_length,
        entries,
        source,
    }))
}

/// Build the process-data layout for one slave.
///
/// CoE is the primary source when SII category 30 reports CoE support
/// (SOEM ec_config.c:526-540). A successfully read empty assignment is a
/// valid empty direction. Only an absent assignment object, or a slave
/// without CoE, falls back to SII PDOs (per direction here; SOEM only checks
/// SII when both directions are zero, ec_config.c:564-593). When neither
/// source has mapping data, the direction stays empty; SOEM also creates no
/// FMMU for zero sizes (mapping loops at ec_config.c:781 and 892). SOEM
/// copies a mapping from an earlier slave with the same identity
/// (ec_config.c:564-567); that is not done here.
///
/// SM direction comes from SII category 41 types (3 output, 4 input); CoE
/// 0x1C00 is compared for diagnostics only and never overrides SII.
pub fn build_layout(
    sii: &SiiData,
    coe: Option<&CoeSlaveData>,
) -> Result<SlaveLayout, PdoError> {
    let coe_supported = sii
        .coe_details
        .map_or(false, |details| details.supported);
    let coe = if coe_supported {
        Some(coe.ok_or(PdoError::MissingCoeData)?)
    } else {
        None
    };

    let mut diagnostics = Vec::new();
    if let Some(coe) = coe {
        for (index, sm) in sii.sync_managers.iter().enumerate() {
            if let Some(&coe_type) = coe.sm_types.get(index) {
                if coe_type != sm.sm_type {
                    let sm_number = u8::try_from(index)
                        .map_err(|_| PdoError::InvalidSyncManagerNumber)?;
                    diagnostics.push(Diagnostic::SmTypeMismatch {
                        sm: sm_number,
                        coe: coe_type,
                        sii: sm.sm_type,
                    });
                }
            }
        }
    }

    let output = build_direction(sii, coe, Direction::Output, &mut diagnostics)?;
    let input = build_direction(sii, coe, Direction::Input, &mut diagnostics)?;
    Ok(SlaveLayout {
        output,
        input,
        diagnostics,
    })
}

/// SM register block (0x0800 + 8n): start address, length, control, activate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SmRegister {
    pub start_address: u16,
    pub length: u16,
    pub control: u8,
    pub activate: bool,
}

impl SmRegister {
    pub fn encode(&self) -> [u8; 8] {
        let mut bytes = [0u8; 8];
        bytes[0..2].copy_from_slice(&self.start_address.to_le_bytes());
        bytes[2..4].copy_from_slice(&self.length.to_le_bytes());
        bytes[4] = self.control;
        // +5 status is read-only; +7 PDI control stays zero.
        bytes[6] = u8::from(self.activate);
        bytes
    }
}

/// FMMU register block (0x0600 + 16n).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FmmuConfig {
    pub logical_start: u32,
    pub length: u16,
    pub logical_start_bit: u8,
    pub logical_stop_bit: u8,
    pub physical_start: u16,
    pub physical_start_bit: u8,
    pub fmmu_type: u8,
    pub active: bool,
}

impl FmmuConfig {
    pub fn encode(&self) -> [u8; 16] {
        let mut bytes = [0u8; 16];
        bytes[0..4].copy_from_slice(&self.logical_start.to_le_bytes());
        bytes[4..6].copy_from_slice(&self.length.to_le_bytes());
        bytes[6] = self.logical_start_bit & 0x07;
        bytes[7] = self.logical_stop_bit & 0x07;
        bytes[8..10].copy_from_slice(&self.physical_start.to_le_bytes());
        bytes[10] = self.physical_start_bit & 0x07;
        bytes[11] = self.fmmu_type & 0x03;
        bytes[12] = u8::from(self.active);
        bytes
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, PdoError> {
        if bytes.len() < 16 {
            return Err(PdoError::TruncatedFmmu {
                count: 1,
                available: bytes.len(),
            });
        }
        Ok(Self {
            logical_start: u32::from_le_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3],
            ]),
            length: u16::from_le_bytes([bytes[4], bytes[5]]),
            logical_start_bit: bytes[6] & 0x07,
            logical_stop_bit: bytes[7] & 0x07,
            physical_start: u16::from_le_bytes([bytes[8], bytes[9]]),
            physical_start_bit: bytes[10] & 0x07,
            fmmu_type: bytes[11] & 0x03,
            active: bytes[12] & 1 != 0,
        })
    }
}

/// Decode FMMUs from the raw 0x0600 block and return the active ones.
pub fn inventory_fmmus(
    registers: &[u8],
    fmmu_count: u8,
) -> Result<Vec<FmmuConfig>, PdoError> {
    let count = usize::from(fmmu_count);
    let required = count * 16;
    if registers.len() < required {
        return Err(PdoError::TruncatedFmmu {
            count,
            available: registers.len(),
        });
    }
    let mut active = Vec::new();
    for index in 0..count {
        let fmmu = FmmuConfig::decode(&registers[index * 16..index * 16 + 16])?;
        if fmmu.active {
            active.push(fmmu);
        }
    }
    Ok(active)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LogicalSegment {
    pub start: u32,
    pub output_length: u16,
    pub input_length: u16,
}

impl LogicalSegment {
    pub fn output_start(&self) -> Option<u32> {
        (self.output_length > 0).then_some(self.start)
    }

    pub fn input_start(&self) -> Option<u32> {
        (self.input_length > 0)
            .then(|| self.start + u32::from(self.output_length))
    }

    pub fn length(&self) -> u32 {
        u32::from(self.output_length) + u32::from(self.input_length)
    }
}

/// Allocates one contiguous `[outputs][inputs]` byte range per slave while
/// avoiding externally occupied logical intervals and existing allocations.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LogicalAddressAllocator {
    occupied: Vec<(u32, u32)>,
    segments: BTreeMap<usize, LogicalSegment>,
}

impl LogicalAddressAllocator {
    /// `occupied` entries are `(logical_start, length_bytes)` from active FMMUs.
    pub fn new(occupied: &[(u32, u32)]) -> Self {
        let mut intervals: Vec<(u32, u32)> = occupied
            .iter()
            .copied()
            .filter(|&(_, length)| length > 0)
            .collect();
        intervals.sort_unstable_by_key(|&(start, _)| start);
        Self {
            occupied: intervals,
            segments: BTreeMap::new(),
        }
    }

    pub fn allocate(
        &mut self,
        position: usize,
        output_length: u16,
        input_length: u16,
    ) -> Result<LogicalSegment, PdoError> {
        if output_length == 0 && input_length == 0 {
            return Err(PdoError::EmptySegment);
        }
        if self.segments.contains_key(&position) {
            return Err(PdoError::AlreadyAllocated(position));
        }
        let total = u64::from(output_length) + u64::from(input_length);
        let mut intervals: Vec<(u64, u64)> =
            Vec::with_capacity(self.occupied.len() + self.segments.len());
        for &(start, length) in &self.occupied {
            let start = u64::from(start);
            intervals.push((start, start + u64::from(length)));
        }
        for segment in self.segments.values() {
            let start = u64::from(segment.start);
            intervals.push((start, start + u64::from(segment.length())));
        }
        intervals.sort_unstable_by_key(|&(start, _)| start);

        let mut candidate = 0u64;
        for (start, end) in intervals {
            if end <= candidate {
                continue;
            }
            if start >= candidate + total {
                break;
            }
            candidate = end;
        }
        if candidate + total > u64::from(u32::MAX) + 1 {
            return Err(PdoError::AddressSpaceExhausted);
        }
        let segment = LogicalSegment {
            start: candidate as u32,
            output_length,
            input_length,
        };
        self.segments.insert(position, segment);
        Ok(segment)
    }

    pub fn release(&mut self, position: usize) -> Option<LogicalSegment> {
        self.segments.remove(&position)
    }

    pub fn segment(&self, position: usize) -> Option<LogicalSegment> {
        self.segments.get(&position).copied()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sii::parse_sii;

    const SLAVE1_SII: &[u8] = include_bytes!("../tests/fixtures/slave1-sii.bin");
    const SLAVE2_SII: &[u8] = include_bytes!("../tests/fixtures/slave2-sii.bin");
    const SLAVE3_SII: &[u8] = include_bytes!("../tests/fixtures/slave3-sii.bin");

    fn slave1_coe() -> CoeSlaveData {
        let mut assignments = BTreeMap::new();
        assignments.insert(
            2,
            CoeAssignment::Present(vec![CoePdo {
                index: 0x1601,
                entries: vec![
                    0x7010_0101,
                    0x7010_0201,
                    0x7010_0301,
                    0x7010_0401,
                    0x7010_0501,
                    0x7010_0601,
                    0x7010_0701,
                    0x7010_0801,
                    0x0000_0008,
                ],
            }]),
        );
        assignments.insert(
            3,
            CoeAssignment::Present(vec![
                CoePdo {
                    index: 0x1A00,
                    entries: vec![
                        0x6000_0101,
                        0x6000_0201,
                        0x6000_0301,
                        0x6000_0401,
                        0x6000_0501,
                        0x6000_0601,
                        0x6000_0701,
                        0x6000_0801,
                        0x0000_0008,
                    ],
                },
                CoePdo {
                    index: 0x1A02,
                    entries: vec![
                        0x6020_0101,
                        0x6020_0201,
                        0x6020_0302,
                        0x6020_0502,
                        0x0000_0008,
                        0x1802_0701,
                        0x1802_0901,
                        0x6020_1110,
                    ],
                },
            ]),
        );
        CoeSlaveData {
            sm_types: vec![1, 2, 3, 4],
            assignments,
        }
    }

    fn slave23_coe() -> CoeSlaveData {
        let mut assignments = BTreeMap::new();
        assignments.insert(
            2,
            CoeAssignment::Present(vec![CoePdo {
                index: 0x1600,
                entries: vec![
                    0x6040_0010,
                    0x607A_0020,
                    0x60FF_0020,
                    0x6060_0008,
                    0x0000_0008,
                ],
            }]),
        );
        assignments.insert(
            3,
            CoeAssignment::Present(vec![CoePdo {
                index: 0x1A00,
                entries: vec![
                    0x6041_0010,
                    0x6064_0020,
                    0x606C_0020,
                    0x6061_0008,
                    0x0000_0008,
                ],
            }]),
        );
        CoeSlaveData {
            sm_types: vec![1, 0, 2, 0],
            assignments,
        }
    }

    fn bytes(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn slave1_layout_uses_coe_and_reports_sii_mismatch() {
        let sii = parse_sii(&SLAVE1_SII[0x80..]).unwrap();
        let layout = build_layout(&sii, Some(&slave1_coe())).unwrap();
        let output = layout.output.as_ref().unwrap();
        assert_eq!(
            (output.sm, output.sm_start_address, output.sm_control),
            (2, 0x1100, 0x64)
        );
        assert_eq!(output.byte_length, 2);
        assert_eq!(output.source, LayoutSource::Coe);
        assert_eq!(output.entries.len(), 9);
        assert_eq!(output.entries[0].index, 0x7010);
        assert_eq!(output.entries[8].bit_offset, 8);
        assert_eq!(output.entries[8].bit_length, 8);

        let input = layout.input.as_ref().unwrap();
        assert_eq!(
            (input.sm, input.sm_start_address, input.sm_control),
            (3, 0x1400, 0x20)
        );
        assert_eq!(input.byte_length, 6);
        assert_eq!(input.source, LayoutSource::Coe);
        assert_eq!(input.entries.len(), 17);
        let last = input.entries.last().unwrap();
        assert_eq!(
            (last.index, last.subindex, last.bit_length, last.bit_offset),
            (0x6020, 0x11, 16, 32)
        );

        assert_eq!(
            layout.diagnostics,
            vec![Diagnostic::PdoMismatch {
                direction: Direction::Input,
                sm: 3,
            }]
        );
        assert_eq!(pdo_assignment_index(2), 0x1C12);
        assert_eq!(pdo_assignment_index(3), 0x1C13);
        assert_eq!(layout.expected_wkc(), 3);
    }

    #[test]
    fn slave1_sii_fallback_matches_sii_lengths() {
        let sii = parse_sii(&SLAVE1_SII[0x80..]).unwrap();
        let mut coe = slave1_coe();
        coe.assignments.insert(3, CoeAssignment::Absent);
        let layout = build_layout(&sii, Some(&coe)).unwrap();
        let output = layout.output.as_ref().unwrap();
        assert_eq!(output.source, LayoutSource::Coe);
        assert_eq!(output.byte_length, 2);
        let input = layout.input.as_ref().unwrap();
        assert_eq!(input.source, LayoutSource::Sii);
        assert_eq!(input.byte_length, 6);
        assert_eq!(input.entries.len(), 17);
        let last = input.entries.last().unwrap();
        assert_eq!((last.index, last.subindex), (0x6020, 0x0B));

        // CoE not supported: both directions come from SII categories.
        let mut no_coe_sii = sii.clone();
        no_coe_sii.coe_details = None;
        let layout = build_layout(&no_coe_sii, None).unwrap();
        assert_eq!(layout.output.unwrap().source, LayoutSource::Sii);
        assert_eq!(layout.input.unwrap().source, LayoutSource::Sii);
    }

    #[test]
    fn empty_coe_assignment_is_a_valid_empty_direction() {
        let sii = parse_sii(&SLAVE1_SII[0x80..]).unwrap();
        let mut coe = slave1_coe();
        coe.assignments.insert(3, CoeAssignment::Present(Vec::new()));
        let layout = build_layout(&sii, Some(&coe)).unwrap();
        assert!(layout.input.is_none());
        assert!(layout.output.is_some());
        assert_eq!(layout.expected_wkc(), 2);
        // CoE empty disagrees with the SII PDO mapping.
        assert!(layout.diagnostics.contains(&Diagnostic::PdoMismatch {
            direction: Direction::Input,
            sm: 3,
        }));
    }

    #[test]
    fn slave2_and_slave3_layout_and_sm_type_diagnostics() {
        for bytes in [SLAVE2_SII, SLAVE3_SII] {
            let sii = parse_sii(&bytes[0x80..]).unwrap();
            let layout = build_layout(&sii, Some(&slave23_coe())).unwrap();
            let output = layout.output.as_ref().unwrap();
            assert_eq!(
                (output.sm, output.sm_start_address, output.sm_control),
                (2, 0x1200, 0x64)
            );
            assert_eq!(output.byte_length, 12);
            assert_eq!(output.entries.len(), 5);
            let input = layout.input.as_ref().unwrap();
            assert_eq!(
                (input.sm, input.sm_start_address, input.sm_control),
                (3, 0x1300, 0x20)
            );
            assert_eq!(input.byte_length, 12);
            assert_eq!(input.entries.len(), 5);
            assert_eq!(layout.diagnostics.len(), 3);
            assert!(layout.diagnostics.contains(&Diagnostic::SmTypeMismatch {
                sm: 3,
                coe: 0,
                sii: 4,
            }));
            assert_eq!(layout.expected_wkc(), 3);
        }
    }

    #[test]
    fn expected_wkc_adds_output_and_input() {
        let direction = || DirectionLayout {
            sm: 2,
            sm_start_address: 0,
            sm_control: 0,
            byte_length: 1,
            entries: Vec::new(),
            source: LayoutSource::Sii,
        };
        let layout = |output, input| SlaveLayout {
            output,
            input,
            diagnostics: Vec::new(),
        };
        assert_eq!(layout(None, None).expected_wkc(), 0);
        assert_eq!(layout(Some(direction()), None).expected_wkc(), 2);
        assert_eq!(layout(None, Some(direction())).expected_wkc(), 1);
        assert_eq!(layout(Some(direction()), Some(direction())).expected_wkc(), 3);
    }

    #[test]
    fn sm_register_encoding() {
        let sm = SmRegister {
            start_address: 0x1100,
            length: 2,
            control: 0x64,
            activate: true,
        };
        assert_eq!(
            sm.encode(),
            [0x00, 0x11, 0x02, 0x00, 0x64, 0x00, 0x01, 0x00]
        );
    }

    #[test]
    fn fmmu_roundtrip_and_inventory_from_t0_registers() {
        let fmmu = FmmuConfig {
            logical_start: 0x1A,
            length: 6,
            logical_start_bit: 0,
            logical_stop_bit: 7,
            physical_start: 0x1400,
            physical_start_bit: 0,
            fmmu_type: FMMU_TYPE_READ,
            active: true,
        };
        let encoded = fmmu.encode();
        assert_eq!(FmmuConfig::decode(&encoded).unwrap(), fmmu);

        let slave1 = bytes(
            "00000000020000070011000201000000\
             1a000000060000070014000101000000\
             00000000000000000000000000000000",
        );
        let active = inventory_fmmus(&slave1, 3).unwrap();
        assert_eq!(active.len(), 2);
        assert_eq!(
            (
                active[0].logical_start,
                active[0].length,
                active[0].physical_start,
                active[0].fmmu_type
            ),
            (0x0000, 2, 0x1100, FMMU_TYPE_WRITE)
        );
        assert_eq!(
            (
                active[1].logical_start,
                active[1].length,
                active[1].physical_start,
                active[1].fmmu_type
            ),
            (0x001A, 6, 0x1400, FMMU_TYPE_READ)
        );

        let slave2 = bytes(
            "020000000c0000070012000201000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000",
        );
        let active = inventory_fmmus(&slave2, 8).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(
            (
                active[0].logical_start,
                active[0].length,
                active[0].physical_start,
                active[0].fmmu_type
            ),
            (0x0002, 12, 0x1200, FMMU_TYPE_WRITE)
        );

        let slave3 = bytes(
            "0e0000000c0000070012000201000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000\
             00000000000000000000000000000000",
        );
        let active = inventory_fmmus(&slave3, 8).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(
            (
                active[0].logical_start,
                active[0].length,
                active[0].physical_start,
                active[0].fmmu_type
            ),
            (0x000E, 12, 0x1200, FMMU_TYPE_WRITE)
        );

        assert!(inventory_fmmus(&slave1, 4).is_err());
    }

    #[test]
    fn allocator_avoids_active_fmmus_and_keeps_existing_segments() {
        // t0 SAFE-OP active intervals cover [0x00, 0x20).
        let occupied = [
            (0x0000, 2),
            (0x001A, 6),
            (0x0002, 12),
            (0x000E, 12),
        ];
        let mut allocator = LogicalAddressAllocator::new(&occupied);
        let one = allocator.allocate(1, 2, 6).unwrap();
        assert_eq!((one.start, one.output_length, one.input_length), (0x20, 2, 6));
        assert_eq!(one.output_start(), Some(0x20));
        assert_eq!(one.input_start(), Some(0x22));

        let two = allocator.allocate(2, 12, 12).unwrap();
        assert_eq!(two.start, 0x28);
        assert_eq!(two.length(), 24);

        assert_eq!(allocator.release(1), Some(one));
        assert!(allocator.segment(1).is_none());
        let three = allocator.allocate(3, 2, 6).unwrap();
        // Reuses the released range; the existing segment does not move.
        assert_eq!(three.start, 0x20);
        assert_eq!(allocator.segment(2), Some(two));
        assert_eq!(allocator.allocate(2, 1, 1), Err(PdoError::AlreadyAllocated(2)));
        assert_eq!(allocator.allocate(4, 0, 0), Err(PdoError::EmptySegment));
    }

    #[test]
    fn allocator_fills_gaps_before_occupied_ranges() {
        let mut allocator = LogicalAddressAllocator::new(&[(0x10, 0x10)]);
        let segment = allocator.allocate(1, 4, 4).unwrap();
        assert_eq!(segment.start, 0);
        let second = allocator.allocate(2, 8, 0).unwrap();
        assert_eq!(second.start, 0x08);
        assert_eq!(second.input_start(), None);
        let third = allocator.allocate(3, 1, 1).unwrap();
        assert_eq!(third.start, 0x20);
    }
}

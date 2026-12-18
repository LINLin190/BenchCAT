//! SII EEPROM category parsing. The input slice starts at word address 0x40
//! (byte address 0x80), where the category list begins.

use std::fmt;

pub const CATEGORY_GENERAL: u16 = 30;
pub const CATEGORY_FMMU: u16 = 40;
pub const CATEGORY_SM: u16 = 41;
pub const CATEGORY_TX_PDO: u16 = 50;
pub const CATEGORY_RX_PDO: u16 = 51;

const CATEGORY_END: u16 = 0xFFFF;
// SOEM ec_config.c:365 reads CoE details at category byte address +0x07,
// which is offset 5 after the 2-byte type and 2-byte length header.
const COE_DETAILS_OFFSET: usize = 5;
const COE_SUPPORTED: u8 = 0x01;
const COE_SDO_INFO: u8 = 0x02;
const COE_COMPLETE_ACCESS: u8 = 0x20;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CoeDetails {
    pub supported: bool,
    pub sdo_info: bool,
    pub complete_access: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SmEntry {
    pub start_address: u16,
    pub length: u16,
    pub control: u8,
    pub activate: u8,
    /// 1 = mailbox write, 2 = mailbox read, 3 = output, 4 = input.
    pub sm_type: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SiiPdoEntry {
    pub index: u16,
    pub subindex: u8,
    pub bit_length: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiiPdo {
    pub index: u16,
    pub sm: u8,
    pub entries: Vec<SiiPdoEntry>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SiiData {
    pub coe_details: Option<CoeDetails>,
    pub fmmu_usage: Vec<u8>,
    pub sync_managers: Vec<SmEntry>,
    /// Category 50 (TxPDO, slave inputs).
    pub tx_pdos: Vec<SiiPdo>,
    /// Category 51 (RxPDO, slave outputs).
    pub rx_pdos: Vec<SiiPdo>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SiiError {
    Truncated,
    CategoryOutOfBounds {
        kind: u16,
        length_bytes: usize,
        remaining: usize,
    },
    InvalidCategory {
        kind: u16,
        reason: &'static str,
    },
}

impl fmt::Display for SiiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Truncated => f.write_str("SII category data is truncated"),
            Self::CategoryOutOfBounds {
                kind,
                length_bytes,
                remaining,
            } => write!(
                f,
                "SII category {kind} declares {length_bytes} bytes, only {remaining} remain"
            ),
            Self::InvalidCategory { kind, reason } => {
                write!(f, "SII category {kind} is invalid: {reason}")
            }
        }
    }
}

impl std::error::Error for SiiError {}

fn u16_at(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

pub fn parse_sii(category_area: &[u8]) -> Result<SiiData, SiiError> {
    let mut data = SiiData::default();
    let mut pos = 0usize;
    while pos < category_area.len() {
        if category_area.len() - pos < 4 {
            return Err(SiiError::Truncated);
        }
        let kind = u16_at(category_area, pos);
        let length_words = u16_at(category_area, pos + 2);
        pos += 4;
        if kind == CATEGORY_END {
            break;
        }
        let length_bytes = usize::from(length_words) * 2;
        let remaining = category_area.len() - pos;
        if length_bytes > remaining {
            return Err(SiiError::CategoryOutOfBounds {
                kind,
                length_bytes,
                remaining,
            });
        }
        let body = &category_area[pos..pos + length_bytes];
        match kind {
            CATEGORY_GENERAL => {
                if body.len() <= COE_DETAILS_OFFSET {
                    return Err(SiiError::InvalidCategory {
                        kind,
                        reason: "General category is too short for CoE details",
                    });
                }
                let details = body[COE_DETAILS_OFFSET];
                data.coe_details = Some(CoeDetails {
                    supported: details & COE_SUPPORTED != 0,
                    sdo_info: details & COE_SDO_INFO != 0,
                    complete_access: details & COE_COMPLETE_ACCESS != 0,
                });
            }
            CATEGORY_FMMU => data.fmmu_usage = body.to_vec(),
            CATEGORY_SM => {
                if body.is_empty() || body.len() % 8 != 0 {
                    return Err(SiiError::InvalidCategory {
                        kind,
                        reason: "SyncManager category length must be a multiple of 8 bytes",
                    });
                }
                for entry in body.chunks_exact(8) {
                    data.sync_managers.push(SmEntry {
                        start_address: u16_at(entry, 0),
                        length: u16_at(entry, 2),
                        control: entry[4],
                        activate: entry[6],
                        sm_type: entry[7],
                    });
                }
            }
            CATEGORY_TX_PDO => data.tx_pdos.extend(parse_pdos(body)?),
            CATEGORY_RX_PDO => data.rx_pdos.extend(parse_pdos(body)?),
            _ => {}
        }
        pos += length_bytes;
    }
    Ok(data)
}

fn parse_pdos(body: &[u8]) -> Result<Vec<SiiPdo>, SiiError> {
    let mut pdos = Vec::new();
    let mut pos = 0usize;
    while pos < body.len() {
        if body.len() - pos < 8 {
            return Err(SiiError::Truncated);
        }
        let index = u16_at(body, pos);
        let entry_count = usize::from(body[pos + 2]);
        let sm = body[pos + 3];
        pos += 8;
        let entries_bytes = entry_count * 8;
        if body.len() - pos < entries_bytes {
            return Err(SiiError::Truncated);
        }
        let mut entries = Vec::with_capacity(entry_count);
        for entry in body[pos..pos + entries_bytes].chunks_exact(8) {
            entries.push(SiiPdoEntry {
                index: u16_at(entry, 0),
                subindex: entry[2],
                bit_length: entry[5],
            });
        }
        pos += entries_bytes;
        pdos.push(SiiPdo { index, sm, entries });
    }
    Ok(pdos)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SLAVE1_SII: &[u8] = include_bytes!("../tests/fixtures/slave1-sii.bin");
    const SLAVE2_SII: &[u8] = include_bytes!("../tests/fixtures/slave2-sii.bin");
    const SLAVE3_SII: &[u8] = include_bytes!("../tests/fixtures/slave3-sii.bin");

    #[test]
    fn parses_slave1_categories() {
        let data = parse_sii(&SLAVE1_SII[0x80..]).unwrap();
        let details = data.coe_details.unwrap();
        assert!(details.supported);
        assert!(details.complete_access);
        assert_eq!(data.fmmu_usage, [1, 2, 3, 0xff]);
        assert_eq!(data.sync_managers.len(), 4);
        let sm2 = data.sync_managers[2];
        assert_eq!(
            (sm2.start_address, sm2.length, sm2.control, sm2.activate, sm2.sm_type),
            (0x1100, 2, 0x64, 1, 3)
        );
        let sm3 = data.sync_managers[3];
        assert_eq!(
            (sm3.start_address, sm3.length, sm3.control, sm3.activate, sm3.sm_type),
            (0x1400, 6, 0x20, 1, 4)
        );

        assert_eq!(data.tx_pdos.len(), 2);
        assert_eq!(data.tx_pdos[0].index, 0x1A00);
        assert_eq!(data.tx_pdos[0].sm, 3);
        assert_eq!(data.tx_pdos[0].entries.len(), 9);
        assert_eq!(data.tx_pdos[1].index, 0x1A02);
        assert_eq!(data.tx_pdos[1].sm, 3);
        let last = data.tx_pdos[1].entries.last().unwrap();
        assert_eq!((last.index, last.subindex, last.bit_length), (0x6020, 0x0B, 16));

        assert_eq!(data.rx_pdos.len(), 1);
        assert_eq!(data.rx_pdos[0].index, 0x1601);
        assert_eq!(data.rx_pdos[0].sm, 2);
        assert_eq!(data.rx_pdos[0].entries.len(), 9);
    }

    #[test]
    fn parses_slave2_and_slave3_categories() {
        for bytes in [SLAVE2_SII, SLAVE3_SII] {
            let data = parse_sii(&bytes[0x80..]).unwrap();
            let details = data.coe_details.unwrap();
            assert!(details.supported);
            assert!(details.complete_access);
            assert_eq!(data.fmmu_usage, [1, 2, 3, 0xff]);
            assert_eq!(data.sync_managers.len(), 4);
            let sm2 = data.sync_managers[2];
            assert_eq!(
                (sm2.start_address, sm2.length, sm2.control, sm2.sm_type),
                (0x1200, 12, 0x64, 3)
            );
            let sm3 = data.sync_managers[3];
            assert_eq!(
                (sm3.start_address, sm3.length, sm3.control, sm3.sm_type),
                (0x1300, 12, 0x20, 4)
            );
            assert!(data.tx_pdos.is_empty());
            assert!(data.rx_pdos.is_empty());
        }
    }

    #[test]
    fn rejects_truncated_and_out_of_bounds_categories() {
        // Header itself is truncated.
        assert!(parse_sii(&[30, 0, 1]).is_err());
        // Category body exceeds the slice.
        assert!(parse_sii(&[30, 0, 10, 0, 1, 2]).is_err());
        // General category too short for the CoE details byte.
        assert!(parse_sii(&[30, 0, 1, 0, 0, 0]).is_err());
        // SyncManager body is not a multiple of 8 bytes.
        assert!(parse_sii(&[41, 0, 3, 0, 0, 0, 0, 0, 0, 0]).is_err());
        // PDO declares more entries than the category contains.
        assert!(parse_sii(&[50, 0, 6, 0, 0, 0x1a, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0]).is_err());
        // Real image truncated inside a category body (category 51 body).
        assert!(parse_sii(&SLAVE1_SII[0x80..0x280]).is_err());
    }
}

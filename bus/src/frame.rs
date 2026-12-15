// EtherCAT frame encoding and reply matching. Byte layout and matching rules
// follow the Python raw channel (passive_discovery.py) so both engines can be
// compared frame by frame.

pub const MAX_DATAGRAMS: usize = 15;
// Ethernet payload minus the 2-byte EtherCAT header.
pub const MAX_PAYLOAD: usize = 1498;
const ETHERTYPE: [u8; 2] = [0x88, 0xA4];
const MIN_FRAME: usize = 60;
const MORE_FOLLOWS: u16 = 0x8000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Datagram {
    pub cmd: u8,
    pub adp: u16,
    pub ado: u16,
    // Read datagrams carry zeros of the requested length.
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    // AP/BRD replies return ADP incremented once per slave passed.
    pub adp: u16,
    pub data: Vec<u8>,
    pub wkc: u16,
}

// Build one broadcast frame; all datagrams share the frame index.
pub fn encode(source: [u8; 6], index: u8, datagrams: &[Datagram]) -> Result<Vec<u8>, String> {
    if datagrams.is_empty() || datagrams.len() > MAX_DATAGRAMS {
        return Err(format!("datagram count {} outside 1..={MAX_DATAGRAMS}", datagrams.len()));
    }
    let payload: usize = datagrams.iter().map(|d| d.data.len() + 12).sum();
    if payload > MAX_PAYLOAD {
        return Err(format!("EtherCAT payload {payload} B exceeds {MAX_PAYLOAD} B"));
    }
    let mut frame = Vec::with_capacity((16 + payload).max(MIN_FRAME));
    frame.extend_from_slice(&[0xFF; 6]);
    frame.extend_from_slice(&source);
    frame.extend_from_slice(&ETHERTYPE);
    frame.extend_from_slice(&(0x1000 | payload as u16).to_le_bytes());
    for (ordinal, datagram) in datagrams.iter().enumerate() {
        let mut flags = datagram.data.len() as u16;
        if ordinal + 1 < datagrams.len() {
            flags |= MORE_FOLLOWS;
        }
        frame.push(datagram.cmd);
        frame.push(index);
        frame.extend_from_slice(&datagram.adp.to_le_bytes());
        frame.extend_from_slice(&datagram.ado.to_le_bytes());
        frame.extend_from_slice(&flags.to_le_bytes());
        frame.extend_from_slice(&[0, 0]); // IRQ
        frame.extend_from_slice(&datagram.data);
        frame.extend_from_slice(&[0, 0]); // WKC
    }
    frame.resize(frame.len().max(MIN_FRAME), 0);
    Ok(frame)
}

fn u16_at(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

// Return per-datagram replies only when every datagram of `packet` matches
// the request built by `encode`; otherwise the packet belongs to someone else.
pub fn match_reply(packet: &[u8], request: &[u8]) -> Option<Vec<Reply>> {
    if packet.len() < 16 || packet[..14] != request[..14] {
        return None;
    }
    let header = u16_at(request, 14);
    let payload = (header & 0x07FF) as usize;
    let end = 16 + payload;
    // The capture is opened without local loopback, so a byte-identical packet is a
    // real reply with WKC 0 (an FP or LRW datagram that no slave processed).
    if u16_at(packet, 14) != header || packet.len() < end {
        return None;
    }
    let mut replies = Vec::new();
    let mut traversed = None;
    let mut offset = 16;
    while offset < 16 + payload {
        let flags = u16_at(request, offset + 6);
        let length = (flags & 0x07FF) as usize;
        let cmd = request[offset];
        // Command and index, ADO, then length and more-follows must match.
        if packet[offset..offset + 2] != request[offset..offset + 2]
            || packet[offset + 4..offset + 6] != request[offset + 4..offset + 6]
            || u16_at(packet, offset + 6) & (MORE_FOLLOWS | 0x07FF) != flags & (MORE_FOLLOWS | 0x07FF)
        {
            return None;
        }
        let adp = u16_at(packet, offset + 2);
        let requested_adp = u16_at(request, offset + 2);
        // AP and broadcast increment ADP once per traversed slave. All such
        // datagrams in the same frame must see the same increment.
        match cmd {
            0x01..=0x03 | 0x07..=0x09 | 0x0D => {
                let delta = adp.wrapping_sub(requested_adp);
                if *traversed.get_or_insert(delta) != delta {
                    return None;
                }
            }
            _ if adp != requested_adp => return None,
            _ => {}
        }
        let data_start = offset + 10;
        replies.push(Reply {
            adp,
            data: packet[data_start..data_start + length].to_vec(),
            wkc: u16_at(packet, data_start + length),
        });
        offset = data_start + length + 2;
    }
    Some(replies)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Packets from the recorded sample session (sample-coverage-precise/0001.pcap).
    const BRD_TX: &str = "ffffffffffff02e547b1af8d88a40e100710000000000200000000000000000000000000000000000000000000000000000000000000000000000000";
    const BRD_RX: &str = "ffffffffffff02e547b1af8d88a40e1007100300000002000000ee020300000000000000000000000000000000000000000000000000000000000000";
    const APRD_TX: &str = "ffffffffffff02e547b1af8d88a40e100111000000000200000000000000000000000000000000000000000000000000000000000000000000000000";
    const APRD_RX: &str = "ffffffffffff02e547b1af8d88a40e1001110300000002000000c0020100000000000000000000000000000000000000000000000000000000000000";
    const APWR_TX: &str = "ffffffffffff02e547b1af8d88a4121002ff000002050600000000016c00000000000000000000000000000000000000000000000000000000000000";
    const APWR_RX: &str = "ffffffffffff02e547b1af8d88a4121002ff030002050600000000016c00000001000000000000000000000000000000000000000000000000000000";
    // First frame after the index wrapped from 255 to 16 with a new source MAC.
    const WRAP_TX: &str = "ffffffffffff026e4ffc0bf288a40e100110000002050200000000000000000000000000000000000000000000000000000000000000000000000000";
    const WRAP_RX: &str = "ffffffffffff026e4ffc0bf288a40e100110030002050200000080000100000000000000000000000000000000000000000000000000000000000000";
    const MANY_TX: &str = "ffffffffffff02b358ad24dc88a41b100166000000000180000000000001660000100002000000000000000000000000000000000000000000000000";
    const MANY_RX: &str = "ffffffffffff02b358ad24dc88a41b1001660300000001800000c0010001660300100002000000011001000000000000000000000000000000000000";

    fn bytes(hex: &str) -> Vec<u8> {
        (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
    }

    fn source(frame: &[u8]) -> [u8; 6] {
        frame[6..12].try_into().unwrap()
    }

    fn read(cmd: u8, adp: u16, ado: u16, length: usize) -> Datagram {
        Datagram { cmd, adp, ado, data: vec![0; length] }
    }

    fn reply(adp: u16, data: &[u8], wkc: u16) -> Reply {
        Reply { adp, data: data.to_vec(), wkc }
    }

    #[test]
    fn encodes_recorded_frames() {
        let cases: [(&str, u8, Vec<Datagram>); 5] = [
            (BRD_TX, 0x10, vec![read(0x07, 0, 0x0000, 2)]),
            (APRD_TX, 0x11, vec![read(0x01, 0, 0x0000, 2)]),
            (APWR_TX, 0xFF, vec![Datagram { cmd: 0x02, adp: 0, ado: 0x0502, data: vec![0x00, 0x01, 0x6C, 0, 0, 0] }]),
            (WRAP_TX, 0x10, vec![read(0x01, 0, 0x0502, 2)]),
            (MANY_TX, 0x66, vec![read(0x01, 0, 0x0000, 1), read(0x01, 0, 0x0010, 2)]),
        ];
        for (hex, index, datagrams) in cases {
            let expected = bytes(hex);
            assert_eq!(encode(source(&expected), index, &datagrams).unwrap(), expected);
        }
    }

    #[test]
    fn matches_recorded_replies() {
        let cases = [
            (BRD_TX, BRD_RX, vec![reply(3, &[0xEE, 0x02], 3)]),
            (APRD_TX, APRD_RX, vec![reply(3, &[0xC0, 0x02], 1)]),
            (APWR_TX, APWR_RX, vec![reply(3, &[0x00, 0x01, 0x6C, 0, 0, 0], 1)]),
            (WRAP_TX, WRAP_RX, vec![reply(3, &[0x80, 0x00], 1)]),
            (MANY_TX, MANY_RX, vec![reply(3, &[0xC0], 1), reply(3, &[0x01, 0x10], 1)]),
        ];
        for (tx, rx, expected) in cases {
            assert_eq!(match_reply(&bytes(rx), &bytes(tx)), Some(expected));
        }
    }

    #[test]
    fn rejects_foreign_or_malformed_packets() {
        let tx = bytes(MANY_TX);
        let rx = bytes(MANY_RX);
        // Other source MAC.
        assert_eq!(match_reply(&bytes(WRAP_RX), &bytes(APRD_TX)), None);
        // Other frame index.
        assert_eq!(match_reply(&bytes(APRD_RX), &bytes(BRD_TX)), None);
        // Truncated payload.
        assert_eq!(match_reply(&rx[..40], &tx), None);
        // Second datagram has a different ADO.
        let mut wrong_ado = rx.clone();
        wrong_ado[16 + 13 + 4] ^= 1;
        assert_eq!(match_reply(&wrong_ado, &tx), None);
        // More-follows flag cleared on the first datagram.
        let mut wrong_flag = rx.clone();
        wrong_flag[16 + 7] &= 0x7F;
        assert_eq!(match_reply(&wrong_flag, &tx), None);
    }

    #[test]
    fn configured_address_must_be_returned_unchanged() {
        let src = [0x02, 1, 2, 3, 4, 5];
        let tx = encode(src, 20, &[read(0x04, 0x1001, 0x0130, 2)]).unwrap();
        // No slave answered: the frame returns unchanged with WKC 0.
        assert_eq!(match_reply(&tx, &tx), Some(vec![reply(0x1001, &[0, 0], 0)]));
        let mut rx = tx.clone();
        rx[16 + 10] = 0x08; // data
        rx[16 + 12] = 1; // WKC
        assert_eq!(match_reply(&rx, &tx), Some(vec![reply(0x1001, &[0x08, 0], 1)]));
        rx[16 + 2] = 0x02;
        assert_eq!(match_reply(&rx, &tx), None);
    }

    #[test]
    fn logical_reply_must_match_both_halves_of_the_address() {
        let tx = encode([2, 1, 2, 3, 4, 5], 16, &[read(0x0C, 0xABCD, 0x1234, 2)]).unwrap();
        let mut rx = tx.clone();
        rx[28] = 3;
        assert!(match_reply(&rx, &tx).is_some());
        for offset in [18, 20] {
            let mut wrong = rx.clone();
            wrong[offset] ^= 1;
            assert!(match_reply(&wrong, &tx).is_none());
        }
    }

    #[test]
    fn rejects_invalid_requests() {
        let src = [0x02, 0, 0, 0, 0, 0];
        assert!(encode(src, 16, &[]).is_err());
        assert!(encode(src, 16, &vec![read(0x01, 0, 0, 1); MAX_DATAGRAMS + 1]).is_err());
        assert!(encode(src, 16, &[read(0x01, 0, 0, MAX_PAYLOAD - 11)]).is_err());
        assert!(encode(src, 16, &[read(0x01, 0, 0, MAX_PAYLOAD - 12)]).is_ok());
    }
}

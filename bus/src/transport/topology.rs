use super::*;
use crate::dc::{infer_parents, ordered_open_ports};
use crate::pdo::{self, FmmuConfig};
use std::collections::HashSet;

const STATION_ADDRESS: u16 = 0x0010;
const STATION_ADDRESS_OFFSET: u16 = 0x1000;
const ALIAS_CONTROL: u16 = 0x0103;
const FMMU_BASE: u16 = 0x0600;
const FMMU_COUNT: u16 = 0x0004;
const FMMU_SIZE: usize = 16;
const MAX_FMMUS: u8 = 16;

pub(crate) type Fingerprint = Vec<(u16, Vec<u8>)>;

#[derive(Clone)]
struct Slave {
    address: u16,
    alias: u16,
    alias_enabled: bool,
    fingerprint: Fingerprint,
    _fmmu_count: u8,
    _sm_count: u8,
    _features: u16,
}

impl Slave {
    fn answers_at(&self, address: u16) -> bool {
        self.address == address || (self.alias_enabled && self.alias == address)
    }
}

pub(super) struct Topology {
    slaves: Vec<Slave>,
}

#[derive(Serialize)]
pub struct BusTopology {
    slaves: Vec<BusTopologySlave>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
}

#[derive(Serialize)]
struct BusTopologySlave {
    position: usize,
    parent: Option<usize>,
    parent_port: Option<usize>,
    entry_port: Option<usize>,
    ports: [BusPort; 4],
}

#[derive(Serialize)]
struct BusPort {
    #[serde(rename = "type")]
    kind: &'static str,
    link: bool,
    loop_closed: bool,
    communication: bool,
}

impl BusPort {
    fn from_registers(esc_type: u8, descriptor: u8, status: u16, port: usize) -> Self {
        // Beckhoff ESC Register Description §2.1.1 lists these ESC type codes.
        let beckhoff = matches!(esc_type, 0x01..=0x05 | 0x11 | 0x12);
        Self {
            kind: match (descriptor >> (2 * port)) & 3 {
                0 => "none",
                1 => "unconfigured",
                2 if beckhoff => "ebus",
                2 => "reserved",
                _ => "mii",
            },
            link: status & (1 << (4 + port)) != 0,
            loop_closed: status & (1 << (8 + 2 * port)) != 0,
            communication: status & (1 << (9 + 2 * port)) != 0,
        }
    }
}

impl Topology {
    pub(super) fn count(&self) -> u16 {
        self.slaves.len() as u16
    }

    fn get(&self, position: i64) -> Option<&Slave> {
        if (1..=i64::from(self.count())).contains(&position) {
            self.slaves.get(position as usize - 1)
        } else {
            None
        }
    }

    fn unique_address(&self, position: i64) -> Option<u16> {
        let address = self.get(position)?.address;
        (address != 0 && self.slaves.iter().filter(|s| s.answers_at(address)).count() == 1)
            .then_some(address)
    }
}

pub(super) fn address_error(position: i64) -> TransportError {
    TransportError::new("station_address", format!("无法确认从站 {position} 的站地址，请重新扫描"))
}

fn assignment_error(position: i64, reason: impl std::fmt::Display) -> TransportError {
    TransportError::new("station_address", format!("从站 {position} 站地址分配失败：{reason}"))
}

impl<T: FrameExchange> Transport<T> {
    pub fn bus_topology(&mut self) -> Result<BusTopology, TransportError> {
        let count = match &self.topology {
            Some(model) => model.count(),
            None => self.brd(0x0000, 2, None)?.wkc,
        };
        let requests = [(0x0000, 1), (0x0007, 1), (0x0110, 2)];
        let mut slave_ports = Vec::with_capacity(usize::from(count));
        let mut open_ports = Vec::with_capacity(usize::from(count));
        for position in 1..=i64::from(count) {
            let replies = self.station_read_many(position, &requests, 2_000)?;
            for (reply, (address, size)) in replies.iter().zip(requests) {
                if reply.wkc != 1 || reply.data.len() != size as usize {
                    return Err(TransportError::failed(format!(
                        "读取从站 {position} 的拓扑信息失败（0x{address:04X}，WKC={}）",
                        reply.wkc,
                    )));
                }
            }
            let status = u16::from_le_bytes([replies[2].data[0], replies[2].data[1]]);
            let ports: [BusPort; 4] = std::array::from_fn(|port| {
                BusPort::from_registers(replies[0].data[0], replies[1].data[0], status, port)
            });
            let mask = ports.iter().enumerate().filter(|(_, port)| {
                port.link && !port.loop_closed && port.communication
            }).fold(0, |mask, (port, _)| mask | (1 << port));
            open_ports.push(ordered_open_ports(mask));
            slave_ports.push(ports);
        }
        let (parents, mismatch) = infer_parents(&open_ports, false);
        let slaves = slave_ports.into_iter().enumerate().map(|(index, ports)| {
            let edge = parents.get(index).copied().flatten();
            BusTopologySlave {
                position: index + 1,
                parent: edge.map(|(parent, _)| parent + 1),
                parent_port: edge.map(|(parent, slot)| open_ports[parent][slot]),
                entry_port: open_ports[index].first().copied(),
                ports,
            }
        }).collect();
        let warning = mismatch.map(|(index, reason)| format!("从站 {} {reason}", index + 1));
        Ok(BusTopology { slaves, warning })
    }

    pub(crate) fn confirm_process_address(&mut self, position: i64) -> Result<u16, TransportError> {
        match self.write_address(position)? {
            Address::Station { adp, .. } => Ok(adp),
            Address::Position(_) => unreachable!(),
        }
    }

    pub(crate) fn station_fingerprint(&self, position: i64) -> Result<Fingerprint, TransportError> {
        self.topology.as_ref().and_then(|model| model.get(position))
            .map(|slave| slave.fingerprint.clone()).ok_or_else(|| address_error(position))
    }

    // A missing downstream station invalidates the bus count. Allow only an
    // OP -> SAFEOP write to a configured station still verified by AP and FP.
    pub(crate) fn stop_configured_station(
        &mut self, position: i64, adp: u16, fingerprint: &Fingerprint, deadline: Instant,
    ) -> Result<(u16, u16), TransportError> {
        let address = Address::Station { position, adp };
        self.check_fingerprint(Address::Position(position), fingerprint)?;
        self.check_fingerprint(address, fingerprint)?;
        let mut requested = false;
        loop {
            let replies = self.read_many(FPRD, adp, &[(0x0130, 2), (0x0134, 2), (0x0141, 1), (0x0220, 2)], 60_000)?;
            if replies.iter().any(|reply| reply.wkc != 1) {
                return Err(address_error(position));
            }
            let status = u16::from_le_bytes(replies[0].data.as_slice().try_into().unwrap());
            let code = u16::from_le_bytes(replies[1].data.as_slice().try_into().unwrap());
            if !matches!(status & 0x0f, 1 | 2 | 3 | 4 | 8) {
                return Err(TransportError::failed(format!("从站 {position} AL 状态无效（0x{status:04X}）")));
            }
            if status & 0x1f != 8 {
                return Ok((status, code));
            }
            if Instant::now() >= deadline {
                return Err(crate::runtime::cycle::transition_timeout(position));
            }
            if !requested && (replies[2].data[0] & 1 != 0 || replies[3].data[0] & 1 == 0) {
                self.check_fingerprint(Address::Position(position), fingerprint)?;
                self.check_fingerprint(address, fingerprint)?;
                self.write_checked(address, 0x0120, &4u16.to_le_bytes(), None)?;
                requested = true;
            }
            sleep(Duration::from_millis(1));
        }
    }

    pub fn invalidate_topology(&mut self) {
        self.topology = None;
        self.topology_generation += 1;
    }

    pub fn build_topology(&mut self, discovered: Vec<Fingerprint>) -> Result<Vec<u16>, TransportError> {
        self.invalidate_topology();
        let count = self.brd(0, 2, None).map_err(|_| address_error(1))?.wkc;
        if usize::from(count) != discovered.len() {
            return Err(address_error(i64::from(count).min(discovered.len() as i64) + 1));
        }
        let mut slaves = Vec::with_capacity(discovered.len());
        for (index, expected) in discovered.into_iter().enumerate() {
            let position = index as i64 + 1;
            let allowed = [(0x0000, 2), (STATION_ADDRESS, 2), (0x0140, 1), (0x0E00, 8)];
            if expected.iter().any(|(ado, data)| !allowed.contains(&(*ado, data.len())))
                || !expected.iter().any(|(ado, _)| *ado == 0)
            {
                return Err(address_error(position));
            }
            let mut requests = vec![(0x0004, 6), (STATION_ADDRESS.into(), 4), (ALIAS_CONTROL.into(), 1)];
            requests.extend(expected.iter().filter(|(ado, _)| *ado != STATION_ADDRESS)
                .map(|(ado, data)| (i64::from(*ado), data.len() as i64)));
            let replies = self.read_many(APRD, position_adp(position), &requests, 60_000)
                .map_err(|_| address_error(position))?;
            if replies.len() != requests.len() || replies.iter().zip(&requests).any(|(reply, &(_, length))| {
                reply.wkc != 1 || reply.data.len() != length as usize
                    || reply.adp.wrapping_sub(position_adp(position)) != count
            }) {
                return Err(address_error(position));
            }
            let features = &replies[0].data;
            let addresses = &replies[1].data;
            let mut fingerprint = vec![(STATION_ADDRESS, addresses[..2].to_vec())];
            fingerprint.extend(expected.iter().filter(|(ado, _)| *ado != STATION_ADDRESS)
                .zip(&replies[3..]).map(|((ado, _), reply)| (*ado, reply.data.clone())));
            if !expected.iter().all(|register| fingerprint.contains(register)) {
                return Err(address_error(position));
            }
            slaves.push(Slave {
                address: u16::from_le_bytes([addresses[0], addresses[1]]),
                alias: u16::from_le_bytes([addresses[2], addresses[3]]),
                alias_enabled: replies[2].data[0] & 1 != 0,
                fingerprint,
                _fmmu_count: features[0],
                _sm_count: features[1],
                _features: u16::from_le_bytes([features[4], features[5]]),
            });
        }
        let enabled_aliases: HashSet<_> = slaves.iter().filter(|slave| slave.alias_enabled)
            .map(|slave| slave.alias).collect();
        let addresses = (STATION_ADDRESS_OFFSET + 1..=u16::MAX)
            .filter(|address| !enabled_aliases.contains(address))
            .take(slaves.len())
            .collect::<Vec<_>>();
        if addresses.len() != slaves.len() {
            return Err(assignment_error(addresses.len() as i64 + 1, "没有可用站地址"));
        }
        self.topology = Some(Topology { slaves });
        if let Err(error) = self.assign_station_addresses(&addresses) {
            self.invalidate_topology();
            return Err(error);
        }
        Ok(addresses)
    }

    fn assign_station_addresses(&mut self, addresses: &[u16]) -> Result<(), TransportError> {
        // Old station addresses can overlap new ones until all positional writes complete.
        for (index, &address) in addresses.iter().enumerate() {
            let position = index as i64 + 1;
            let bytes = address.to_le_bytes();
            let ap = Address::Position(position);
            self.write_checked(ap, STATION_ADDRESS, &bytes, None)
                .map_err(|error| assignment_error(position, error.message))?;
            let actual = self.read_checked(ap, STATION_ADDRESS, 2)
                .map_err(|error| assignment_error(position, error.message))?;
            if actual != bytes {
                let actual = u16::from_le_bytes([actual[0], actual[1]]);
                return Err(assignment_error(position, format!(
                    "0x0010 回读为 0x{actual:04X}，预期 0x{address:04X}"
                )));
            }
            let slave = &mut self.topology.as_mut().unwrap().slaves[index];
            slave.address = address;
            slave.fingerprint[0].1 = actual;
        }
        for (index, &address) in addresses.iter().enumerate() {
            let position = index as i64 + 1;
            self.confirm_write_address(position).map_err(|error| assignment_error(position, format!(
                "从站身份校验失败（站地址 0x{address:04X}）：{}", error.message
            )))?;
        }
        Ok(())
    }

    fn check_fingerprint(&mut self, address: Address, expected: &Fingerprint) -> Result<(), TransportError> {
        let (cmd, adp) = address.read();
        let requests: Vec<_> = expected.iter().map(|(ado, bytes)| (i64::from(*ado), bytes.len() as i64)).collect();
        let replies = self.read_many(cmd, adp, &requests, 60_000)?;
        if replies.len() != expected.len() {
            return Err(TransportError::failed("从站身份校验无有效应答"));
        }
        for (reply, (ado, bytes)) in replies.iter().zip(expected) {
            if reply.wkc != 1 {
                return Err(TransportError::failed(format!("0x{ado:04X} WKC={}，预期 1", reply.wkc)));
            }
            if reply.data != *bytes {
                return Err(TransportError::failed(format!("从站身份已变化（0x{ado:04X}）")));
            }
        }
        Ok(())
    }

    pub fn check_write_topology(&mut self, position: Option<i64>) -> Result<(), TransportError> {
        let target = position.unwrap_or(1);
        let mut positions = match &self.topology {
            Some(model) if model.count() > 0 => 1..=i64::from(model.count()),
            _ => return Err(address_error(target)),
        };
        if let Some(target) = position {
            positions = target..=target;
        }
        let _ = self.brd(0, 2, None).map_err(|error| {
            self.invalidate_topology();
            if error.kind == "not_sent" { error } else { address_error(target) }
        })?;
        for target in positions {
            let fingerprint = self.topology.as_ref().and_then(|model| model.get(target))
                .map(|slave| slave.fingerprint.clone());
            if !fingerprint.is_some_and(|expected| {
                self.check_fingerprint(Address::Position(target), &expected).is_ok() && self.topology.is_some()
            }) {
                self.invalidate_topology();
                return Err(address_error(target));
            }
        }
        Ok(())
    }

    pub(super) fn read_address(&self, position: i64) -> Address {
        self.topology.as_ref().and_then(|model| model.unique_address(position))
            .map_or(Address::Position(position), |adp| Address::Station { position, adp })
    }

    /// Check the WKC of a datagram sent to a modeled station address. WKC 0 can be a
    /// SyncManager buffer that blocks the access or a slave that lost its address, so
    /// one APRD of 0x0010 tells them apart; WKC above 1 is always an address conflict.
    pub(super) fn check_station_wkc(&mut self, address: Address, wkc: u16) -> Result<(), TransportError> {
        let Address::Station { position, adp } = address else {
            return Ok(());
        };
        if wkc == 1 {
            return Ok(());
        }
        if wkc == 0
            && self.single_read(APRD, position_adp(position), STATION_ADDRESS, 2, SINGLE_TIMEOUT)
                .is_ok_and(|reply| reply.wkc == 1 && reply.data == adp.to_le_bytes())
            && self.topology.is_some()
        {
            return Ok(());
        }
        self.invalidate_topology();
        Err(address_error(position))
    }

    pub(super) fn protocol_read_address(&mut self, position: i64) -> Result<Address, TransportError> {
        if self.topology.is_some() {
            self.check_write_topology(Some(position))?;
        }
        let address = self.read_address(position);
        if let Address::Station { .. } = address {
            let fingerprint = self.topology.as_ref().unwrap().get(position).unwrap().fingerprint.clone();
            if self.check_fingerprint(address, &fingerprint).is_err() {
                self.invalidate_topology();
                return Err(address_error(position));
            }
        }
        Ok(address)
    }

    pub(super) fn write_address(&mut self, position: i64) -> Result<Address, TransportError> {
        self.check_write_topology(Some(position))?;
        self.confirm_write_address(position).map_err(|_| {
            self.invalidate_topology();
            address_error(position)
        })
    }

    fn confirm_write_address(&mut self, position: i64) -> Result<Address, TransportError> {
        let model = self.topology.as_ref().ok_or_else(|| address_error(position))?;
        let adp = model.unique_address(position).ok_or_else(|| address_error(position))?;
        let fingerprint = model.get(position).unwrap().fingerprint.clone();
        let address = Address::Station { position, adp };
        self.check_fingerprint(address, &fingerprint)?;
        Ok(address)
    }

    /// Read all active FMMUs as (position, FMMU index, mapping).
    pub fn inventory_fmmus(&mut self) -> Result<Vec<(i64, u8, FmmuConfig)>, TransportError> {
        let count = self.brd(0, 2, None)?.wkc;
        let mut active = Vec::new();
        for position in 1..=i64::from(count) {
            let ap = Address::Position(position);
            let fmmus = self.read_checked(ap, FMMU_COUNT, 1)?[0];
            if fmmus > MAX_FMMUS {
                return Err(TransportError::failed(format!("Slave {position} has invalid FMMU count {fmmus}")));
            }
            if fmmus != 0 {
                let block = self.read_checked(ap, FMMU_BASE, usize::from(fmmus) * FMMU_SIZE)?;
                let indexes = block.chunks_exact(FMMU_SIZE).enumerate()
                    .filter(|(_, entry)| entry[12] & 1 != 0).map(|(index, _)| index as u8);
                let mappings = pdo::inventory_fmmus(&block, fmmus)
                    .map_err(|error| TransportError::failed(error.to_string()))?;
                active.extend(indexes.zip(mappings).map(|(index, fmmu)| (position, index, fmmu)));
            }
        }
        Ok(active)
    }
}

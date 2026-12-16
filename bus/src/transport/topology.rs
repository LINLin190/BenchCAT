use super::*;
use crate::pdo::{self, FmmuConfig};

const STATION_ADDRESS: u16 = 0x0010;
const ALIAS_CONTROL: u16 = 0x0103;
const FMMU_BASE: u16 = 0x0600;
const FMMU_COUNT: u16 = 0x0004;
const FMMU_SIZE: usize = 16;
const MAX_FMMUS: u8 = 16;

type Fingerprint = Vec<(u16, Vec<u8>)>;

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
    TransportError::new("station_address", format!("无法确认从站 {position} 的通信地址，请重新扫描。"))
}

impl<T: FrameExchange> Transport<T> {
    pub(crate) fn confirm_process_address(&mut self, position: i64) -> Result<u16, TransportError> {
        match self.write_address(position)? {
            Address::Station { adp, .. } => Ok(adp),
            Address::Position(_) => unreachable!(),
        }
    }
    pub fn invalidate_topology(&mut self) {
        self.topology = None;
        self.topology_generation += 1;
    }

    pub fn build_topology(&mut self, discovered: Vec<Vec<(u16, Vec<u8>)>>) -> Result<(), TransportError> {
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
        self.topology = Some(Topology { slaves });
        Ok(())
    }

    fn check_fingerprint(&mut self, address: Address, expected: &Fingerprint) -> bool {
        let (cmd, adp) = address.read();
        let requests: Vec<_> = expected.iter().map(|(ado, bytes)| (i64::from(*ado), bytes.len() as i64)).collect();
        self.read_many(cmd, adp, &requests, 60_000).is_ok_and(|replies| {
            replies.len() == expected.len() && replies.iter().zip(expected)
                .all(|(reply, (_, bytes))| reply.wkc == 1 && reply.data == *bytes)
        })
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
                self.check_fingerprint(Address::Position(target), &expected) && self.topology.is_some()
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
            if !self.check_fingerprint(address, &fingerprint) {
                self.invalidate_topology();
                return Err(address_error(position));
            }
        }
        Ok(address)
    }

    pub(super) fn write_address(&mut self, position: i64) -> Result<Address, TransportError> {
        self.check_write_topology(Some(position))?;
        let result = self.confirm_write_address(position);
        if result.is_err() {
            self.invalidate_topology();
        }
        result
    }

    fn confirm_write_address(&mut self, position: i64) -> Result<Address, TransportError> {
        let model = self.topology.as_ref().unwrap();
        let slave = model.get(position).unwrap();
        let mut fingerprint = slave.fingerprint.clone();
        if let Some(adp) = model.unique_address(position) {
            let address = Address::Station { position, adp };
            if self.check_fingerprint(address, &fingerprint) {
                return Ok(address);
            }
            return Err(address_error(position));
        }

        let start = u16::try_from(0x1000 + position).map_err(|_| address_error(position))?;
        let address = (start..=u16::MAX).find(|address| !model.slaves.iter().any(|s| s.answers_at(*address)))
            .ok_or_else(|| address_error(position))?;
        let bytes = address.to_le_bytes();
        let ap = Address::Position(position);
        self.write_checked(ap, STATION_ADDRESS, &bytes, None).map_err(|_| address_error(position))?;
        if self.read_checked(ap, STATION_ADDRESS, 2).map_err(|_| address_error(position))? != bytes
            || self.topology.is_none()
        {
            return Err(address_error(position));
        }
        fingerprint[0].1 = bytes.to_vec();
        let fixed = Address::Station { position, adp: address };
        if !self.check_fingerprint(fixed, &fingerprint) {
            return Err(address_error(position));
        }
        let slave = &mut self.topology.as_mut().unwrap().slaves[position as usize - 1];
        slave.address = address;
        slave.fingerprint = fingerprint;
        Ok(fixed)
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

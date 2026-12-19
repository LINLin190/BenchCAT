use super::*;
use crate::dc::{self, Node, Sample, Timebase};
use crate::runtime::cycle::Station;
use std::time::{SystemTime, UNIX_EPOCH};

impl<T: FrameExchange> Transport<T> {
    pub(crate) fn dc_cleanup(&mut self, action: impl FnOnce(&mut Self) -> Result<(), TransportError>) -> Option<String> {
        self.cleanup = true;
        let result = action(self);
        self.cleanup = false;
        result.err().map(|error| error.message)
    }

    pub(crate) fn dc_initialize(&mut self) -> Result<Timebase, TransportError> {
        self.check_write_topology(None)?;
        let count = self.topology.as_ref().unwrap().count();
        let mut nodes = Vec::with_capacity(usize::from(count));
        let mut clocks = Vec::new();
        for position in 1..=i64::from(count) {
            let reads = self.station_read_many(position, &[(0x0008, 2), (0x0110, 2)], 60_000)?;
            if reads.iter().any(|reply| reply.wkc != 1) {
                return Err(topology::address_error(position));
            }
            let word = |i: usize| u16::from_le_bytes(reads[i].data.as_slice().try_into().unwrap());
            let status = word(1);
            let ports = (0..4).fold(0, |mask, port| {
                if (status >> (8 + 2 * port)) & 3 == 2 { mask | (1 << port) } else { mask }
            });
            nodes.push(Node { ports, times: None });
            let features = word(0);
            if features & 4 != 0 {
                let address = self.confirm_process_address(position)?;
                let width = if features & 8 != 0 { 8 } else { 4 };
                clocks.push((Station { position, address }, width, 0));
            }
        }
        let Some(&(reference, reference_width, _)) = clocks.first() else {
            return Err(TransportError::failed("总线上没有支持 DC 的从站"));
        };
        let host_latch = Instant::now();
        let utc_ns = SystemTime::now().duration_since(UNIX_EPOCH + Duration::from_secs(946_684_800))
            .map_err(|_| TransportError::failed("本机系统时间早于 2000 年，请校准系统时间"))?.as_nanos() as u64;
        let latch = self.single(0x08, 0, 0x0900, vec![0; 4], SINGLE_TIMEOUT)?;
        if latch.adp != count || latch.wkc < clocks.len() as u16 || latch.wkc > count {
            return Err(TransportError::failed("读取 DC 端口接收时间无应答"));
        }

        for (station, width, ep) in &mut clocks {
            let node = &mut nodes[station.position as usize - 1];
            let mut times = [0u32; 4];
            let mut registers: Vec<_> = (0..4).filter(|port| node.ports & (1 << port) != 0)
                .map(|port| (0x0900 + port * 4, 4)).collect();
            registers.push((0x0918, *width as i64));
            let reads = self.station_read_many(station.position, &registers, 60_000)?;
            if reads.iter().any(|reply| reply.wkc != 1) {
                return Err(topology::address_error(station.position));
            }
            for (&(ado, _), reply) in registers.iter().zip(&reads).take(registers.len() - 1) {
                times[(ado as usize - 0x0900) / 4] = u32::from_le_bytes(reply.data.as_slice().try_into().unwrap());
            }
            node.times = Some(times);
            let mut time = [0; 8];
            time[..*width].copy_from_slice(&reads.last().unwrap().data);
            *ep = u64::from_le_bytes(time);
        }
        let delays = dc::propagation_delays(&nodes).map_err(|index| {
            TransportError::failed(format!("从站 {} 的 DC 端口接收时间异常，无法计算传播延时", index + 1))
        })?;
        self.check_write_topology(None)?;
        for (station, width, ep) in &clocks {
            let position = station.position;
            let delay = delays[position as usize - 1].unwrap().to_le_bytes();
            let offset = utc_ns.wrapping_sub(*ep).to_le_bytes();
            self.dc_write_checked(position, 0x0928, &delay)?;
            self.dc_write_checked(position, 0x0920, &offset[..*width])?;
            self.dc_write_checked(position, 0x0934, &0x0c00u16.to_le_bytes())?;
            self.dc_write_checked(position, 0x0930, &0x1000u16.to_le_bytes())?;
        }

        let base = Timebase {
            reference,
            reference_64: reference_width == 8,
            followers: clocks.into_iter().skip(1).map(|(station, _, _)| station).collect(),
            sample: Sample { time: utc_ns, sent: host_latch },
        };
        let cutoff = Instant::now() + Duration::from_secs(5);
        self.dc_settle(base, self.operation_deadline.map_or(cutoff, |deadline| deadline.min(cutoff)))
    }

    pub(crate) fn dc_write_checked(&mut self, position: i64, ado: u16, value: &[u8]) -> Result<(), TransportError> {
        self.fp_wr(position, ado, value)?;
        if self.fp_rd(position, ado, value.len())? != value {
            return Err(TransportError::failed(format!("从站 {position} 的 0x{ado:04X} 回读不一致")));
        }
        Ok(())
    }

    fn dc_settle(&mut self, mut base: Timebase, deadline: Instant) -> Result<Timebase, TransportError> {
        let mut count = 0;
        let mut consecutive = 0;
        let mut next_check = Instant::now();
        let mut worst = None;
        let mut last_time = None;
        let mut qualified_sample = false;
        let datagram = base.datagram();
        while Instant::now() < deadline {
            let sent = Instant::now();
            let reply = match self.single_until(datagram.clone(), SINGLE_TIMEOUT, Some(deadline)) {
                Ok(reply) => reply,
                Err(error) if Instant::now() >= deadline && error.kind != "media_disconnected" => break,
                Err(error) => return Err(error),
            };
            if reply.wkc != base.expected_wkc() {
                return Err(TransportError::failed(format!("DC 参考时钟应答异常（从站 {}，WKC {}，预期 {}）",
                    base.reference.position, reply.wkc, base.expected_wkc())));
            }
            let time = base.reference_time(&reply.data, sent);
            if last_time.is_some_and(|previous| time <= previous) {
                return Err(TransportError::failed(format!("从站 {}（DC 参考时钟）的系统时间未推进", base.reference.position)));
            }
            last_time = Some(time);
            if sent.elapsed() <= Duration::from_millis(1) {
                base.sample = Sample { time, sent };
                qualified_sample = true;
            }
            count += 1;
            // A small phase error alone can pass while the slave clocks are still adjusting their speed;
            // train with separate frames first, as the Beckhoff ESC manual suggests (~15,000).
            if count < 15_000 || Instant::now() < next_check {
                continue;
            }
            worst = None;
            for station in &base.followers {
                let reply = self.single_until(Datagram {
                    cmd: FPRD, adp: station.address, ado: dc::TIME_DIFF, data: vec![0; 4],
                }, SINGLE_TIMEOUT, Some(deadline));
                let reply = match reply {
                    Ok(reply) if reply.wkc == 1 => reply,
                    _ if Instant::now() >= deadline => break,
                    Ok(_) => return Err(topology::address_error(station.position)),
                    Err(error) => return Err(error),
                };
                let diff = dc::difference(&reply.data);
                if worst.is_none_or(|(_, largest)| diff > largest) {
                    worst = Some((station.position, diff));
                }
            }
            if Instant::now() >= deadline { break }
            if worst.is_none_or(|(_, diff)| diff <= dc::CONVERGED_NS) && qualified_sample {
                consecutive += 1;
                if consecutive == 5 { return Ok(base) }
            } else {
                consecutive = 0;
            }
            next_check = Instant::now() + Duration::from_millis(20);
        }
        let (position, detail) = worst.map_or((base.reference.position, "无有效时差样本".to_owned()),
            |(position, diff)| (position, format!("末次时差 {diff} ns")));
        Err(TransportError::new("dc_sync", format!("从站 {position}：等待时钟同步超时（{detail}）")).at_position(position))
    }
}

use crate::frame::{self, Datagram, Reply};
use crate::mailbox::{BusError, MailboxBus};
use crate::npcap::NpcapError;
use crate::runtime::{BusClient, Exchange, FrameExchange};
use crate::sii::{self, SiiData};
use serde::Serialize;
use std::thread::sleep;
use std::time::{Duration, Instant};

mod topology;
mod dc;
pub use topology::BusTopology;
pub(crate) use topology::Fingerprint;
use topology::Topology;

const SINGLE_TIMEOUT: Duration = Duration::from_millis(60);
const EEPROM_TIMEOUT: Duration = Duration::from_millis(100);
const EEPROM_POLL_INTERVAL: Duration = Duration::from_micros(200);
const EEPROM_WRITE_DELAY: Duration = Duration::from_micros(400);
const EEPROM_ACCESS: u16 = 0x0500;
const EEPROM_STATUS: u16 = 0x0502;
const EEPROM_DATA: u16 = 0x0508;
const APRD: u8 = 0x01;
const APWR: u8 = 0x02;
const FPRD: u8 = 0x04;
const FPWR: u8 = 0x05;
const BRD: u8 = 0x07;

#[derive(Clone, Copy)]
enum Address {
    Position(i64),
    Station { position: i64, adp: u16 },
}

impl Address {
    fn read(self) -> (u8, u16) {
        match self {
            Self::Position(position) => (APRD, position_adp(position)),
            Self::Station { adp, .. } => (FPRD, adp),
        }
    }

    fn write(self) -> (u8, u16) {
        let (cmd, adp) = self.read();
        (cmd + 1, adp)
    }

    fn position(self) -> i64 {
        match self {
            Self::Position(position) | Self::Station { position, .. } => position,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct TransportError {
    pub kind: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub(crate) state: Option<StateError>,
}

#[derive(Debug, Serialize)]
pub(crate) struct StateError {
    pub position: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_state: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_state: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub al_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub al_code: Option<u16>,
}

impl TransportError {
    pub(crate) fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), detail: None, state: None }
    }

    pub(crate) fn at_position(mut self, position: i64) -> Self {
        self.state = Some(StateError {
            position, from_state: None, to_state: None, al_status: None, al_code: None,
        });
        self
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::new("failed", message)
    }

    pub fn isolation_failed(reason: String) -> Self {
        Self::new("isolation_failed", reason)
    }

    // Argument errors; the Python client raises ValueError like the old channel.
    fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid", message)
    }

    pub fn not_sent() -> Self {
        Self::new("not_sent", "请求排队超时，未发出")
    }

    pub(crate) fn pcap(error: NpcapError, context: &str) -> Self {
        match error {
            NpcapError::MediaDisconnected => Self::new("media_disconnected", "网卡没有链路"),
            NpcapError::Library(_) => Self::failed("未检测到 Npcap，请先安装"),
            NpcapError::ImmediateReceive(detail) => Self::failed(format!(
                "无法设置 EtherCAT 即时接收：{}",
                detail_or(&detail, "unknown error")
            )),
            NpcapError::CompileFilter(detail) => Self::failed(format!(
                "无法编译 EtherCAT 接收过滤器：{}",
                detail_or(&detail, "unknown error")
            )),
            NpcapError::SetFilter(detail) => Self::failed(format!(
                "无法设置 EtherCAT 接收过滤器：{}",
                detail_or(&detail, "unknown error")
            )),
            NpcapError::Other(detail) => {
                Self::failed(format!("{context}：{}", detail_or(&detail, "未知错误")))
            }
        }
    }
}

fn detail_or<'a>(detail: &'a str, fallback: &'a str) -> &'a str {
    if detail.is_empty() {
        fallback
    } else {
        detail
    }
}

pub struct Transport<T = BusClient> {
    exchange: T,
    arrival: Option<Instant>,
    operation_deadline: Option<Instant>,
    cycle_epoch: Option<u64>,
    cleanup: bool,
    topology: Option<Topology>,
    topology_generation: u64,
}

impl<T: FrameExchange> Transport<T> {
    pub fn new(exchange: T) -> Self {
        Self { exchange, arrival: None, operation_deadline: None, cycle_epoch: None, cleanup: false, topology: None, topology_generation: 0 }
    }

    pub fn topology_generation(&self) -> u64 { self.topology_generation }

    pub fn begin_request(&mut self, arrival: Instant, deadline: Option<Instant>) {
        self.arrival = Some(arrival);
        self.operation_deadline = deadline;
        self.cycle_epoch = None;
    }

    pub(crate) fn guard_cycle_epoch(&mut self, epoch: u64) {
        self.cycle_epoch = Some(epoch);
    }

    fn exchange(
        &mut self,
        datagrams: Vec<Datagram>,
        timeout: Duration,
        many: bool,
        deadline: Option<Instant>,
    ) -> Result<Vec<Reply>, TransportError> {
        // Reserve a send slot separately from the on-wire response budget.
        let queued = self.arrival.take().unwrap_or_else(Instant::now);
        let admission = queued + SINGLE_TIMEOUT;
        let limit = if self.cleanup { None } else { self.operation_deadline };
        let deadline = limit.into_iter().chain(deadline).min().unwrap_or(admission + timeout);
        let cmd = datagrams[0].cmd;
        let adp = datagrams[0].adp;
        let result = self.exchange.exchange(Exchange {
            datagrams, timeout, deadline, many, cleanup: self.cleanup,
            send_by: deadline.min(admission),
            cycle_epoch: self.cycle_epoch.filter(|_| !self.cleanup),
        });
        if let Some(model) = &self.topology {
            let changed = match &result {
                Ok(replies) => replies.iter().any(|reply| match cmd {
                    APRD | APWR => reply.adp.wrapping_sub(adp) != model.count(),
                    BRD => reply.wkc != model.count(),
                    FPRD | FPWR => reply.wkc > 1,
                    _ => false,
                }),
                Err(error) => error.kind == "media_disconnected",
            };
            if changed {
                self.invalidate_topology();
            }
        }
        result
    }

    fn single(
        &mut self,
        cmd: u8,
        adp: u16,
        ado: u16,
        data: Vec<u8>,
        timeout: Duration,
    ) -> Result<Reply, TransportError> {
        self.single_until(Datagram { cmd, adp, ado, data }, timeout, None)
    }

    fn single_until(
        &mut self,
        datagram: Datagram,
        timeout: Duration,
        deadline: Option<Instant>,
    ) -> Result<Reply, TransportError> {
        let replies = self.exchange(vec![datagram], timeout, false, deadline)?;
        Ok(replies.into_iter().next().unwrap())
    }

    fn single_read(
        &mut self,
        cmd: u8,
        adp: u16,
        ado: u16,
        length: usize,
        timeout: Duration,
    ) -> Result<Reply, TransportError> {
        self.single(cmd, adp, ado, vec![0; length], timeout)
    }

    pub fn brd(
        &mut self,
        ado: u16,
        length: usize,
        timeout_us: Option<i64>,
    ) -> Result<Reply, TransportError> {
        let timeout = timeout_us.map_or(SINGLE_TIMEOUT, read_timeout);
        self.single_read(BRD, 0, ado, length, timeout)
    }

    pub fn aprd(
        &mut self,
        position: i64,
        ado: u16,
        length: usize,
        timeout_us: Option<i64>,
    ) -> Result<Reply, TransportError> {
        let timeout = timeout_us.map_or(SINGLE_TIMEOUT, read_timeout);
        self.single_read(APRD, position_adp(position), ado, length, timeout)
    }

    pub fn read_many(
        &mut self,
        cmd: u8,
        adp: u16,
        requests: &[(i64, i64)],
        timeout_us: i64,
    ) -> Result<Vec<Reply>, TransportError> {
        if !matches!(cmd, APRD | FPRD) || !(1..=frame::MAX_DATAGRAMS).contains(&requests.len()) {
            return Err(TransportError::invalid("Invalid register read frame"));
        }
        let mut datagrams = Vec::with_capacity(requests.len());
        let mut payload = 0;
        for &(ado, length) in requests {
            if !(1..=256).contains(&length) || !(0..=0x10000 - length).contains(&ado) {
                return Err(TransportError::invalid("Invalid register read range"));
            }
            payload += length as usize + 12;
            datagrams.push(Datagram {
                cmd,
                adp,
                ado: ado as u16,
                data: vec![0; length as usize],
            });
        }
        if payload > frame::MAX_PAYLOAD {
            return Err(TransportError::invalid(
                "Register datagrams exceed the Ethernet frame capacity",
            ));
        }
        self.exchange(datagrams, read_timeout(timeout_us), true, None)
    }

    fn write(
        &mut self,
        cmd: u8,
        adp: u16,
        ado: u16,
        data: &[u8],
        timeout_us: Option<i64>,
    ) -> Result<u16, TransportError> {
        let timeout = timeout_us.map_or(SINGLE_TIMEOUT, read_timeout);
        Ok(self.single(cmd, adp, ado, data.to_vec(), timeout)?.wkc)
    }

    pub fn station_read(
        &mut self,
        position: i64,
        ado: u16,
        length: usize,
        timeout_us: Option<i64>,
    ) -> Result<Reply, TransportError> {
        let address = self.read_address(position);
        let (cmd, adp) = address.read();
        let timeout = timeout_us.map_or(SINGLE_TIMEOUT, read_timeout);
        let reply = self.single_read(cmd, adp, ado, length, timeout)?;
        self.check_station_wkc(address, reply.wkc)?;
        Ok(reply)
    }

    pub fn station_read_many(
        &mut self,
        position: i64,
        requests: &[(i64, i64)],
        timeout_us: i64,
    ) -> Result<Vec<Reply>, TransportError> {
        let address = self.read_address(position);
        let (cmd, adp) = address.read();
        let replies = self.read_many(cmd, adp, requests, timeout_us)?;
        if let Some(wkc) = replies.iter().map(|reply| reply.wkc).filter(|&wkc| wkc != 1).max() {
            self.check_station_wkc(address, wkc)?;
        }
        Ok(replies)
    }

    pub fn station_write_raw(
        &mut self,
        position: i64,
        ado: u16,
        data: &[u8],
        timeout_us: Option<i64>,
    ) -> Result<u16, TransportError> {
        let address = self.write_address(position)?;
        let (cmd, adp) = address.write();
        let byte_at = |offset: u16| offset.checked_sub(ado).and_then(|i| data.get(usize::from(i)));
        let end = usize::from(ado) + data.len();
        let changes_topology = (ado < 0x0014 && end > 0x0010)
            || (ado < 0x0104 && end > 0x0100)
            || [0x0040, 0x0041].iter().any(|&offset| byte_at(offset) == Some(&b'S'));
        if changes_topology {
            self.invalidate_topology();
        }
        let wkc = self.write(cmd, adp, ado, data, timeout_us)?;
        if !changes_topology {
            self.check_station_wkc(address, wkc)?;
        }
        Ok(wkc)
    }

    pub fn station_write(
        &mut self,
        position: i64,
        ado: u16,
        data: &[u8],
        timeout_us: Option<i64>,
    ) -> Result<(), TransportError> {
        let wkc = self.station_write_raw(position, ado, data, timeout_us)?;
        if wkc != 1 {
            return Err(TransportError::failed(format!(
                "写入 0x{ado:04X} 失败（WKC={wkc}）"
            )));
        }
        Ok(())
    }

    /// The ESC accepts R, E, S only in three consecutive frames, so the address is checked once before them.
    pub fn esc_reset(&mut self, position: i64) -> Result<(), TransportError> {
        let (cmd, adp) = self.write_address(position)?.write();
        for byte in b"RE" {
            let wkc = self.write(cmd, adp, 0x0040, &[*byte], None)?;
            if wkc != 1 {
                return Err(TransportError::failed(format!("写入 0x0040 失败（WKC={wkc}）")));
            }
        }
        self.invalidate_topology();
        // The ESC resets as soon as S arrives, so its returning frame may be lost.
        match self.write(cmd, adp, 0x0040, b"S", None) {
            Ok(1) => Ok(()),
            Ok(wkc) => Err(TransportError::failed(format!("写入 0x0040 失败（WKC={wkc}）"))),
            Err(error) if error.kind == "unconfirmed" => Ok(()),
            Err(error) => Err(error),
        }
    }

    pub fn fp_rd(
        &mut self,
        position: i64,
        ado: u16,
        length: usize,
    ) -> Result<Vec<u8>, TransportError> {
        let Reply { data, wkc, .. } = self.station_read(position, ado, length, None)?;
        if wkc != 1 || data.len() != length {
            return Err(TransportError::failed(format!(
                "读取 0x{ado:04X} 失败（WKC={wkc}）"
            )));
        }
        Ok(data)
    }

    pub fn fp_wr(&mut self, position: i64, ado: u16, data: &[u8]) -> Result<(), TransportError> {
        self.station_write(position, ado, data, None)
    }

    fn write_checked(
        &mut self,
        address: Address,
        ado: u16,
        data: &[u8],
        timeout_us: Option<i64>,
    ) -> Result<(), TransportError> {
        let (cmd, adp) = address.write();
        let modeled = self.topology.is_some();
        let wkc = self.write(cmd, adp, ado, data, timeout_us)?;
        if modeled && self.topology.is_none() {
            return Err(topology::address_error(address.position()));
        }
        self.check_station_wkc(address, wkc)?;
        if wkc != 1 {
            return Err(TransportError::failed(format!(
                "写入 0x{ado:04X} 失败（WKC={wkc}）"
            )));
        }
        Ok(())
    }

    fn read_checked(
        &mut self,
        address: Address,
        ado: u16,
        length: usize,
    ) -> Result<Vec<u8>, TransportError> {
        let (cmd, adp) = address.read();
        let modeled = self.topology.is_some();
        let Reply { data, wkc, .. } = self.single_read(cmd, adp, ado, length, SINGLE_TIMEOUT)?;
        if modeled && self.topology.is_none() {
            return Err(topology::address_error(address.position()));
        }
        self.check_station_wkc(address, wkc)?;
        if wkc != 1 || data.len() != length {
            return Err(TransportError::failed(format!(
                "读取 0x{ado:04X} 失败（WKC={wkc}）"
            )));
        }
        Ok(data)
    }

    fn eeprom_idle(&mut self, address: Address) -> Result<u16, TransportError> {
        let deadline = Instant::now() + EEPROM_TIMEOUT;
        loop {
            let bytes = self.read_checked(address, EEPROM_STATUS, 2)?;
            let status = u16::from_le_bytes([bytes[0], bytes[1]]);
            if status & 0x8000 == 0 {
                return Ok(status);
            }
            if Instant::now() >= deadline {
                return Err(TransportError::failed(format!(
                    "EEPROM 忙超时（0x0502=0x{status:04X}）"
                )));
            }
            sleep(EEPROM_POLL_INTERVAL);
        }
    }

    fn eeprom_command(
        &mut self,
        address: Address,
        word: u16,
        data: Option<&[u8]>,
    ) -> Result<u16, TransportError> {
        for attempt in 0..3 {
            if self.eeprom_idle(address)? & 0x7800 != 0 {
                self.write_checked(address, EEPROM_STATUS, &[0, 0], None)?;
                self.eeprom_idle(address)?;
            }
            if let Some(data) = data {
                self.write_checked(address, EEPROM_DATA, data, None)?;
            }
            let command = if data.is_some() { 0x0201u16 } else { 0x0100u16 };
            let [cmd_low, cmd_high] = command.to_le_bytes();
            let [low, high] = word.to_le_bytes();
            self.write_checked(
                address,
                EEPROM_STATUS,
                &[cmd_low, cmd_high, low, high, 0, 0],
                None,
            )?;
            sleep(if data.is_some() {
                EEPROM_WRITE_DELAY
            } else {
                EEPROM_POLL_INTERVAL
            });
            let status = self.eeprom_idle(address)?;
            // Loading/CRC flags describe the old SII; they must not prohibit repair.
            if status & 0x6000 == 0 {
                return Ok(status);
            }
            if status & 0x2000 != 0 && status & 0x4000 == 0 && attempt < 2 {
                sleep(Duration::from_millis(1));
                continue;
            }
            return Err(TransportError::failed(format!(
                "EEPROM 读写失败（字地址 0x{word:04X}，0x0502=0x{status:04X}）"
            )));
        }
        unreachable!()
    }

    fn eeprom_take(&mut self, address: Address) -> Result<(), TransportError> {
        self.write_checked(address, EEPROM_ACCESS, &[2], None)?;
        self.write_checked(address, EEPROM_ACCESS, &[0], None)?;
        let deadline = Instant::now() + EEPROM_TIMEOUT;
        loop {
            let access = self.read_checked(address, EEPROM_ACCESS, 2)?;
            if (access[0] | access[1]) & 1 == 0 {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(TransportError::failed("未取得 EEPROM 控制权"));
            }
            sleep(EEPROM_POLL_INTERVAL);
        }
    }

    fn eeprom_access<R>(
        &mut self,
        address: Address,
        run: impl FnOnce(&mut Self) -> Result<R, TransportError>,
    ) -> Result<R, TransportError> {
        let original = self.read_checked(address, EEPROM_ACCESS, 2)?;
        let mut restore = original[0] & 3;
        if original[1] & 1 != 0 {
            restore = 1;
        }
        self.eeprom_idle(address)?;
        let modeled = self.topology.is_some();
        let operation = self.eeprom_take(address).and_then(|()| run(self));
        if modeled && self.topology.is_none() {
            return operation;
        }
        self.cleanup = true;
        let restoration = (|| {
            self.write_checked(address, EEPROM_ACCESS, &[restore], None)?;
            if self.read_checked(address, EEPROM_ACCESS, 1)?[0] & 3 != restore {
                return Err(TransportError::failed("EEPROM 控制权归还后读数不符"));
            }
            Ok(())
        })();
        self.cleanup = false;
        match (operation, restoration) {
            (operation, Ok(())) => operation,
            (Ok(_), Err(restore_error)) => Err(TransportError::new(
                restore_error.kind, format!("EEPROM 控制权归还失败：{}", restore_error.message),
            )),
            (Err(operation_error), Err(restore_error)) => Err(TransportError::new(
                operation_error.kind, format!("{}；EEPROM 控制权归还失败：{}", operation_error.message, restore_error.message),
            )),
        }
    }

    fn eeprom_read_words(
        &mut self,
        address: Address,
        start_word: i64,
        word_count: i64,
    ) -> Result<Vec<u8>, TransportError> {
        let first_word = start_word & !1;
        let mut data = Vec::new();
        for word in (first_word..start_word + word_count).step_by(2) {
            self.eeprom_command(address, word as u16, None)?;
            data.extend(self.read_checked(address, EEPROM_DATA, 4)?);
        }
        let offset = ((start_word - first_word) * 2) as usize;
        Ok(data[offset..offset + word_count as usize * 2].to_vec())
    }

    pub fn eeprom_read(
        &mut self,
        position: i64,
        start_word: i64,
        word_count: i64,
    ) -> Result<Vec<u8>, TransportError> {
        if start_word < 0 || word_count <= 0 {
            return Err(TransportError::invalid(
                "EEPROM 地址和长度必须是有效的整 Word 范围",
            ));
        }
        if word_count > 0x10000 - start_word {
            return Err(TransportError::invalid(
                "EEPROM 地址超出 128 KB 上限",
            ));
        }
        let address = self.protocol_read_address(position)?;
        self.eeprom_access(address, |this| {
            this.eeprom_read_words(address, start_word, word_count)
        })
    }

    pub fn eeprom_write(
        &mut self,
        position: i64,
        word_address: i64,
        data: &[u8],
    ) -> Result<(), TransportError> {
        if data.len() != 2 {
            return Err(TransportError::invalid(
                "EEPROM writes are exactly one 16-bit word",
            ));
        }
        if word_address < 0 {
            return Err(TransportError::invalid(
                "EEPROM 地址和长度必须是有效的整 Word 范围",
            ));
        }
        if word_address >= 0x10000 {
            return Err(TransportError::invalid(
                "EEPROM 地址超出 128 KB 上限",
            ));
        }
        let address = self.write_address(position)?;
        self.eeprom_access(address, |this| {
            this.eeprom_command(address, word_address as u16, Some(data))?;
            Ok(())
        })
    }

    fn eeprom_capacity_words(&mut self, address: Address) -> Result<i64, TransportError> {
        let size = self.eeprom_read_words(address, 0x3E, 1)?;
        let words = (i64::from(u16::from_le_bytes([size[0], size[1]])) + 1) * 64;
        if words > 0x10000 {
            return Err(TransportError::failed("EEPROM 地址超出 128 KB 上限"));
        }
        Ok(words)
    }

    pub(crate) fn read_process_sii(&mut self, position: i64) -> Result<SiiData, TransportError> {
        let address = self.write_address(position)?;
        self.eeprom_access(address, |this| this.read_sii_categories(address, &[
            sii::CATEGORY_GENERAL, sii::CATEGORY_FMMU, sii::CATEGORY_SM,
            sii::CATEGORY_TX_PDO, sii::CATEGORY_RX_PDO,
        ]))
    }

    pub fn require_coe_info(&mut self, position: i64) -> Result<(), TransportError> {
        if !(1..=i64::from(u16::MAX)).contains(&position) {
            return Err(TransportError::failed("从站位置无效"));
        }
        let address = self.protocol_read_address(position)?;
        let capability = self.eeprom_access(address, |this| {
            let protocols = this.eeprom_read_words(address, 0x1C, 1)?;
            if protocols[0] & (1 << 2) == 0 {
                return Ok(None);
            }
            let sii = this.read_sii_categories(address, &[sii::CATEGORY_GENERAL])?;
            Ok(Some(sii.coe_details.is_some_and(|details| details.sdo_info)))
        })?;
        match capability {
            Some(true) => Ok(()),
            Some(false) => Err(TransportError::new("coe_info_unavailable", "从站不支持 SDO 信息")
                .at_position(position)),
            None => Err(TransportError::new("coe_unsupported", "该从站不支持 CoE").at_position(position)),
        }
    }

    fn read_sii_categories(&mut self, address: Address, categories: &[u16]) -> Result<SiiData, TransportError> {
        let capacity_words = self.eeprom_capacity_words(address)?;
        let mut word = 0x40;
        let mut data = Vec::new();
        while word < capacity_words {
            let header = self.eeprom_read_words(address, word, 2.min(capacity_words - word))?;
            let kind = u16::from_le_bytes([header[0], header[1]]);
            if kind == 0xFFFF {
                data.extend([0xFF, 0xFF, 0, 0]);
                return sii::parse_sii(&data).map_err(|error| TransportError::failed(error.to_string()));
            }
            if header.len() != 4 {
                break;
            }
            let length = i64::from(u16::from_le_bytes([header[2], header[3]]));
            word += 2;
            if word + length > capacity_words {
                break;
            }
            if categories.contains(&kind) {
                data.extend(header);
                if length != 0 {
                    data.extend(self.eeprom_read_words(address, word, length)?);
                }
            }
            word += length;
        }
        Err(TransportError::failed("SII 类别超出声明容量或缺少结束标记"))
    }

    pub fn read_mailbox_sm_config(
        &mut self,
        position: i64,
        deadline: Instant,
    ) -> Result<Vec<u8>, TransportError> {
        let address = self.protocol_read_address(position)?;
        self.eeprom_access(address, |this| {
            let protocols = this.eeprom_read_words(address, 0x1C, 1)?;
            if protocols.as_slice() == [0, 0] {
                return Ok(Vec::new());
            }
            let capacity_words = this.eeprom_capacity_words(address)?;
            let mut word = 0x40;
            while word < capacity_words {
                if Instant::now() >= deadline {
                    return Err(TransportError::failed("读取 SII 邮箱配置超时"));
                }
                let count = 2.min(capacity_words - word);
                let header = this.eeprom_read_words(address, word, count)?;
                let kind = u16::from_le_bytes([header[0], header[1]]);
                if kind == 0xFFFF {
                    break;
                }
                let length = if header.len() >= 4 {
                    u16::from_le_bytes([header[2], header[3]]) as i64
                } else {
                    0
                };
                word += 2;
                if header.len() != 4 || word + length > capacity_words {
                    return Err(TransportError::failed("SII 类别超出声明容量"));
                }
                if kind == 41 {
                    if length < 8 || length % 4 != 0 {
                        return Err(TransportError::failed("SII 类别长度无效（SyncManager）"));
                    }
                    let entries = this.eeprom_read_words(address, word, 8)?;
                    let mut mailbox = Vec::with_capacity(16);
                    for (index, sm_type) in [1u8, 2u8].into_iter().enumerate() {
                        let sm = &entries[index * 8..index * 8 + 8];
                        let start = u16::from_le_bytes([sm[0], sm[1]]);
                        let sm_length = u16::from_le_bytes([sm[2], sm[3]]);
                        if sm[7] != sm_type || sm[6] & 0x0D != 1 || start == 0 || sm_length <= 1 {
                            return Err(TransportError::failed(format!(
                                "SII 邮箱 SM{index} 配置无效"
                            )));
                        }
                        // SII flags and type are not ESC activation or PDI control bytes.
                        mailbox.extend_from_slice(&sm[..5]);
                        mailbox.extend_from_slice(&[0, 1, 0]);
                    }
                    return Ok(mailbox);
                }
                word += length;
            }
            Err(TransportError::failed(
                "SII 声明支持邮箱，但缺少 SII 类别（SyncManager）",
            ))
        })
    }
}

impl From<TransportError> for BusError {
    fn from(error: TransportError) -> Self {
        if error.kind == "no_response" {
            Self::NoResponse
        } else {
            Self::Failed {
                kind: error.kind,
                message: error.message,
            }
        }
    }
}

pub struct StationBus<'a, T> {
    transport: &'a mut Transport<T>,
    address: Address,
    modeled: bool,
}

impl<T: FrameExchange> Transport<T> {
    pub fn mailbox_bus(&mut self, position: i64, write: bool) -> Result<StationBus<'_, T>, TransportError> {
        let address = if write { self.write_address(position)? } else { self.protocol_read_address(position)? };
        let modeled = self.topology.is_some();
        Ok(StationBus { transport: self, address, modeled })
    }
}

impl<T: FrameExchange> StationBus<'_, T> {
    fn read_until(
        &mut self, ado: u16, len: usize, timeout: Duration, deadline: Option<Instant>,
    ) -> Result<Reply, TransportError> {
        let (cmd, adp) = self.address.read();
        self.exchange(Datagram { cmd, adp, ado, data: vec![0; len] }, timeout, deadline)
    }

    pub fn read_config(&mut self) -> Result<Reply, TransportError> {
        self.read_until(0x0800, 16, SINGLE_TIMEOUT, None)
    }

    fn exchange(
        &mut self, datagram: Datagram, timeout: Duration, deadline: Option<Instant>,
    ) -> Result<Reply, TransportError> {
        if self.modeled && self.transport.topology.is_none() {
            return Err(topology::address_error(self.address.position()));
        }
        let reply = self.transport.single_until(datagram, timeout, deadline)?;
        if self.modeled && self.transport.topology.is_none() {
            return Err(topology::address_error(self.address.position()));
        }
        Ok(reply)
    }
}

impl<T: FrameExchange> MailboxBus for StationBus<'_, T> {
    fn read(
        &mut self,
        _position: i64,
        ado: u16,
        len: usize,
        timeout: Duration,
        deadline: Instant,
    ) -> Result<(Vec<u8>, u16), BusError> {
        let reply = self.read_until(ado, len, timeout, Some(deadline))?;
        Ok((reply.data, reply.wkc))
    }

    fn write(
        &mut self,
        _position: i64,
        ado: u16,
        data: &[u8],
        timeout: Duration,
        deadline: Instant,
    ) -> Result<u16, BusError> {
        let (cmd, adp) = self.address.write();
        Ok(self.exchange(Datagram { cmd, adp, ado, data: data.to_vec() }, timeout, Some(deadline))?.wkc)
    }
}

fn position_adp(position: i64) -> u16 {
    1u16.wrapping_sub(position as u16)
}

fn read_timeout(timeout_us: i64) -> Duration {
    Duration::from_micros(timeout_us.max(2000) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::{Link, PacketIo};
    use std::collections::VecDeque;

    struct Step {
        cmd: u8,
        adp: u16,
        ado: u16,
        request: Vec<u8>,
        response: Vec<u8>,
        wkc: u16,
    }

    fn read(ado: u16, response: &[u8]) -> Step {
        Step {
            cmd: APRD,
            adp: 0xFFFF,
            ado,
            request: vec![0; response.len()],
            response: response.to_vec(),
            wkc: 1,
        }
    }

    fn write(ado: u16, bytes: &[u8]) -> Step {
        Step {
            cmd: APWR,
            adp: 0xFFFF,
            ado,
            request: bytes.to_vec(),
            response: bytes.to_vec(),
            wkc: 1,
        }
    }

    fn fp_read(adp: u16, ado: u16, response: &[u8]) -> Step {
        Step { cmd: FPRD, adp, ..read(ado, response) }
    }

    fn fp_write(adp: u16, ado: u16, bytes: &[u8]) -> Step {
        Step { cmd: FPWR, adp, ..write(ado, bytes) }
    }

    fn status(value: u16) -> Step {
        read(EEPROM_STATUS, &value.to_le_bytes())
    }

    #[derive(Default)]
    struct ScriptIo {
        script: VecDeque<Step>,
        repeat_busy: bool,
        lost: bool,
        reset_send_error: bool,
        reset_reply_lost: bool,
        sent: Vec<([u8; 6], u8)>,
        packet: Vec<u8>,
        ready: bool,
        traversed: u16,
    }

    impl PacketIo for ScriptIo {
        fn send(&mut self, frame: &[u8]) -> Result<(), NpcapError> {
            let source = frame[6..12].try_into().unwrap();
            self.sent.push((source, frame[17]));
            self.packet = frame.to_vec();
            self.ready = !self.lost;
            if self.lost {
                return Ok(());
            }
            let mut offset = 16;
            loop {
                let step = self
                    .script
                    .pop_front()
                    .or_else(|| self.repeat_busy.then(|| status(0x8000)))
                    .expect("unexpected send");
                let flags = u16::from_le_bytes(frame[offset + 6..offset + 8].try_into().unwrap());
                let data = offset + 10;
                let end = data + usize::from(flags & 0x07ff);
                assert_eq!(frame[offset], step.cmd);
                assert_eq!(frame[offset + 2..offset + 4], step.adp.to_le_bytes());
                assert_eq!(frame[offset + 4..offset + 6], step.ado.to_le_bytes());
                assert_eq!(frame[data..end], step.request);
                if step.ado == 0x0040 && step.request == b"S" {
                    if self.reset_send_error {
                        self.ready = false;
                        return Err(NpcapError::MediaDisconnected);
                    }
                    if self.reset_reply_lost {
                        self.ready = false;
                    }
                }
                self.packet[data..end].copy_from_slice(&step.response);
                self.packet[end..end + 2].copy_from_slice(&step.wkc.to_le_bytes());
                if matches!(step.cmd, APRD | APWR | BRD) {
                    self.packet[offset + 2..offset + 4]
                        .copy_from_slice(&step.adp.wrapping_add(self.traversed).to_le_bytes());
                }
                if flags & 0x8000 == 0 {
                    break;
                }
                offset = end + 2;
            }
            Ok(())
        }

        fn next_packet(&mut self) -> Result<Option<&[u8]>, NpcapError> {
            Ok(std::mem::take(&mut self.ready).then_some(&self.packet))
        }
    }

    fn transport(io: ScriptIo) -> Transport<Link<ScriptIo>> {
        Transport::new(Link::new(io))
    }

    fn begin_read() -> Vec<Step> {
        vec![
            read(EEPROM_ACCESS, &[3, 1]),
            status(0),
            write(EEPROM_ACCESS, &[2]),
            write(EEPROM_ACCESS, &[0]),
            read(EEPROM_ACCESS, &[0, 0]),
        ]
    }

    fn finish_read(value: u8) -> [Step; 2] {
        [write(EEPROM_ACCESS, &[1]), read(EEPROM_ACCESS, &[value])]
    }

    fn command() -> [Step; 2] {
        [status(0), write(EEPROM_STATUS, &[0, 1, 0, 0, 0, 0])]
    }

    fn retry() -> [Step; 4] {
        [
            status(0x2000),
            status(0x2000),
            write(EEPROM_STATUS, &[0, 0]),
            status(0),
        ]
    }

    fn read_command(word: u16, data: [u8; 4]) -> [Step; 4] {
        let [low, high] = word.to_le_bytes();
        [
            status(0),
            write(EEPROM_STATUS, &[0, 1, low, high, 0, 0]),
            status(0),
            read(EEPROM_DATA, &data),
        ]
    }

    #[test]
    fn index_wrap_changes_the_source_mac() {
        let reads = (0..241).map(|_| read(0, &[7, 0])).collect();
        let mut channel = transport(ScriptIo {
            script: reads,
            ..ScriptIo::default()
        });
        for _ in 0..241 {
            assert_eq!(channel.aprd(2, 0, 2, None).unwrap().data, [7, 0]);
        }
        let first = channel.exchange.io.sent[0].0;
        let second = channel.exchange.io.sent[240].0;
        assert_ne!(first, second);
        assert_eq!(second[0], 2);
        let expected: Vec<_> = (16..=255)
            .map(|index| (first, index))
            .chain([(second, 16)])
            .collect();
        assert_eq!(channel.exchange.io.sent, expected);
    }

    #[test]
    fn unmatched_frame_times_out_without_resending() {
        let mut channel = transport(ScriptIo {
            lost: true,
            ..ScriptIo::default()
        });
        let start = Instant::now();
        let error = channel.aprd(2, 0, 2, Some(0)).unwrap_err();
        assert!(start.elapsed() >= Duration::from_millis(2));
        assert_eq!(error.kind, "no_response");
        assert_eq!(error.message, "访问 0x0000 超时（无匹配应答）");
        assert_eq!(channel.exchange.io.sent.len(), 1);
    }

    #[test]
    fn eeprom_nack_retries_and_reads_only_the_requested_word() {
        let mut script = begin_read();
        script.extend(command());
        script.extend(retry());
        script.extend([
            write(EEPROM_STATUS, &[0, 1, 0, 0, 0, 0]),
            status(0),
            read(EEPROM_DATA, &[1, 2, 3, 4]),
        ]);
        script.extend(finish_read(1));
        let mut channel = transport(ScriptIo {
            script: script.into(),
            ..ScriptIo::default()
        });
        assert_eq!(channel.eeprom_read(2, 1, 1).unwrap(), [3, 4]);
        assert!(channel.exchange.io.script.is_empty());
    }

    #[test]
    fn eeprom_nack_stops_after_three_commands_and_restores_access() {
        let mut script = begin_read();
        script.extend(command());
        for _ in 0..2 {
            script.extend(retry());
            script.push(write(EEPROM_STATUS, &[0, 1, 0, 0, 0, 0]));
        }
        script.push(status(0x2000));
        script.extend(finish_read(1));
        let mut channel = transport(ScriptIo {
            script: script.into(),
            ..ScriptIo::default()
        });
        let error = channel.eeprom_read(2, 0, 1).unwrap_err();
        assert_eq!(error.kind, "failed");
        assert_eq!(error.message, "EEPROM 读写失败（字地址 0x0000，0x0502=0x2000）");
        assert!(channel.exchange.io.script.is_empty());
    }

    #[test]
    fn eeprom_busy_times_out_before_taking_control() {
        let mut channel = transport(ScriptIo {
            script: [read(EEPROM_ACCESS, &[1, 1])].into(),
            repeat_busy: true,
            ..ScriptIo::default()
        });
        let start = Instant::now();
        let error = channel.eeprom_read(2, 0, 1).unwrap_err();
        assert!(start.elapsed() >= EEPROM_TIMEOUT);
        assert_eq!(error.kind, "failed");
        assert_eq!(error.message, "EEPROM 忙超时（0x0502=0x8000）");
    }

    #[test]
    fn eeprom_restore_mismatch_reports_both_errors_when_needed() {
        for (controller_status, expected_prefix) in [
            (0, ""),
            (0x4000, "EEPROM 读写失败（字地址 0x0000，0x0502=0x4000）；"),
        ] {
            let mut script = begin_read();
            script.extend(command());
            script.push(status(controller_status));
            if controller_status == 0 {
                script.push(read(EEPROM_DATA, &[1, 2, 3, 4]));
            }
            script.extend(finish_read(0));
            let mut channel = transport(ScriptIo {
                script: script.into(),
                ..ScriptIo::default()
            });
            let error = channel.eeprom_read(2, 0, 1).unwrap_err();
            assert_eq!(error.kind, "failed");
            assert_eq!(
                error.message,
                format!("{expected_prefix}EEPROM 控制权归还失败：EEPROM 控制权归还后读数不符")
            );
            assert!(channel.exchange.io.script.is_empty());
        }
    }

    fn brd_count(count: u16) -> Step {
        Step { cmd: BRD, adp: 0, wkc: count, ..read(0, &[0x11, 0]) }
    }

    fn position_read(position: i64, ado: u16, bytes: &[u8]) -> Step {
        Step { adp: position_adp(position), ..read(ado, bytes) }
    }

    fn topology_scan(stations: &[(u16, u16, bool)]) -> (Transport<Link<ScriptIo>>, Vec<Vec<(u16, Vec<u8>)>>) {
        let count = stations.len() as u16;
        let mut script = vec![brd_count(count)];
        let mut expected = Vec::new();
        for (index, &(address, alias, enabled)) in stations.iter().enumerate() {
            let position = index as i64 + 1;
            let id = [0x11, position as u8];
            let addresses = [address.to_le_bytes(), alias.to_le_bytes()].concat();
            expected.push(vec![(0, id.to_vec()), (0x0010, address.to_le_bytes().to_vec())]);
            script.extend([
                position_read(position, 0x0004, &[2, 4, 0, 0, 4, 0]),
                position_read(position, 0x0010, &addresses),
                position_read(position, 0x0103, &[u8::from(enabled)]),
                position_read(position, 0, &id),
            ]);
        }
        let channel = transport(ScriptIo {
            script: script.into(),
            traversed: count,
            ..ScriptIo::default()
        });
        (channel, expected)
    }

    fn scan_address(position: i64, address: u16) -> [Step; 2] {
        let bytes = address.to_le_bytes();
        [
            Step { adp: position_adp(position), ..write(0x0010, &bytes) },
            position_read(position, 0x0010, &bytes),
        ]
    }

    fn modeled() -> Transport<Link<ScriptIo>> {
        let (mut channel, expected) = topology_scan(&[(0, 0, false), (0x4321, 0, false)]);
        channel.exchange.io.script.extend(scan_address(1, 0x1001));
        channel.exchange.io.script.extend(scan_address(2, 0x1002));
        channel.exchange.io.script.extend(fixed_check(0x1001, 1));
        channel.exchange.io.script.extend(fixed_check(0x1002, 2));
        assert_eq!(channel.build_topology(expected).unwrap(), [0x1001, 0x1002]);
        assert!(channel.exchange.io.script.is_empty());
        channel
    }

    fn write_check(count: u16, position: i64, address: u16) -> [Step; 3] {
        [
            brd_count(count),
            position_read(position, 0x0010, &address.to_le_bytes()),
            position_read(position, 0, &[0x11, position as u8]),
        ]
    }

    fn fixed_check(address: u16, position: i64) -> [Step; 2] {
        [
            fp_read(address, 0x0010, &address.to_le_bytes()),
            fp_read(address, 0, &[0x11, position as u8]),
        ]
    }

    #[test]
    fn targeted_register_and_mailbox_operations_use_station_address_after_scan() {
        let mut channel = modeled();
        channel.exchange.io.script.extend([
            read(0x0130, &[2, 0]),
            fp_read(0x1002, 0x0130, &[2, 0]),
            fp_read(0x1002, 0x0130, &[2, 0]),
            fp_read(0x1002, 0x0134, &[0, 0]),
            fp_read(0x1001, 0x0130, &[2, 0]),
        ]);
        assert_eq!(channel.aprd(2, 0x0130, 2, None).unwrap().data, [2, 0]);
        assert_eq!(channel.fp_rd(2, 0x0130, 2).unwrap(), [2, 0]);
        assert_eq!(channel.station_read_many(2, &[(0x0130, 2), (0x0134, 2)], 2000).unwrap().len(), 2);
        assert_eq!(channel.station_read(1, 0x0130, 2, None).unwrap().data, [2, 0]);
        channel.exchange.io.script.extend(write_check(2, 2, 0x1002));
        channel.exchange.io.script.extend(fixed_check(0x1002, 2));
        channel.exchange.io.script.extend([
            fp_read(0x1002, 0x0800, &[0; 16]),
            fp_write(0x1002, 0x1000, &[1, 2]),
        ]);
        let mut mailbox = channel.mailbox_bus(2, false).unwrap();
        mailbox.read_config().unwrap();
        let timeout = Duration::from_millis(20);
        assert_eq!(mailbox.write(2, 0x1000, &[1, 2], timeout, Instant::now() + timeout).unwrap(), 1);
        assert!(channel.exchange.io.script.is_empty());
    }

    #[test]
    fn scan_reassigns_old_addresses_and_skips_only_enabled_aliases() {
        for (enabled, addresses) in [(false, [0x1001, 0x1002, 0x1003]), (true, [0x1001, 0x1003, 0x1004])] {
            let (mut channel, expected) = topology_scan(&[(0x1002, 0, false), (0x1001, 0, false), (0, 0x1002, enabled)]);
            for (index, address) in addresses.into_iter().enumerate() {
                channel.exchange.io.script.extend(scan_address(index as i64 + 1, address));
            }
            for (index, address) in addresses.into_iter().enumerate() {
                channel.exchange.io.script.extend(fixed_check(address, index as i64 + 1));
            }
            assert_eq!(channel.build_topology(expected).unwrap(), addresses);
            assert!(channel.exchange.io.script.is_empty());
        }
    }

    #[test]
    fn failed_scan_allocation_invalidates_the_topology() {
        for (stage, reason) in ["WKC=0", "0x0010 回读为 0x0000", "WKC=2", "从站身份已变化（0x0000）"].into_iter().enumerate() {
            let (mut channel, expected) = topology_scan(&[(0, 0, false), (0, 0, false)]);
            channel.exchange.io.script.extend(scan_address(1, 0x1001));
            let [mut write, mut read_back] = scan_address(2, 0x1002);
            if stage == 0 {
                write.wkc = 0;
            }
            channel.exchange.io.script.push_back(write);
            if stage > 0 {
                if stage == 1 {
                    read_back.response = vec![0, 0];
                }
                channel.exchange.io.script.push_back(read_back);
            }
            if stage > 1 {
                channel.exchange.io.script.extend(fixed_check(0x1001, 1));
                let [mut address, mut id] = fixed_check(0x1002, 2);
                if stage == 2 {
                    address.wkc = 2;
                } else {
                    id.response = vec![0x11, 3];
                }
                channel.exchange.io.script.extend([address, id]);
            }
            let error = channel.build_topology(expected).unwrap_err();
            assert_eq!(error.kind, "station_address");
            assert!(error.message.starts_with("从站 2 站地址分配失败"));
            assert!(error.message.contains(reason), "{}", error.message);
            assert_eq!(channel.station_write(2, 0x0120, &[2, 0], None).unwrap_err().kind, "station_address");
            channel.exchange.io.script.push_back(read(0x0130, &[1, 0]));
            assert_eq!(channel.fp_rd(2, 0x0130, 2).unwrap(), [1, 0]);
            assert!(channel.exchange.io.script.is_empty());
        }
    }

    #[test]
    fn reset_and_detected_count_change_invalidate_the_model() {
        let mut channel = modeled();
        channel.exchange.io.script.extend(write_check(2, 2, 0x1002));
        channel.exchange.io.script.extend(fixed_check(0x1002, 2));
        // No other frame may come between the three reset writes.
        channel.exchange.io.script.extend([
            fp_write(0x1002, 0x0040, b"R"), fp_write(0x1002, 0x0040, b"E"), fp_write(0x1002, 0x0040, b"S"),
            read(0x0130, &[1, 0]),
        ]);
        channel.esc_reset(2).unwrap();
        channel.station_read(2, 0x0130, 2, None).unwrap();
        let mut channel = modeled();
        channel.exchange.io.traversed = 3;
        channel.exchange.io.script.extend([read(0x0130, &[1, 0]), read(0x0130, &[1, 0])]);
        channel.aprd(2, 0x0130, 2, None).unwrap();
        channel.station_read(2, 0x0130, 2, None).unwrap();
        assert!(channel.exchange.io.script.is_empty());
    }

    #[test]
    fn reset_rejects_failed_s_but_allows_a_lost_return_frame() {
        for (wkc, send_error, lost, expected) in [
            (0, false, false, Some("WKC=0")),
            (1, true, false, Some("网卡没有链路")),
            (1, false, true, None),
        ] {
            let mut channel = modeled();
            let io = &mut channel.exchange.io;
            io.reset_send_error = send_error;
            io.reset_reply_lost = lost;
            io.script.extend(write_check(2, 2, 0x1002));
            io.script.extend(fixed_check(0x1002, 2));
            io.script.extend([
                fp_write(0x1002, 0x0040, b"R"), fp_write(0x1002, 0x0040, b"E"),
                Step { wkc, ..fp_write(0x1002, 0x0040, b"S") },
            ]);
            let result = channel.esc_reset(2);
            if let Some(reason) = expected {
                assert!(result.unwrap_err().message.contains(reason));
            } else {
                result.unwrap();
            }
            assert!(channel.exchange.io.script.is_empty());
        }
    }

    #[test]
    fn stop_checks_both_addresses_after_downstream_loss() {
        let mut channel = modeled();
        let fingerprint = channel.station_fingerprint(1).unwrap();
        channel.exchange.io.traversed = 1;
        channel.exchange.io.script.push_back(brd_count(1));
        assert!(channel.check_write_topology(Some(1)).is_err());
        let ap = || [position_read(1, 0x0010, &[1, 0x10]), position_read(1, 0, &[0x11, 1])];
        let status = |state| [
            fp_read(0x1001, 0x0130, &[state, 0]), fp_read(0x1001, 0x0134, &[0, 0]),
            fp_read(0x1001, 0x0141, &[0]), fp_read(0x1001, 0x0220, &[0, 0]),
        ];
        let script = &mut channel.exchange.io.script;
        script.extend(ap());
        script.extend(fixed_check(0x1001, 1));
        script.extend(status(8));
        script.extend(ap());
        script.extend(fixed_check(0x1001, 1));
        script.push_back(fp_write(0x1001, 0x0120, &[4, 0]));
        script.extend(status(4));
        let deadline = Instant::now() + Duration::from_secs(1);
        assert_eq!(channel.stop_configured_station(1, 0x1001, &fingerprint, deadline).unwrap(), (4, 0));
        assert!(channel.topology.is_none());
        for wkc in [0, 2] {
            channel.exchange.io.script.extend(ap());
            let mut fp = fixed_check(0x1001, 1);
            fp[0].wkc = wkc;
            channel.exchange.io.script.extend(fp);
            assert!(channel.stop_configured_station(1, 0x1001, &fingerprint, deadline).is_err());
            assert!(channel.exchange.io.script.is_empty());
        }
    }

    #[test]
    fn station_wkc_zero_is_checked_against_the_position_address() {
        let mut channel = modeled();
        channel.exchange.io.script.extend([
            Step { wkc: 0, ..fp_read(0x1002, 0x1080, &[0; 2]) },
            position_read(2, 0x0010, &0x1002u16.to_le_bytes()),
            fp_read(0x1002, 0x0130, &[2, 0]),
            Step { wkc: 0, ..fp_read(0x1002, 0x0130, &[0; 2]) },
            position_read(2, 0x0010, &[0, 0]),
            position_read(2, 0x0130, &[1, 0]),
        ]);
        assert_eq!(channel.station_read(2, 0x1080, 2, None).unwrap().wkc, 0);
        assert_eq!(channel.station_read(2, 0x0130, 2, None).unwrap().data, [2, 0]);
        assert_eq!(channel.station_read(2, 0x0130, 2, None).unwrap_err().kind, "station_address");
        assert_eq!(channel.station_read(2, 0x0130, 2, None).unwrap().data, [1, 0]);
        assert!(channel.exchange.io.script.is_empty());

        let mut channel = modeled();
        channel.exchange.io.script.push_back(Step { wkc: 2, ..fp_read(0x1002, 0x0130, &[2, 0]) });
        assert_eq!(channel.station_read(2, 0x0130, 2, None).unwrap_err().kind, "station_address");
        assert!(channel.exchange.io.script.is_empty());
    }

    #[test]
    fn fmmu_inventory_reads_current_counts_and_returns_only_active_mappings_with_indexes() {
        let mut channel = modeled();
        let mut block = [0u8; 32];
        block[16..20].copy_from_slice(&0x1234u32.to_le_bytes());
        block[20..22].copy_from_slice(&4u16.to_le_bytes());
        block[23] = 7;
        block[27] = 1;
        block[28] = 1;
        channel.exchange.io.script.extend([
            brd_count(2), position_read(1, 4, &[0]), read(4, &[2]), read(0x0600, &block),
        ]);
        let active = channel.inventory_fmmus().unwrap();
        assert_eq!(active.len(), 1);
        let (position, index, fmmu) = &active[0];
        assert_eq!((*position, *index, fmmu.logical_start, fmmu.length), (2, 1, 0x1234, 4));
        assert!(channel.exchange.io.script.is_empty());
    }

    fn eeprom_write_transport(script: Vec<Step>) -> Transport<Link<ScriptIo>> {
        let address = 0x1002;
        let mut channel = modeled();
        channel.exchange.io.script.extend(write_check(2, 2, address));
        channel.exchange.io.script.extend(fixed_check(address, 2));
        channel.exchange.io.script.extend(script.into_iter().map(|step| Step {
            cmd: step.cmd + 3, adp: address, ..step
        }));
        channel
    }

    #[test]
    fn eeprom_write_sends_data_then_write_command_and_restores_access() {
        let mut script = begin_read();
        script.extend([
            status(0),
            write(EEPROM_DATA, &[0x34, 0x12]),
            write(EEPROM_STATUS, &[1, 2, 0x10, 0, 0, 0]),
            status(0),
        ]);
        script.extend(finish_read(1));
        let mut channel = eeprom_write_transport(script);
        channel.eeprom_write(2, 0x0010, &[0x34, 0x12]).unwrap();
        assert!(channel.exchange.io.script.is_empty());
    }

    #[test]
    fn eeprom_write_retries_nack_and_clears_status_before_retry() {
        let mut script = begin_read();
        script.extend([
            status(0),
            write(EEPROM_DATA, &[0x34, 0x12]),
            write(EEPROM_STATUS, &[1, 2, 0x10, 0, 0, 0]),
            status(0x2000),
            status(0x2000),
            write(EEPROM_STATUS, &[0, 0]),
            status(0),
            write(EEPROM_DATA, &[0x34, 0x12]),
            write(EEPROM_STATUS, &[1, 2, 0x10, 0, 0, 0]),
            status(0),
        ]);
        script.extend(finish_read(1));
        let mut channel = eeprom_write_transport(script);
        channel.eeprom_write(2, 0x0010, &[0x34, 0x12]).unwrap();
        assert!(channel.exchange.io.script.is_empty());
    }

    #[test]
    fn eeprom_write_failure_still_restores_access() {
        for (restore_value, expected) in [
            (1, "EEPROM 读写失败（字地址 0x0010，0x0502=0x4000）"),
            (
                0,
                "EEPROM 读写失败（字地址 0x0010，0x0502=0x4000）；\
                 EEPROM 控制权归还失败：EEPROM 控制权归还后读数不符",
            ),
        ] {
            let mut script = begin_read();
            script.extend([
                status(0),
                write(EEPROM_DATA, &[0x34, 0x12]),
                write(EEPROM_STATUS, &[1, 2, 0x10, 0, 0, 0]),
                status(0x4000),
            ]);
            script.extend(finish_read(restore_value));
            let mut channel = eeprom_write_transport(script);
            let error = channel.eeprom_write(2, 0x0010, &[0x34, 0x12]).unwrap_err();
            assert_eq!(error.kind, "failed");
            assert_eq!(error.message, expected);
            assert!(channel.exchange.io.script.is_empty());
        }
    }

    #[test]
    fn mailbox_sm_config_reads_and_validates_syncmanager_category() {
        let mut script = begin_read();
        script.extend(read_command(0x001C, [1, 0, 0, 0]));
        script.extend(read_command(0x003E, [3, 0, 0, 0]));
        script.extend(read_command(0x0040, [0x29, 0, 0x08, 0]));
        script.extend(read_command(0x0042, [0x00, 0x10, 0x80, 0x00]));
        script.extend(read_command(0x0044, [0x26, 0x00, 0x01, 0x01]));
        script.extend(read_command(0x0046, [0x80, 0x10, 0x80, 0x00]));
        script.extend(read_command(0x0048, [0x22, 0x00, 0x01, 0x02]));
        script.extend(finish_read(1));
        let mut channel = transport(ScriptIo {
            script: script.into(),
            ..ScriptIo::default()
        });
        let mailbox = channel
            .read_mailbox_sm_config(2, Instant::now() + Duration::from_secs(1))
            .unwrap();
        assert_eq!(
            mailbox,
            [
                0x00, 0x10, 0x80, 0x00, 0x26, 0x00, 0x01, 0x00, 0x80, 0x10, 0x80, 0x00, 0x22, 0x00,
                0x01, 0x00,
            ]
        );
        assert!(channel.exchange.io.script.is_empty());
    }

    #[test]
    fn mailbox_sm_config_rejects_invalid_category_and_sm_entries() {
        let mut invalid_length = begin_read();
        invalid_length.extend(read_command(0x001C, [1, 0, 0, 0]));
        invalid_length.extend(read_command(0x003E, [3, 0, 0, 0]));
        invalid_length.extend(read_command(0x0040, [0x29, 0, 0x06, 0]));
        invalid_length.extend(finish_read(1));

        let mut invalid_sm = begin_read();
        invalid_sm.extend(read_command(0x001C, [1, 0, 0, 0]));
        invalid_sm.extend(read_command(0x003E, [3, 0, 0, 0]));
        invalid_sm.extend(read_command(0x0040, [0x29, 0, 0x08, 0]));
        invalid_sm.extend(read_command(0x0042, [0x00, 0x10, 0x80, 0x00]));
        invalid_sm.extend(read_command(0x0044, [0x26, 0x00, 0x01, 0x03]));
        invalid_sm.extend(read_command(0x0046, [0x80, 0x10, 0x80, 0x00]));
        invalid_sm.extend(read_command(0x0048, [0x22, 0x00, 0x01, 0x02]));
        invalid_sm.extend(finish_read(1));

        let mut missing = begin_read();
        missing.extend(read_command(0x001C, [1, 0, 0, 0]));
        missing.extend(read_command(0x003E, [3, 0, 0, 0]));
        missing.extend(read_command(0x0040, [0xFF, 0xFF, 0, 0]));
        missing.extend(finish_read(1));

        for (script, expected) in [
            (invalid_length, "SII 类别长度无效（SyncManager）"),
            (invalid_sm, "SII 邮箱 SM0 配置无效"),
            (missing, "SII 声明支持邮箱，但缺少 SII 类别（SyncManager）"),
        ] {
            let mut channel = transport(ScriptIo {
                script: script.into(),
                ..ScriptIo::default()
            });
            let error = channel
                .read_mailbox_sm_config(2, Instant::now() + Duration::from_secs(1))
                .unwrap_err();
            assert_eq!(error.kind, "failed");
            assert_eq!(error.message, expected);
            assert!(channel.exchange.io.script.is_empty());
        }
    }
}

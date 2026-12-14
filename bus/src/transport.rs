use crate::frame::{self, Datagram, Reply};
use crate::mailbox::{BusError, MailboxBus};
use crate::npcap::{Handle, NpcapError};
use serde::Serialize;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::thread::sleep;
use std::time::{Duration, Instant};

const FIRST_INDEX: u8 = 16;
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

#[derive(Debug, Serialize)]
pub struct TransportError {
    pub kind: &'static str,
    pub message: String,
}

impl TransportError {
    pub fn failed(message: impl Into<String>) -> Self {
        Self {
            kind: "failed",
            message: message.into(),
        }
    }

    // Argument errors; the Python client raises ValueError like the old channel.
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            kind: "invalid",
            message: message.into(),
        }
    }

    fn no_response(message: String) -> Self {
        Self {
            kind: "no_response",
            message,
        }
    }

    fn pcap(error: NpcapError, context: &str) -> Self {
        match error {
            NpcapError::MediaDisconnected => Self {
                kind: "media_disconnected",
                message: "网卡链路未连接".into(),
            },
            NpcapError::Library(_) => Self::failed("未检测到 Npcap/wpcap.dll"),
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

fn random_source() -> [u8; 6] {
    let bytes = RandomState::new().build_hasher().finish().to_le_bytes();
    [0x02, bytes[0], bytes[1], bytes[2], bytes[3], bytes[4]]
}

pub trait PacketIo {
    fn set_source_filter(&mut self, source: [u8; 6]) -> Result<(), NpcapError>;
    fn send(&mut self, frame: &[u8]) -> Result<(), NpcapError>;
    fn next_packet(&mut self) -> Result<Option<&[u8]>, NpcapError>;
}

impl PacketIo for Handle {
    fn set_source_filter(&mut self, source: [u8; 6]) -> Result<(), NpcapError> {
        Handle::set_source_filter(self, source)
    }

    fn send(&mut self, frame: &[u8]) -> Result<(), NpcapError> {
        Handle::send(self, frame)
    }

    fn next_packet(&mut self) -> Result<Option<&[u8]>, NpcapError> {
        Handle::next_packet(self)
    }
}

pub struct Transport<T = Handle> {
    io: T,
    source: [u8; 6],
    index: u8,
}

impl Transport<Handle> {
    pub fn open(adapter: &str) -> Result<Self, TransportError> {
        let source = random_source();
        let io = Handle::open(adapter)
            .map_err(|error| TransportError::pcap(error, "无法打开 EtherCAT 被动发现通道"))?;
        Self::with_io(io, source)
    }
}

impl<T: PacketIo> Transport<T> {
    fn with_io(mut io: T, source: [u8; 6]) -> Result<Self, TransportError> {
        io.set_source_filter(source)
            .map_err(|error| TransportError::pcap(error, "无法设置 EtherCAT 接收过滤器"))?;
        Ok(Self {
            io,
            source,
            index: FIRST_INDEX - 1,
        })
    }

    fn exchange(
        &mut self,
        datagrams: &[Datagram],
        timeout: Duration,
        many: bool,
    ) -> Result<Vec<Reply>, TransportError> {
        if self.index == u8::MAX {
            let source = random_source();
            self.io
                .set_source_filter(source)
                .map_err(|error| TransportError::pcap(error, "无法设置 EtherCAT 接收过滤器"))?;
            self.source = source;
            self.index = FIRST_INDEX;
        } else {
            self.index += 1;
        }
        let request =
            frame::encode(self.source, self.index, datagrams).map_err(TransportError::failed)?;
        let (send_error, receive_error) = if many {
            ("发送寄存器读取帧失败", "接收寄存器读取帧失败")
        } else {
            ("发送 EtherCAT 读帧失败", "读取 EtherCAT 响应帧失败")
        };
        self.io
            .send(&request)
            .map_err(|error| TransportError::pcap(error, send_error))?;
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let packet = self
                .io
                .next_packet()
                .map_err(|error| TransportError::pcap(error, receive_error))?;
            if let Some(replies) = packet.and_then(|packet| frame::match_reply(packet, &request)) {
                return Ok(replies);
            }
        }
        let message = if many {
            "寄存器读取帧响应超时（无匹配帧）".into()
        } else {
            let Datagram { cmd, ado, .. } = datagrams[0];
            format!("EtherCAT 0x{cmd:02X} 0x{ado:04X} 响应超时（无匹配帧）")
        };
        Err(TransportError::no_response(message))
    }

    fn single(
        &mut self,
        cmd: u8,
        adp: u16,
        ado: u16,
        data: Vec<u8>,
        timeout: Duration,
    ) -> Result<Reply, TransportError> {
        let replies = self.exchange(
            &[Datagram {
                cmd,
                adp,
                ado,
                data,
            }],
            timeout,
            false,
        )?;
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
        self.exchange(&datagrams, read_timeout(timeout_us), true)
    }

    pub fn write(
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

    pub fn apwr(
        &mut self,
        position: i64,
        ado: u16,
        data: &[u8],
        timeout_us: Option<i64>,
    ) -> Result<(), TransportError> {
        let wkc = self.write(APWR, position_adp(position), ado, data, timeout_us)?;
        if wkc != 1 {
            return Err(TransportError::failed(format!(
                "APWR 0x{ado:04X} 写入失败，WKC={wkc}"
            )));
        }
        Ok(())
    }

    pub fn fp_rd(
        &mut self,
        position: i64,
        ado: u16,
        length: usize,
    ) -> Result<Vec<u8>, TransportError> {
        let Reply { data, wkc, .. } =
            self.single_read(FPRD, position as u16, ado, length, SINGLE_TIMEOUT)?;
        if wkc != 1 || data.len() != length {
            return Err(TransportError::failed(format!(
                "FPRD 0x{ado:04X} 读取失败，WKC={wkc}"
            )));
        }
        Ok(data)
    }

    pub fn fp_wr(&mut self, position: i64, ado: u16, data: &[u8]) -> Result<(), TransportError> {
        let wkc = self.write(FPWR, position as u16, ado, data, None)?;
        if wkc != 1 {
            return Err(TransportError::failed(format!(
                "FPWR 0x{ado:04X} 写入失败，WKC={wkc}"
            )));
        }
        Ok(())
    }

    fn aprd_checked(
        &mut self,
        position: i64,
        ado: u16,
        length: usize,
    ) -> Result<Vec<u8>, TransportError> {
        let Reply { data, wkc, .. } = self.aprd(position, ado, length, None)?;
        if wkc != 1 || data.len() != length {
            return Err(TransportError::failed(format!(
                "APRD 0x{ado:04X} WKC={wkc}，读取长度 {}/{length}",
                data.len()
            )));
        }
        Ok(data)
    }

    fn eeprom_idle(&mut self, position: i64) -> Result<u16, TransportError> {
        let deadline = Instant::now() + EEPROM_TIMEOUT;
        loop {
            let bytes = self.aprd_checked(position, EEPROM_STATUS, 2)?;
            let status = u16::from_le_bytes([bytes[0], bytes[1]]);
            if status & 0x8000 == 0 {
                return Ok(status);
            }
            if Instant::now() >= deadline {
                return Err(TransportError::failed(format!(
                    "EEPROM Busy 超时，0x0502=0x{status:04X}"
                )));
            }
            sleep(EEPROM_POLL_INTERVAL);
        }
    }

    fn eeprom_command(
        &mut self,
        position: i64,
        word: u16,
        data: Option<&[u8]>,
    ) -> Result<u16, TransportError> {
        for attempt in 0..3 {
            if self.eeprom_idle(position)? & 0x7800 != 0 {
                self.apwr(position, EEPROM_STATUS, &[0, 0], None)?;
                self.eeprom_idle(position)?;
            }
            if let Some(data) = data {
                self.apwr(position, EEPROM_DATA, data, None)?;
            }
            let command = if data.is_some() { 0x0201u16 } else { 0x0100u16 };
            let [cmd_low, cmd_high] = command.to_le_bytes();
            let [low, high] = word.to_le_bytes();
            self.apwr(
                position,
                EEPROM_STATUS,
                &[cmd_low, cmd_high, low, high, 0, 0],
                None,
            )?;
            sleep(if data.is_some() {
                EEPROM_WRITE_DELAY
            } else {
                EEPROM_POLL_INTERVAL
            });
            let status = self.eeprom_idle(position)?;
            // Loading/CRC flags describe the old SII; they must not prohibit repair.
            if status & 0x6000 == 0 {
                return Ok(status);
            }
            if status & 0x2000 != 0 && status & 0x4000 == 0 && attempt < 2 {
                sleep(Duration::from_millis(1));
                continue;
            }
            return Err(TransportError::failed(format!(
                "EEPROM word 0x{word:04X} 命令失败，0x0502=0x{status:04X}"
            )));
        }
        unreachable!()
    }

    fn eeprom_take(&mut self, position: i64) -> Result<(), TransportError> {
        self.apwr(position, EEPROM_ACCESS, &[2], None)?;
        self.apwr(position, EEPROM_ACCESS, &[0], None)?;
        let deadline = Instant::now() + EEPROM_TIMEOUT;
        loop {
            let access = self.aprd_checked(position, EEPROM_ACCESS, 2)?;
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
        position: i64,
        run: impl FnOnce(&mut Self) -> Result<R, TransportError>,
    ) -> Result<R, TransportError> {
        let original = self.aprd_checked(position, EEPROM_ACCESS, 2)?;
        let mut restore = original[0] & 3;
        if original[1] & 1 != 0 {
            restore = 1;
        }
        self.eeprom_idle(position)?;
        let operation = self.eeprom_take(position).and_then(|()| run(self));
        let restoration = (|| {
            self.apwr(position, EEPROM_ACCESS, &[restore], None)?;
            if self.aprd_checked(position, EEPROM_ACCESS, 1)?[0] & 3 != restore {
                return Err(TransportError::failed("EEPROM 控制权归还后读数不符"));
            }
            Ok(())
        })();
        match (operation, restoration) {
            (operation, Ok(())) => operation,
            (Ok(_), Err(restore_error)) => Err(TransportError::failed(format!(
                "EEPROM 控制权归还失败：{}",
                restore_error.message
            ))),
            (Err(operation_error), Err(restore_error)) => Err(TransportError::failed(format!(
                "{}；EEPROM 控制权归还失败：{}",
                operation_error.message, restore_error.message
            ))),
        }
    }

    fn eeprom_read_words(
        &mut self,
        position: i64,
        start_word: i64,
        word_count: i64,
    ) -> Result<Vec<u8>, TransportError> {
        let first_word = start_word & !1;
        let mut data = Vec::new();
        for word in (first_word..start_word + word_count).step_by(2) {
            self.eeprom_command(position, word as u16, None)?;
            data.extend(self.aprd_checked(position, EEPROM_DATA, 4)?);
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
                "EEPROM 操作超出当前支持的 128 KiB 地址范围",
            ));
        }
        self.eeprom_access(position, |this| {
            this.eeprom_read_words(position, start_word, word_count)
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
                "EEPROM 操作超出当前支持的 128 KiB 地址范围",
            ));
        }
        self.eeprom_access(position, |this| {
            this.eeprom_command(position, word_address as u16, Some(data))?;
            Ok(())
        })
    }

    pub fn read_mailbox_sm_config(
        &mut self,
        position: i64,
        deadline: Instant,
    ) -> Result<Vec<u8>, TransportError> {
        self.eeprom_access(position, |this| {
            let protocols = this.eeprom_read_words(position, 0x1C, 1)?;
            if protocols.as_slice() == [0, 0] {
                return Ok(Vec::new());
            }
            let size = this.eeprom_read_words(position, 0x3E, 1)?;
            let capacity_words = (u16::from_le_bytes([size[0], size[1]]) as i64 + 1) * 64;
            if capacity_words * 2 > 0x20000 {
                return Err(TransportError::failed(
                    "EEPROM 操作超出当前支持的 128 KiB 地址范围",
                ));
            }
            let mut word = 0x40;
            while word < capacity_words {
                if Instant::now() >= deadline {
                    return Err(TransportError::failed("读取 SII 邮箱配置超时"));
                }
                let count = 2.min(capacity_words - word);
                let header = this.eeprom_read_words(position, word, count)?;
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
                    return Err(TransportError::failed("SII Category 超出声明容量"));
                }
                if kind == 41 {
                    if length < 8 || length % 4 != 0 {
                        return Err(TransportError::failed("SII SyncManager 类别长度无效"));
                    }
                    let entries = this.eeprom_read_words(position, word, 8)?;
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
                "SII 声明支持邮箱，但缺少 SyncManager 类别",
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

impl<T: PacketIo> MailboxBus for Transport<T> {
    fn read(
        &mut self,
        position: i64,
        ado: u16,
        len: usize,
        timeout: Duration,
    ) -> Result<(Vec<u8>, u16), BusError> {
        let reply = self.single_read(APRD, position_adp(position), ado, len, timeout)?;
        Ok((reply.data, reply.wkc))
    }

    fn write(
        &mut self,
        position: i64,
        ado: u16,
        data: &[u8],
        timeout: Duration,
    ) -> Result<u16, BusError> {
        Ok(self
            .single(APWR, position_adp(position), ado, data.to_vec(), timeout)?
            .wkc)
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
    use std::collections::VecDeque;

    struct Step {
        cmd: u8,
        adp: u16,
        ado: u16,
        request: Vec<u8>,
        response: Vec<u8>,
    }

    fn read(ado: u16, response: &[u8]) -> Step {
        Step {
            cmd: APRD,
            adp: 0xFFFF,
            ado,
            request: vec![0; response.len()],
            response: response.to_vec(),
        }
    }

    fn write(ado: u16, bytes: &[u8]) -> Step {
        Step {
            cmd: APWR,
            adp: 0xFFFF,
            ado,
            request: bytes.to_vec(),
            response: bytes.to_vec(),
        }
    }

    fn fp_read(position: u16, ado: u16, response: &[u8]) -> Step {
        Step {
            cmd: FPRD,
            adp: position,
            ado,
            request: vec![0; response.len()],
            response: response.to_vec(),
        }
    }

    fn fp_write(position: u16, ado: u16, bytes: &[u8]) -> Step {
        Step {
            cmd: FPWR,
            adp: position,
            ado,
            request: bytes.to_vec(),
            response: bytes.to_vec(),
        }
    }

    fn status(value: u16) -> Step {
        read(EEPROM_STATUS, &value.to_le_bytes())
    }

    #[derive(Default)]
    struct ScriptIo {
        script: VecDeque<Step>,
        repeat_busy: bool,
        echo: bool,
        filters: Vec<[u8; 6]>,
        sent: Vec<([u8; 6], u8)>,
        packet: Vec<u8>,
        ready: bool,
    }

    impl PacketIo for ScriptIo {
        fn set_source_filter(&mut self, source: [u8; 6]) -> Result<(), NpcapError> {
            self.filters.push(source);
            Ok(())
        }

        fn send(&mut self, frame: &[u8]) -> Result<(), NpcapError> {
            let source = *self.filters.last().unwrap();
            assert_eq!(frame[6..12], source);
            self.sent.push((source, frame[17]));
            let length = u16::from_le_bytes([frame[22], frame[23]]) as usize;
            let end = 26 + length;
            self.packet = frame.to_vec();
            self.ready = true;
            if self.echo {
                return Ok(());
            }
            let step = self
                .script
                .pop_front()
                .or_else(|| self.repeat_busy.then(|| status(0x8000)))
                .expect("unexpected send");
            assert_eq!(frame[16], step.cmd);
            assert_eq!(frame[18..20], step.adp.to_le_bytes());
            assert_eq!(frame[20..22], step.ado.to_le_bytes());
            assert_eq!(frame[26..end], step.request);
            self.packet[26..end].copy_from_slice(&step.response);
            self.packet[end..end + 2].copy_from_slice(&[1, 0]);
            Ok(())
        }

        fn next_packet(&mut self) -> Result<Option<&[u8]>, NpcapError> {
            Ok(std::mem::take(&mut self.ready).then_some(&self.packet))
        }
    }

    fn transport(io: ScriptIo) -> Transport<ScriptIo> {
        Transport::with_io(io, [2, 1, 2, 3, 4, 5]).unwrap()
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
    fn index_wrap_sets_a_new_filter_before_sending() {
        let reads = (0..241).map(|_| read(0, &[7, 0])).collect();
        let mut channel = transport(ScriptIo {
            script: reads,
            ..ScriptIo::default()
        });
        for _ in 0..241 {
            assert_eq!(channel.aprd(2, 0, 2, None).unwrap().data, [7, 0]);
        }
        let first = channel.io.filters[0];
        let second = channel.io.filters[1];
        assert_ne!(first, second);
        assert_eq!(second[0], 2);
        let expected: Vec<_> = (16..=255)
            .map(|index| (first, index))
            .chain([(second, 16)])
            .collect();
        assert_eq!(channel.io.sent, expected);
        assert_eq!(channel.io.filters.len(), 2);
    }

    #[test]
    fn unmatched_frame_times_out_without_resending() {
        let mut channel = transport(ScriptIo {
            echo: true,
            ..ScriptIo::default()
        });
        let start = Instant::now();
        let error = channel.aprd(2, 0, 2, Some(0)).unwrap_err();
        assert!(start.elapsed() >= Duration::from_millis(2));
        assert_eq!(error.kind, "no_response");
        assert_eq!(error.message, "EtherCAT 0x01 0x0000 响应超时（无匹配帧）");
        assert_eq!(channel.io.sent.len(), 1);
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
        assert!(channel.io.script.is_empty());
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
        assert_eq!(error.message, "EEPROM word 0x0000 命令失败，0x0502=0x2000");
        assert!(channel.io.script.is_empty());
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
        assert_eq!(error.message, "EEPROM Busy 超时，0x0502=0x8000");
    }

    #[test]
    fn eeprom_restore_mismatch_reports_both_errors_when_needed() {
        for (controller_status, expected_prefix) in [
            (0, ""),
            (0x4000, "EEPROM word 0x0000 命令失败，0x0502=0x4000；"),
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
            assert!(channel.io.script.is_empty());
        }
    }

    #[test]
    fn write_apwr_fp_rd_and_fp_wr_use_expected_addressing() {
        let script = vec![
            fp_read(1, 0x0130, &[2, 0]),
            fp_write(1, 0x0120, &[1, 0]),
            write(0x0120, &[2, 0]),
            Step {
                cmd: 0x03,
                adp: 0x0010,
                ado: 0x0010,
                request: vec![0xAA],
                response: vec![0xAA],
            },
        ];
        let mut channel = transport(ScriptIo {
            script: script.into(),
            ..ScriptIo::default()
        });
        assert_eq!(channel.fp_rd(1, 0x0130, 2).unwrap(), [2, 0]);
        channel.fp_wr(1, 0x0120, &[1, 0]).unwrap();
        channel.apwr(2, 0x0120, &[2, 0], None).unwrap();
        assert_eq!(
            channel.write(0x03, 0x0010, 0x0010, &[0xAA], None).unwrap(),
            1
        );
        assert!(channel.io.script.is_empty());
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
        let mut channel = transport(ScriptIo {
            script: script.into(),
            ..ScriptIo::default()
        });
        channel.eeprom_write(2, 0x0010, &[0x34, 0x12]).unwrap();
        assert!(channel.io.script.is_empty());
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
        let mut channel = transport(ScriptIo {
            script: script.into(),
            ..ScriptIo::default()
        });
        channel.eeprom_write(2, 0x0010, &[0x34, 0x12]).unwrap();
        assert!(channel.io.script.is_empty());
    }

    #[test]
    fn eeprom_write_failure_still_restores_access() {
        for (restore_value, expected) in [
            (1, "EEPROM word 0x0010 命令失败，0x0502=0x4000"),
            (
                0,
                "EEPROM word 0x0010 命令失败，0x0502=0x4000；\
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
            let mut channel = transport(ScriptIo {
                script: script.into(),
                ..ScriptIo::default()
            });
            let error = channel.eeprom_write(2, 0x0010, &[0x34, 0x12]).unwrap_err();
            assert_eq!(error.kind, "failed");
            assert_eq!(error.message, expected);
            assert!(channel.io.script.is_empty());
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
        assert!(channel.io.script.is_empty());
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
            (invalid_length, "SII SyncManager 类别长度无效"),
            (invalid_sm, "SII 邮箱 SM0 配置无效"),
            (missing, "SII 声明支持邮箱，但缺少 SyncManager 类别"),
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
            assert!(channel.io.script.is_empty());
        }
    }
}

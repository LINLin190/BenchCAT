use std::fmt;
use std::thread::sleep;
use std::time::{Duration, Instant};

pub const SEND_TIMEOUT: Duration = Duration::from_millis(20);
pub const RECEIVE_TIMEOUT: Duration = Duration::from_millis(700);
// Windows host stalls of several milliseconds were observed on the wire, so a
// single mailbox frame gets 20 ms (capped by its stage deadline).
const FRAME_TIMEOUT: Duration = Duration::from_millis(20);
const SEND_FRAME_TIMEOUT: Duration = Duration::from_millis(20);
const POLL_INTERVAL: Duration = Duration::from_micros(200);
const HEADER_LEN: usize = 6;
const SM0_STATUS: u16 = 0x0805;
const SM1_STATUS: u16 = 0x080D;
const SM1_ACTIVATE: u16 = 0x080E;
const SM1_PDI_CONTROL: u16 = 0x080F;
const FULL: u8 = 0x08;
const REPEAT: u8 = 0x02;

#[derive(Debug, PartialEq, Eq)]
pub enum BusError {
    NoResponse,
    Failed { kind: &'static str, message: String },
}

/// Perform one datagram for the selected slave per call, without retries.
pub trait MailboxBus {
    fn read(
        &mut self,
        position: i64,
        ado: u16,
        len: usize,
        timeout: Duration,
        deadline: Instant,
    ) -> Result<(Vec<u8>, u16), BusError>;

    fn write(
        &mut self,
        position: i64,
        ado: u16,
        data: &[u8],
        timeout: Duration,
        deadline: Instant,
    ) -> Result<u16, BusError>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum MailboxError {
    Timeout(&'static str),
    Bus(BusError),
    WorkCounter { ado: u16, wkc: u16 },
    Invalid(&'static str),
}

impl fmt::Display for MailboxError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout(operation) => write!(f, "邮箱超时：{operation}"),
            Self::Bus(BusError::Failed { message, .. }) => f.write_str(message),
            Self::Bus(BusError::NoResponse) => f.write_str("邮箱通信无应答"),
            Self::WorkCounter { ado, wkc } => write!(f, "邮箱访问异常（0x{ado:04X}，WKC={wkc}）"),
            Self::Invalid(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for MailboxError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MailboxConfig {
    pub sm0_address: u16,
    pub sm0_length: u16,
    pub sm1_address: u16,
    pub sm1_length: u16,
}

#[derive(Debug, PartialEq, Eq)]
pub struct MailboxMessage {
    pub address: u16,
    pub channel: u8,
    pub priority: u8,
    pub protocol: u8,
    pub counter: u8,
    pub payload: Vec<u8>,
}

/// Keep one mailbox per slave for the lifetime of its configuration.
pub struct Mailbox {
    position: i64,
    config: MailboxConfig,
    counter: u8,
}

impl Mailbox {
    pub fn new(position: i64, config: MailboxConfig) -> Result<Self, MailboxError> {
        if usize::from(config.sm0_length.min(config.sm1_length)) < HEADER_LEN {
            return Err(MailboxError::Invalid("SM0 或 SM1 邮箱长度不足"));
        }
        Ok(Self {
            position,
            config,
            counter: 0,
        })
    }

    pub fn send_capacity(&self) -> usize {
        usize::from(self.config.sm0_length) - HEADER_LEN
    }

    pub fn send(
        &mut self,
        bus: &mut impl MailboxBus,
        protocol: u8,
        payload: &[u8],
    ) -> Result<(), MailboxError> {
        if payload.len() > self.send_capacity() || protocol > 0x0F {
            return Err(MailboxError::Invalid("邮箱类型或发送长度无效"));
        }
        let deadline = Instant::now() + SEND_TIMEOUT;
        self.wait_bits(bus, SM0_STATUS, FULL, 0, deadline, "等待 SM0 空闲")?;
        let timeout = remaining(deadline, SEND_FRAME_TIMEOUT, "写入 SM0")?;
        let mut data = vec![0; usize::from(self.config.sm0_length)];
        data[..2].copy_from_slice(&(payload.len() as u16).to_le_bytes());
        // The local mailbox uses address, channel and priority zero.
        // A slave already in PREOP may remember our last counter and drop a repeat.
        // Zero is never taken for a repeat, so every session starts with it.
        data[5] = (self.counter << 4) | protocol;
        self.counter = self.counter % 7 + 1;
        data[HEADER_LEN..HEADER_LEN + payload.len()].copy_from_slice(payload);
        self.write_once(bus, self.config.sm0_address, &data, timeout, deadline, "写入 SM0")
    }

    pub fn receive(
        &mut self,
        bus: &mut impl MailboxBus,
        deadline: Instant,
    ) -> Result<MailboxMessage, MailboxError> {
        self.wait_bits(bus, SM1_STATUS, FULL, FULL, deadline, "等待 SM1 响应")?;
        self.read_message(bus, deadline)
    }

    pub(crate) fn receive_ready(
        &mut self,
        bus: &mut impl MailboxBus,
        deadline: Instant,
    ) -> Result<Option<MailboxMessage>, MailboxError> {
        let status = self.wait_bits(bus, SM1_STATUS, 0, 0, deadline, "读取 SM1 状态")?;
        if status & FULL != 0 {
            self.read_message(bus, deadline).map(Some)
        } else {
            Ok(None)
        }
    }

    fn read_message(
        &self,
        bus: &mut impl MailboxBus,
        deadline: Instant,
    ) -> Result<MailboxMessage, MailboxError> {
        let ado = self.config.sm1_address;
        let len = usize::from(self.config.sm1_length);
        let data = loop {
            let timeout = remaining(deadline, FRAME_TIMEOUT, "读取 SM1 邮箱")?;
            if let Some(data) = self.read_once(bus, ado, len, timeout, deadline)? {
                break data;
            }
            // The ESC may already have consumed the mailbox when its frame was lost.
            let activate = self.wait_bits(bus, SM1_ACTIVATE, 0, 0, deadline, "读取 Repeat 状态")?;
            let request = activate ^ REPEAT;
            let timeout = remaining(deadline, FRAME_TIMEOUT, "设置 Repeat 请求")?;
            self.write_once(bus, SM1_ACTIVATE, &[request], timeout, deadline, "设置 Repeat 请求")?;
            self.wait_bits(
                bus,
                SM1_PDI_CONTROL,
                REPEAT,
                request & REPEAT,
                deadline,
                "等待 Repeat 确认",
            )?;
            self.wait_bits(bus, SM1_STATUS, FULL, FULL, deadline, "等待 SM1 重发")?;
        };

        let length = usize::from(u16::from_le_bytes([data[0], data[1]]));
        if length > data.len() - HEADER_LEN {
            return Err(MailboxError::Invalid("SM1 邮箱声明的长度超出缓冲区"));
        }
        Ok(MailboxMessage {
            address: u16::from_le_bytes([data[2], data[3]]),
            channel: data[4] & 0x3F,
            priority: data[4] >> 6,
            protocol: data[5] & 0x0F,
            counter: (data[5] >> 4) & 7,
            payload: data[HEADER_LEN..HEADER_LEN + length].to_vec(),
        })
    }

    fn wait_bits(
        &self,
        bus: &mut impl MailboxBus,
        ado: u16,
        mask: u8,
        expected: u8,
        deadline: Instant,
        operation: &'static str,
    ) -> Result<u8, MailboxError> {
        loop {
            let timeout = remaining(deadline, FRAME_TIMEOUT, operation)?;
            if let Some(data) = self.read_once(bus, ado, 1, timeout, deadline)? {
                if data[0] & mask == expected {
                    return Ok(data[0]);
                }
            }
            sleep(remaining(deadline, POLL_INTERVAL, operation)?);
        }
    }

    fn read_once(
        &self,
        bus: &mut impl MailboxBus,
        ado: u16,
        len: usize,
        timeout: Duration,
        deadline: Instant,
    ) -> Result<Option<Vec<u8>>, MailboxError> {
        match bus.read(self.position, ado, len, timeout, deadline) {
            Ok((_, 0)) | Err(BusError::NoResponse) => Ok(None),
            Ok((data, 1)) if data.len() == len => Ok(Some(data)),
            Ok((_, 1)) => Err(MailboxError::Invalid("邮箱回帧长度不符")),
            Ok((_, wkc)) => Err(MailboxError::WorkCounter { ado, wkc }),
            Err(error) => Err(MailboxError::Bus(error)),
        }
    }

    fn write_once(
        &self,
        bus: &mut impl MailboxBus,
        ado: u16,
        data: &[u8],
        timeout: Duration,
        deadline: Instant,
        operation: &'static str,
    ) -> Result<(), MailboxError> {
        match bus.write(self.position, ado, data, timeout, deadline) {
            Ok(1) => Ok(()),
            Ok(wkc) => Err(MailboxError::WorkCounter { ado, wkc }),
            Err(BusError::NoResponse) => Err(MailboxError::Timeout(operation)),
            Err(error) => Err(MailboxError::Bus(error)),
        }
    }
}

fn remaining(
    deadline: Instant,
    limit: Duration,
    operation: &'static str,
) -> Result<Duration, MailboxError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(MailboxError::Timeout(operation));
    }
    Ok(remaining.min(limit))
}

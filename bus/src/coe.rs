use crate::mailbox::{
    Mailbox, MailboxBus, MailboxConfig, MailboxError, MailboxMessage, RECEIVE_TIMEOUT,
};
use serde::Serialize;
use crate::runtime::FrameExchange;
use crate::transport::{StationBus, TransportError};
use std::collections::HashMap;
use std::fmt;
use std::time::Instant;

const COE: u8 = 0x03;
const EMERGENCY: u8 = 1;
const SDO_REQUEST: u8 = 2;
const SDO_RESPONSE: u8 = 3;
const SDO_INFO: u8 = 8;
const SDO_HEADER_LEN: usize = 10;
const SEGMENT_HEADER_LEN: usize = 3;
const TOGGLE: u8 = 0x10;
const DEFAULT_UPLOAD_LIMIT: usize = 256;
const MAX_INFO_FRAGMENTS: usize = 128;

#[derive(Debug, PartialEq, Eq)]
pub enum CoeError {
    Mailbox(MailboxError),
    MailboxRejected(u16),
    Protocol(&'static str),
    UploadLimit { limit: usize, actual: usize },
    Abort(u32),
    InfoUnavailable,
}

impl fmt::Display for CoeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Mailbox(error) => error.fmt(f),
            Self::MailboxRejected(code) => write!(f, "从站返回邮箱错误 0x{code:04X}"),
            Self::Protocol(message) => f.write_str(message),
            Self::UploadLimit { limit, actual } => {
                write!(f, "SDO 读取需要 {actual} 字节，缓冲区上限为 {limit} 字节")
            }
            Self::Abort(code) => write!(f, "SDO 中止 0x{code:08X}：{}", abort_description(*code)),
            Self::InfoUnavailable => f.write_str("从站不支持 SDO 信息"),
        }
    }
}

impl std::error::Error for CoeError {}

impl From<MailboxError> for CoeError {
    fn from(error: MailboxError) -> Self {
        Self::Mailbox(error)
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Emergency {
    pub code: u16,
    pub register: u8,
    pub data: [u8; 5],
}

#[derive(Debug, PartialEq, Eq)]
pub struct ObjectDescription {
    pub index: u16,
    pub data_type: u16,
    pub max_subindex: u8,
    pub object_code: u8,
    pub name: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct DictionaryObject {
    pub index: u16,
    pub name: String,
    pub object_code: u8,
    pub max_subindex: u8,
    pub entries: Vec<DictionaryEntry>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct DictionaryEntry {
    pub subindex: u8,
    pub name: String,
    pub data_type: u16,
    pub bit_length: u16,
    pub access: u16,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct EntryDescriptionItem {
    pub index: u16,
    pub subindex: u8,
    pub name: String,
    pub data_type: u16,
    pub bit_length: u16,
    pub access: u16,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ObjectName {
    pub index: u16,
    pub name: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct EntryDescriptions {
    pub entries: Vec<EntryDescriptionItem>,
    pub objects: Vec<ObjectName>,
}

pub struct Coe {
    mailbox: Mailbox,
    emergencies: Vec<Emergency>,
}

pub type CoeSessions = HashMap<i64, ([u8; 16], Coe)>;

pub fn coe_session<'a, T: FrameExchange>(
    sessions: &'a mut CoeSessions,
    position: i64,
    bus: &mut StationBus<'_, T>,
) -> Result<&'a mut Coe, TransportError> {
    let reply = bus.read_config()?;
    if reply.wkc != 1 {
        return Err(TransportError::failed(format!(
            "从站 {position} 邮箱配置读取 WKC 无效"
        )));
    }
    let mut sm: [u8; 16] = reply
        .data
        .try_into()
        .map_err(|_| TransportError::failed("SM0/SM1 配置长度无效"))?;
    let config = MailboxConfig {
        sm0_address: u16::from_le_bytes([sm[0], sm[1]]),
        sm0_length: u16::from_le_bytes([sm[2], sm[3]]),
        sm1_address: u16::from_le_bytes([sm[8], sm[9]]),
        sm1_length: u16::from_le_bytes([sm[10], sm[11]]),
    };
    if sm[6] & 1 == 0
        || sm[14] & 1 == 0
        || config.sm0_address == 0
        || config.sm1_address == 0
        || config.sm0_length == 0
        || config.sm1_length == 0
    {
        sessions.remove(&position);
        return Err(TransportError::failed(format!(
            "从站 {position} 邮箱未就绪"
        )));
    }
    // Status, repeat request and repeat acknowledgement are live state.
    for offset in [0, 8] {
        sm[offset + 5] = 0;
        sm[offset + 6] &= !2;
        sm[offset + 7] &= !2;
    }
    if sessions.get(&position).map(|(previous, _)| previous) != Some(&sm) {
        sessions.remove(&position);
        let coe = Coe::new(position, config)
            .map_err(|error| TransportError::failed(error.to_string()))?;
        sessions.insert(position, (sm, coe));
    }
    Ok(&mut sessions.get_mut(&position).unwrap().1)
}

impl Coe {
    pub fn new(position: i64, config: MailboxConfig) -> Result<Self, CoeError> {
        if config.sm0_length.min(config.sm1_length) < 16 {
            return Err(CoeError::Protocol("CoE 邮箱长度至少为 16 字节"));
        }
        Ok(Self {
            mailbox: Mailbox::new(position, config)?,
            emergencies: Vec::new(),
        })
    }

    pub fn take_emergencies(&mut self) -> Vec<Emergency> {
        std::mem::take(&mut self.emergencies)
    }

    pub fn sdo_read(
        &mut self,
        bus: &mut impl MailboxBus,
        index: u16,
        subindex: u8,
        size: usize,
    ) -> Result<Vec<u8>, CoeError> {
        let limit = if size == 0 {
            DEFAULT_UPLOAD_LIMIT
        } else {
            size
        };
        self.drain_pending(bus)?;
        let request = sdo_request(0x40, index, subindex);
        let response = self.sdo_exchange(bus, &request)?;
        let cmd = response[2];
        if cmd & 0xF0 != 0x40 || response.get(3..5) != Some(&request[3..5]) {
            return Err(CoeError::Protocol("SDO 上传响应的命令或对象地址不符"));
        }

        if cmd & 0x02 != 0 {
            let count = if cmd & 1 != 0 {
                4 - usize::from((cmd >> 2) & 3)
            } else {
                4
            };
            check_upload_limit(limit, count)?;
            return Ok(response
                .get(6..6 + count)
                .ok_or(CoeError::Protocol("快速 SDO 上传数据不足"))?
                .to_vec());
        }

        let length = read_u32(response.get(6..).unwrap_or_default())? as usize;
        check_upload_limit(limit, length)?;
        let mut data = response[SDO_HEADER_LEN..].to_vec();
        if data.len() >= length {
            data.truncate(length);
            return Ok(data);
        }

        let mut toggle = 0;
        loop {
            let request = sdo_request(0x60 | toggle, index, subindex);
            let response = self.sdo_exchange(bus, &request)?;
            let cmd = response[2];
            if cmd & 0xE0 != 0 {
                return Err(CoeError::Protocol("SDO 上传分段响应的命令不符"));
            }
            let last = cmd & 1 != 0;
            let mut segment = &response[SEGMENT_HEADER_LEN..];
            let unused = usize::from((cmd >> 1) & 7);
            if last && segment.len() == 7 {
                segment = &segment[..7 - unused];
            }
            if !last && segment.is_empty() {
                return Err(CoeError::Protocol("SDO 上传分段响应没有数据"));
            }
            let total = data.len() + segment.len();
            check_upload_limit(limit, total)?;
            if last && total != length {
                return Err(invalid_upload_length());
            }
            data.extend_from_slice(segment);
            if last {
                return Ok(data);
            }
            toggle ^= TOGGLE;
        }
    }

    pub fn sdo_write(
        &mut self,
        bus: &mut impl MailboxBus,
        index: u16,
        subindex: u8,
        data: &[u8],
    ) -> Result<(), CoeError> {
        let length =
            u32::try_from(data.len()).map_err(|_| CoeError::Protocol("SDO 下载数据太长"))?;
        self.drain_pending(bus)?;
        let capacity = self.mailbox.send_capacity();
        let mut request = sdo_request(0x21, index, subindex).to_vec();
        let initial = if (1..=4).contains(&data.len()) {
            request[2] = 0x23 | (((4 - data.len()) as u8) << 2);
            request[6..6 + data.len()].copy_from_slice(data);
            data.len()
        } else {
            request[6..10].copy_from_slice(&length.to_le_bytes());
            let initial = data.len().min(capacity - SDO_HEADER_LEN);
            request.extend_from_slice(&data[..initial]);
            initial
        };
        let response = self.sdo_exchange(bus, &request)?;
        if response[2] != 0x60 || response.get(3..6) != Some(&request[3..6]) {
            return Err(CoeError::Protocol("SDO 下载确认的命令或对象地址不符"));
        }

        let mut toggle = 0;
        let mut segments = data[initial..]
            .chunks(capacity - SEGMENT_HEADER_LEN)
            .peekable();
        while let Some(segment) = segments.next() {
            let last = segments.peek().is_none();
            let padding = if last {
                7usize.saturating_sub(segment.len())
            } else {
                0
            };
            let command = toggle | u8::from(last) | ((padding as u8) << 1);
            let mut request = vec![0, SDO_REQUEST << 4, command];
            request.extend_from_slice(segment);
            request.resize(request.len() + padding, 0);
            let response = self.sdo_exchange(bus, &request)?;
            if response[2] & 0xE0 != 0x20 {
                return Err(CoeError::Protocol("SDO 下载分段确认的命令不符"));
            }
            toggle ^= TOGGLE;
        }
        Ok(())
    }

    pub fn object_list(&mut self, bus: &mut impl MailboxBus) -> Result<Vec<u16>, CoeError> {
        let body = self.info_request(bus, 1, &[1, 0])?;
        if body.len() < 2 || body.len() % 2 != 0 || body[..2] != [1, 0] {
            return Err(CoeError::Protocol("SDO 信息对象列表类型或长度不符"));
        }
        Ok(body[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect())
    }

    pub fn object_description(
        &mut self,
        bus: &mut impl MailboxBus,
        index: u16,
    ) -> Result<ObjectDescription, CoeError> {
        let address = index.to_le_bytes();
        let body = self.info_request(bus, 3, &address)?;
        if body.len() < 6 || body[..2] != address {
            return Err(CoeError::Protocol("SDO 信息对象描述的索引或长度不符"));
        }
        Ok(ObjectDescription {
            index,
            data_type: u16::from_le_bytes([body[2], body[3]]),
            max_subindex: body[4],
            object_code: body[5],
            name: info_name(&body[6..]),
        })
    }

    pub fn entry_description(
        &mut self,
        bus: &mut impl MailboxBus,
        index: u16,
        subindex: u8,
    ) -> Result<DictionaryEntry, CoeError> {
        let [low, high] = index.to_le_bytes();
        let body = self.info_request(bus, 5, &[low, high, subindex, 7])?;
        if body.len() < 10 || body[..3] != [low, high, subindex] {
            return Err(CoeError::Protocol("SDO 信息条目描述的对象地址或长度不符"));
        }
        Ok(DictionaryEntry {
            subindex,
            data_type: u16::from_le_bytes([body[4], body[5]]),
            bit_length: u16::from_le_bytes([body[6], body[7]]),
            access: u16::from_le_bytes([body[8], body[9]]),
            name: info_name(&body[10..]),
        })
    }

    pub fn read_object_dictionary(
        &mut self,
        bus: &mut impl MailboxBus,
    ) -> Result<Vec<DictionaryObject>, CoeError> {
        let indices = match self.object_list(bus) {
            Err(CoeError::Abort(_)) => return Err(CoeError::InfoUnavailable),
            result => result?,
        };
        let mut objects = Vec::with_capacity(indices.len());
        for index in indices {
            let object = self.object_description(bus, index)?;
            let mut entries = Vec::new();
            for subindex in 0..=object.max_subindex {
                let mut entry = match self.entry_description(bus, index, subindex) {
                    Ok(entry) => entry,
                    // Only a missing subindex is skipped; other aborts must surface.
                    Err(CoeError::Abort(0x0609_0011)) => continue,
                    Err(error) => return Err(error),
                };
                if entry.data_type != 0 && entry.bit_length != 0 {
                    if entry.name.is_empty() {
                        entry.name.clone_from(&object.name);
                    }
                    entries.push(entry);
                }
            }
            objects.push(DictionaryObject {
                index,
                name: object.name,
                object_code: object.object_code,
                max_subindex: object.max_subindex,
                entries,
            });
        }
        Ok(objects)
    }

    pub fn read_entry_descriptions(
        &mut self,
        bus: &mut impl MailboxBus,
        requested_entries: &[(u16, u8)],
        requested_objects: &[u16],
    ) -> Result<EntryDescriptions, CoeError> {
        let mut object_names: HashMap<u16, Option<String>> = HashMap::new();
        let mut seen_entries = std::collections::HashSet::with_capacity(requested_entries.len());
        let mut entries = Vec::with_capacity(requested_entries.len());
        for &(index, subindex) in requested_entries {
            if !seen_entries.insert((index, subindex)) {
                continue;
            }
            let mut entry = match self.entry_description(bus, index, subindex) {
                Ok(entry) => entry,
                Err(CoeError::Abort(_)) => continue,
                Err(error) => return Err(error),
            };
            if entry.name.is_empty() {
                if let Some(name) = self.cached_object_name(bus, &mut object_names, index)? {
                    entry.name = name;
                }
            }
            if entry.data_type != 0 || !entry.name.is_empty() {
                entries.push(EntryDescriptionItem {
                    index,
                    subindex: entry.subindex,
                    name: entry.name,
                    data_type: entry.data_type,
                    bit_length: entry.bit_length,
                    access: entry.access,
                });
            }
        }
        let mut seen_objects = std::collections::HashSet::with_capacity(requested_objects.len());
        let mut objects = Vec::with_capacity(requested_objects.len());
        for &index in requested_objects {
            if !seen_objects.insert(index) {
                continue;
            }
            if let Some(name) = self.cached_object_name(bus, &mut object_names, index)? {
                objects.push(ObjectName { index, name });
            }
        }
        Ok(EntryDescriptions { entries, objects })
    }

    fn cached_object_name(
        &mut self,
        bus: &mut impl MailboxBus,
        cache: &mut HashMap<u16, Option<String>>,
        index: u16,
    ) -> Result<Option<String>, CoeError> {
        if let Some(cached) = cache.get(&index) {
            return Ok(cached.clone());
        }
        let name = match self.object_description(bus, index) {
            Ok(object) if !object.name.is_empty() => Some(object.name),
            Ok(_) | Err(CoeError::Abort(_)) => None,
            Err(error) => return Err(error),
        };
        cache.insert(index, name.clone());
        Ok(name)
    }

    fn drain_pending(&mut self, bus: &mut impl MailboxBus) -> Result<(), CoeError> {
        let deadline = Instant::now() + RECEIVE_TIMEOUT;
        while let Some(message) = self.mailbox.receive_ready(bus, deadline)? {
            self.record_emergency(&message)?;
        }
        Ok(())
    }

    fn record_emergency(&mut self, message: &MailboxMessage) -> Result<bool, CoeError> {
        let data = &message.payload;
        if message.protocol != COE || service(data) != Some(EMERGENCY) {
            return Ok(false);
        }
        if data.len() < 10 {
            return Err(CoeError::Protocol("CoE Emergency 数据不足"));
        }
        self.emergencies.push(Emergency {
            code: u16::from_le_bytes([data[2], data[3]]),
            register: data[4],
            data: data[5..10].try_into().unwrap(),
        });
        Ok(true)
    }

    fn receive(&mut self, bus: &mut impl MailboxBus) -> Result<Vec<u8>, CoeError> {
        let deadline = Instant::now() + RECEIVE_TIMEOUT;
        loop {
            let message = self.mailbox.receive(bus, deadline)?;
            if self.record_emergency(&message)? {
                continue;
            }
            match message.protocol {
                COE if message.payload.len() >= 3 => return Ok(message.payload),
                0 if message.payload.len() >= 4 => {
                    let data = &message.payload;
                    return Err(CoeError::MailboxRejected(u16::from_le_bytes([
                        data[2], data[3],
                    ])));
                }
                _ => return Err(CoeError::Protocol("收到无效的 CoE 邮箱响应")),
            }
        }
    }

    fn sdo_exchange(
        &mut self,
        bus: &mut impl MailboxBus,
        request: &[u8],
    ) -> Result<Vec<u8>, CoeError> {
        self.mailbox.send(bus, COE, request)?;
        let response = self.receive(bus)?;
        let response_service = service(&response);
        if matches!(response_service, Some(SDO_REQUEST | SDO_RESPONSE)) && response[2] == 0x80 {
            return Err(CoeError::Abort(read_u32(
                response.get(6..).unwrap_or_default(),
            )?));
        }
        if response_service != Some(SDO_RESPONSE) {
            return Err(CoeError::Protocol("收到非 SDO 响应"));
        }
        Ok(response)
    }

    fn info_request(
        &mut self,
        bus: &mut impl MailboxBus,
        opcode: u8,
        query: &[u8],
    ) -> Result<Vec<u8>, CoeError> {
        self.drain_pending(bus)?;
        let mut request = vec![0, SDO_INFO << 4, opcode, 0, 0, 0];
        request.extend_from_slice(query);
        self.mailbox.send(bus, COE, &request)?;
        let mut body = Vec::new();
        let mut fragments = 0usize;
        loop {
            let response = match self.receive(bus) {
                Err(CoeError::Mailbox(MailboxError::Timeout(_))) => {
                    return Err(CoeError::InfoUnavailable);
                }
                result => result?,
            };
            if service(&response) != Some(SDO_INFO) || response.len() < 6 {
                return Err(CoeError::Protocol("SDO 信息响应格式异常"));
            }
            let command = response[2] & 0x7F;
            if command == 7 {
                return Err(CoeError::Abort(read_u32(&response[6..])?));
            }
            if command != opcode + 1 {
                return Err(CoeError::Protocol("SDO 信息响应命令不符"));
            }
            let left = u16::from_le_bytes([response[4], response[5]]);
            // Later fragments carry only the continuation of the response body.
            body.extend_from_slice(&response[6..]);
            fragments += 1;
            if left == 0 {
                return Ok(body);
            }
            if fragments >= MAX_INFO_FRAGMENTS {
                return Err(CoeError::Protocol("SDO 信息分片数量超过上限"));
            }
        }
    }
}

fn sdo_request(command: u8, index: u16, subindex: u8) -> [u8; SDO_HEADER_LEN] {
    let [low, high] = index.to_le_bytes();
    [
        0,
        SDO_REQUEST << 4,
        command,
        low,
        high,
        subindex,
        0,
        0,
        0,
        0,
    ]
}

fn service(data: &[u8]) -> Option<u8> {
    data.get(1).map(|byte| byte >> 4)
}

fn read_u32(data: &[u8]) -> Result<u32, CoeError> {
    let prefix = data
        .get(..4)
        .ok_or(CoeError::Protocol("SDO 长度或中止码字段不足"))?;
    Ok(u32::from_le_bytes(prefix.try_into().unwrap()))
}

fn invalid_upload_length() -> CoeError {
    CoeError::Protocol("SDO 上传分段数据与声明长度不符")
}

fn check_upload_limit(limit: usize, actual: usize) -> Result<(), CoeError> {
    if actual > limit {
        return Err(CoeError::UploadLimit { limit, actual });
    }
    Ok(())
}

fn info_name(data: &[u8]) -> String {
    let end = data.iter().rposition(|&byte| byte != 0).map_or(0, |last| last + 1);
    let data = &data[..end];
    match std::str::from_utf8(data) {
        Ok(name) => name.to_owned(),
        Err(_) => data.iter().map(|&byte| char::from(byte)).collect(),
    }
}

pub fn abort_description(code: u32) -> &'static str {
    match code {
        0x05030000 => "Toggle 位错误",
        0x05040000 => "SDO 协议超时",
        0x05040001 => "SDO 命令无效",
        0x05040005 => "内存不足",
        0x06010000 => "不支持该访问方式",
        0x06010001 => "对象只写",
        0x06010002 => "对象只读",
        0x06010003 => "写入前须将子索引 0 清零",
        0x06010004 => "可变长度对象不支持完全访问",
        0x06010005 => "对象长度超过邮箱容量",
        0x06010006 => "对象已映射到 RxPDO，禁止写入",
        0x06020000 => "对象不存在",
        0x06040041 => "对象不可映射到 PDO",
        0x06040042 => "映射超出 PDO 长度",
        0x06040043 => "参数不兼容",
        0x06040047 => "设备内部不兼容",
        0x06060000 => "硬件故障",
        0x06070010 => "数据类型或长度不符",
        0x06070012 => "数据长度过大",
        0x06070013 => "数据长度过小",
        0x06090011 => "子索引不存在",
        0x06090030 => "参数超出范围",
        0x06090031 => "参数值过大",
        0x06090032 => "参数值过小",
        0x06090036 => "上限小于下限",
        0x08000000 => "一般错误",
        0x08000020 => "应用无法传输或保存数据",
        0x08000021 => "本地控制阻止访问",
        0x08000022 => "当前设备状态下无法访问",
        0x08000023 => "对象字典不存在或生成失败",
        _ => "未知中止原因",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mailbox::BusError;
    use std::collections::VecDeque;
    use std::time::Duration;

    const POSITION: i64 = 3;
    const CONFIG: MailboxConfig = MailboxConfig {
        sm0_address: 0x1000,
        sm0_length: 24,
        sm1_address: 0x1080,
        sm1_length: 32,
    };

    struct Exchange {
        request: Vec<u8>,
        responses: Vec<Vec<u8>>,
    }

    #[derive(Default)]
    struct Slave {
        script: VecDeque<Exchange>,
        pending: VecDeque<Vec<u8>>,
        consumed: Option<Vec<u8>>,
        counters: Vec<u8>,
        mailbox_types: Vec<u8>,
        activation: u8,
        acknowledge: u8,
        repeat_writes: Vec<u8>,
        hold_ack_once: bool,
        drop_read: bool,
        drop_write: bool,
        sm0_busy_once: bool,
        sm1_status_miss: u8,
    }

    impl Slave {
        fn expect(&mut self, request: &[u8], responses: &[Vec<u8>]) {
            self.script.push_back(Exchange {
                request: request.to_vec(),
                responses: responses.to_vec(),
            });
        }

        fn done(&self) {
            assert!(self.script.is_empty(), "unsent mailbox requests");
            assert!(self.pending.is_empty(), "unconsumed mailbox responses");
        }
    }

    impl MailboxBus for Slave {
        fn read(
            &mut self,
            position: i64,
            ado: u16,
            len: usize,
            _timeout: Duration,
            _deadline: Instant,
        ) -> Result<(Vec<u8>, u16), BusError> {
            assert_eq!(position, POSITION);
            let data = match ado {
                0x0805 => vec![if std::mem::take(&mut self.sm0_busy_once) {
                    8
                } else {
                    0
                }],
                0x080D => {
                    if self.sm1_status_miss > 0 {
                        self.sm1_status_miss -= 1;
                        return if self.sm1_status_miss == 0 {
                            Err(BusError::NoResponse)
                        } else {
                            Ok((vec![0], 0))
                        };
                    }
                    vec![if self.pending.is_empty() { 0 } else { 8 }]
                }
                0x080E => vec![self.activation],
                0x080F => {
                    let ack = self.acknowledge;
                    if self.hold_ack_once {
                        self.hold_ack_once = false;
                        self.acknowledge = self.activation & 2;
                        self.pending.push_front(self.consumed.take().unwrap());
                    }
                    vec![ack]
                }
                ado if ado == CONFIG.sm1_address => {
                    let payload = self.pending.pop_front().expect("SM1 not full");
                    if std::mem::take(&mut self.drop_read) {
                        self.consumed = Some(payload);
                        return Err(BusError::NoResponse);
                    }
                    let mut frame = vec![0xCC; usize::from(CONFIG.sm1_length)];
                    frame[..2].copy_from_slice(&(payload.len() as u16).to_le_bytes());
                    frame[2..4].copy_from_slice(&0x1234u16.to_le_bytes());
                    frame[4] = 0x83;
                    frame[5] = 0x63;
                    frame[6..6 + payload.len()].copy_from_slice(&payload);
                    frame
                }
                _ => panic!("unexpected read 0x{ado:04X}"),
            };
            assert_eq!(len, data.len());
            Ok((data, 1))
        }

        fn write(
            &mut self,
            position: i64,
            ado: u16,
            data: &[u8],
            _timeout: Duration,
            _deadline: Instant,
        ) -> Result<u16, BusError> {
            assert_eq!(position, POSITION);
            if ado == 0x080E {
                assert_eq!(data, [self.activation ^ 2]);
                self.activation = data[0];
                self.repeat_writes.push(data[0]);
                self.hold_ack_once = true;
                return Ok(1);
            }
            assert_eq!(ado, CONFIG.sm0_address);
            assert_eq!(data.len(), usize::from(CONFIG.sm0_length));
            assert_eq!(&data[2..5], [0, 0, 0]);
            assert_eq!(data[5] & 0x8F, 3);
            self.counters.push(data[5] >> 4);
            self.mailbox_types.push(data[5]);
            let len = usize::from(u16::from_le_bytes([data[0], data[1]]));
            let exchange = self.script.pop_front().expect("unexpected mailbox request");
            assert_eq!(&data[6..6 + len], exchange.request);
            assert!(data[6 + len..].iter().all(|&byte| byte == 0));
            self.pending.extend(exchange.responses);
            if std::mem::take(&mut self.drop_write) {
                return Err(BusError::NoResponse);
            }
            Ok(1)
        }
    }

    fn coe() -> Coe {
        Coe::new(POSITION, CONFIG).unwrap()
    }

    fn upload_request() -> Vec<u8> {
        vec![0, 0x20, 0x40, 0x34, 0x12, 1, 0, 0, 0, 0]
    }

    fn expedited_response() -> Vec<u8> {
        vec![0, 0x30, 0x4B, 0x34, 0x12, 1, 0xEF, 0xAB, 0, 0]
    }

    #[test]
    fn sm0_header_uses_coe_type_and_polls_after_missing_status_frames() {
        let mut slave = Slave {
            sm1_status_miss: 2,
            ..Slave::default()
        };
        let mut coe = coe();
        for _ in 0..8 {
            slave.expect(&upload_request(), &[expedited_response()]);
            coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap();
        }
        assert_eq!(
            slave.mailbox_types,
            [0x03, 0x13, 0x23, 0x33, 0x43, 0x53, 0x63, 0x73]
        );
        slave.done();
    }

    #[test]
    fn expedited_and_counter_wrap() {
        let mut slave = Slave {
            sm0_busy_once: true,
            ..Slave::default()
        };
        let mut coe = coe();
        for _ in 0..8 {
            slave.expect(&upload_request(), &[expedited_response()]);
            assert_eq!(
                coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap(),
                [0xEF, 0xAB]
            );
        }
        slave.expect(
            &[0, 0x20, 0x2B, 0x34, 0x12, 1, 3, 5, 0, 0],
            &[vec![0, 0x30, 0x60, 0x34, 0x12, 1, 0, 0, 0, 0]],
        );
        coe.sdo_write(&mut slave, 0x1234, 1, &[3, 5]).unwrap();
        assert_eq!(slave.counters, [0, 1, 2, 3, 4, 5, 6, 7, 1]);
        slave.done();
    }

    #[test]
    fn normal_and_segmented_upload() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &upload_request(),
            &[vec![
                0, 0x30, 0x41, 0x34, 0x12, 1, 5, 0, 0, 0, 0, 1, 2, 3, 4,
            ]],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap(),
            [0, 1, 2, 3, 4]
        );

        slave.expect(
            &upload_request(),
            &[vec![
                0, 0x30, 0x41, 0x34, 0x12, 1, 15, 0, 0, 0, 0, 1, 2, 3, 4,
            ]],
        );
        slave.expect(
            &[0, 0x20, 0x60, 0x34, 0x12, 1, 0, 0, 0, 0],
            &[vec![0, 0x30, 0, 5, 6, 7, 8, 9, 10, 11, 12]],
        );
        slave.expect(
            &[0, 0x20, 0x70, 0x34, 0x12, 1, 0, 0, 0, 0],
            &[vec![0, 0x30, 0x1B, 13, 14, 0, 0, 0, 0, 0]],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 15).unwrap(),
            (0..15).collect::<Vec<_>>()
        );
        slave.expect(
            &upload_request(),
            &[vec![0, 0x30, 0x41, 0x34, 0x12, 1, 6, 0, 0, 0]],
        );
        slave.expect(
            &[0, 0x20, 0x60, 0x34, 0x12, 1, 0, 0, 0, 0],
            &[vec![0, 0x30, 2, 1, 2, 3, 4, 5, 6]],
        );
        slave.expect(
            &[0, 0x20, 0x70, 0x34, 0x12, 1, 0, 0, 0, 0],
            &[vec![0, 0x30, 0x11]],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 6).unwrap(),
            [1, 2, 3, 4, 5, 6]
        );
        slave.done();
    }

    #[test]
    fn normal_and_segmented_download() {
        let mut slave = Slave::default();
        let mut coe = coe();
        let ack = vec![0, 0x30, 0x60, 0x34, 0x12, 1, 0, 0, 0, 0];
        slave.expect(
            &[0, 0x20, 0x21, 0x34, 0x12, 1, 5, 0, 0, 0, 0, 1, 2, 3, 4],
            std::slice::from_ref(&ack),
        );
        coe.sdo_write(&mut slave, 0x1234, 1, &[0, 1, 2, 3, 4])
            .unwrap();

        slave.expect(
            &[
                0, 0x20, 0x21, 0x34, 0x12, 1, 25, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7,
            ],
            &[ack],
        );
        slave.expect(
            &[
                0, 0x20, 0, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22,
            ],
            &[vec![0, 0x30, 0x20]],
        );
        slave.expect(
            &[0, 0x20, 0x1B, 23, 24, 0, 0, 0, 0, 0],
            &[vec![0, 0x30, 0x30]],
        );
        coe.sdo_write(&mut slave, 0x1234, 1, &(0..25).collect::<Vec<_>>())
            .unwrap();
        slave.done();
    }

    #[test]
    fn abort_and_upload_limit() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &upload_request(),
            &[vec![0, 0x20, 0x80, 0, 0, 0, 0, 0, 2, 6]],
        );
        let error = coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap_err();
        assert_eq!(error, CoeError::Abort(0x06020000));
        assert_eq!(error.to_string(), "SDO 中止 0x06020000：对象不存在");

        slave.expect(&upload_request(), &[expedited_response()]);
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 1),
            Err(CoeError::UploadLimit {
                limit: 1,
                actual: 2
            })
        );
        slave.done();
    }

    #[test]
    fn accepts_upload_segment_without_toggle_echo() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &upload_request(),
            &[vec![0, 0x30, 0x41, 0x34, 0x12, 1, 2, 0, 0, 0]],
        );
        slave.expect(
            &[0, 0x20, 0x60, 0x34, 0x12, 1, 0, 0, 0, 0],
            &[vec![0, 0x30, 0x1B, 1, 2, 0, 0, 0, 0, 0]],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap(),
            [1, 2]
        );
        slave.done();
    }

    #[test]
    fn rejects_upload_segment_with_invalid_command_bits() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &upload_request(),
            &[vec![0, 0x30, 0x41, 0x34, 0x12, 1, 2, 0, 0, 0]],
        );
        slave.expect(
            &[0, 0x20, 0x60, 0x34, 0x12, 1, 0, 0, 0, 0],
            &[vec![0, 0x30, 0x21, 1, 2, 0, 0, 0, 0, 0]],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0),
            Err(CoeError::Protocol("SDO 上传分段响应的命令不符"))
        );
        slave.done();
    }

    #[test]
    fn upload_response_checks_only_index() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &upload_request(),
            &[vec![0, 0x30, 0x4B, 0x34, 0x12, 0, 0xEF, 0xAB, 0, 0]],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap(),
            [0xEF, 0xAB]
        );
        slave.done();
    }

    #[test]
    fn normal_upload_truncates_to_declared_length() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &upload_request(),
            &[vec![
                0, 0x30, 0x41, 0x34, 0x12, 1, 2, 0, 0, 0, 0xAA, 0xBB, 0xCC, 0xDD,
            ]],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap(),
            [0xAA, 0xBB]
        );
        slave.done();
    }

    #[test]
    fn normal_upload_uses_declared_length_without_size_flag() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &upload_request(),
            &[vec![0, 0x30, 0x40, 0x34, 0x12, 1, 2, 0, 0, 0, 0xAA, 0xBB]],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap(),
            [0xAA, 0xBB]
        );
        slave.done();
    }

    #[test]
    fn rejects_upload_segment_without_progress() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &upload_request(),
            &[vec![0, 0x30, 0x41, 0x34, 0x12, 1, 2, 0, 0, 0]],
        );
        slave.expect(
            &[0, 0x20, 0x60, 0x34, 0x12, 1, 0, 0, 0, 0],
            &[vec![0, 0x30, 0x00]],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0),
            Err(CoeError::Protocol("SDO 上传分段响应没有数据"))
        );
        slave.done();
    }

    #[test]
    fn accepts_download_ack_without_toggle_echo() {
        let mut slave = Slave::default();
        let mut coe = coe();
        let ack = vec![0, 0x30, 0x60, 0x34, 0x12, 1, 0, 0, 0, 0];
        slave.expect(
            &[
                0, 0x20, 0x21, 0x34, 0x12, 1, 9, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7,
            ],
            std::slice::from_ref(&ack),
        );
        slave.expect(
            &[0, 0x20, 0x0D, 8, 0, 0, 0, 0, 0, 0],
            &[vec![0, 0x30, 0x30]],
        );
        coe.sdo_write(&mut slave, 0x1234, 1, &(0..9).collect::<Vec<_>>())
            .unwrap();
        slave.done();
    }

    #[test]
    fn limits_sdo_info_fragments() {
        let mut slave = Slave::default();
        let mut coe = coe();
        let responses = vec![vec![0, 0x80, 0x82, 0, 1, 0, 1, 0]; 128];
        slave.expect(&[0, 0x80, 1, 0, 0, 0, 1, 0], &responses);
        assert_eq!(
            coe.object_list(&mut slave),
            Err(CoeError::Protocol("SDO 信息分片数量超过上限"))
        );
        slave.done();
    }

    #[test]
    fn dictionary_propagates_other_intermediate_aborts() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &[0, 0x80, 1, 0, 0, 0, 1, 0],
            &[vec![0, 0x80, 0x82, 0, 0, 0, 1, 0, 0, 0x20]],
        );
        slave.expect(
            &[0, 0x80, 3, 0, 0, 0, 0, 0x20],
            &[vec![0, 0x80, 4, 0, 0, 0, 0, 0x20, 0, 0, 1, 9]],
        );
        slave.expect(
            &[0, 0x80, 5, 0, 0, 0, 0, 0x20, 0, 7],
            &[vec![0, 0x80, 7, 0, 0, 0, 0x22, 0, 0, 0x08]],
        );
        assert_eq!(
            coe.read_object_dictionary(&mut slave),
            Err(CoeError::Abort(0x08000022))
        );
        slave.done();
    }

    #[test]
    fn emergency_and_repeat_recover_consumed_frame() {
        let mut slave = Slave {
            drop_read: true,
            activation: 1,
            ..Slave::default()
        };
        let mut coe = coe();
        slave.expect(
            &upload_request(),
            &[
                vec![0, 0x10, 0x34, 0x12, 7, 1, 2, 3, 4, 5],
                expedited_response(),
            ],
        );
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap(),
            [0xEF, 0xAB]
        );
        assert_eq!(
            coe.take_emergencies(),
            [Emergency {
                code: 0x1234,
                register: 7,
                data: [1, 2, 3, 4, 5]
            }]
        );
        assert_eq!(slave.repeat_writes, [3]);
        assert_eq!(slave.counters, [0]);
        slave.drop_read = true;
        slave.expect(&upload_request(), &[expedited_response()]);
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0).unwrap(),
            [0xEF, 0xAB]
        );
        assert_eq!(slave.repeat_writes, [3, 1]);
        assert_eq!(slave.counters, [0, 1]);
        slave.done();
    }

    #[test]
    fn timeouts_do_not_resend_sdo() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(&upload_request(), &[]);
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0),
            Err(CoeError::Mailbox(MailboxError::Timeout("等待 SM1 响应")))
        );
        assert!(slave.repeat_writes.is_empty());
        slave.drop_write = true;
        slave.expect(&upload_request(), &[]);
        assert_eq!(
            coe.sdo_read(&mut slave, 0x1234, 1, 0),
            Err(CoeError::Mailbox(MailboxError::Timeout("写入 SM0")))
        );
        assert_eq!(slave.counters, [0, 1]);
        slave.done();
    }

    #[test]
    fn groups_dictionary_entries_and_reassembles_fragmented_names() {
        let mut slave = Slave::default();
        let mut coe = coe();
        slave.expect(
            &[0, 0x80, 1, 0, 0, 0, 1, 0],
            &[
                vec![0, 0x80, 0x82, 0, 1, 0, 1, 0, 0, 0x20],
                vec![0, 0x80, 0x82, 0, 1, 0, 1],
                vec![0, 0x80, 0x82, 0, 0, 0, 0x20],
            ],
        );
        slave.expect(
            &[0, 0x80, 3, 0, 0, 0, 0, 0x20],
            &[
                vec![0, 0x80, 0x84, 0, 1, 0, 0, 0x20, 7, 0, 0, 7, b'L', b'i'],
                vec![0, 0x80, 0x04, 0, 0, 0, b'm', b'i', b't'],
            ],
        );
        slave.expect(
            &[0, 0x80, 5, 0, 0, 0, 0, 0x20, 0, 7],
            &[vec![
                0, 0x80, 6, 0, 0, 0, 0, 0x20, 0, 7, 7, 0, 32, 0, 0x1F, 0,
            ]],
        );
        slave.expect(
            &[0, 0x80, 3, 0, 0, 0, 1, 0x20],
            &[vec![0, 0x80, 4, 0, 0, 0, 1, 0x20, 0, 0, 2, 9, b'M', 0xe9, 0]],
        );
        slave.expect(
            &[0, 0x80, 5, 0, 0, 0, 1, 0x20, 0, 7],
            &[
                vec![
                    0, 0x80, 0x86, 0, 1, 0, 1, 0x20, 0, 7, 5, 0, 8, 0, 7, 0, b'C',
                ],
                [vec![0, 0x80, 0x86, 0, 1, 0], vec![b'o'; 20]].concat(),
                [vec![0, 0x80, 6, 0, 0, 0], vec![b'u'; 20]].concat(),
            ],
        );
        slave.expect(
            &[0, 0x80, 5, 0, 0, 0, 1, 0x20, 1, 7],
            &[vec![0, 0x80, 7, 0, 0, 0, 0x11, 0, 9, 6]],
        );
        slave.expect(
            &[0, 0x80, 5, 0, 0, 0, 1, 0x20, 2, 7],
            &[vec![0, 0x80, 6, 0, 0, 0, 1, 0x20, 2, 7, 3, 0, 16, 0, 0x87, 0, 0]],
        );
        let dictionary = coe.read_object_dictionary(&mut slave).unwrap();
        assert_eq!(
            dictionary,
            [
                DictionaryObject {
                    index: 0x2000,
                    name: "Limit".into(),
                    object_code: 7,
                    max_subindex: 0,
                    entries: vec![DictionaryEntry {
                        subindex: 0,
                        name: "Limit".into(),
                        data_type: 7,
                        bit_length: 32,
                        access: 0x1F,
                    }],
                },
                DictionaryObject {
                    index: 0x2001,
                    name: "Mé".into(),
                    object_code: 9,
                    max_subindex: 2,
                    entries: vec![
                        DictionaryEntry {
                            subindex: 0,
                            name: format!("C{}{}", "o".repeat(20), "u".repeat(20)),
                            data_type: 5,
                            bit_length: 8,
                            access: 7,
                        },
                        DictionaryEntry {
                            subindex: 2,
                            name: "Mé".into(),
                            data_type: 3,
                            bit_length: 16,
                            access: 0x87,
                        },
                    ],
                },
            ]
        );
        assert_eq!(info_name("转速\0\0".as_bytes()), "转速");
        slave.done();
    }

    #[test]
    fn reads_selected_entry_and_object_descriptions_with_object_name_fallback() {
        let mut slave = Slave::default();
        let mut coe = coe();
        // 0x6000:01 returns both name and type directly -> no object_description call.
        slave.expect(
            &[0, 0x80, 5, 0, 0, 0, 0x00, 0x60, 1, 7],
            &[vec![
                0, 0x80, 6, 0, 0, 0, 0x00, 0x60, 1, 7, 1, 0, 1, 0, 0x87, 0,
                b'S', b'w', b'i', b't', b'c', b'h', b' ', b'1',
            ]],
        );
        // 0x6040:00 has empty entry name -> falls back to object_description(0x6040).
        slave.expect(
            &[0, 0x80, 5, 0, 0, 0, 0x40, 0x60, 0, 7],
            &[vec![
                0, 0x80, 6, 0, 0, 0, 0x40, 0x60, 0, 7, 6, 0, 16, 0, 0x7F, 0,
            ]],
        );
        slave.expect(
            &[0, 0x80, 3, 0, 0, 0, 0x40, 0x60],
            &[vec![
                0, 0x80, 4, 0, 0, 0, 0x40, 0x60, 6, 0, 0, 7,
                b'C', b'o', b'n', b't', b'r', b'o', b'l', b'w', b'o', b'r', b'd',
            ]],
        );
        // Missing subindex aborts and is skipped without failing the batch.
        slave.expect(
            &[0, 0x80, 5, 0, 0, 0, 0x20, 0x60, 99, 7],
            &[vec![0, 0x80, 7, 0, 0, 0, 0x11, 0, 9, 6]],
        );
        // PDO object name lookup for 0x1A00.
        slave.expect(
            &[0, 0x80, 3, 0, 0, 0, 0x00, 0x1A],
            &[vec![
                0, 0x80, 4, 0, 0, 0, 0x00, 0x1A, 0, 0, 8, 9,
                b'D', b'I', b' ', b'T', b'x', b'P', b'D', b'O',
            ]],
        );
        // Duplicate entries and already-cached 0x6040 object should not trigger extra requests.
        let result = coe
            .read_entry_descriptions(
                &mut slave,
                &[(0x6000, 1), (0x6000, 1), (0x6040, 0), (0x6020, 99)],
                &[0x1A00, 0x1A00, 0x6040],
            )
            .unwrap();
        assert_eq!(
            result,
            EntryDescriptions {
                entries: vec![
                    EntryDescriptionItem {
                        index: 0x6000,
                        subindex: 1,
                        name: "Switch 1".into(),
                        data_type: 1,
                        bit_length: 1,
                        access: 0x87,
                    },
                    EntryDescriptionItem {
                        index: 0x6040,
                        subindex: 0,
                        name: "Controlword".into(),
                        data_type: 6,
                        bit_length: 16,
                        access: 0x7F,
                    },
                ],
                objects: vec![
                    ObjectName {
                        index: 0x1A00,
                        name: "DI TxPDO".into(),
                    },
                    ObjectName {
                        index: 0x6040,
                        name: "Controlword".into(),
                    },
                ],
            }
        );
        slave.done();
    }
}

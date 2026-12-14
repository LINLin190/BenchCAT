use benchcat_bus::coe::{Coe, CoeError};
use benchcat_bus::frame::Reply;
use benchcat_bus::mailbox::{BusError, MailboxConfig, MailboxError};
use benchcat_bus::npcap;
use benchcat_bus::transport::{Transport, TransportError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::io::{self, Read, Write};
use std::time::{Duration, Instant};

const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "method", content = "params", rename_all = "snake_case")]
enum Request {
    ListAdapters {},
    Open {
        adapter: String,
    },
    Close {},
    Brd {
        ado: i64,
        length: usize,
        timeout_us: Option<i64>,
    },
    Aprd {
        position: i64,
        ado: i64,
        length: usize,
        timeout_us: Option<i64>,
    },
    ReadMany {
        cmd: u8,
        adp: i64,
        requests: Vec<(i64, i64)>,
        timeout_us: Option<i64>,
    },
    EepromRead {
        position: i64,
        start_word: i64,
        word_count: i64,
    },
    Write {
        cmd: u8,
        adp: i64,
        ado: i64,
        data: String,
        timeout_us: Option<i64>,
    },
    Apwr {
        position: i64,
        ado: i64,
        data: String,
        timeout_us: Option<i64>,
    },
    FpRd {
        position: i64,
        ado: i64,
        length: usize,
    },
    FpWr {
        position: i64,
        ado: i64,
        data: String,
    },
    EepromWrite {
        position: i64,
        word_address: i64,
        data: String,
    },
    ReadMailboxSmConfig {
        position: i64,
        timeout_us: i64,
    },
    SdoRead {
        position: i64,
        index: u16,
        subindex: u8,
        size: usize,
    },
    SdoWrite {
        position: i64,
        index: u16,
        subindex: u8,
        data: String,
    },
    ObjectDictionary {
        position: i64,
    },
}

fn hex(bytes: &[u8]) -> String {
    let mut result = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(result, "{byte:02x}").unwrap();
    }
    result
}

fn read_result(reply: Reply) -> Value {
    json!([hex(&reply.data), reply.wkc])
}

fn unhex(text: &str) -> Result<Vec<u8>, TransportError> {
    let bytes = text.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err(TransportError::failed("Invalid hex data"));
    }
    let mut result = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks(2) {
        let high = (pair[0] as char).to_digit(16);
        let low = (pair[1] as char).to_digit(16);
        match (high, low) {
            (Some(high), Some(low)) => result.push((high * 16 + low) as u8),
            _ => return Err(TransportError::failed("Invalid hex data")),
        }
    }
    Ok(result)
}

type CoeSessions = HashMap<i64, ([u8; 16], Coe)>;

fn coe_request(
    channel: &mut Transport,
    sessions: &mut CoeSessions,
    position: i64,
    run: impl FnOnce(&mut Coe, &mut Transport) -> Result<Value, CoeError>,
) -> Result<Value, TransportError> {
    if !(1..=i64::from(u16::MAX)).contains(&position) {
        return Err(TransportError::failed("从站位置无效"));
    }
    let reply = channel.aprd(position, 0x0800, 16, Some(2000))?;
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
    let (_, coe) = sessions.get_mut(&position).unwrap();
    let result = run(coe, channel);
    let emergencies = coe.take_emergencies();
    Ok(match result {
        Ok(data) => json!({"data": data, "emergencies": emergencies}),
        Err(error) => {
            let kind = match &error {
                CoeError::Abort(_) => "sdo_abort",
                CoeError::Mailbox(MailboxError::Timeout(_)) => "no_response",
                CoeError::Mailbox(MailboxError::Bus(BusError::Failed { kind, .. })) => kind,
                _ => "failed",
            };
            let (message, abort_code) = match error {
                CoeError::Abort(code) => (
                    benchcat_bus::coe::abort_description(code).to_owned(),
                    Some(code),
                ),
                _ => (error.to_string(), None),
            };
            json!({"error": {"kind": kind, "message": message, "abort_code": abort_code}, "emergencies": emergencies})
        }
    })
}

fn dispatch(
    request: Request,
    channel: &mut Option<Transport>,
    sessions: &mut CoeSessions,
) -> Result<Value, TransportError> {
    let request = match request {
        Request::ListAdapters {} => {
            let devices = npcap::list_adapters().map_err(|_| {
                TransportError::failed(
                    "无法枚举网卡。请确认 Npcap 已安装并启用 WinPcap API-compatible Mode。",
                )
            })?;
            return Ok(Value::Array(
                devices
                    .into_iter()
                    .map(|device| json!({"name": device.name, "description": device.description}))
                    .collect(),
            ));
        }
        Request::Open { adapter } => {
            *channel = None;
            sessions.clear();
            *channel = Some(Transport::open(&adapter)?);
            return Ok(Value::Null);
        }
        Request::Close {} => {
            *channel = None;
            sessions.clear();
            return Ok(Value::Null);
        }
        request => request,
    };
    let channel = channel
        .as_mut()
        .ok_or_else(|| TransportError::failed("被动发现通道不可用，请重新连接网卡"))?;
    match request {
        Request::Brd {
            ado,
            length,
            timeout_us,
        } => channel.brd(ado as u16, length, timeout_us).map(read_result),
        Request::Aprd {
            position,
            ado,
            length,
            timeout_us,
        } => channel
            .aprd(position, ado as u16, length, timeout_us)
            .map(read_result),
        Request::ReadMany {
            cmd,
            adp,
            requests,
            timeout_us,
        } => channel
            .read_many(cmd, adp as u16, &requests, timeout_us.unwrap_or(2000))
            .map(|replies| Value::Array(replies.into_iter().map(read_result).collect())),
        Request::EepromRead {
            position,
            start_word,
            word_count,
        } => channel
            .eeprom_read(position, start_word, word_count)
            .map(|data| json!(hex(&data))),
        Request::Write {
            cmd,
            adp,
            ado,
            data,
            timeout_us,
        } => channel
            .write(cmd, adp as u16, ado as u16, &unhex(&data)?, timeout_us)
            .map(|wkc| json!(wkc)),
        Request::Apwr {
            position,
            ado,
            data,
            timeout_us,
        } => {
            let data = unhex(&data)?;
            if (0x0800..0x0810).contains(&ado) || (ado == 0x0120 && data.first() == Some(&1)) {
                sessions.remove(&position);
            }
            channel
                .apwr(position, ado as u16, &data, timeout_us)
                .map(|()| Value::Null)
        }
        Request::FpRd {
            position,
            ado,
            length,
        } => channel
            .fp_rd(position, ado as u16, length)
            .map(|data| json!(hex(&data))),
        Request::FpWr {
            position,
            ado,
            data,
        } => channel
            .fp_wr(position, ado as u16, &unhex(&data)?)
            .map(|()| Value::Null),
        Request::EepromWrite {
            position,
            word_address,
            data,
        } => channel
            .eeprom_write(position, word_address, &unhex(&data)?)
            .map(|()| Value::Null),
        Request::ReadMailboxSmConfig {
            position,
            timeout_us,
        } => {
            let deadline = Instant::now() + Duration::from_micros(timeout_us.max(0) as u64);
            channel
                .read_mailbox_sm_config(position, deadline)
                .map(|data| json!(hex(&data)))
        }
        Request::SdoRead {
            position,
            index,
            subindex,
            size,
        } => coe_request(channel, sessions, position, |coe, bus| {
            coe.sdo_read(bus, index, subindex, size)
                .map(|data| json!(hex(&data)))
        }),
        Request::SdoWrite {
            position,
            index,
            subindex,
            data,
        } => {
            let data = unhex(&data)?;
            coe_request(channel, sessions, position, |coe, bus| {
                coe.sdo_write(bus, index, subindex, &data)
                    .map(|()| Value::Null)
            })
        }
        Request::ObjectDictionary { position } => {
            coe_request(channel, sessions, position, |coe, bus| {
                coe.read_object_dictionary(bus)
                    .map(|entries| json!(entries))
            })
        }
        _ => unreachable!(),
    }
}

fn serve(mut input: impl Read, mut output: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    let mut channel = None;
    let mut sessions = CoeSessions::new();
    let mut header = [0; 4];
    while input.read(&mut header[..1])? != 0 {
        input.read_exact(&mut header[1..])?;
        let size = u32::from_le_bytes(header) as usize;
        if size > MAX_FRAME_BYTES {
            return Err(format!("frame too large: {size} > {MAX_FRAME_BYTES}").into());
        }
        let mut payload = vec![0; size];
        input.read_exact(&mut payload)?;
        let request: Value = serde_json::from_slice(&payload)?;
        let id = request["id"].clone();
        let result = serde_json::from_value(request)
            .map_err(|error| TransportError::failed(error.to_string()))
            .and_then(|request| dispatch(request, &mut channel, &mut sessions));
        let response = match result {
            Ok(result) => json!({"id": id, "ok": true, "result": result}),
            Err(error) => json!({"id": id, "ok": false, "error": error}),
        };
        let payload = serde_json::to_vec(&response)?;
        if payload.len() > MAX_FRAME_BYTES {
            return Err(format!("frame too large: {} > {MAX_FRAME_BYTES}", payload.len()).into());
        }
        output.write_all(&(payload.len() as u32).to_le_bytes())?;
        output.write_all(&payload)?;
        output.flush()?;
    }
    Ok(())
}

fn main() -> std::process::ExitCode {
    if let Err(error) = serve(io::stdin().lock(), io::stdout().lock()) {
        eprintln!("{error}");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

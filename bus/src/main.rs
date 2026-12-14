use benchcat_bus::frame::Reply;
use benchcat_bus::npcap;
use benchcat_bus::transport::{Transport, TransportError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fmt::Write as _;
use std::io::{self, Read, Write};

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

fn dispatch(request: Request, channel: &mut Option<Transport>) -> Result<Value, TransportError> {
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
            *channel = Some(Transport::open(&adapter)?);
            return Ok(Value::Null);
        }
        Request::Close {} => {
            *channel = None;
            return Ok(Value::Null);
        }
        request => request,
    };
    let channel = channel
        .as_mut()
        .ok_or_else(|| TransportError::failed("被动发现通道不可用，请重新连接网卡"))?;
    match request {
        Request::Brd { ado, length } => channel.brd(ado as u16, length).map(read_result),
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
        _ => unreachable!(),
    }
}

fn serve(mut input: impl Read, mut output: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    let mut channel = None;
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
            .and_then(|request| dispatch(request, &mut channel));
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

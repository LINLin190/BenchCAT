use benchcat_bus::coe::{Coe, CoeError};
use benchcat_bus::frame::Reply;
use benchcat_bus::mailbox::{BusError, MailboxConfig, MailboxError};
use benchcat_bus::npcap;
use benchcat_bus::runtime::{BusClient, CycleEvent, CycleStats};
use benchcat_bus::transport::{StationBus, Transport, TransportError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fmt::Write as _;
use std::io::{self, Read, Write};
use std::sync::{mpsc, Condvar, Mutex};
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
    CycleStart { period_ms: f64 },
    CycleStop {},
    InvalidateTopology {},
    BuildTopology { fingerprints: Vec<Vec<(u16, String)>> },
    CheckWriteTopology { position: Option<i64> },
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
    StationRead {
        position: i64,
        ado: i64,
        length: usize,
        timeout_us: Option<i64>,
    },
    StationReadMany {
        position: i64,
        requests: Vec<(i64, i64)>,
        timeout_us: i64,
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
    write: bool,
    run: impl FnOnce(&mut Coe, &mut StationBus<'_, BusClient>) -> Result<Value, CoeError>,
) -> Result<Value, TransportError> {
    if !(1..=i64::from(u16::MAX)).contains(&position) {
        return Err(TransportError::failed("从站位置无效"));
    }
    let mut bus = channel.mailbox_bus(position, write)?;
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
    let (_, coe) = sessions.get_mut(&position).unwrap();
    let result = run(coe, &mut bus);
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
    bus: &BusClient,
    channel: &mut Option<Transport>,
    sessions: &mut CoeSessions,
    arrival: Instant,
    epoch: u64,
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
            bus.open(adapter)?;
            *channel = Some(Transport::new(bus.clone()));
            return Ok(Value::Null);
        }
        Request::Close {} => {
            *channel = None;
            sessions.clear();
            bus.close()?;
            return Ok(Value::Null);
        }
        Request::CycleStart { period_ms } => {
            if ![4.0, 10.0, 20.0, 50.0].contains(&period_ms) {
                return Err(TransportError::failed("Unsupported cycle period"));
            }
            bus.cycle_start(Duration::from_secs_f64(period_ms / 1000.0), epoch)?;
            return Ok(Value::Null);
        }
        request => request,
    };
    let channel = channel
        .as_mut()
        .ok_or_else(|| TransportError::failed("被动发现通道不可用，请重新连接网卡"))?;
    let deadline = match &request {
        Request::ReadMailboxSmConfig { timeout_us, .. } => {
            Some(arrival + Duration::from_micros((*timeout_us).max(0) as u64))
        }
        _ => None,
    };
    channel.begin_request(arrival, deadline);
    match request {
        Request::InvalidateTopology {} => {
            channel.invalidate_topology();
            sessions.clear();
            Ok(Value::Null)
        }
        Request::BuildTopology { fingerprints } => {
            let fingerprints = fingerprints.into_iter().map(|station| {
                station.into_iter().map(|(ado, data)| Ok((ado, unhex(&data)?))).collect()
            }).collect::<Result<_, TransportError>>()?;
            channel.build_topology(fingerprints).map(|()| Value::Null)
        }
        Request::CheckWriteTopology { position } =>
            channel.check_write_topology(position).map(|()| Value::Null),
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
        Request::StationRead { position, ado, length, timeout_us } => channel
            .station_read(position, ado as u16, length, timeout_us)
            .map(read_result),
        Request::StationReadMany { position, requests, timeout_us } => channel
            .station_read_many(position, &requests, timeout_us)
            .map(|replies| Value::Array(replies.into_iter().map(read_result).collect())),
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
        } => {
            if cmd != 0x02 {
                return Err(TransportError::failed("Expected a positional register write"));
            }
            let position = i64::from(1u16.wrapping_sub(adp as u16));
            channel.station_write_raw(position, ado as u16, &unhex(&data)?, timeout_us)
                .map(|wkc| json!(wkc))
        }
        Request::Apwr {
            position,
            ado,
            data,
            timeout_us,
        } => channel
            .station_write(position, ado as u16, &unhex(&data)?, timeout_us)
            .map(|()| Value::Null),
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
        Request::ReadMailboxSmConfig { position, .. } => channel
            .read_mailbox_sm_config(position, deadline.unwrap())
            .map(|data| json!(hex(&data))),
        Request::SdoRead {
            position,
            index,
            subindex,
            size,
        } => coe_request(channel, sessions, position, false, |coe, bus| {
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
            coe_request(channel, sessions, position, true, |coe, bus| {
                coe.sdo_write(bus, index, subindex, &data)
                    .map(|()| Value::Null)
            })
        }
        Request::ObjectDictionary { position } => {
            coe_request(channel, sessions, position, false, |coe, bus| {
                coe.read_object_dictionary(bus)
                    .map(|entries| json!(entries))
            })
        }
        _ => unreachable!(),
    }
}

struct Job {
    id: Value,
    request: Request,
    arrival: Instant,
    epoch: u64,
}

#[derive(Default)]
struct Messages {
    ordered: VecDeque<OrderedMessage>,
    latest_cycle: Option<CycleStats>,
    closed: bool,
}

enum OrderedMessage {
    Response(Value),
    Fault(&'static str),
}

#[derive(Default)]
struct Outbox {
    messages: Mutex<Messages>,
    ready: Condvar,
}

impl Outbox {
    fn response(&self, id: Value, result: Result<Value, TransportError>) {
        let message = match result {
            Ok(result) => json!({"id": id, "ok": true, "result": result}),
            Err(error) => json!({"id": id, "ok": false, "error": error}),
        };
        self.messages.lock().unwrap().ordered.push_back(OrderedMessage::Response(message));
        self.ready.notify_one();
    }

    fn event(&self, event: CycleEvent) {
        let mut messages = self.messages.lock().unwrap();
        match event {
            CycleEvent::Snapshot(stats) => messages.latest_cycle = Some(stats),
            CycleEvent::Fault(reason) => {
                messages.latest_cycle = None;
                messages.ordered.push_back(OrderedMessage::Fault(reason));
            }
            CycleEvent::Clear => messages.latest_cycle = None,
        }
        self.ready.notify_one();
    }

    fn close(&self) {
        self.messages.lock().unwrap().closed = true;
        self.ready.notify_one();
    }

    fn write(&self, mut output: impl Write) -> io::Result<()> {
        loop {
            let mut messages = self.messages.lock().unwrap();
            while messages.ordered.is_empty() && messages.latest_cycle.is_none() && !messages.closed {
                messages = self.ready.wait(messages).unwrap();
            }
            let ordered = messages.ordered.pop_front();
            let latest = if ordered.is_none() { messages.latest_cycle.take() } else { None };
            drop(messages);
            let message = match (ordered, latest) {
                (Some(OrderedMessage::Response(message)), _) => message,
                (Some(OrderedMessage::Fault(reason)), _) => json!({
                    "event": "cycle_fault", "data": {"reason": reason, "positions": []}
                }),
                (_, Some(stats)) => json!({"event": "process_data", "data": stats}),
                _ => return Ok(()),
            };
            let mut payload = serde_json::to_vec(&message)?;
            if payload.len() > MAX_FRAME_BYTES {
                let error = TransportError::failed(format!("frame too large: {} > {MAX_FRAME_BYTES}", payload.len()));
                payload = serde_json::to_vec(&json!({"id": message["id"], "ok": false, "error": error}))?;
            }
            output.write_all(&(payload.len() as u32).to_le_bytes())?;
            output.write_all(&payload)?;
            output.flush()?;
        }
    }
}

fn read_requests(
    mut input: impl Read,
    jobs: &mpsc::Sender<Job>,
    stop_cycle: impl Fn(u64) -> Result<(), TransportError>,
    outbox: &Outbox,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut epoch = 0;
    let mut header = [0; 4];
    while input.read(&mut header[..1])? != 0 {
        input.read_exact(&mut header[1..])?;
        let size = u32::from_le_bytes(header) as usize;
        if size > MAX_FRAME_BYTES {
            return Err(format!("frame too large: {size} > {MAX_FRAME_BYTES}").into());
        }
        let mut payload = vec![0; size];
        input.read_exact(&mut payload)?;
        let arrival = Instant::now();
        let request: Value = serde_json::from_slice(&payload)?;
        let id = request["id"].clone();
        match serde_json::from_value(request) {
            Ok(Request::CycleStop {}) => {
                epoch += 1;
                outbox.response(id, stop_cycle(epoch).map(|()| Value::Null));
            }
            Ok(request) => jobs.send(Job { id, request, arrival, epoch })?,
            Err(error) => outbox.response(id, Err(TransportError::failed(error.to_string()))),
        }
    }
    Ok(())
}

fn serve(input: impl Read, output: impl Write + Send) -> Result<(), Box<dyn std::error::Error>> {
    let outbox = std::sync::Arc::new(Outbox::default());
    let events = outbox.clone();
    let (bus, bus_thread) = BusClient::start(move |event| events.event(event))?;
    std::thread::scope(|scope| {
        let (jobs, incoming) = mpsc::channel::<Job>();
        let writer = scope.spawn(|| outbox.write(output));
        let op_bus = &bus;
        let op_outbox = &outbox;
        let operations = scope.spawn(move || {
            let mut channel = None;
            let mut sessions = CoeSessions::new();
            while let Ok(Job { id, request, arrival, epoch }) = incoming.recv() {
                let result = if op_bus.is_closing() {
                    Err(TransportError::not_sent())
                } else {
                    dispatch(request, op_bus, &mut channel, &mut sessions, arrival, epoch)
                };
                op_outbox.response(id, result);
            }
        });
        let read_result = read_requests(input, &jobs, |epoch| bus.cycle_stop(epoch), &outbox);
        bus.cancel_operations();
        let _ = bus.cycle_stop(u64::MAX);
        drop(jobs);
        operations.join().unwrap();
        bus.shutdown();
        bus_thread.join().unwrap();
        outbox.close();
        let write_result = writer.join().unwrap();
        read_result?;
        write_result?;
        Ok(())
    })
}

fn main() -> std::process::ExitCode {
    if let Err(error) = serve(io::stdin().lock(), io::stdout()) {
        eprintln!("{error}");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fault_discards_snapshot_waiting_to_be_written() {
        let outbox = Outbox::default();
        outbox.event(CycleEvent::Snapshot(CycleStats::default()));
        outbox.event(CycleEvent::Fault("timeout"));
        outbox.close();
        let mut output = Vec::new();
        outbox.write(&mut output).unwrap();
        let size = u32::from_le_bytes(output[..4].try_into().unwrap()) as usize;
        assert_eq!(output.len(), 4 + size);
        let message: Value = serde_json::from_slice(&output[4..]).unwrap();
        assert_eq!(message, json!({"event": "cycle_fault", "data": {"reason": "timeout", "positions": []}}));
    }

    #[test]
    fn reader_handles_stop_while_ordinary_work_is_running_and_queued() {
        let mut input = Vec::new();
        for (id, method) in [(1, "list_adapters"), (2, "list_adapters"), (3, "cycle_stop")] {
            let request = serde_json::to_vec(&json!({"id": id, "method": method, "params": {}})).unwrap();
            input.extend_from_slice(&(request.len() as u32).to_le_bytes());
            input.extend(request);
        }
        let (jobs, receiver) = mpsc::channel();
        let (running, started) = mpsc::channel();
        let (release, blocked) = mpsc::channel();
        let outbox = Outbox::default();
        let op_outbox = &outbox;
        std::thread::scope(|scope| {
            let operation = scope.spawn(move || {
                let first: Job = receiver.recv().unwrap();
                running.send(first.id.clone()).unwrap();
                blocked.recv().unwrap();
                op_outbox.response(first.id, Ok(Value::Null));
                assert_eq!(receiver.try_recv().unwrap().id, 2);
            });
            read_requests(input.as_slice(), &jobs, |epoch| {
                assert_eq!(epoch, 1);
                assert_eq!(started.recv().unwrap(), 1);
                Ok(())
            }, &outbox).unwrap();
            let messages = outbox.messages.lock().unwrap();
            let Some(OrderedMessage::Response(stop)) = messages.ordered.front() else {
                panic!("missing stop response");
            };
            assert_eq!(stop["id"], 3);
            assert_eq!(messages.ordered.len(), 1);
            drop(messages);
            release.send(()).unwrap();
            operation.join().unwrap();
        });
    }
}

use benchcat_bus::coe::{coe_session, Coe, CoeError, CoeSessions, Emergency};
use benchcat_bus::dc::SyncConfig;
use benchcat_bus::frame::Reply;
use benchcat_bus::mailbox::{BusError, MailboxError};
use benchcat_bus::npcap;
use benchcat_bus::process::{ProcessDataSession, StateRequest};
use benchcat_bus::runtime::{BusClient, CurveVariable, CycleEvent, ProcessData};
use benchcat_bus::transport::{StationBus, Transport, TransportError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fmt::Write as _;
use std::io::{self, Read, Write};
use std::sync::{mpsc, Condvar, Mutex};
use std::time::{Duration, Instant};

const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "method", content = "params", rename_all = "snake_case")]
enum Request {
    ListAdapters {},
    LinkUp { adapter: String },
    IsolationStatus { adapter: String },
    Open {
        adapter: String,
        #[serde(default)]
        allow_isolation: bool,
    },
    Close {},
    FrameStats {},
    ClearFrameStats {},
    RequestState {
        position: i64,
        state: u16,
        period_ms: u64,
        timeout_us: u64,
        sync: Option<SyncConfig>,
    },
    SetOutput { position: i64, data: String },
    SetCurve { revision: u64, variables: Vec<CurveVariable> },
    SetOutputEntry { position: i64, bit_offset: i64, bit_length: i64, value: String },
    ProcessLayout { position: i64 },
    SmExpectations { position: i64, mailbox_ready: bool },
    EscReset { position: i64 },
    CycleStop {},
    StopStation { position: i64, timeout_us: u64 },
    InvalidateTopology {},
    BuildTopology { fingerprints: Vec<Vec<(u16, String)>> },
    CheckWriteTopology { position: Option<i64> },
    BusTopology {},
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
    CoeDictionary {
        position: i64,
    },
    CoeEntryDescriptions {
        position: i64,
        entries: Vec<SdoAddress>,
        #[serde(default)]
        objects: Vec<u16>,
    },
    SdoReadBatch {
        position: i64,
        items: Vec<SdoAddress>,
    },
}

#[derive(Deserialize)]
struct SdoAddress {
    index: u16,
    subindex: u8,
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
    let coe = coe_session(sessions, position, &mut bus)?;
    Ok(match run(coe, &mut bus) {
        Ok(data) => json!({"data": data}),
        Err(error) => {
            let kind = match &error {
                CoeError::Abort(_) => "sdo_abort",
                CoeError::InfoUnavailable => "coe_info_unavailable",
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
            json!({"error": {"kind": kind, "message": message, "abort_code": abort_code}})
        }
    })
}

fn dispatch(
    request: Request,
    bus: &BusClient,
    channel: &mut Option<Transport>,
    sessions: &mut CoeSessions,
    process: &mut ProcessDataSession,
    lease: &mut Option<benchcat_nethelper::Lease>,
    arrival: Instant,
    epoch: u64,
) -> Result<Value, TransportError> {
    let request = match request {
        Request::ListAdapters {} => {
            let devices = npcap::list_adapters().map_err(|_| {
                TransportError::failed(
                    "无法获取网卡列表，请确认已安装 Npcap 并启用 WinPcap API-compatible Mode",
                )
            })?;
            return Ok(Value::Array(
                devices
                    .into_iter()
                    .map(|device| json!({
                        "name": device.name,
                        "description": device.description,
                        "physical_ethernet": device.physical_ethernet,
                    }))
                    .collect(),
            ));
        }
        Request::LinkUp { adapter } => return Ok(json!(npcap::link_up(&adapter))),
        Request::IsolationStatus { adapter } => {
            return benchcat_nethelper::authorized(&adapter).map(Value::Bool)
                .map_err(TransportError::isolation_failed);
        }
        Request::Open { adapter, allow_isolation } => {
            if channel.is_some() {
                return Err(TransportError::failed("网卡已连接，请先断开"));
            }
            sessions.clear();
            process.invalidate();
            *lease = benchcat_nethelper::acquire(&adapter, allow_isolation)
                .map_err(TransportError::isolation_failed)?;
            if let Err(error) = bus.open(adapter) {
                drop(lease.take());
                return Err(error);
            }
            *channel = Some(Transport::new(bus.clone()));
            return Ok(json!({"isolated": lease.is_some()}));
        }
        Request::Close {} => {
            if let Some(channel) = channel.as_mut() {
                channel.begin_request(arrival, None);
                process.clear_disconnected_dc(channel, bus);
            }
            *channel = None;
            sessions.clear();
            process.invalidate();
            bus.close()?;
            let result = match lease.take() {
                Some(active) => match active.release() {
                    Ok(()) => json!({"restored": true}),
                    Err(reason) => json!({"restored": false, "restore_error": reason}),
                },
                None => Value::Null,
            };
            return Ok(result);
        }
        request => request,
    };
    let channel = channel
        .as_mut()
        .ok_or_else(|| TransportError::failed("网卡未打开，请重新连接网卡"))?;
    let deadline = match &request {
        Request::ReadMailboxSmConfig { timeout_us, .. } => {
            Some(arrival + Duration::from_micros((*timeout_us).max(0) as u64))
        }
        Request::StopStation { timeout_us, .. } => Some(arrival + Duration::from_micros(*timeout_us)),
        _ => None,
    };
    channel.begin_request(arrival, deadline);
    match request {
        Request::FrameStats {} => bus.frame_stats().map(|stats| json!(stats)),
        Request::ClearFrameStats {} => bus.clear_frame_stats().map(|stats| json!(stats)),
        Request::InvalidateTopology {} => {
            bus.set_curve(0, Vec::new())?;
            if let Err(error) = process.clear_dc(channel, bus) {
                eprintln!("DC cleanup before scan: {}", error.message);
            }
            bus.dc_reset()?;
            bus.cycle_stop(epoch)?;
            channel.invalidate_topology();
            sessions.clear();
            process.invalidate();
            Ok(Value::Null)
        }
        Request::BuildTopology { fingerprints } => {
            if let Err(error) = process.clear_dc(channel, bus) {
                eprintln!("DC cleanup before topology update: {}", error.message);
            }
            bus.dc_reset()?;
            let fingerprints = fingerprints.into_iter().map(|station| {
                station.into_iter().map(|(ado, data)| Ok((ado, unhex(&data)?))).collect()
            }).collect::<Result<_, TransportError>>()?;
            process.invalidate();
            channel.build_topology(fingerprints).map(|addresses| json!(addresses))
        }
        Request::RequestState { position, state, period_ms, timeout_us, sync } => process.request_state(
            channel, sessions, bus, StateRequest { position, state, period_ms, timeout_us, sync }, arrival, epoch,
        ).map(|status| json!(status)),
        Request::StopStation { position, .. } =>
            process.stop_station(channel, position, deadline.unwrap()).map(|status| json!(status)),
        Request::SetCurve { revision, variables } => bus.set_curve(revision, variables).map(|()| Value::Null),
        Request::SetOutput { position, data } => bus.set_output(position, unhex(&data)?, epoch)
            .map(|cycle_count| json!({"cycle_count": cycle_count})),
        Request::SetOutputEntry { position, bit_offset, bit_length, value } => bus
            .set_output_entry(position, bit_offset, bit_length, &value, epoch)
            .map(|(cycle_count, data)| json!({"cycle_count": cycle_count, "data": hex(&data)})),
        Request::ProcessLayout { position } => process.layout(position).map(|layout| json!(layout)),
        Request::SmExpectations { position, mailbox_ready } => process
            .sm_expectations(channel, sessions, position, mailbox_ready).map(|items| json!(items)),
        Request::CheckWriteTopology { position } =>
            channel.check_write_topology(position).map(|()| Value::Null),
        Request::BusTopology {} => channel.bus_topology().map(|topology| json!(topology)),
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
        Request::EscReset { position } => {
            // SAFEOP may still be sending DC frames. Reset will invalidate the clock group.
            process.clear_dc(channel, bus)?;
            process.invalidate_sii(position);
            channel.esc_reset(position).map(|()| Value::Null)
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
        } => {
            process.invalidate_sii(position);
            channel.eeprom_write(position, word_address, &unhex(&data)?)
                .map(|()| Value::Null)
        }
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
        Request::CoeDictionary { position } => {
            channel.require_coe_info(position)?;
            coe_request(channel, sessions, position, false, |coe, bus| {
                coe.read_object_dictionary(bus)
                    .map(|objects| json!(objects))
            })
        }
        Request::CoeEntryDescriptions {
            position,
            entries,
            objects,
        } => {
            channel.require_coe_info(position)?;
            let pairs: Vec<(u16, u8)> = entries
                .into_iter()
                .map(|item| (item.index, item.subindex))
                .collect();
            coe_request(channel, sessions, position, false, |coe, bus| {
                coe.read_entry_descriptions(bus, &pairs, &objects)
                    .map(|descriptions| json!(descriptions))
            })
        }
        Request::SdoReadBatch { position, items } => {
            coe_request(channel, sessions, position, false, |coe, bus| {
                let mut values = Vec::with_capacity(items.len());
                for item in items {
                    match coe.sdo_read(bus, item.index, item.subindex, 0) {
                        Ok(data) => values.push(json!({"data": hex(&data)})),
                        Err(error @ CoeError::Abort(code)) => values.push(json!({
                            "error": error.to_string(),
                            "reason": benchcat_bus::coe::abort_description(code),
                        })),
                        Err(error) => return Err(error),
                    }
                }
                Ok(json!(values))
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

enum Ordered {
    Json(Value),
    Event(CycleEvent),
}

#[derive(Default)]
struct Messages {
    ordered: VecDeque<Ordered>,
    latest_cycle: Option<ProcessData>,
    closed: bool,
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
        self.messages.lock().unwrap().ordered.push_back(Ordered::Json(message));
        self.ready.notify_one();
    }

    fn event(&self, event: CycleEvent) {
        let mut messages = self.messages.lock().unwrap();
        match event {
            CycleEvent::Snapshot(stats) => messages.latest_cycle = Some(stats),
            event => {
                if matches!(event, CycleEvent::Fault { .. } | CycleEvent::Members { .. }) {
                    messages.latest_cycle = None;
                }
                messages.ordered.push_back(Ordered::Event(event));
            }
        }
        self.ready.notify_one();
    }

    fn emergency(&self, position: i64, emergency: &Emergency) {
        self.messages.lock().unwrap().ordered.push_back(Ordered::Json(json!({
            "event": "coe_emergency", "data": {
                "position": position, "code": emergency.code, "register": emergency.register, "data": emergency.data,
            }
        })));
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
            let next = messages.ordered.pop_front().or_else(|| messages.latest_cycle.take()
                .map(|stats| Ordered::Event(CycleEvent::Snapshot(stats))));
            drop(messages);
            let message = match next {
                Some(Ordered::Json(message)) => message,
                Some(Ordered::Event(CycleEvent::Curve(mut batch))) => {
                    batch.data.rotate_left(batch.head);
                    json!({"event": "curve_batch", "data": {
                        "revision": batch.revision, "anchor_us": batch.anchor_us, "period_us": batch.period_us,
                        "widths": batch.widths, "fault": batch.fault, "fault_us": batch.fault_us, "rows": hex(&batch.data),
                    }})
                }
                Some(Ordered::Event(CycleEvent::Fault { reason, positions })) => json!({
                    "event": "cycle_fault", "data": {"reason": reason, "positions": positions}
                }),
                Some(Ordered::Event(CycleEvent::Members { period_ms, positions })) => json!({
                    "event": "cycle_members", "data": {"period_ms": period_ms, "positions": positions}
                }),
                Some(Ordered::Event(CycleEvent::SlavesChanged(slaves))) => json!({
                    "event": "slaves_changed", "data": {"slaves": slaves}
                }),
                Some(Ordered::Event(CycleEvent::Snapshot(stats))) => json!({"event": "process_data", "data": stats}),
                None => return Ok(()),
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
            let mut process = ProcessDataSession::default();
            let mut lease = None;
            while let Ok(Job { id, request, arrival, epoch }) = incoming.recv() {
                let generation = channel.as_ref().map(Transport::topology_generation);
                let result = if op_bus.is_closing() {
                    Err(TransportError::not_sent())
                } else {
                    dispatch(request, op_bus, &mut channel, &mut sessions, &mut process, &mut lease, arrival, epoch)
                };
                if generation.zip(channel.as_ref().map(Transport::topology_generation))
                    .is_some_and(|(previous, current)| previous != current) {
                    let _ = op_bus.dc_invalidate();
                }
                // Process data setup also uses the mailbox, so collect after every request.
                for (position, (_, coe)) in &mut sessions {
                    for emergency in coe.take_emergencies() {
                        op_outbox.emergency(*position, &emergency);
                    }
                }
                op_outbox.response(id, result);
            }
            if let Some(channel) = &mut channel {
                process.clear_disconnected_dc(channel, op_bus);
            }
            lease
        });
        let read_result = read_requests(input, &jobs, |epoch| bus.cycle_stop(epoch), &outbox);
        bus.cancel_operations();
        let _ = bus.cycle_stop(u64::MAX);
        drop(jobs);
        let lease = operations.join().unwrap();
        bus.shutdown();
        bus_thread.join().unwrap();
        drop(lease);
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
    fn open_request_defaults_isolation_to_off() {
        let request: Request = serde_json::from_value(json!({
            "method": "open",
            "params": {"adapter": "adapter"}
        })).unwrap();
        assert!(matches!(request, Request::Open { adapter, allow_isolation: false } if adapter == "adapter"));
    }

    #[test]
    fn fault_discards_snapshot_waiting_to_be_written() {
        let outbox = Outbox::default();
        outbox.event(CycleEvent::Snapshot(ProcessData::default()));
        outbox.event(CycleEvent::Fault { reason: "timeout", positions: Vec::new() });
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
            let Ordered::Json(stop) = messages.ordered.front().unwrap() else { panic!() };
            assert_eq!(stop["id"], 3);
            assert_eq!(messages.ordered.len(), 1);
            drop(messages);
            release.send(()).unwrap();
            operation.join().unwrap();
        });
    }
}

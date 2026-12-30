use super::{AppliedOutput, ResultSender, TransportError};
use crate::dc::{Sample, SyncGrid, Timebase};
use crate::frame::{self, Datagram, Reply};
use crate::pdo::LogicalSegment;
use serde::Serialize;
use std::collections::{BTreeMap, VecDeque};
use std::fmt::Write;
use std::time::{Duration, Instant};

pub(crate) const AL_STATUS: u16 = 0x0130;
pub(crate) const AL_CODE: u16 = 0x0134;
pub(crate) const FPRD: u8 = 0x04;
const LRW: u8 = 0x0C;
const STATION_OVERHEAD: usize = 12 + 12 + 2;
pub(crate) const MAX_STATION_DATA: usize = frame::MAX_PAYLOAD - STATION_OVERHEAD;
pub(super) const REPORT_INTERVAL: Duration = Duration::from_millis(100);
const JITTER_WINDOW: Duration = Duration::from_secs(5);
const FAULT_ROUNDS: u64 = 5;

#[derive(Clone, Copy)]
pub(crate) struct Station {
    pub position: i64,
    pub address: u16,
}

pub(crate) struct CycleStation {
    pub layout: std::sync::Arc<crate::pdo::SlaveLayout>,
    pub station: Station,
    pub segment: LogicalSegment,
    pub expected_wkc: u16,
    pub revision: u64,
}

#[derive(Clone, Copy, Default, Serialize)]
pub struct CycleStats {
    cycle_count: u64,
    timeout_count: u64,
    lost_frames: u64,
    late_count: u64,
    wkc_error_count: u64,
    consecutive_errors: u64,
    last_interval_us: u64,
    max_interval_us: u64,
    max_jitter_us: Option<u64>,
    period_us: u64,
    missed_ticks: u64,
}

#[derive(Default, Serialize)]
pub struct ProcessData {
    #[serde(flatten)]
    stats: CycleStats,
    slaves: Vec<SlaveSnapshot>,
    dc_reference: Option<i64>,
}

#[derive(Serialize)]
struct SlaveSnapshot {
    position: i64,
    inputs: String,
    outputs: String,
    actual_wkc: u16,
    expected_wkc: u16,
    wkc_errors: Option<u64>,
    input_valid: bool,
    layout_revision: u64,
    dc_state: &'static str,
    dc_diff_ns: Option<u32>,
}

#[derive(Serialize)]
pub struct SlaveStatus {
    pub position: i64,
    pub al_status: u16,
    pub al_code: u16,
}

pub enum CycleEvent {
    Curve(super::CurveBatch),
    Snapshot(ProcessData),
    Members {
        period_ms: Option<u64>,
        positions: Vec<i64>,
    },
    Fault {
        reason: &'static str,
        positions: Vec<i64>,
    },
    SlavesChanged(Vec<SlaveStatus>),
}

pub(super) enum Boundary {
    Join(CycleStation, Instant, ResultSender<()>),
    Leave(i64, ResultSender<()>),
}

pub(super) enum OutputUpdate {
    Full(Vec<u8>),
    Entry { bit_offset: i64, bit_length: i64, value: u64 },
}

struct QueuedOutput {
    data: Vec<u8>,
    done: ResultSender<AppliedOutput>,
}

struct Member {
    config: CycleStation,
    transitioning: bool,
    first_wkc: Option<(Instant, ResultSender<()>)>,
    queued_outputs: Vec<QueuedOutput>,
    output_wkc: Vec<QueuedOutput>,
    outputs: Vec<u8>,
    inputs: Vec<u8>,
    actual_wkc: u16,
    wkc_errors: u64,
    input_valid: bool,
    bad_rounds: u64,
}

impl Member {
    fn new(config: CycleStation, deadline: Instant, done: ResultSender<()>) -> Self {
        let outputs = vec![0; usize::from(config.segment.output_length)];
        let inputs = vec![0; usize::from(config.segment.input_length)];
        Self {
            config,
            transitioning: true,
            first_wkc: Some((deadline, done)),
            queued_outputs: Vec::new(),
            output_wkc: Vec::new(),
            outputs,
            inputs,
            actual_wkc: 0,
            wkc_errors: 0,
            input_valid: false,
            bad_rounds: 0,
        }
    }

    fn datagrams(&self) -> [Datagram; 2] {
        let mut data = self.outputs.clone();
        data.resize(self.config.segment.length() as usize, 0);
        let logical = self.config.segment.start;
        [
            Datagram {
                cmd: LRW,
                adp: logical as u16,
                ado: (logical >> 16) as u16,
                data,
            },
            status_datagram(self.config.station.address, AL_STATUS),
        ]
    }

    fn stopped(self) {
        let position = self.config.station.position;
        if let Some((_, done)) = self.first_wkc {
            let _ = done.send(Err(not_in_cycle(position)));
        }
        for output in self.queued_outputs.into_iter().chain(self.output_wkc) {
            let _ = output.done.send(Err(not_in_cycle(position)));
        }
    }
}

pub(super) fn status_datagram(address: u16, ado: u16) -> Datagram {
    Datagram {
        cmd: FPRD,
        adp: address,
        ado,
        data: vec![0; 2],
    }
}

pub(super) fn not_in_cycle(position: i64) -> TransportError {
    TransportError::new("not_in_cycle", format!("从站 {position} 未加入周期通信"))
        .at_position(position)
}

pub(crate) fn transition_timeout(position: i64) -> TransportError {
    TransportError::new(
        "transition_timeout",
        format!("从站 {position} 状态切换超时"),
    )
}

pub(super) struct CycleFrame {
    pub positions: Vec<i64>,
    pub datagrams: Vec<Datagram>,
    pub dc_only: Vec<Station>,
}

pub(super) struct CycleReply {
    pub datagrams: Vec<Reply>,
    pub late: bool,
}

pub(super) struct RoundResult {
    pub stop: bool,
    pub faults: BTreeMap<&'static str, Vec<i64>>,
}

pub(super) struct Cycle {
    pub period: Duration,
    pub next_tick: Instant,
    pub next_report: Instant,
    stats: CycleStats,
    last_send: Option<Instant>,
    jitter_samples: VecDeque<(Instant, u64)>,
    missed_rounds: u64,
    members: BTreeMap<i64, Member>,
    pub pending: Option<Boundary>,
    pub dc: Option<DcCycle>,
}

pub(super) struct DcMember {
    pub station: Station,
    pub confirmed: bool,
    pub difference: Option<u32>,
}

pub(super) struct DcCycle {
    pub base: Timebase,
    pub phase: u64,
    pub members: BTreeMap<i64, DcMember>,
    pub invalid: u8,
    pub lost: bool,
    pub next_diff: Instant,
}

impl DcCycle {
    pub fn grid(&self) -> SyncGrid { SyncGrid { sample: self.base.sample, phase: self.phase } }

    pub fn record_clock(&mut self, reply: Option<(&Reply, Instant, Instant)>, period: Duration, next_tick: &mut Instant) -> bool {
        let valid = reply.filter(|(reply, _, _)| reply.wkc == self.base.expected_wkc());
        if let Some((reply, sent, received)) = valid {
            let time = self.base.reference_time(&reply.data, sent);
            if time > self.base.sample.time {
                self.invalid = 0;
                if received - sent <= Duration::from_millis(1) {
                    self.base.sample = Sample { time, sent };
                    let period_ns = period.as_nanos() as i64;
                    let at_tick = self.base.sample.time_at(*next_tick);
                    let error = ((at_tick as i64 - self.phase as i64 + period_ns / 2).rem_euclid(period_ns)) - period_ns / 2;
                    let correction = error.clamp(-50_000, 50_000);
                    if correction >= 0 {
                        *next_tick -= Duration::from_nanos(correction as u64);
                    } else {
                        *next_tick += Duration::from_nanos((-correction) as u64);
                    }
                }
                return false;
            }
        }
        self.invalid += 1;
        self.invalid >= FAULT_ROUNDS as u8
    }
}

impl Cycle {
    pub fn new(period: Duration) -> Self {
        let now = Instant::now();
        Self {
            period,
            next_tick: now,
            next_report: now + REPORT_INTERVAL,
            stats: CycleStats {
                period_us: period.as_micros() as u64,
                ..CycleStats::default()
            },
            last_send: None,
            jitter_samples: VecDeque::with_capacity((JITTER_WINDOW.as_nanos() / period.as_nanos()) as usize + 1),
            missed_rounds: 0,
            members: BTreeMap::new(),
            pending: None,
            dc: None,
        }
    }

    pub fn stations(&self) -> impl Iterator<Item = Station> + '_ {
        self.members.values().map(|member| member.config.station)
    }

    pub fn members_event(&self) -> CycleEvent {
        let positions: Vec<_> = self.members.keys().copied().collect();
        CycleEvent::Members {
            period_ms: (!positions.is_empty()).then_some(self.period.as_millis() as u64),
            positions,
        }
    }

    pub fn set_transition(&mut self, position: i64, active: bool) -> bool {
        if let Some(member) = self.members.get_mut(&position) {
            member.transitioning = active;
            member.bad_rounds = 0;
            true
        } else {
            false
        }
    }

    pub fn contains(&self, position: i64) -> bool {
        self.members.contains_key(&position)
    }

    pub fn curve_layout(&self, position: i64) -> Option<&crate::pdo::SlaveLayout> {
        Some(&self.members.get(&position)?.config.layout)
    }

    pub fn curve_image(&self, position: i64, direction: super::curve::Direction) -> Option<&[u8]> {
        let member = self.members.get(&position).filter(|m| m.input_valid)?;
        Some(match direction {
            super::curve::Direction::Rx => &member.outputs,
            super::curve::Direction::Tx => &member.inputs,
        })
    }

    pub fn has_traffic(&self) -> bool {
        !self.members.is_empty() || self.dc.as_ref().is_some_and(|dc| !dc.lost && !dc.members.is_empty())
    }

    pub fn queue_output(&mut self, position: i64, update: OutputUpdate, done: ResultSender<AppliedOutput>) {
        let Some(member) = self.members.get_mut(&position) else {
            let _ = done.send(Err(not_in_cycle(position)));
            return;
        };
        let current = member.queued_outputs.last().map_or(&member.outputs, |output| &output.data);
        match merge_output(current, update) {
            Ok(data) => member.queued_outputs.push(QueuedOutput { data, done }),
            Err(error) => {
                let _ = done.send(Err(error.at_position(position)));
            }
        }
    }

    pub fn boundary(&mut self) -> (bool, Option<ResultSender<()>>) {
        let membership = match self.pending.take() {
            Some(Boundary::Join(config, deadline, done)) if Instant::now() >= deadline => {
                let _ = done.send(Err(transition_timeout(config.station.position)));
                (false, None)
            }
            Some(Boundary::Join(config, deadline, done)) => {
                let position = config.station.position;
                let mut member = Member::new(config, deadline, done);
                // A state change re-joins the slave; keep its WKC error total in step with the cycle total.
                let previous = self.members.get(&position).map(|old| old.wkc_errors);
                member.wkc_errors = previous.unwrap_or(0);
                (self.members.insert(position, member).is_none(), None)
            }
            Some(Boundary::Leave(position, done)) => (self.remove(position), Some(done)),
            None => (false, None),
        };
        for member in self.members.values_mut() {
            if let Some(output) = member.queued_outputs.last() {
                member.outputs.copy_from_slice(&output.data);
                member.output_wkc.append(&mut member.queued_outputs);
            }
        }
        membership
    }

    pub fn remove(&mut self, position: i64) -> bool {
        if let Some(member) = self.members.remove(&position) {
            member.stopped();
            true
        } else {
            false
        }
    }

    pub fn clear_pdo(&mut self) {
        if let Some(pending) = self.pending.take() {
            match pending {
                Boundary::Join(_, _, done) => {
                    let _ = done.send(Err(TransportError::not_sent()));
                }
                Boundary::Leave(_, done) => {
                    let _ = done.send(Ok(()));
                }
            }
        }
        for member in std::mem::take(&mut self.members).into_values() {
            member.stopped();
        }
    }

    pub fn frames(&self) -> Vec<CycleFrame> {
        let mut frames = Vec::new();
        let mut frame = CycleFrame {
            positions: Vec::new(),
            datagrams: Vec::new(),
            dc_only: Vec::new(),
        };
        let mut payload = 0;
        let dc = self.dc.as_ref().filter(|dc| !dc.lost);
        if let Some(dc) = dc {
            frame.datagrams.push(dc.base.datagram());
            payload = 20;
        }
        for (&position, member) in &self.members {
            let size = member.config.segment.length() as usize + STATION_OVERHEAD;
            if frame.datagrams.len() + 2 > frame::MAX_DATAGRAMS
                || payload + size > frame::MAX_PAYLOAD
            {
                frames.push(frame);
                frame = CycleFrame {
                    positions: Vec::new(),
                    datagrams: Vec::new(),
                    dc_only: Vec::new(),
                };
                payload = 0;
            }
            frame.positions.push(position);
            frame.datagrams.extend(member.datagrams());
            payload += size;
        }
        if let Some(dc) = dc {
            for member in dc.members.values().filter(|member| !self.contains(member.station.position)) {
                if frame.datagrams.len() == frame::MAX_DATAGRAMS || payload + 14 > frame::MAX_PAYLOAD {
                    frames.push(frame);
                    frame = CycleFrame { positions: Vec::new(), datagrams: Vec::new(), dc_only: Vec::new() };
                    payload = 0;
                }
                frame.dc_only.push(member.station);
                frame.datagrams.push(status_datagram(member.station.address, AL_STATUS));
                payload += 14;
            }
        }
        frames.push(frame);
        frames
    }

    pub fn sent(&mut self, now: Instant) -> bool {
        let candidate = self.next_tick + self.period;
        if candidate > now {
            self.next_tick = candidate;
        } else {
            // Count skipped slots instead of catching up a missed tick.
            let skipped = (now - self.next_tick).as_nanos() / self.period.as_nanos();
            self.stats.missed_ticks += skipped as u64;
            if self.dc.as_ref().is_some_and(|dc| !dc.lost) {
                self.next_tick += Duration::from_nanos(((skipped + 1) * self.period.as_nanos()) as u64);
            } else {
                self.next_tick = now + self.period;
            }
        }
        self.stats.cycle_count += 1;
        if let Some(last) = self.last_send.replace(now) {
            self.stats.last_interval_us = (now - last).as_micros() as u64;
            self.stats.max_interval_us =
                self.stats.max_interval_us.max(self.stats.last_interval_us);
            let jitter = self.stats.last_interval_us.abs_diff(self.stats.period_us);
            while self.jitter_samples.front().is_some_and(|(sent, _)| now - *sent >= JITTER_WINDOW) {
                self.jitter_samples.pop_front();
            }
            self.jitter_samples.push_back((now, jitter));
        }
        candidate <= now
    }

    pub fn record(
        &mut self,
        frames: impl IntoIterator<Item = (Vec<i64>, Option<CycleReply>)>,
    ) -> RoundResult {
        let mut faults = BTreeMap::<_, Vec<_>>::new();
        let mut all_missing = true;
        let mut bad_round = false;
        for (positions, reply) in frames {
            if positions.is_empty() { continue }
            // Track each station's LRW; the paired FPRD supplies AL status.
            match &reply {
                None => self.stats.timeout_count += positions.len() as u64,
                Some(reply) if reply.late => self.stats.late_count += positions.len() as u64,
                Some(_) => {}
            }
            let replies = reply.as_ref().map(|reply| reply.datagrams.as_slice());
            all_missing &= replies.is_none();
            for (index, position) in positions.into_iter().enumerate() {
                let member = self.members.get_mut(&position).unwrap();
                let expected = member.config.expected_wkc;
                member.actual_wkc = replies.map_or(0, |r| r[index * 2].wkc);
                let mut reason = None;
                let wkc_ok = replies.is_some() && member.actual_wkc == expected;
                let mut valid = wkc_ok;
                if let Some(replies) = replies {
                    let lrw = &replies[index * 2];
                    let status = &replies[index * 2 + 1];
                    let al = u16::from_le_bytes([status.data[0], status.data[1]]);
                    if !wkc_ok {
                        self.stats.wkc_error_count += 1;
                        member.wkc_errors += 1;
                    }
                    if member.actual_wkc > expected {
                        reason = Some("wkc_mismatch");
                    } else if status.wkc != 1 {
                        reason = Some("station_address");
                    } else if al & 0x1F != 8 && !member.transitioning {
                        reason = Some("al_state");
                    }
                    valid &= reason.is_none();
                    if valid {
                        member
                            .inputs
                            .copy_from_slice(&lrw.data[member.outputs.len()..]);
                    }
                }
                member.input_valid = valid;
                bad_round |= !valid;
                member.bad_rounds = if valid { 0 } else { member.bad_rounds + 1 };
                if member.bad_rounds >= FAULT_ROUNDS && reason.is_none() {
                    reason = Some(if replies.is_none() {
                        "timeout"
                    } else {
                        "wkc_mismatch"
                    });
                }
                if member.first_wkc.as_ref().is_some_and(|(deadline, _)| {
                    valid || Instant::now() >= *deadline || member.actual_wkc > expected
                }) {
                    let (deadline, done) = member.first_wkc.take().unwrap();
                    let result = if valid && Instant::now() < deadline {
                        Ok(())
                    } else {
                        Err(transition_timeout(position))
                    };
                    let _ = done.send(result);
                }
                if valid {
                    for output in member.output_wkc.drain(..) {
                        let _ = output.done.send(Ok((self.stats.cycle_count, output.data)));
                    }
                }
                if let Some(reason) = reason.filter(|_| !member.transitioning) {
                    faults.entry(reason).or_default().push(position);
                }
            }
        }
        self.stats.consecutive_errors = if bad_round {
            self.stats.consecutive_errors + 1
        } else {
            0
        };
        self.missed_rounds = if all_missing && self.dc.as_ref().is_none_or(|dc| dc.lost) {
            self.missed_rounds + 1
        } else {
            0
        };
        RoundResult {
            stop: self.missed_rounds >= FAULT_ROUNDS,
            faults,
        }
    }

    pub fn clear_stats(&mut self) {
        self.stats.wkc_error_count = 0;
        self.stats.missed_ticks = 0;
        self.jitter_samples.clear();
        self.stats.timeout_count = 0;
        self.stats.late_count = 0;
        for member in self.members.values_mut() {
            member.wkc_errors = 0;
        }
    }

    pub fn snapshot(&self, lost_frames: u64) -> ProcessData {
        let now = Instant::now();
        let mut max_jitter_us = None;
        // Samples are timestamped at the end of their send interval and expire even without another send.
        for (_, jitter) in self.jitter_samples.iter().filter(|(sent, _)| now.saturating_duration_since(*sent) < JITTER_WINDOW) {
            max_jitter_us = Some(max_jitter_us.unwrap_or(0u64).max(*jitter));
        }
        let mut slaves: Vec<_> = self.members.values().map(|member| SlaveSnapshot {
            position: member.config.station.position,
            inputs: hex(&member.inputs),
            outputs: hex(&member.outputs),
            actual_wkc: member.actual_wkc,
            expected_wkc: member.config.expected_wkc,
            wkc_errors: Some(member.wkc_errors),
            input_valid: member.input_valid,
            layout_revision: member.config.revision,
            dc_state: "off",
            dc_diff_ns: None,
        }).collect();
        if let Some(dc) = &self.dc {
            for (&position, member) in &dc.members {
                let state = if dc.lost { "lost" } else if member.confirmed { "synced" } else { "syncing" };
                if let Some(slave) = slaves.iter_mut().find(|slave| slave.position == position) {
                    slave.dc_state = state;
                    slave.dc_diff_ns = member.difference;
                } else {
                    slaves.push(SlaveSnapshot {
                        position, inputs: String::new(), outputs: String::new(), actual_wkc: 0,
                        expected_wkc: 0, wkc_errors: None, input_valid: false, layout_revision: 0,
                        dc_state: state, dc_diff_ns: member.difference,
                    });
                }
            }
        }
        ProcessData {
            stats: CycleStats { lost_frames, max_jitter_us, ..self.stats },
            slaves,
            dc_reference: self.dc.as_ref().map(|dc| dc.base.reference.position),
        }
    }
}

fn merge_output(current: &[u8], update: OutputUpdate) -> Result<Vec<u8>, TransportError> {
    let (bit_offset, bit_length, value) = match update {
        OutputUpdate::Full(data) => {
            if current.len() != data.len() {
                return Err(TransportError::new(
                    "output_length",
                    format!("输出数据长度不符：需要 {} B，当前 {} B", current.len(), data.len()),
                ));
            }
            return Ok(data);
        }
        OutputUpdate::Entry { bit_offset, bit_length, value } => (bit_offset, bit_length, value),
    };
    if !(1..=64).contains(&bit_length) {
        return Err(TransportError::new("invalid", "输出变量的位长度必须为 1–64"));
    }
    if bit_offset < 0 || bit_offset > current.len() as i64 * 8 - bit_length {
        return Err(TransportError::new("output_length", "输出变量的位范围超出从站输出映像"));
    }
    if bit_length < 64 && value >= 1_u64 << bit_length {
        return Err(TransportError::new("invalid", "输出变量的值超出位长度允许的范围"));
    }
    let mut data = current.to_vec();
    for bit in 0..bit_length as usize {
        let target = bit_offset as usize + bit;
        let shift = target % 8;
        let byte = &mut data[target / 8];
        *byte = (*byte & !(1 << shift)) | (((value >> bit) & 1) as u8) << shift;
    }
    Ok(data)
}

fn hex(data: &[u8]) -> String {
    let mut result = String::with_capacity(data.len() * 2);
    for byte in data {
        write!(result, "{byte:02x}").unwrap();
    }
    result
}

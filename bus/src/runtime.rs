use crate::dc::{self, SyncGrid, Timebase};
use crate::frame::{self, Datagram, Reply};
use crate::npcap::{Handle, NpcapError};
use crate::transport::TransportError;
use serde::Serialize;
use std::collections::{hash_map::RandomState, VecDeque};
use std::hash::{BuildHasher, Hasher};
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
use windows_sys::Win32::Media::{timeBeginPeriod, timeEndPeriod};
use windows_sys::Win32::System::Threading::{
    CreateEventW, CreateWaitableTimerExW, SetEvent, SetWaitableTimer, WaitForMultipleObjects,
    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, INFINITE,
};

const FIRST_INDEX: u8 = 16;
const CYCLE_LATE_AFTER: Duration = Duration::from_millis(2);
const CYCLE_REPLY_MARGIN: Duration = Duration::from_micros(100);
const READBACK_TIMEOUT: Duration = Duration::from_millis(2);
pub(crate) mod cycle;
mod curve;
pub use curve::{CurveBatch, CurveVariable};
use curve::Recorder;
pub use cycle::{CycleEvent, ProcessData, SlaveStatus};
use cycle::{
    not_in_cycle, status_datagram, transition_timeout, Boundary, Cycle, CycleReply, CycleStation,
    DcCycle, DcMember, OutputUpdate, Station, AL_CODE, AL_STATUS, REPORT_INTERVAL,
};

pub(crate) trait PacketIo {
    fn send(&mut self, frame: &[u8]) -> Result<(), NpcapError>;
    fn next_packet(&mut self) -> Result<Option<&[u8]>, NpcapError>;
}

impl PacketIo for Handle {
    fn send(&mut self, frame: &[u8]) -> Result<(), NpcapError> {
        self.send(frame)
    }

    fn next_packet(&mut self) -> Result<Option<&[u8]>, NpcapError> {
        self.next_packet()
    }
}

pub struct Exchange {
    pub(crate) datagrams: Vec<Datagram>,
    pub(crate) timeout: Duration,
    pub(crate) send_by: Instant,
    pub(crate) deadline: Instant,
    pub(crate) many: bool,
    pub(crate) cleanup: bool,
    pub(crate) cycle_epoch: Option<u64>,
}

pub trait FrameExchange {
    fn exchange(&mut self, request: Exchange) -> Result<Vec<Reply>, TransportError>;
}

type ResultSender<T> = Sender<Result<T, TransportError>>;
type AppliedOutput = (u64, Vec<u8>);

#[derive(Clone, Copy, Default, Serialize)]
pub struct FrameStats {
    cyclic_sent: u64,
    acyclic_sent: u64,
    cyclic_lost: u64,
    acyclic_lost: u64,
    acyclic_wkc_errors: u64,
    tx_errors: u64,
    rx_errors: u64,
    timestamp_ms: u64,
}

enum Command {
    Exchange(Exchange, ResultSender<Vec<Reply>>),
    Open(String, ResultSender<()>),
    Close(ResultSender<()>),
    FrameStats(ResultSender<FrameStats>),
    ClearFrameStats(ResultSender<FrameStats>),
    CycleJoin(CycleStation, Duration, u64, Instant, ResultSender<()>),
    CycleLeave(i64, ResultSender<()>),
    CycleTransition(i64, bool, u64, ResultSender<bool>),
    CycleOutput(i64, OutputUpdate, u64, ResultSender<AppliedOutput>),
    CycleStop(u64, ResultSender<()>),
    SetCurve(Option<Box<Recorder>>, ResultSender<()>),
    DcGrid(Option<i64>, Option<Duration>, ResultSender<Option<SyncGrid>>),
    DcAttach(Station, Duration, Option<Timebase>, u64, ResultSender<SyncGrid>),
    DcConfirm(i64, ResultSender<()>),
    DcDetach(i64, ResultSender<()>),
    DcInvalidate(ResultSender<()>),
    DcReset(ResultSender<()>),
    Shutdown,
}

#[derive(Clone)]
pub struct BusClient {
    commands: Sender<Command>,
    wake: Arc<OwnedHandle>,
    closing: Arc<AtomicBool>,
}

impl BusClient {
    pub fn start(
        events: impl FnMut(CycleEvent) + Send + 'static,
    ) -> io::Result<(Self, JoinHandle<()>)> {
        let wake = unsafe { CreateEventW(null(), 0, 0, null()) };
        let wake = Arc::new(owned_handle(wake)?);
        let timer = unsafe {
            CreateWaitableTimerExW(
                null(),
                null(),
                CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                0x0010_0002,
            )
        };
        let timer = owned_handle(timer)?;
        let (commands, receiver) = mpsc::channel();
        let client = Self {
            commands,
            wake,
            closing: Arc::new(AtomicBool::new(false)),
        };
        let thread_client = client.clone();
        let thread =
            thread::Builder::new()
                .name("ethercat-bus".into())
                .spawn(
                    move || {
                        if let Err(error) = run(receiver, &thread_client, &timer, events) {
                            eprintln!("EtherCAT bus: {error}");
                        }
                    },
                )?;
        Ok((client, thread))
    }

    fn send(&self, command: Command) -> Result<(), TransportError> {
        self.commands.send(command).map_err(|_| bus_closed())?;
        if unsafe { SetEvent(self.wake.as_raw_handle()) } == 0 {
            return Err(bus_closed());
        }
        Ok(())
    }

    fn request<T>(
        &self,
        command: impl FnOnce(ResultSender<T>) -> Command,
    ) -> Result<T, TransportError> {
        let (done, result) = mpsc::channel();
        self.send(command(done))?;
        result.recv().map_err(|_| bus_closed())?
    }

    pub fn open(&self, adapter: String) -> Result<(), TransportError> {
        self.request(|done| Command::Open(adapter, done))
    }

    pub fn close(&self) -> Result<(), TransportError> {
        self.request(Command::Close)
    }

    pub fn frame_stats(&self) -> Result<FrameStats, TransportError> {
        self.request(Command::FrameStats)
    }

    pub fn clear_frame_stats(&self) -> Result<FrameStats, TransportError> {
        self.request(Command::ClearFrameStats)
    }

    pub(crate) fn cycle_join(
        &self, station: CycleStation, period: Duration, epoch: u64, deadline: Instant,
    ) -> Result<(), TransportError> {
        let position = station.station.position;
        let (done, result) = mpsc::channel();
        self.send(Command::CycleJoin(station, period, epoch, deadline, done))?;
        match result.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(transition_timeout(position)),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(bus_closed()),
        }
    }

    pub(crate) fn cycle_leave(&self, position: i64) -> Result<(), TransportError> {
        self.request(|done| Command::CycleLeave(position, done))
    }

    pub(crate) fn cycle_transition(&self, position: i64, active: bool, epoch: u64) -> Result<bool, TransportError> {
        self.request(|done| Command::CycleTransition(position, active, epoch, done))
    }

    pub fn set_output(&self, position: i64, data: Vec<u8>, epoch: u64) -> Result<u64, TransportError> {
        self.request(|done| Command::CycleOutput(position, OutputUpdate::Full(data), epoch, done))
            .map(|(cycle_count, _)| cycle_count)
    }

    pub fn set_output_entry(
        &self, position: i64, bit_offset: i64, bit_length: i64, value: &str, epoch: u64,
    ) -> Result<(u64, Vec<u8>), TransportError> {
        if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(TransportError::new("invalid", "输出变量的值必须为无前缀的十六进制数字")
                .at_position(position));
        }
        let value = u64::from_str_radix(value, 16).map_err(|_| {
            TransportError::new("invalid", "输出变量的值超出位长度允许的范围").at_position(position)
        })?;
        let update = OutputUpdate::Entry { bit_offset, bit_length, value };
        self.request(|done| Command::CycleOutput(position, update, epoch, done))
    }

    pub fn set_curve(&self, revision: u64, variables: Vec<CurveVariable>) -> Result<(), TransportError> {
        let recorder = Recorder::new(revision, variables)?;
        self.request(|done| Command::SetCurve(recorder, done))
    }

    pub fn cycle_stop(&self, epoch: u64) -> Result<(), TransportError> {
        self.request(|done| Command::CycleStop(epoch, done))
    }

    pub(crate) fn dc_grid(&self, position: Option<i64>) -> Result<Option<SyncGrid>, TransportError> {
        self.request(|done| Command::DcGrid(position, None, done))
    }

    pub(crate) fn dc_prepare(&self, period: Duration) -> Result<Option<SyncGrid>, TransportError> {
        self.request(|done| Command::DcGrid(None, Some(period), done))
    }

    pub(crate) fn dc_attach(&self, station: Station, period: Duration, base: Option<Timebase>, epoch: u64) -> Result<SyncGrid, TransportError> {
        self.request(|done| Command::DcAttach(station, period, base, epoch, done))
    }

    pub(crate) fn dc_confirm(&self, position: i64) -> Result<(), TransportError> {
        self.request(|done| Command::DcConfirm(position, done))
    }

    pub(crate) fn dc_detach(&self, position: i64) -> Result<(), TransportError> {
        self.request(|done| Command::DcDetach(position, done))
    }

    pub fn dc_invalidate(&self) -> Result<(), TransportError> { self.request(Command::DcInvalidate) }

    pub fn dc_reset(&self) -> Result<(), TransportError> { self.request(Command::DcReset) }

    pub fn cancel_operations(&self) {
        self.closing.store(true, Ordering::Release);
    }

    pub fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    pub fn shutdown(&self) {
        let _ = self.send(Command::Shutdown);
    }
}

impl FrameExchange for BusClient {
    fn exchange(&mut self, request: Exchange) -> Result<Vec<Reply>, TransportError> {
        self.request(|done| Command::Exchange(request, done))
    }
}

fn bus_closed() -> TransportError {
    TransportError::failed("网卡未打开，请重新连接网卡")
}

fn owned_handle(handle: HANDLE) -> io::Result<OwnedHandle> {
    if handle.is_null() {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }
}

struct TimerResolution;

impl Drop for TimerResolution {
    fn drop(&mut self) {
        unsafe { timeEndPeriod(1) };
    }
}

fn wait(
    wake: HANDLE,
    timer: HANDLE,
    capture: Option<HANDLE>,
    deadline: Option<Instant>,
) -> io::Result<()> {
    let mut handles = [wake, null::<std::ffi::c_void>().cast_mut(), timer];
    let mut count = 1;
    if let Some(deadline) = deadline {
        let duration = deadline.saturating_duration_since(Instant::now());
        if duration.is_zero() {
            return Ok(());
        }
        let due = -(duration.as_nanos().div_ceil(100).min(i64::MAX as u128) as i64);
        if unsafe { SetWaitableTimer(timer, &due, 0, None, null(), 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        handles[count] = timer;
        count += 1;
    }
    if let Some(capture) = capture {
        handles[count] = capture;
        count += 1;
    }
    let result = unsafe { WaitForMultipleObjects(count as u32, handles.as_ptr(), 0, INFINITE) };
    if (WAIT_OBJECT_0..WAIT_OBJECT_0 + count as u32).contains(&result) {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn run(
    commands: Receiver<Command>,
    client: &BusClient,
    timer: &OwnedHandle,
    mut events: impl FnMut(CycleEvent),
) -> io::Result<()> {
    if unsafe { timeBeginPeriod(1) } != 0 {
        return Err(io::Error::other("timeBeginPeriod(1) failed"));
    }
    let _resolution = TimerResolution;
    let mut link: Option<(Link<Handle>, HANDLE)> = None;
    let started = Instant::now();
    let mut inactive_stats = FrameStats::default();
    let mut cycle_epoch = 0;
    loop {
        while let Ok(command) = commands.try_recv() {
            match command {
                Command::Open(adapter, done) => {
                    if let Some((mut old, _)) = link.take() {
                        old.stop_cycle(&mut events);
                    }
                    inactive_stats = FrameStats::default();
                    let result = (|| {
                        let mut io = Handle::open(&adapter).map_err(|err| {
                            TransportError::pcap(err, "无法打开网卡")
                        })?;
                        let capture = io.enable_ethercat_receive().map_err(|err| {
                            TransportError::pcap(err, "无法设置 EtherCAT 接收过滤器")
                        })?;
                        link = Some((Link::new(io), capture));
                        Ok(())
                    })();
                    let _ = done.send(result);
                }
                Command::Close(done) => {
                    if let Some((mut old, _)) = link.take() {
                        inactive_stats = old.frame_stats;
                        old.stop_cycle(&mut events);
                    }
                    let _ = done.send(Ok(()));
                }
                Command::FrameStats(done) => {
                    let mut stats = link.as_ref().map_or(inactive_stats, |(link, _)| link.frame_stats);
                    stats.timestamp_ms = started.elapsed().as_millis() as u64;
                    let _ = done.send(Ok(stats));
                }
                Command::ClearFrameStats(done) => {
                    inactive_stats = FrameStats::default();
                    if let Some((link, _)) = &mut link {
                        link.clear_frame_stats(&mut events);
                    }
                    let _ = done.send(Ok(FrameStats {
                        timestamp_ms: started.elapsed().as_millis() as u64,
                        ..FrameStats::default()
                    }));
                }
                Command::Exchange(request, done) => match &mut link {
                    Some((link, _)) => link.pending = Some((request, done)),
                    None => {
                        let _ = done.send(Err(bus_closed()));
                    }
                },
                Command::CycleJoin(station, period, epoch, deadline, done) => {
                    if epoch != cycle_epoch || client.is_closing() {
                        let _ = done.send(Err(TransportError::not_sent()));
                    } else if let Some((link, _)) = &mut link {
                        let cycle = link.cycle.get_or_insert_with(|| Cycle::new(period));
                        if cycle.dc.is_some() && cycle.period != period {
                            let _ = done.send(Err(period_conflict()));
                        } else {
                            cycle.pending = Some(Boundary::Join(station, deadline, done));
                        }
                    } else {
                        let _ = done.send(Err(bus_closed()));
                    }
                }
                Command::CycleLeave(position, done) => {
                    if let Some(cycle) = link.as_mut().and_then(|(link, _)| link.cycle.as_mut()) {
                        if cycle.contains(position) || cycle.pending.is_some() {
                            cycle.pending = Some(Boundary::Leave(position, done));
                            continue;
                        }
                    }
                    let _ = done.send(Ok(()));
                }
                Command::CycleTransition(position, active, epoch, done) => {
                    let result = if epoch != cycle_epoch || client.is_closing() {
                        Err(TransportError::not_sent())
                    } else {
                        Ok(link.as_mut().and_then(|(link, _)| link.cycle.as_mut())
                            .is_some_and(|cycle| cycle.set_transition(position, active)))
                    };
                    let _ = done.send(result);
                }
                Command::CycleOutput(position, update, epoch, done) => {
                    if epoch != cycle_epoch || client.is_closing() {
                        let _ = done.send(Err(TransportError::not_sent()));
                    } else if let Some(cycle) = link.as_mut().and_then(|(link, _)| link.cycle.as_mut()) {
                        cycle.queue_output(position, update, done);
                    } else {
                        let _ = done.send(Err(not_in_cycle(position)));
                    }
                }
                Command::SetCurve(recorder, done) => {
                    let result = link.as_mut().ok_or_else(bus_closed)
                        .map(|(link, _)| link.set_curve(recorder, &mut events));
                    let _ = done.send(result);
                }
                Command::CycleStop(epoch, done) => {
                    cycle_epoch = cycle_epoch.max(epoch);
                    if let Some((link, _)) = &mut link {
                        link.stop_cycle(&mut events);
                    } else {
                        events(empty_members());
                    }
                    let _ = done.send(Ok(()));
                }
                Command::DcGrid(position, period, done) => {
                    let cycle = link.as_ref().and_then(|(link, _)| link.cycle.as_ref());
                    let result = if period.is_some_and(|period| cycle.is_some_and(|cycle|
                        (cycle.has_traffic() && cycle.period != period) || cycle.dc.as_ref().is_some_and(|dc| dc.lost))) {
                        Err(period_conflict())
                    } else {
                        Ok(cycle.and_then(|cycle| cycle.dc.as_ref())
                            .filter(|dc| !dc.lost && position.is_none_or(|position| dc.members.contains_key(&position)))
                            .map(DcCycle::grid))
                    };
                    let _ = done.send(result);
                }
                Command::DcAttach(station, period, base, epoch, done) => {
                    let result = if epoch != cycle_epoch || client.is_closing() {
                        Err(TransportError::not_sent())
                    } else {
                        link.as_mut().ok_or_else(bus_closed).and_then(|(link, _)| link.attach_dc(station, period, base))
                    };
                    let _ = done.send(result);
                }
                Command::DcConfirm(position, done) => {
                    let member = link.as_mut().and_then(|(link, _)| link.cycle.as_mut())
                        .and_then(|cycle| cycle.dc.as_mut()).filter(|dc| !dc.lost)
                        .and_then(|dc| dc.members.get_mut(&position));
                    let _ = done.send(member.map(|member| { member.confirmed = true; }).ok_or_else(|| not_in_cycle(position)));
                }
                Command::DcDetach(position, done) => {
                    if let Some((link, _)) = &mut link { link.detach_dc(position, &mut events); }
                    let _ = done.send(Ok(()));
                }
                Command::DcInvalidate(done) => {
                    if let Some((link, _)) = &mut link { link.lose_dc(false, &mut events); }
                    let _ = done.send(Ok(()));
                }
                Command::DcReset(done) => {
                    if let Some((link, _)) = &mut link {
                        link.lose_dc(false, &mut events);
                        if let Some(cycle) = &mut link.cycle {
                            if cycle.dc.take().is_some() { events(CycleEvent::Snapshot(cycle.snapshot(link.frame_stats.cyclic_lost))); }
                        }
                    }
                    let _ = done.send(Ok(()));
                }
                Command::Shutdown => {
                    return Ok(())
                }
            }
        }

        let mut deadline = None;
        let mut capture_event = None;
        if let Some((active, capture)) = &mut link {
            // Match every reply that has already arrived before judging deadlines,
            // so a late wake-up of this thread is not mistaken for a missing reply.
            let received = loop {
                match active.receive(&mut events) {
                    Ok(true) => {}
                    Ok(false) => break Ok(()),
                    Err(error) => break Err(error),
                }
            };
            match received {
                Ok(()) => {
                    active.schedule(client.is_closing(), cycle_epoch, &mut events);
                    deadline = active.deadline();
                    capture_event = Some(*capture);
                }
                Err(error) => {
                    active.receive_error(error, &mut events);
                    inactive_stats = active.frame_stats;
                    link = None;
                }
            }
        }
        wait(
            client.wake.as_raw_handle(),
            timer.as_raw_handle(),
            capture_event,
            deadline,
        )?;
    }
}

fn empty_members() -> CycleEvent {
    CycleEvent::Members { period_ms: None, positions: Vec::new() }
}

fn period_conflict() -> TransportError {
    TransportError::failed("通信周期已改变，请先停止周期通信，并将 DC 从站切换到 PREOP")
}

struct InFlight {
    frame: Vec<u8>,
    deadline: Instant,
}

struct Acyclic {
    wire: InFlight,
    request: Exchange,
    done: AcyclicDone,
}

enum AcyclicDone {
    Request(ResultSender<Vec<Reply>>),
    Readback(Vec<Station>),
    DcDiff(Vec<Station>),
    DcDown(Station),
    DcStatus(Station, Instant),
}

struct Cyclic {
    wire: Option<InFlight>,
    positions: Vec<i64>,
    late_after: Instant,
    reply: Option<CycleReply>,
    dc_only: Vec<Station>,
    clock: bool,
    sent: Instant,
    received: Option<Instant>,
}

struct Readback {
    waiting: VecDeque<Station>,
    confirmed: Vec<SlaveStatus>,
}

pub(crate) struct Link<T> {
    pub(crate) io: T,
    identity: u64,
    index: u8,
    pending: Option<(Exchange, ResultSender<Vec<Reply>>)>,
    acyclic: Option<Acyclic>,
    cyclic: Vec<Cyclic>,
    cycle: Option<Cycle>,
    curve: Option<Box<Recorder>>,
    readbacks: VecDeque<Readback>,
    dc_down: VecDeque<(Station, Option<Instant>)>,
    dc_diff: VecDeque<Station>,
    retired: VecDeque<(Vec<u8>, bool)>,
    frame_stats: FrameStats,
}

impl<T: PacketIo> Link<T> {
    pub(crate) fn new(io: T) -> Self {
        Self {
            io,
            identity: RandomState::new().build_hasher().finish(),
            index: FIRST_INDEX - 1,
            pending: None,
            acyclic: None,
            cyclic: Vec::new(),
            cycle: None,
            curve: None,
            readbacks: VecDeque::new(),
            dc_down: VecDeque::new(),
            dc_diff: VecDeque::new(),
            retired: VecDeque::new(),
            frame_stats: FrameStats::default(),
        }
    }

    fn clear_frame_stats(&mut self, events: &mut impl FnMut(CycleEvent)) {
        self.frame_stats = FrameStats::default();
        if let Some(cycle) = &mut self.cycle {
            cycle.clear_stats();
            events(CycleEvent::Snapshot(cycle.snapshot(0)));
        }
    }

    fn attach_dc(&mut self, station: Station, period: Duration, base: Option<Timebase>) -> Result<SyncGrid, TransportError> {
        let cycle = self.cycle.get_or_insert_with(|| Cycle::new(period));
        if cycle.period != period { return Err(period_conflict()) }
        if let Some(base) = base {
            if cycle.dc.is_some() { return Err(period_conflict()) }
            let phase = base.sample.time_at(cycle.next_tick) % period.as_nanos() as u64;
            cycle.dc = Some(DcCycle {
                base, phase, members: Default::default(), invalid: 0, lost: false, next_diff: Instant::now(),
            });
        }
        let dc = cycle.dc.as_mut().filter(|dc| !dc.lost).ok_or_else(|| not_in_cycle(station.position))?;
        dc.members.insert(station.position, DcMember { station, confirmed: false, difference: None });
        Ok(dc.grid())
    }

    fn detach_dc(&mut self, position: i64, events: &mut impl FnMut(CycleEvent)) {
        let Some(cycle) = &mut self.cycle else { return };
        let Some(dc) = &mut cycle.dc else { return };
        dc.members.remove(&position);
        if !dc.members.is_empty() { return }
        cycle.dc = None;
        self.dc_diff.clear();
        events(CycleEvent::Snapshot(cycle.snapshot(self.frame_stats.cyclic_lost)));
        // An idle cycle has no next tick to retire its frames or release its period.
        if !cycle.has_traffic() && cycle.pending.is_none() {
            self.cycle = None;
            for wire in std::mem::take(&mut self.cyclic).into_iter().filter_map(|frame| frame.wire) {
                self.retire(wire, true);
            }
        }
    }

    fn lose_dc(&mut self, can_write: bool, events: &mut impl FnMut(CycleEvent)) {
        let Some(cycle) = &mut self.cycle else { return };
        let Some(dc) = &mut cycle.dc else { return };
        let stations: Vec<_> = dc.members.values().map(|member| member.station).collect();
        if !can_write { self.dc_down.clear(); }
        self.dc_diff.clear();
        if dc.lost { return }
        dc.lost = true;
        if let Some(position) = self.curve.as_ref().and_then(|r| r.watched(|p| dc.members.contains_key(&p))) {
            self.curve.take().unwrap().finish(Some(position), events);
        }
        for station in &stations { cycle.remove(station.position); }
        events(cycle.members_event());
        if can_write {
            self.dc_down.extend(stations.into_iter().map(|station| (station, None)));
        } else {
            events(CycleEvent::Fault { reason: "dc_lost", positions: stations.iter().map(|station| station.position).collect() });
        }
        events(CycleEvent::Snapshot(cycle.snapshot(self.frame_stats.cyclic_lost)));
        for wire in std::mem::take(&mut self.cyclic).into_iter().filter_map(|frame| frame.wire) {
            self.retire(wire, true);
        }
    }

    fn encode(&mut self, datagrams: &[Datagram]) -> Result<Vec<u8>, TransportError> {
        if self.index == u8::MAX {
            self.index = FIRST_INDEX;
            self.identity = self.identity.wrapping_add(1);
        } else {
            self.index += 1;
        }
        let [a, b, c, d, e, ..] = self.identity.to_le_bytes();
        frame::encode([2, a, b, c, d, e], self.index, datagrams).map_err(TransportError::failed)
    }

    fn retire(&mut self, wire: InFlight, cyclic: bool) {
        if self.retired.len() == 256 {
            self.retired.pop_front();
        }
        self.retired.push_back((wire.frame, cyclic));
    }

    fn set_curve(&mut self, mut next: Option<Box<Recorder>>, events: &mut impl FnMut(CycleEvent)) {
        if let Some(old) = self.curve.take() {
            if let Some(recorder) = &mut next { recorder.continue_from(&old); }
            old.finish(None, events);
        }
        if let (Some(recorder), Some(cycle)) = (&mut next, &self.cycle) {
            recorder.bind(cycle);
        }
        self.curve = next;
    }

    fn stop_cycle(&mut self, events: &mut impl FnMut(CycleEvent)) {
        if let Some(curve) = &mut self.curve { curve.interrupt(events); }
        events(empty_members());
        self.dc_down.clear();
        self.dc_diff.clear();
        if let Some(mut cycle) = self.cycle.take() {
            cycle.clear_pdo();
        }
        for wire in std::mem::take(&mut self.cyclic).into_iter().filter_map(|frame| frame.wire) {
            self.retire(wire, true);
        }
    }

    fn queue_readback(&mut self, stations: Vec<Station>) {
        self.readbacks.push_back(Readback { waiting: stations.into(), confirmed: Vec::new() });
    }

    fn fault_cycle(&mut self, reason: &'static str, events: &mut impl FnMut(CycleEvent)) {
        if let Some(cycle) = &self.cycle {
            let stations = cycle.stations().collect();
            if let Some(position) = self.curve.as_ref().and_then(|r| r.watched(|p| cycle.contains(p))) {
                let mut recorder = self.curve.take().unwrap();
                if let Some(frame) = self.cyclic.first() {
                    recorder.record(cycle, frame.sent, false, events);
                }
                recorder.finish(Some(position), events);
            }
            events(CycleEvent::Fault { reason, positions: Vec::new() });
            self.stop_cycle(events);
            self.queue_readback(stations);
        }
    }

    fn finish_round(&mut self, events: &mut impl FnMut(CycleEvent)) {
        if self.cyclic.is_empty() || self.cyclic.iter().any(|frame| frame.wire.is_some()) {
            return;
        }
        let cycle = self.cycle.as_mut().unwrap();
        let mut dc_fault = false;
        let mut dc_status_faults = Vec::new();
        let sent = self.cyclic[0].sent;
        let frames = self.cyclic.drain(..).map(|mut frame| {
            if let Some(dc) = cycle.dc.as_mut().filter(|dc| !dc.lost) {
                if frame.clock {
                    let sample = frame.reply.as_mut().map(|reply| {
                        (reply.datagrams.remove(0), frame.sent, frame.received.unwrap())
                    });
                    dc_fault = dc.record_clock(sample.as_ref().map(|(reply, sent, received)| (reply, *sent, *received)),
                        cycle.period, &mut cycle.next_tick);
                }
                if let Some(reply) = &frame.reply {
                    for (station, status) in frame.dc_only.iter().zip(&reply.datagrams[frame.positions.len() * 2..]) {
                        let al = u16::from_le_bytes(status.data.as_slice().try_into().unwrap());
                        if dc.members.get(&station.position).is_some_and(|member| member.confirmed)
                            && (status.wkc != 1 || al & 0x0F != 4) {
                            dc_status_faults.push(*station);
                        }
                    }
                }
            } else if frame.clock {
                if let Some(reply) = &mut frame.reply { reply.datagrams.remove(0); }
            }
            (frame.positions, frame.reply)
        }).collect::<Vec<_>>();
        let result = cycle.record(frames);
        if let Some(curve) = &mut self.curve {
            curve.record(cycle, sent, true, events);
            if let Some(position) = curve.watched(|p| result.faults.values().any(|positions| positions.contains(&p))) {
                self.curve.take().unwrap().finish(Some(position), events);
            }
        }
        if dc_fault {
            self.lose_dc(true, events);
        }
        let cycle = self.cycle.as_mut().unwrap();
        if result.stop {
            self.fault_cycle("timeout", events);
        } else if !result.faults.is_empty() {
            let mut stations = Vec::new();
            for (reason, mut positions) in result.faults {
                if let Some(dc) = &cycle.dc {
                    positions.retain(|position| !dc.lost || !dc.members.contains_key(position));
                }
                if positions.is_empty() { continue }
                stations.extend(cycle.stations().filter(|station| positions.contains(&station.position)));
                events(CycleEvent::Fault { reason, positions: positions.clone() });
                for position in positions {
                    cycle.remove(position);
                }
            }
            events(cycle.members_event());
            if !cycle.has_traffic() && cycle.dc.is_none() {
                self.cycle = None;
            }
            self.queue_readback(stations);
        }
        if !dc_status_faults.is_empty() {
            if let Some(dc) = self.cycle.as_mut().and_then(|cycle| cycle.dc.as_mut()) {
                for station in &dc_status_faults {
                    if let Some(member) = dc.members.get_mut(&station.position) { member.confirmed = false; }
                }
            }
            self.queue_readback(dc_status_faults);
        }
    }

    fn complete_acyclic(
        &mut self, done: AcyclicDone, result: Result<Vec<Reply>, TransportError>,
        events: &mut impl FnMut(CycleEvent),
    ) {
        match done {
            AcyclicDone::Request(done) => { let _ = done.send(result); }
            AcyclicDone::Readback(stations) => {
                let readback = self.readbacks.front_mut().unwrap();
                if let Ok(replies) = result {
                    for (station, status) in stations.into_iter().zip(replies.chunks_exact(2)) {
                        if status[0].wkc == 1 && status[1].wkc == 1 {
                            let word = |i: usize| u16::from_le_bytes([status[i].data[0], status[i].data[1]]);
                            readback.confirmed.push(SlaveStatus {
                                position: station.position, al_status: word(0), al_code: word(1),
                            });
                        }
                    }
                }
                if readback.waiting.is_empty() {
                    events(CycleEvent::SlavesChanged(self.readbacks.pop_front().unwrap().confirmed));
                }
            }
            AcyclicDone::DcDiff(stations) => {
                if let Some(dc) = self.cycle.as_mut().and_then(|cycle| cycle.dc.as_mut()).filter(|dc| !dc.lost) {
                    for (index, station) in stations.into_iter().enumerate() {
                        if let Some(member) = dc.members.get_mut(&station.position) {
                            member.difference = result.as_ref().ok().and_then(|replies| replies.get(index))
                                .filter(|reply| reply.wkc == 1).map(|reply| dc::difference(&reply.data));
                        }
                    }
                }
            }
            AcyclicDone::DcDown(station) => {
                self.dc_down.push_back((station, Some(Instant::now() + Duration::from_millis(500))));
            }
            AcyclicDone::DcStatus(station, deadline) => {
                let status = result.ok().filter(|replies| replies.iter().all(|reply| reply.wkc == 1)).map(|replies| {
                    let word = |index: usize| u16::from_le_bytes(replies[index].data.as_slice().try_into().unwrap());
                    SlaveStatus { position: station.position, al_status: word(0), al_code: word(1) }
                });
                let safe = status.as_ref().is_some_and(|status| status.al_status & 0x0F == 4);
                if safe || Instant::now() >= deadline {
                    events(CycleEvent::Fault { reason: if safe { "dc_safe_op" } else { "dc_lost" }, positions: vec![station.position] });
                    if let Some(status) = status { events(CycleEvent::SlavesChanged(vec![status])); }
                    if let Some(cycle) = &self.cycle { events(CycleEvent::Snapshot(cycle.snapshot(self.frame_stats.cyclic_lost))); }
                } else {
                    self.dc_down.push_back((station, Some(deadline)));
                }
            }
        }
    }

    fn schedule(&mut self, closing: bool, epoch: u64, events: &mut impl FnMut(CycleEvent)) {
        let now = Instant::now();
        let expired: Vec<_> = self.cyclic.iter_mut()
            .filter(|frame| frame.wire.as_ref().is_some_and(|wire| now >= wire.deadline))
            .filter_map(|frame| frame.wire.take()).collect();
        for wire in expired {
            self.frame_stats.cyclic_lost += 1;
            self.retire(wire, true);
        }
        self.finish_round(events);
        if self
            .acyclic
            .as_ref()
            .is_some_and(|flight| now >= flight.wire.deadline)
        {
            let flight = self.acyclic.take().unwrap();
            self.frame_stats.acyclic_lost += 1;
            self.retire(flight.wire, false);
            self.complete_acyclic(flight.done, Err(flight.request.timeout_error()), events);
        }
        if self
            .cycle
            .as_ref()
            .is_some_and(|cycle| (cycle.has_traffic() || cycle.pending.is_some()) && now >= cycle.next_tick)
        {
            self.send_cycle(events);
        }
        if self.cyclic.is_empty() {
            if let Some(cycle) = &mut self.cycle {
                if cycle.has_traffic() && now >= cycle.next_report {
                    events(CycleEvent::Snapshot(cycle.snapshot(self.frame_stats.cyclic_lost)));
                    cycle.next_report = now + REPORT_INTERVAL;
                }
            }
        }
        if self.pending.as_ref().is_some_and(|(request, _)| {
            Instant::now() >= request.send_by || closing && !request.cleanup
                || request.cycle_epoch.is_some_and(|required| required != epoch)
        }) {
            let (_, done) = self.pending.take().unwrap();
            let _ = done.send(Err(TransportError::not_sent()));
        }
        if self.acyclic.is_none() {
            if let Some((station, stage)) = self.dc_down.pop_front() {
                let (datagrams, done) = if let Some(deadline) = stage {
                    (vec![status_datagram(station.address, AL_STATUS), status_datagram(station.address, AL_CODE)], AcyclicDone::DcStatus(station, deadline))
                } else {
                    (vec![Datagram { cmd: 5, adp: station.address, ado: 0x0120, data: 4u16.to_le_bytes().to_vec() }], AcyclicDone::DcDown(station))
                };
                let request = Exchange {
                    datagrams, timeout: READBACK_TIMEOUT, send_by: now + READBACK_TIMEOUT,
                    deadline: now + READBACK_TIMEOUT, many: true, cleanup: true, cycle_epoch: None,
                };
                self.send_acyclic(request, done, events);
            } else if let Some(readback) = self.readbacks.front_mut() {
                let count = readback.waiting.len().min(frame::MAX_DATAGRAMS / 2);
                let stations: Vec<_> = readback.waiting.drain(..count).collect();
                let datagrams = stations.iter().flat_map(|station| [
                    status_datagram(station.address, AL_STATUS),
                    status_datagram(station.address, AL_CODE),
                ]).collect();
                let request = Exchange {
                    datagrams, timeout: READBACK_TIMEOUT, send_by: now + READBACK_TIMEOUT,
                    deadline: now + READBACK_TIMEOUT, many: true, cleanup: true, cycle_epoch: None,
                };
                self.send_acyclic(request, AcyclicDone::Readback(stations), events);
            } else if let Some((request, done)) = self.pending.take() {
                let latch = request.datagrams[0].cmd == 0x08 && request.datagrams[0].ado == 0x0900;
                if latch && !self.cyclic.is_empty() {
                    self.pending = Some((request, done));
                } else {
                    self.send_acyclic(request, AcyclicDone::Request(done), events);
                }
            } else if let Some(dc) = self.cycle.as_mut().and_then(|cycle| cycle.dc.as_mut()).filter(|dc| !dc.lost && now >= dc.next_diff) {
                dc.next_diff = now + Duration::from_secs(1);
                self.dc_diff.extend(dc.base.followers.iter().copied()
                    .filter(|station| dc.members.contains_key(&station.position)));
            }
            if self.acyclic.is_none() && self.pending.is_none() && !self.dc_diff.is_empty() {
                let count = self.dc_diff.len().min(frame::MAX_DATAGRAMS);
                let stations: Vec<_> = self.dc_diff.drain(..count).collect();
                let request = Exchange {
                    datagrams: stations.iter().map(|station| Datagram { cmd: 4, adp: station.address, ado: dc::TIME_DIFF, data: vec![0; 4] }).collect(),
                    timeout: READBACK_TIMEOUT, send_by: now + READBACK_TIMEOUT,
                    deadline: now + READBACK_TIMEOUT, many: true, cleanup: false, cycle_epoch: None,
                };
                self.send_acyclic(request, AcyclicDone::DcDiff(stations), events);
            }
        }
    }

    fn send_cycle(&mut self, events: &mut impl FnMut(CycleEvent)) {
        let cycle = self.cycle.as_mut().unwrap();
        let (changed, done) = cycle.boundary();
        if changed {
            if let Some(curve) = &mut self.curve {
                // Other active stations keep sampling when a member joins or leaves.
                curve.flush(events);
                curve.bind(cycle);
                if curve.watched(|p| cycle.contains(p)).is_none() { curve.gap = true; }
            }
            events(cycle.members_event());
        }
        if let Some(done) = done {
            let _ = done.send(Ok(()));
        }
        if !cycle.has_traffic() {
            if cycle.dc.is_none() { self.cycle = None; }
            return;
        }
        let frames = cycle.frames();
        let late_after = CYCLE_LATE_AFTER.min(cycle.period / 2);
        let sent = Instant::now();
        if cycle.sent(sent) {
            if let Some(curve) = &mut self.curve { curve.gap = true; }
        }
        let next_tick = cycle.next_tick;
        for batch in frames {
            let clock = batch.datagrams[0].cmd == 0x0e;
            let frame = self.encode(&batch.datagrams).expect("invalid cycle datagrams");
            let sent = Instant::now();
            let remaining = next_tick.saturating_duration_since(sent);
            // Reserve time to retire the round without consuming a short remaining window.
            let margin = CYCLE_REPLY_MARGIN.min(remaining / 2);
            let deadline = sent + (remaining - margin);
            if let Err(error) = self.io.send(&frame) {
                self.frame_stats.tx_errors += 1;
                self.fault_cycle(link_reason(&error), events);
                return;
            }
            self.frame_stats.cyclic_sent += 1;
            self.cyclic.push(Cyclic {
                wire: Some(InFlight { frame, deadline }),
                positions: batch.positions,
                late_after: sent + late_after,
                reply: None,
                clock, sent, received: None, dc_only: batch.dc_only,
            });
        }
    }

    fn send_acyclic(&mut self, request: Exchange, done: AcyclicDone, events: &mut impl FnMut(CycleEvent)) {
        let mut link_fault = None;
        let result = (|| {
            let frame = self.encode(&request.datagrams)?;
            let sent = Instant::now();
            if self
                .cycle
                .as_ref()
                .is_some_and(|cycle| (cycle.has_traffic() || cycle.pending.is_some()) && sent >= cycle.next_tick)
            {
                return Ok(None);
            }
            if sent >= request.send_by {
                return Err(TransportError::not_sent());
            }
            self.io
                .send(&frame)
                .map_err(|error| {
                    self.frame_stats.tx_errors += 1;
                    link_fault = Some(link_reason(&error));
                    TransportError::pcap(error, request.send_context())
                })?;
            self.frame_stats.acyclic_sent += 1;
            Ok(Some(InFlight {
                frame,
                deadline: (sent + request.timeout).min(request.deadline),
            }))
        })();
        match result {
            Ok(Some(wire)) => {
                self.acyclic = Some(Acyclic {
                    wire,
                    request,
                    done,
                })
            }
            Ok(None) => match done {
                AcyclicDone::Request(done) => self.pending = Some((request, done)),
                AcyclicDone::Readback(stations) => {
                    let readback = self.readbacks.front_mut().unwrap();
                    for station in stations.into_iter().rev() {
                        readback.waiting.push_front(station);
                    }
                }
                AcyclicDone::DcDiff(stations) => {
                    for station in stations.into_iter().rev() { self.dc_diff.push_front(station); }
                }
                AcyclicDone::DcDown(station) => self.dc_down.push_front((station, None)),
                AcyclicDone::DcStatus(station, deadline) => self.dc_down.push_front((station, Some(deadline))),
            },
            Err(error) => self.complete_acyclic(done, Err(error), events),
        }
        if let Some(reason) = link_fault {
            self.fault_cycle(reason, events);
        }
    }

    fn receive(&mut self, events: &mut impl FnMut(CycleEvent)) -> Result<bool, NpcapError> {
        let Some(packet) = self.io.next_packet()? else {
            return Ok(false);
        };
        let received = Instant::now();
        // A request still in flight has not been expired by `schedule`, so its
        // reply is accepted; replies to expired requests match `retired`.
        if let Some((flight, replies)) = self.cyclic.iter_mut().find_map(|flight| {
            let replies = frame::match_reply(packet, &flight.wire.as_ref()?.frame)?;
            Some((flight, replies))
        }) {
            flight.wire = None;
            flight.received = Some(received);
            flight.reply = Some(CycleReply {
                datagrams: replies,
                late: received > flight.late_after,
            });
            self.finish_round(events);
        } else if let Some(replies) = self
            .acyclic
            .as_ref()
            .and_then(|flight| frame::match_reply(packet, &flight.wire.frame))
        {
            let flight = self.acyclic.take().unwrap();
            // Reads and writes addressed to one slave return WKC 1; a broadcast returns the slave count.
            if flight.request.datagrams.iter().zip(&replies)
                .any(|(datagram, reply)| matches!(datagram.cmd, 0x01 | 0x02 | 0x04 | 0x05) && reply.wkc != 1) {
                self.frame_stats.acyclic_wkc_errors += 1;
            }
            self.complete_acyclic(flight.done, Ok(replies), events);
        } else if let Some(index) = self
            .retired
            .iter()
            .rposition(|(wire, _)| frame::match_reply(packet, wire).is_some())
        {
            // A reply after the deadline means the frame was late, not lost on the wire.
            let (_, cyclic) = self.retired.remove(index).unwrap();
            let lost = if cyclic { &mut self.frame_stats.cyclic_lost } else { &mut self.frame_stats.acyclic_lost };
            *lost = lost.saturating_sub(1);
        }
        Ok(true)
    }

    fn receive_error(&mut self, error: NpcapError, events: &mut impl FnMut(CycleEvent)) {
        self.frame_stats.rx_errors += 1;
        self.fault_cycle(link_reason(&error), events);
        if let Some(flight) = self.acyclic.take() {
            let first = &flight.request.datagrams[0];
            // Link loss after sending S is different from a rejected send.
            let failure = if matches!(error, NpcapError::MediaDisconnected)
                && first.cmd == 5 && first.ado == 0x0040 && first.data == b"S" {
                flight.request.timeout_error()
            } else {
                TransportError::pcap(error, flight.request.receive_context())
            };
            self.complete_acyclic(flight.done, Err(failure), events);
        }
        if let Some((_, done)) = self.pending.take() {
            let _ = done.send(Err(TransportError::not_sent()));
        }
        for readback in self.readbacks.drain(..) {
            events(CycleEvent::SlavesChanged(readback.confirmed));
        }
    }

    fn deadline(&self) -> Option<Instant> {
        let cycle = self
            .cycle
            .as_ref()
            .filter(|cycle| cycle.has_traffic() || cycle.pending.is_some())
            .map(|cycle| {
                if self.cyclic.is_empty() { cycle.next_tick.min(cycle.next_report) } else { cycle.next_tick }
            });
        [
            cycle,
            self.cyclic.iter().filter_map(|frame| frame.wire.as_ref().map(|wire| wire.deadline)).min(),
            self.acyclic.as_ref().map(|flight| flight.wire.deadline),
            self.pending.as_ref().map(|(request, _)| request.send_by),
            (self.acyclic.is_none() && !self.readbacks.is_empty()).then(Instant::now),
            (self.acyclic.is_none() && (!self.dc_down.is_empty() || !self.dc_diff.is_empty())).then(Instant::now),
        ]
        .into_iter()
        .flatten()
        .min()
    }
}

fn link_reason(error: &NpcapError) -> &'static str {
    match error {
        NpcapError::MediaDisconnected => "media_disconnected",
        _ => "pcap",
    }
}

impl Exchange {
    fn send_context(&self) -> &'static str {
        if self.many {
            "发送寄存器读取帧失败"
        } else {
            "发送 EtherCAT 帧失败"
        }
    }

    fn receive_context(&self) -> &'static str {
        if self.many {
            "接收寄存器读取帧失败"
        } else {
            "读取 EtherCAT 响应帧失败"
        }
    }

    fn timeout_error(&self) -> TransportError {
        let message = if self.many {
            "寄存器读取帧响应超时（无匹配帧）".into()
        } else {
            let Datagram { ado, .. } = self.datagrams[0];
            format!("访问 0x{ado:04X} 超时（无匹配应答）")
        };
        let writes = self
            .datagrams
            .iter()
            .any(|d| matches!(d.cmd, 0x02 | 0x03 | 0x05 | 0x06 | 0x08 | 0x09 | 0x0B..=0x0E));
        TransportError::new(if writes { "unconfirmed" } else { "no_response" }, message)
    }
}

#[cfg(test)]
impl<T: PacketIo> FrameExchange for Link<T> {
    fn exchange(&mut self, request: Exchange) -> Result<Vec<Reply>, TransportError> {
        let (done, result) = mpsc::channel();
        self.pending = Some((request, done));
        loop {
            self.schedule(false, 0, &mut |_| {});
            let received = self.receive(&mut |_| {}).unwrap();
            if let Ok(reply) = result.try_recv() {
                return reply;
            }
            if !received {
                thread::sleep(
                    self.deadline()
                        .unwrap()
                        .saturating_duration_since(Instant::now()),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdo::LogicalSegment;
    use cycle::MAX_STATION_DATA;
    use serde_json::json;

    #[derive(Default)]
    struct FakeLink {
        sent: Vec<Vec<u8>>,
        received: Option<Vec<u8>>,
        send_error: bool,
        receive_error: bool,
    }

    impl PacketIo for FakeLink {
        fn send(&mut self, frame: &[u8]) -> Result<(), NpcapError> {
            if self.send_error { return Err(NpcapError::MediaDisconnected); }
            self.sent.push(frame.to_vec());
            Ok(())
        }

        fn next_packet(&mut self) -> Result<Option<&[u8]>, NpcapError> {
            if self.receive_error { return Err(NpcapError::MediaDisconnected); }
            Ok(self.received.as_deref())
        }
    }

    fn queue(
        link: &mut Link<FakeLink>,
        cmd: u8,
        send_by: Instant,
    ) -> Receiver<Result<Vec<Reply>, TransportError>> {
        let (done, result) = mpsc::channel();
        link.pending = Some((
            Exchange {
                datagrams: vec![Datagram {
                    cmd,
                    adp: 0,
                    ado: 0x0130,
                    data: vec![0; 2],
                }],
                timeout: Duration::from_secs(1),
                deadline: Instant::now() + Duration::from_secs(1),
                send_by,
                many: false,
                cleanup: false,
                cycle_epoch: None,
            },
            done,
        ));
        result
    }

    fn reply(link: &mut Link<FakeLink>, sent: usize, wkc: u8) {
        let mut packet = link.io.sent[sent].clone();
        packet[18] = 3;
        packet[28] = wkc;
        link.io.received = Some(packet);
        assert!(link.receive(&mut |_| {}).unwrap());
        link.io.received = None;
    }

    fn join(link: &mut Link<FakeLink>, position: i64, bytes: u16) -> Receiver<Result<(), TransportError>> {
        let (done, result) = mpsc::channel();
        let cycle = link.cycle.get_or_insert_with(|| Cycle::new(Duration::from_millis(50)));
        cycle.pending = Some(Boundary::Join(CycleStation {
            layout: Arc::new(crate::pdo::SlaveLayout { output: None, input: None, diagnostics: vec![] }),
            station: Station { position, address: 0x1000 + position as u16 },
            segment: LogicalSegment {
                start: (position as u32) << 16, output_length: bytes / 2, input_length: bytes - bytes / 2,
            },
            expected_wkc: 3,
            revision: 1,
        }, Instant::now() + Duration::from_secs(1), done));
        result
    }

    fn tick(link: &mut Link<FakeLink>, events: &mut impl FnMut(CycleEvent)) -> usize {
        let first = link.io.sent.len();
        link.cycle.as_mut().unwrap().next_tick = Instant::now();
        link.schedule(false, 0, events);
        first
    }

    fn cycle_reply(
        link: &mut Link<FakeLink>, sent: usize, status: &[(u16, u16)], events: &mut impl FnMut(CycleEvent),
    ) {
        let mut packet = link.io.sent[sent].clone();
        let mut offset = 16;
        for &(wkc, al) in status {
            assert_eq!(packet[offset], 0x0C);
            let len = usize::from(u16::from_le_bytes([packet[offset + 6], packet[offset + 7]]) & 0x07FF);
            offset += 10 + len;
            packet[offset..offset + 2].copy_from_slice(&wkc.to_le_bytes());
            offset += 2;
            assert_eq!(packet[offset], 0x04);
            packet[offset + 10..offset + 12].copy_from_slice(&al.to_le_bytes());
            packet[offset + 12] = 1;
            offset += 14;
        }
        link.io.received = Some(packet);
        assert!(link.receive(events).unwrap());
        link.io.received = None;
    }

    fn active(link: &Link<FakeLink>) -> Vec<i64> {
        link.cycle.iter().flat_map(|cycle| cycle.stations())
            .map(|station| station.position).collect()
    }

    #[test]
    fn dc_only_frames_keep_clock_first_and_fault_after_five_bad_counters() {
        let mut link = Link::new(FakeLink::default());
        let station = Station { position: 2, address: 0x1002 };
        let base = Timebase { reference: station, reference_64: true, followers: vec![], sample: dc::Sample { time: 10, sent: Instant::now() } };
        link.attach_dc(station, Duration::from_millis(20), Some(base)).unwrap();
        for bad_round in 1..=5 {
            let sent = tick(&mut link, &mut |_| {});
            let packet = link.io.sent[sent].clone();
            assert_eq!(packet[16], 0x0e);
            assert_eq!(packet[36], 0x04);
            link.io.received = Some(packet);
            assert!(link.receive(&mut |_| {}).unwrap());
            link.io.received = None;
            assert_eq!(link.cycle.as_ref().unwrap().dc.as_ref().unwrap().lost, bad_round == 5);
        }
        assert_eq!(link.dc_down.len(), 1);
        assert!(!link.cycle.as_ref().unwrap().has_traffic());
    }

    #[test]
    fn last_dc_detach_retires_inflight_frame_and_releases_period_for_reset_and_rejoin() {
        let station = Station { position: 1, address: 0x1001 };
        let base = Timebase {
            reference: station, reference_64: true, followers: vec![],
            sample: dc::Sample { time: 10, sent: Instant::now() },
        };
        let mut link = Link::new(FakeLink::default());
        link.attach_dc(station, Duration::from_millis(20), Some(base.clone())).unwrap();
        let old = tick(&mut link, &mut |_| {});
        assert_eq!(link.io.sent[old][16], 0x0e);
        link.detach_dc(1, &mut |_| {});
        assert!(link.cycle.is_none() && link.cyclic.is_empty());
        link.io.received = Some(link.io.sent[old].clone());
        assert!(link.receive(&mut |_| {}).unwrap());
        link.io.received = None;
        for byte in b"RES" {
            let (done, result) = mpsc::channel();
            let deadline = Instant::now() + Duration::from_secs(1);
            link.pending = Some((Exchange {
                datagrams: vec![Datagram { cmd: 5, adp: station.address, ado: 0x0040, data: vec![*byte] }],
                timeout: Duration::from_millis(60), deadline, send_by: deadline,
                many: false, cleanup: false, cycle_epoch: None,
            }, done));
            link.schedule(false, 0, &mut |_| {});
            let mut packet = link.io.sent.last().unwrap().clone();
            packet[27] = 1;
            link.io.received = Some(packet);
            assert!(link.receive(&mut |_| {}).unwrap());
            link.io.received = None;
            assert_eq!(result.try_recv().unwrap().unwrap()[0].wkc, 1);
        }
        assert_eq!(link.io.sent[old + 1..].iter().map(|p| p[26]).collect::<Vec<_>>(), b"RES");
        link.attach_dc(station, Duration::from_millis(4), Some(base)).unwrap();
        assert_eq!(link.cycle.as_ref().unwrap().period, Duration::from_millis(4));
        link.detach_dc(1, &mut |_| {});
        let _ = join(&mut link, 1, 4);
        let sent = tick(&mut link, &mut |_| {});
        assert_eq!(link.io.sent[sent][16], 0x0c);
        assert_eq!(link.cycle.as_ref().unwrap().period, Duration::from_millis(50));
    }

    #[test]
    fn reset_link_loss_after_send_is_unconfirmed_not_a_send_failure() {
        let mut link = Link::new(FakeLink::default());
        let (done, result) = mpsc::channel();
        let deadline = Instant::now() + Duration::from_secs(1);
        link.pending = Some((Exchange {
            datagrams: vec![Datagram { cmd: 5, adp: 0x1001, ado: 0x0040, data: vec![b'S'] }],
            timeout: Duration::from_millis(60), deadline, send_by: deadline,
            many: false, cleanup: false, cycle_epoch: None,
        }, done));
        link.schedule(false, 0, &mut |_| {});
        assert_eq!(link.io.sent.len(), 1);
        link.receive_error(NpcapError::MediaDisconnected, &mut |_| {});
        assert_eq!(result.try_recv().unwrap().unwrap_err().kind, "unconfirmed");
    }

    #[test]
    fn dc_overrun_keeps_the_cycle_grid() {
        let mut link = Link::new(FakeLink::default());
        let station = Station { position: 1, address: 0x1001 };
        let period = Duration::from_millis(4);
        let base = Timebase { reference: station, reference_64: true, followers: vec![], sample: dc::Sample { time: 10, sent: Instant::now() } };
        link.attach_dc(station, period, Some(base)).unwrap();
        let cycle = link.cycle.as_mut().unwrap();
        let origin = cycle.next_tick;
        cycle.sent(origin + Duration::from_millis(11));
        assert_eq!(cycle.next_tick, origin + period * 3);
        assert_eq!(json!(cycle.snapshot(0))["missed_ticks"], 2);
    }

    #[test]
    fn cycle_goes_first_and_acyclic_reply_can_cross_a_cycle_and_index_wrap() {
        let mut link = Link::new(FakeLink::default());
        link.index = u8::MAX - 1;
        let result = queue(&mut link, 0x01, Instant::now() + Duration::from_secs(1));
        let added = join(&mut link, 1, 2);
        tick(&mut link, &mut |_| {});
        assert_eq!(link.io.sent.len(), 2);
        assert_eq!(link.io.sent[0][17], 255);
        assert_eq!(link.io.sent[1][17], 16);
        assert_ne!(link.io.sent[0][6..12], link.io.sent[1][6..12]);
        cycle_reply(&mut link, 0, &[(3, 4)], &mut |_| {});
        added.try_recv().unwrap().unwrap();
        assert!(matches!(result.try_recv(), Err(mpsc::TryRecvError::Empty)));

        tick(&mut link, &mut |_| {});
        assert_eq!(link.io.sent.len(), 3);
        assert_eq!(link.io.sent[2][17], 17);
        reply(&mut link, 1, 2);
        let reply_acyclic = result.try_recv().unwrap().unwrap();
        assert_eq!(reply_acyclic[0].wkc, 2);
        assert!(!link.cyclic.is_empty());
        cycle_reply(&mut link, 2, &[(3, 8)], &mut |_| {});
        assert_eq!(json!(link.cycle.unwrap().snapshot(link.frame_stats.cyclic_lost))["cycle_count"], 2);
    }

    #[test]
    fn acyclic_frames_can_use_the_same_gap_but_wait_for_each_others_replies() {
        let mut link = Link::new(FakeLink::default());
        let _ = join(&mut link, 1, 2);
        let first = queue(&mut link, 0x01, Instant::now() + Duration::from_secs(1));
        tick(&mut link, &mut |_| {});
        assert_eq!(link.io.sent.iter().map(|frame| frame[16]).collect::<Vec<_>>(), [0x0C, 0x01]);
        let cycle_tick = link.cycle.as_ref().unwrap().next_tick;
        let second = queue(&mut link, 0x02, Instant::now() + Duration::from_secs(1));
        link.schedule(false, 0, &mut |_| {});
        assert_eq!(link.io.sent.len(), 2);
        reply(&mut link, 1, 1);
        assert_eq!(first.try_recv().unwrap().unwrap()[0].wkc, 1);

        link.schedule(false, 0, &mut |_| {});
        assert_eq!(link.cycle.as_ref().unwrap().next_tick, cycle_tick);
        assert_eq!(link.io.sent[2][16], 0x02);
        reply(&mut link, 2, 1);
        assert_eq!(second.try_recv().unwrap().unwrap()[0].wkc, 1);
    }

    #[test]
    fn late_cycle_replies_keep_inputs_valid_and_do_not_block_acyclic_frames() {
        let mut link = Link::new(FakeLink::default());
        let _ = join(&mut link, 1, 2);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 8)], &mut |_| {});
        let _ = join(&mut link, 2, 2);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 8), (3, 8)], &mut |_| {});
        for position in [1, 2] {
            link.cycle.as_mut().unwrap().set_transition(position, false);
        }
        let initial = json!(link.cycle.as_ref().unwrap().snapshot(link.frame_stats.cyclic_lost));

        for _ in 0..6 {
            let sent = tick(&mut link, &mut |_| {});
            let flight = &mut link.cyclic[0];
            assert!(flight.wire.as_ref().unwrap().deadline > flight.late_after);
            assert_eq!(
                link.cycle.as_ref().unwrap().next_tick - flight.wire.as_ref().unwrap().deadline,
                CYCLE_REPLY_MARGIN,
            );
            flight.late_after = Instant::now() - Duration::from_millis(1);
            let request = queue(&mut link, 0x01, Instant::now() + Duration::from_secs(1));
            link.schedule(false, 0, &mut |_| {});
            assert_eq!(link.io.sent.len(), sent + 2);
            assert!(link.cyclic[0].wire.is_some());
            reply(&mut link, sent + 1, 1);
            assert_eq!(request.try_recv().unwrap().unwrap()[0].wkc, 1);
            cycle_reply(&mut link, sent, &[(3, 8), (3, 8)], &mut |_| {});
        }

        let stats = json!(link.cycle.as_ref().unwrap().snapshot(link.frame_stats.cyclic_lost));
        assert_eq!(stats["late_count"], initial["late_count"].as_u64().unwrap() + 12);
        assert_eq!(stats["timeout_count"], 0);
        assert_eq!(stats["wkc_error_count"], 0);
        assert_eq!(stats["consecutive_errors"], 0);
        assert_eq!(stats["slaves"][0]["input_valid"], true);
        assert_eq!(stats["slaves"][1]["input_valid"], true);

        let sent = tick(&mut link, &mut |_| {});
        link.cyclic[0].late_after = Instant::now() - Duration::from_millis(1);
        cycle_reply(&mut link, sent, &[(2, 8), (3, 8)], &mut |_| {});
        let stats = json!(link.cycle.as_ref().unwrap().snapshot(link.frame_stats.cyclic_lost));
        assert_eq!(stats["late_count"], initial["late_count"].as_u64().unwrap() + 14);
        assert_eq!(stats["wkc_error_count"], 1);
        assert_eq!(stats["consecutive_errors"], 1);
        assert_eq!(stats["slaves"][0]["input_valid"], false);
        assert_eq!(stats["slaves"][1]["input_valid"], true);
    }

    #[test]
    fn missing_cycle_reply_counts_only_after_retirement() {
        let mut link = Link::new(FakeLink::default());
        let _ = join(&mut link, 1, 2);
        let sent = tick(&mut link, &mut |_| {});
        let flight = &mut link.cyclic[0];
        flight.late_after = Instant::now() - Duration::from_millis(1);
        link.schedule(false, 0, &mut |_| {});
        let stats = json!(link.cycle.as_ref().unwrap().snapshot(link.frame_stats.cyclic_lost));
        assert_eq!(stats["timeout_count"], 0);
        assert_eq!(stats["late_count"], 0);

        link.cyclic[0].wire.as_mut().unwrap().deadline = Instant::now();
        link.schedule(false, 0, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 8)], &mut |_| {});
        let stats = json!(link.cycle.as_ref().unwrap().snapshot(link.frame_stats.cyclic_lost));
        assert_eq!(stats["timeout_count"], 1);
        assert_eq!(stats["late_count"], 0);
        assert_eq!(stats["consecutive_errors"], 1);
        assert_eq!(stats["slaves"][0]["input_valid"], false);
        assert_eq!(link.frame_stats.cyclic_sent, 1);
        assert_eq!(link.frame_stats.cyclic_lost, 0);
        assert_eq!(stats["lost_frames"], 0);
    }

    #[test]
    fn expired_queue_and_transmitted_write_are_distinct_and_late_reply_is_retired() {
        let mut link = Link::new(FakeLink::default());
        let expired = queue(&mut link, 0x02, Instant::now());
        link.schedule(false, 0, &mut |_| {});
        assert_eq!(expired.try_recv().unwrap().unwrap_err().kind, "not_sent");
        assert!(link.io.sent.is_empty());

        let written = queue(&mut link, 0x02, Instant::now() + Duration::from_secs(1));
        link.schedule(false, 0, &mut |_| {});
        link.acyclic.as_mut().unwrap().wire.deadline = Instant::now();
        link.schedule(false, 0, &mut |_| {});
        assert_eq!(written.try_recv().unwrap().unwrap_err().kind, "unconfirmed");
        let next = queue(&mut link, 0x02, Instant::now() + Duration::from_secs(1));
        link.schedule(false, 0, &mut |_| {});
        reply(&mut link, 0, 1);
        assert_eq!(link.frame_stats.acyclic_lost, 0);
        assert!(matches!(next.try_recv(), Err(mpsc::TryRecvError::Empty)));
        reply(&mut link, 1, 1);
        assert_eq!(next.try_recv().unwrap().unwrap()[0].wkc, 1);
        assert_eq!(link.io.sent.len(), 2);
        assert_eq!(link.frame_stats.acyclic_sent, 2);
    }

    #[test]
    fn reply_read_before_expiry_is_accepted_after_a_late_wake_up() {
        let mut link = Link::new(FakeLink::default());
        let request = queue(&mut link, 0x02, Instant::now() + Duration::from_secs(1));
        link.schedule(false, 0, &mut |_| {});
        link.acyclic.as_mut().unwrap().wire.deadline = Instant::now();
        reply(&mut link, 0, 1);
        assert_eq!(request.try_recv().unwrap().unwrap()[0].wkc, 1);
        assert_eq!(link.frame_stats.acyclic_lost, 0);
    }

    #[test]
    fn acyclic_wkc_errors_count_unanswered_single_slave_frames_but_not_broadcasts() {
        let mut link = Link::new(FakeLink::default());
        for (index, (cmd, wkc, errors)) in [(0x04, 1, 0), (0x01, 0, 1), (0x05, 2, 2), (0x07, 3, 2)].into_iter().enumerate() {
            let request = queue(&mut link, cmd, Instant::now() + Duration::from_secs(1));
            link.schedule(false, 0, &mut |_| {});
            let mut packet = link.io.sent[index].clone();
            // Slaves increment the address of position and broadcast frames, not a station address.
            if matches!(cmd, 0x01 | 0x07) { packet[18] = 3; }
            packet[28] = wkc;
            link.io.received = Some(packet);
            assert!(link.receive(&mut |_| {}).unwrap());
            link.io.received = None;
            request.try_recv().unwrap().unwrap();
            assert_eq!(link.frame_stats.acyclic_wkc_errors, errors, "{cmd:#04x}");
        }
        assert_eq!(link.frame_stats.acyclic_lost, 0);
    }

    #[test]
    fn frame_statistics_clear_without_sending_or_stopping_cycle() {
        let mut link = Link::new(FakeLink::default());
        let _ = join(&mut link, 1, 2);
        let sent = tick(&mut link, &mut |_| {});
        link.cyclic[0].late_after = Instant::now() - Duration::from_millis(1);
        cycle_reply(&mut link, sent, &[(2, 8)], &mut |_| {});
        link.cycle.as_mut().unwrap().next_tick -= Duration::from_millis(150);
        link.schedule(false, 0, &mut |_| {});
        link.cyclic[0].wire.as_mut().unwrap().deadline = Instant::now();
        link.schedule(false, 0, &mut |_| {});

        let request = queue(&mut link, 0x01, Instant::now() + Duration::from_secs(1));
        link.schedule(false, 0, &mut |_| {});
        link.acyclic.as_mut().unwrap().wire.deadline = Instant::now();
        link.schedule(false, 0, &mut |_| {});
        assert!(request.try_recv().unwrap().is_err());
        reply(&mut link, sent + 2, 1);

        let before = json!(link.cycle.as_ref().unwrap().snapshot(link.frame_stats.cyclic_lost));
        for key in ["wkc_error_count", "missed_ticks", "max_jitter_us", "timeout_count", "late_count", "lost_frames"] {
            assert!(before[key].as_u64().unwrap() > 0, "{key}");
        }
        let sent_count = link.io.sent.len();
        let mut cleared = None;
        link.clear_frame_stats(&mut |event| {
            if let CycleEvent::Snapshot(snapshot) = event { cleared = Some(json!(snapshot)); }
        });
        let after = cleared.unwrap();
        assert_eq!(after["cycle_count"], before["cycle_count"]);
        for key in ["wkc_error_count", "missed_ticks", "timeout_count", "late_count", "lost_frames"] {
            assert_eq!(after[key], 0, "{key}");
        }
        assert!(after["max_jitter_us"].is_null());
        assert_eq!(after["slaves"][0]["wkc_errors"], 0);
        assert_eq!(json!(link.frame_stats), json!(FrameStats::default()));
        assert_eq!(link.io.sent.len(), sent_count);
        assert_eq!(active(&link), [1]);
    }

    #[test]
    fn frame_statistics_count_io_errors_separately_from_sent_and_lost() {
        let mut link = Link::new(FakeLink::default());
        link.io.send_error = true;
        let request = queue(&mut link, 0x01, Instant::now() + Duration::from_secs(1));
        link.schedule(false, 0, &mut |_| {});
        assert!(request.try_recv().unwrap().is_err());
        let _ = join(&mut link, 1, 2);
        link.send_cycle(&mut |_| {});
        assert_eq!(link.frame_stats.tx_errors, 2);
        assert_eq!(link.frame_stats.cyclic_sent, 0);
        assert_eq!(link.frame_stats.acyclic_sent, 0);
        assert_eq!(link.frame_stats.cyclic_lost, 0);
        assert_eq!(link.frame_stats.acyclic_lost, 0);
        link.io.receive_error = true;
        let error = link.receive(&mut |_| {}).unwrap_err();
        link.receive_error(error, &mut |_| {});
        assert_eq!(link.frame_stats.rx_errors, 1);
        link.clear_frame_stats(&mut |_| {});
        assert_eq!(json!(link.frame_stats), json!(FrameStats::default()));
    }

    #[test]
    fn membership_and_outputs_change_at_the_tick_and_reentry_clears_outputs() {
        let mut link = Link::new(FakeLink::default());
        let join_result = join(&mut link, 2, 4);
        assert!(active(&link).is_empty());
        assert!(matches!(join_result.try_recv(), Err(mpsc::TryRecvError::Empty)));
        let sent = tick(&mut link, &mut |_| {});
        assert_eq!(active(&link), [2]);
        assert_eq!(&link.io.sent[sent][26..30], &[0; 4]);
        cycle_reply(&mut link, sent, &[(3, 4)], &mut |_| {});
        join_result.try_recv().unwrap().unwrap();
        link.cycle.as_mut().unwrap().set_transition(2, false);

        let (done, output) = mpsc::channel();
        let cycle = link.cycle.as_mut().unwrap();
        cycle.queue_output(2, OutputUpdate::Full(vec![0x12, 0x34]), done);
        assert_eq!(json!(cycle.snapshot(0))["slaves"][0]["outputs"], "0000");
        let sent = tick(&mut link, &mut |_| {});
        assert_eq!(&link.io.sent[sent][26..30], &[0x12, 0x34, 0, 0]);
        cycle_reply(&mut link, sent, &[(2, 8)], &mut |_| {});
        assert!(matches!(output.try_recv(), Err(mpsc::TryRecvError::Empty)));
        assert_eq!(json!(link.cycle.as_ref().unwrap().snapshot(link.frame_stats.cyclic_lost))["slaves"][0]["input_valid"], false);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 8)], &mut |_| {});
        assert_eq!(output.try_recv().unwrap().unwrap(), (3, vec![0x12, 0x34]));

        let (done, left) = mpsc::channel();
        link.cycle.as_mut().unwrap().pending = Some(Boundary::Leave(2, done));
        assert_eq!(active(&link), [2]);
        let sent = tick(&mut link, &mut |_| {});
        assert_eq!(link.io.sent.len(), sent);
        left.try_recv().unwrap().unwrap();
        assert!(link.cycle.is_none());
        let _ = join(&mut link, 2, 4);
        let sent = tick(&mut link, &mut |_| {});
        assert_eq!(&link.io.sent[sent][26..30], &[0; 4]);
    }

    #[test]
    fn output_entries_merge_into_queued_image_and_wait_for_valid_wkc() {
        let mut link = Link::new(FakeLink::default());
        let joined = join(&mut link, 2, 4);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 8)], &mut |_| {});
        joined.try_recv().unwrap().unwrap();

        let cycle = link.cycle.as_mut().unwrap();
        let (done, whole) = mpsc::channel();
        cycle.queue_output(2, OutputUpdate::Full(vec![0xa5, 0x5a]), done);
        let (done, crossing) = mpsc::channel();
        cycle.queue_output(2, OutputUpdate::Entry { bit_offset: 5, bit_length: 8, value: 0x96 }, done);
        let (done, adjacent) = mpsc::channel();
        cycle.queue_output(2, OutputUpdate::Entry { bit_offset: 0, bit_length: 3, value: 2 }, done);

        for (bit_offset, bit_length, value, kind) in [(15, 2, 0, "output_length"), (0, 3, 8, "invalid")] {
            let (done, result) = mpsc::channel();
            cycle.queue_output(2, OutputUpdate::Entry { bit_offset, bit_length, value }, done);
            assert_eq!(result.try_recv().unwrap().unwrap_err().kind, kind);
        }
        assert_eq!(json!(cycle.snapshot(0))["slaves"][0]["outputs"], "0000");

        let sent = tick(&mut link, &mut |_| {});
        assert_eq!(&link.io.sent[sent][26..30], &[0xc2, 0x52, 0, 0]);
        cycle_reply(&mut link, sent, &[(2, 8)], &mut |_| {});
        for result in [&whole, &crossing, &adjacent] {
            assert!(matches!(result.try_recv(), Err(mpsc::TryRecvError::Empty)));
        }
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 8)], &mut |_| {});
        assert_eq!(whole.try_recv().unwrap().unwrap(), (3, vec![0xa5, 0x5a]));
        assert_eq!(crossing.try_recv().unwrap().unwrap(), (3, vec![0xc5, 0x52]));
        assert_eq!(adjacent.try_recv().unwrap().unwrap(), (3, vec![0xc2, 0x52]));
    }

    fn join_curve_station(link: &mut Link<FakeLink>) {
        use crate::pdo::{DirectionLayout, LayoutSource, PdoEntry};
        let _ = join(link, 2, 2);
        let Some(Boundary::Join(station, _, _)) = &mut link.cycle.as_mut().unwrap().pending else { panic!() };
        let layout = Arc::make_mut(&mut station.layout);
        layout.input = Some(DirectionLayout {
            sm: 3, sm_start_address: 0, sm_control: 0, byte_length: 1, source: LayoutSource::Coe,
            entries: vec![PdoEntry { pdo_index: 0x1a00, index: 0x6000, subindex: 1, bit_length: 8, bit_offset: 0 }],
        });
        layout.output = layout.input.clone();
    }

    #[test]
    fn curve_selection_preserves_adjacent_rounds_without_a_gap() {
        let mut link = Link::new(FakeLink::default());
        join_curve_station(&mut link);
        let variable = |direction| CurveVariable {
            position: 2, direction, index: 0x6000, subindex: 1, bit_offset: 0,
        };
        let mut batches = Vec::new();
        let mut events = |event| {
            if let CycleEvent::Curve(batch) = event { batches.push(batch); }
        };
        link.set_curve(Recorder::new(1, vec![variable(curve::Direction::Tx)]).unwrap(), &mut events);
        let initial = tick(&mut link, &mut events);
        cycle_reply(&mut link, initial, &[(3, 8)], &mut events);
        let sent = tick(&mut link, &mut events);
        let first = link.cyclic[0].sent;
        link.io.sent[sent][27] = 31;
        cycle_reply(&mut link, sent, &[(3, 8)], &mut events);

        link.set_curve(Recorder::new(2, vec![variable(curve::Direction::Tx), variable(curve::Direction::Rx)]).unwrap(), &mut events);
        let sent = tick(&mut link, &mut events);
        link.cyclic[0].sent = first + link.cycle.as_ref().unwrap().period;
        link.io.sent[sent][27] = 32;
        cycle_reply(&mut link, sent, &[(3, 8)], &mut events);
        link.set_curve(None, &mut events);

        assert_eq!(batches.len(), 2);
        let (a, b) = (&batches[0], &batches[1]);
        assert_eq!((a.revision, b.revision), (1, 2));
        assert_eq!((a.data.len(), b.data.len()), (2 * 17, 25));
        let before = &a.data[17..];
        let after = &b.data[..];
        let time = |row: &[u8]| u64::from_le_bytes(row[..8].try_into().unwrap());
        assert_eq!(a.anchor_us, b.anchor_us);
        assert_eq!(time(after) - time(before), a.period_us);
        assert_eq!((before[9], after[9]), (31, 32));
        assert_eq!((before[8], after[8]), (0b01, 0b11));
    }

    #[test]
    fn curve_keeps_invalid_rows_and_flushes_before_station_fault() {
        let mut link = Link::new(FakeLink::default());
        join_curve_station(&mut link);
        link.curve = Recorder::new(7, vec![CurveVariable {
            position: 2, direction: curve::Direction::Tx, index: 0x6000, subindex: 1, bit_offset: 4,
        }, CurveVariable {
            position: 2, direction: curve::Direction::Rx, index: 0x6000, subindex: 1, bit_offset: 0,
        }]).unwrap();
        let mut observed = Vec::new();
        let mut events = |e| observed.push(e);
        for (round, status) in [(3, 8), (3, 8), (2, 8), (3, 4)].into_iter().enumerate() {
            if round == 1 {
                let (done, _) = mpsc::channel();
                link.cycle.as_mut().unwrap().queue_output(2, OutputUpdate::Full(vec![0x53]), done);
            }
            let sent = tick(&mut link, &mut events);
            link.cycle.as_mut().unwrap().set_transition(2, false);
            link.io.sent[sent][27] = 0xFE;
            cycle_reply(&mut link, sent, &[status], &mut events);
        }
        let index = observed.iter().position(|e| matches!(e, CycleEvent::Fault { .. })).unwrap();
        let CycleEvent::Curve(batch) = &observed[index - 1] else { panic!() };
        assert_eq!(batch.fault, Some(2));
        assert_eq!(batch.revision, 7);
        assert_eq!(batch.data.len(), 4 * 25);
        assert_eq!(batch.data[8], 0x83);
        assert_eq!(batch.data[9], 0xFE);
        assert_eq!(batch.data[25 + 17], 0x53);
        assert_eq!(batch.data[2 * 25 + 8], 0);
        assert_eq!(batch.data[3 * 25 + 8], 0);
        assert!(link.curve.is_none());
    }

    #[test]
    fn no_curve_events_without_variables() {
        let mut link = Link::new(FakeLink::default());
        link.curve = Recorder::new(1, vec![]).unwrap();
        let _ = join(&mut link, 1, 2);
        let mut events = |event| assert!(!matches!(event, CycleEvent::Curve(_)));
        let sent = tick(&mut link, &mut events);
        cycle_reply(&mut link, sent, &[(3, 8)], &mut events);
        link.stop_cycle(&mut events);
    }

    #[test]
    fn one_station_fault_leaves_other_stations_running_and_reads_al_status() {
        let mut link = Link::new(FakeLink::default());
        let _ = join(&mut link, 1, 2);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 4)], &mut |_| {});
        let _ = join(&mut link, 3, 2);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 4), (3, 4)], &mut |_| {});
        assert_eq!(active(&link), [1, 3]);
        link.cycle.as_mut().unwrap().set_transition(1, false);
        link.cycle.as_mut().unwrap().set_transition(3, false);

        let mut observed = Vec::new();
        let mut events = |event| observed.push(event);
        let sent = tick(&mut link, &mut events);
        cycle_reply(&mut link, sent, &[(3, 8), (0, 1)], &mut events);
        assert_eq!(active(&link), [1]);
        link.schedule(false, 0, &mut events);
        let mut packet = link.io.sent[sent + 1].clone();
        assert_eq!(&packet[18..22], &[3, 0x10, 0x30, 1]);
        assert_eq!(&packet[32..36], &[3, 0x10, 0x34, 1]);
        packet[26] = 1;
        packet[28] = 1;
        packet[42] = 1;
        link.io.received = Some(packet);
        link.receive(&mut events).unwrap();
        link.io.received = None;
        assert!(matches!(&observed[..], [
            CycleEvent::Fault { reason: "al_state", positions },
            CycleEvent::Members { period_ms: Some(50), positions: remaining },
            CycleEvent::SlavesChanged(status),
        ] if positions == &[3] && remaining == &[1] && status[0].position == 3 && status[0].al_status == 1));
    }

    #[test]
    fn transition_suppresses_station_faults_and_missing_frames_stop_the_cycle() {
        let mut link = Link::new(FakeLink::default());
        let _ = join(&mut link, 1, 2);
        let mut faults = Vec::new();
        let mut events = |event| {
            if let CycleEvent::Fault { reason, positions } = event {
                faults.push((reason, positions));
            }
        };
        for _ in 0..6 {
            let sent = tick(&mut link, &mut events);
            cycle_reply(&mut link, sent, &[(0, 0x14)], &mut events);
            assert_eq!(active(&link), [1]);
        }
        link.cycle.as_mut().unwrap().set_transition(1, false);
        for round in 0..5 {
            tick(&mut link, &mut events);
            link.cyclic[0].wire.as_mut().unwrap().deadline = Instant::now();
            link.schedule(false, 0, &mut events);
            assert_eq!(link.cycle.is_some(), round < 4);
        }
        assert_eq!(faults, [("timeout", vec![])]);
    }

    #[test]
    fn wkc_streak_is_per_station_and_excess_wkc_is_immediate() {
        let mut link = Link::new(FakeLink::default());
        let _ = join(&mut link, 1, 2);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 4)], &mut |_| {});
        let _ = join(&mut link, 2, 2);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 4), (3, 4)], &mut |_| {});
        for position in [1, 2] {
            link.cycle.as_mut().unwrap().set_transition(position, false);
        }
        tick(&mut link, &mut |_| {});
        assert_eq!(link.cyclic.len(), 1);
        link.cyclic[0].wire.as_mut().unwrap().deadline = Instant::now();
        link.schedule(false, 0, &mut |_| {});
        let stats = json!(link.cycle.as_ref().unwrap().snapshot(link.frame_stats.cyclic_lost));
        assert_eq!(stats["timeout_count"], 2);
        assert_eq!(stats["lost_frames"], 1);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 8), (3, 8)], &mut |_| {});
        for trial in 0..5 {
            let sent = tick(&mut link, &mut |_| {});
            cycle_reply(&mut link, sent, &[(2, 8), (3, 8)], &mut |_| {});
            assert_eq!(active(&link).contains(&1), trial < 4);
        }
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(4, 8)], &mut |_| {});
        assert!(link.cycle.is_none());
    }

    #[test]
    fn cycle_stats_report_period_and_skipped_ticks() {
        let mut cycle = Cycle::new(Duration::from_millis(2));
        let start = cycle.next_tick;
        cycle.sent(start);
        let stats = json!(cycle.snapshot(0));
        assert_eq!(stats["period_us"], 2000);
        assert_eq!(stats["missed_ticks"], 0);
        assert!(stats["max_jitter_us"].is_null());

        let late = start + Duration::from_millis(6);
        cycle.sent(late);
        let stats = json!(cycle.snapshot(0));
        assert_eq!(stats["missed_ticks"], 2);
        assert_eq!(stats["cycle_count"], 2);
        assert_eq!(stats["max_jitter_us"], 4000);
        assert_eq!(cycle.next_tick, late + Duration::from_millis(2));
    }

    #[test]
    fn jitter_uses_only_the_last_five_seconds() {
        let mut cycle = Cycle::new(Duration::from_millis(2));
        let start = Instant::now() - Duration::from_secs(6);
        cycle.next_tick = start;
        cycle.sent(start);
        cycle.sent(start + Duration::from_millis(6));
        let expired = json!(cycle.snapshot(0));
        assert!(expired["max_jitter_us"].is_null());
        // Subsequent sends evict the old spike; recent intervals have deviations 0 and 1000 µs.
        for millis in (8..=6000).step_by(2) {
            cycle.sent(start + Duration::from_millis(millis));
        }
        cycle.sent(start + Duration::from_millis(6003));
        let stats = json!(cycle.snapshot(0));
        assert_eq!(stats["max_jitter_us"], 1000);
        cycle.clear_stats();
        cycle.sent(start + Duration::from_millis(6007));
        cycle.sent(start + Duration::from_millis(6009));
        let stats = json!(cycle.snapshot(0));
        assert_eq!(stats["max_jitter_us"], 2000);
    }

    #[test]
    fn short_cycle_scales_late_threshold_to_half_period() {
        let mut link = Link::new(FakeLink::default());
        link.cycle = Some(Cycle::new(Duration::from_millis(2)));
        let _ = join(&mut link, 1, 2);
        let before = Instant::now();
        tick(&mut link, &mut |_| {});
        let late_after = link.cyclic[0].late_after;
        assert!(late_after >= before + Duration::from_millis(1));
        assert!(late_after <= Instant::now() + Duration::from_millis(1));
    }

    #[test]
    fn split_frames_keep_station_pairs_together_and_wait_for_each_frame() {
        let mut link = Link::new(FakeLink::default());
        let _ = join(&mut link, 1, MAX_STATION_DATA as u16);
        let sent = tick(&mut link, &mut |_| {});
        cycle_reply(&mut link, sent, &[(3, 4)], &mut |_| {});
        let joined = join(&mut link, 2, 2);
        let sent = tick(&mut link, &mut |_| {});
        assert_eq!(link.io.sent.len() - sent, 2);
        assert_eq!(link.io.sent[sent].len(), frame::MAX_PAYLOAD + 16);
        assert_eq!(link.cyclic[0].positions, [1]);
        assert_eq!(link.cyclic[1].positions, [2]);
        cycle_reply(&mut link, sent + 1, &[(3, 4)], &mut |_| {});
        assert!(matches!(joined.try_recv(), Err(mpsc::TryRecvError::Empty)));
        cycle_reply(&mut link, sent, &[(3, 4)], &mut |_| {});
        joined.try_recv().unwrap().unwrap();
    }
}

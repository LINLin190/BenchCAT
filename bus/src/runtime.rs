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
const CYCLE_TIMEOUT: Duration = Duration::from_millis(2);
const REPORT_INTERVAL: Duration = Duration::from_millis(100);
const BRD: u8 = 0x07;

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
}

pub trait FrameExchange {
    fn exchange(&mut self, request: Exchange) -> Result<Vec<Reply>, TransportError>;
}

type ResultSender<T> = Sender<Result<T, TransportError>>;

enum Command {
    Exchange(Exchange, ResultSender<Vec<Reply>>),
    Open(String, ResultSender<()>),
    Close(ResultSender<()>),
    CycleStart(Duration, u64, ResultSender<()>),
    CycleStop(u64, ResultSender<()>),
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
                    move || match run(receiver, &thread_client, &timer, events) {
                        Ok(late) if late != 0 => eprintln!("EtherCAT late replies: {late}"),
                        Err(error) => eprintln!("EtherCAT bus: {error}"),
                        _ => {}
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

    pub fn cycle_start(&self, period: Duration, epoch: u64) -> Result<(), TransportError> {
        self.request(|done| Command::CycleStart(period, epoch, done))
    }

    pub fn cycle_stop(&self, epoch: u64) -> Result<(), TransportError> {
        self.request(|done| Command::CycleStop(epoch, done))
    }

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
    TransportError::failed("被动发现通道不可用，请重新连接网卡")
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
) -> io::Result<u64> {
    if unsafe { timeBeginPeriod(1) } != 0 {
        return Err(io::Error::other("timeBeginPeriod(1) failed"));
    }
    let _resolution = TimerResolution;
    let mut link: Option<(Link<Handle>, HANDLE)> = None;
    let mut late = 0;
    let mut cycle_epoch = 0;
    loop {
        while let Ok(command) = commands.try_recv() {
            match command {
                Command::Open(adapter, done) => {
                    if let Some((old, _)) = link.take() {
                        late += old.late_replies;
                        events(CycleEvent::Clear);
                    }
                    let result = (|| {
                        let mut io = Handle::open(&adapter).map_err(|err| {
                            TransportError::pcap(err, "无法打开 EtherCAT 被动发现通道")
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
                    if let Some((old, _)) = link.take() {
                        late += old.late_replies;
                        events(CycleEvent::Clear);
                    }
                    let _ = done.send(Ok(()));
                }
                Command::Exchange(request, done) => match &mut link {
                    Some((link, _)) => link.pending = Some((request, done)),
                    None => {
                        let _ = done.send(Err(bus_closed()));
                    }
                },
                Command::CycleStart(period, epoch, done) => {
                    let result = if epoch != cycle_epoch || client.is_closing() {
                        Err(TransportError::not_sent())
                    } else if let Some((link, _)) = &mut link {
                        link.stop_cycle();
                        events(CycleEvent::Clear);
                        link.cycle = Some(Cycle::new(period));
                        Ok(())
                    } else {
                        Err(bus_closed())
                    };
                    let _ = done.send(result);
                }
                Command::CycleStop(epoch, done) => {
                    cycle_epoch = epoch;
                    if let Some((link, _)) = &mut link {
                        link.stop_cycle();
                    }
                    events(CycleEvent::Clear);
                    let _ = done.send(Ok(()));
                }
                Command::Shutdown => {
                    return Ok(late + link.map_or(0, |(link, _)| link.late_replies))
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
                    active.schedule(client.is_closing(), &mut events);
                    deadline = active.deadline();
                    capture_event = Some(*capture);
                }
                Err(error) => {
                    active.receive_error(error, &mut events);
                    late += active.late_replies;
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

#[derive(Clone, Copy, Default, Serialize)]
pub struct CycleStats {
    cycle_count: u64,
    timeout_count: u64,
    wkc_error_count: u64,
    consecutive_errors: u64,
    last_interval_us: u64,
    max_interval_us: u64,
}

pub enum CycleEvent {
    Snapshot(CycleStats),
    Fault(&'static str),
    Clear,
}

struct CycleDatagram {
    datagram: Datagram,
    expected_wkc: Option<u16>,
}

struct Cycle {
    datagrams: Vec<CycleDatagram>,
    period: Duration,
    next_tick: Instant,
    next_report: Instant,
    last_send: Option<Instant>,
    stats: CycleStats,
}

impl Cycle {
    fn new(period: Duration) -> Self {
        let now = Instant::now();
        Self {
            datagrams: vec![CycleDatagram {
                datagram: Datagram {
                    cmd: BRD,
                    adp: 0,
                    ado: 0x0130,
                    data: vec![0; 2],
                },
                expected_wkc: None,
            }],
            period,
            next_tick: now,
            next_report: now + REPORT_INTERVAL,
            last_send: None,
            stats: CycleStats::default(),
        }
    }

    fn record(&mut self, replies: Option<Vec<Reply>>) -> Option<&'static str> {
        let Some(replies) = replies else {
            self.stats.timeout_count += self.datagrams.len() as u64;
            self.stats.consecutive_errors += 1;
            return (self.stats.consecutive_errors == 5).then_some("timeout");
        };
        let mut errors = 0;
        for (entry, reply) in self.datagrams.iter_mut().zip(replies) {
            // For the T1 broadcast, each traversed slave should contribute one WKC.
            if entry.datagram.cmd == BRD {
                let traversed = reply.adp.wrapping_sub(entry.datagram.adp);
                if reply.wkc == 0 || reply.wkc != traversed {
                    errors += 1;
                    continue;
                }
            }
            if reply.wkc != *entry.expected_wkc.get_or_insert(reply.wkc) {
                errors += 1;
            }
        }
        self.stats.wkc_error_count += errors;
        self.stats.consecutive_errors = if errors == 0 {
            0
        } else {
            self.stats.consecutive_errors + 1
        };
        (self.stats.consecutive_errors == 5).then_some("wkc_mismatch")
    }
}

struct InFlight {
    frame: Vec<u8>,
    deadline: Instant,
}

struct Acyclic {
    wire: InFlight,
    request: Exchange,
    done: ResultSender<Vec<Reply>>,
}

pub(crate) struct Link<T> {
    pub(crate) io: T,
    identity: u64,
    index: u8,
    pending: Option<(Exchange, ResultSender<Vec<Reply>>)>,
    acyclic: Option<Acyclic>,
    cyclic: Option<InFlight>,
    cycle: Option<Cycle>,
    retired: VecDeque<Vec<u8>>,
    late_replies: u64,
}

impl<T: PacketIo> Link<T> {
    pub(crate) fn new(io: T) -> Self {
        Self {
            io,
            identity: RandomState::new().build_hasher().finish(),
            index: FIRST_INDEX - 1,
            pending: None,
            acyclic: None,
            cyclic: None,
            cycle: None,
            retired: VecDeque::new(),
            late_replies: 0,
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

    fn retire(&mut self, wire: InFlight) {
        if self.retired.len() == 256 {
            self.retired.pop_front();
        }
        self.retired.push_back(wire.frame);
    }

    fn stop_cycle(&mut self) {
        self.cycle = None;
        if let Some(wire) = self.cyclic.take() {
            self.retire(wire);
        }
    }

    fn cycle_result(&mut self, replies: Option<Vec<Reply>>, events: &mut impl FnMut(CycleEvent)) {
        let cycle = self.cycle.as_mut().unwrap();
        if let Some(reason) = cycle.record(replies) {
            events(CycleEvent::Fault(reason));
            self.stop_cycle();
        }
    }

    fn schedule(&mut self, closing: bool, events: &mut impl FnMut(CycleEvent)) {
        let now = Instant::now();
        if self
            .cyclic
            .as_ref()
            .is_some_and(|wire| now >= wire.deadline)
        {
            let wire = self.cyclic.take().unwrap();
            self.retire(wire);
            self.cycle_result(None, events);
        }
        if self
            .acyclic
            .as_ref()
            .is_some_and(|flight| now >= flight.wire.deadline)
        {
            let flight = self.acyclic.take().unwrap();
            self.retire(flight.wire);
            let _ = flight.done.send(Err(flight.request.timeout_error()));
        }
        if self
            .cycle
            .as_ref()
            .is_some_and(|cycle| now >= cycle.next_tick)
        {
            self.send_cycle(events);
        }
        if let Some(cycle) = &mut self.cycle {
            if now >= cycle.next_report {
                events(CycleEvent::Snapshot(cycle.stats));
                cycle.next_report = now + REPORT_INTERVAL;
            }
        }
        if self.pending.as_ref().is_some_and(|(request, _)| {
            Instant::now() >= request.send_by || closing && !request.cleanup
        }) {
            let (_, done) = self.pending.take().unwrap();
            let _ = done.send(Err(TransportError::not_sent()));
        }
        if self.acyclic.is_none() {
            if let Some((request, done)) = self.pending.take() {
                self.send_acyclic(request, done);
            }
        }
    }

    fn send_cycle(&mut self, events: &mut impl FnMut(CycleEvent)) {
        let datagrams: Vec<_> = self
            .cycle
            .as_ref()
            .unwrap()
            .datagrams
            .iter()
            .map(|entry| entry.datagram.clone())
            .collect();
        let frame = self.encode(&datagrams).expect("invalid cycle datagrams");
        let sent = Instant::now();
        if let Err(error) = self.io.send(&frame) {
            events(CycleEvent::Fault(link_reason(&error)));
            self.stop_cycle();
            return;
        }
        let cycle = self.cycle.as_mut().unwrap();
        let now = Instant::now();
        let candidate = cycle.next_tick + cycle.period;
        cycle.next_tick = if candidate > now {
            candidate
        } else {
            now + cycle.period
        };
        cycle.stats.cycle_count += 1;
        if let Some(last) = cycle.last_send.replace(sent) {
            cycle.stats.last_interval_us = (sent - last).as_micros() as u64;
            cycle.stats.max_interval_us = cycle
                .stats
                .max_interval_us
                .max(cycle.stats.last_interval_us);
        }
        self.cyclic = Some(InFlight {
            frame,
            deadline: (sent + CYCLE_TIMEOUT).min(cycle.next_tick),
        });
    }

    fn send_acyclic(&mut self, request: Exchange, done: ResultSender<Vec<Reply>>) {
        let result = (|| {
            let frame = self.encode(&request.datagrams)?;
            let sent = Instant::now();
            if self
                .cycle
                .as_ref()
                .is_some_and(|cycle| sent >= cycle.next_tick)
            {
                return Ok(None);
            }
            if sent >= request.send_by {
                return Err(TransportError::not_sent());
            }
            self.io
                .send(&frame)
                .map_err(|error| TransportError::pcap(error, request.send_context()))?;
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
            Ok(None) => self.pending = Some((request, done)),
            Err(error) => {
                let _ = done.send(Err(error));
            }
        }
    }

    fn receive(&mut self, events: &mut impl FnMut(CycleEvent)) -> Result<bool, NpcapError> {
        let Some(packet) = self.io.next_packet()? else {
            return Ok(false);
        };
        // A request still in flight has not been expired by `schedule`, so its
        // reply is accepted; replies to expired requests match `retired`.
        if let Some(replies) = self
            .cyclic
            .as_ref()
            .and_then(|wire| frame::match_reply(packet, &wire.frame))
        {
            self.cyclic = None;
            self.cycle_result(Some(replies), events);
        } else if let Some(replies) = self
            .acyclic
            .as_ref()
            .and_then(|flight| frame::match_reply(packet, &flight.wire.frame))
        {
            let flight = self.acyclic.take().unwrap();
            let _ = flight.done.send(Ok(replies));
        } else if self
            .retired
            .iter()
            .rev()
            .any(|wire| frame::match_reply(packet, wire).is_some())
        {
            self.late_replies += 1;
        }
        Ok(true)
    }

    fn receive_error(&mut self, error: NpcapError, events: &mut impl FnMut(CycleEvent)) {
        if self.cycle.is_some() {
            events(CycleEvent::Fault(link_reason(&error)));
        }
        if let Some(flight) = self.acyclic.take() {
            let _ = flight.done.send(Err(TransportError::pcap(
                error,
                flight.request.receive_context(),
            )));
        } else if let Some((request, done)) = self.pending.take() {
            let _ = done.send(Err(TransportError::pcap(error, request.receive_context())));
        }
    }

    fn deadline(&self) -> Option<Instant> {
        let cycle = self
            .cycle
            .as_ref()
            .map(|cycle| cycle.next_tick.min(cycle.next_report));
        [
            cycle,
            self.cyclic.as_ref().map(|wire| wire.deadline),
            self.acyclic.as_ref().map(|flight| flight.wire.deadline),
            self.pending.as_ref().map(|(request, _)| request.send_by),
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
            "发送 EtherCAT 读帧失败"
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
            let Datagram { cmd, ado, .. } = self.datagrams[0];
            format!("EtherCAT 0x{cmd:02X} 0x{ado:04X} 响应超时（无匹配帧）")
        };
        let writes = self
            .datagrams
            .iter()
            .any(|d| matches!(d.cmd, 0x02 | 0x03 | 0x05 | 0x06 | 0x08 | 0x09 | 0x0B..=0x0E));
        TransportError {
            kind: if writes { "unconfirmed" } else { "no_response" },
            message,
        }
    }
}

#[cfg(test)]
impl<T: PacketIo> FrameExchange for Link<T> {
    fn exchange(&mut self, request: Exchange) -> Result<Vec<Reply>, TransportError> {
        let (done, result) = mpsc::channel();
        self.pending = Some((request, done));
        loop {
            self.schedule(false, &mut |_| {});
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

    #[derive(Default)]
    struct FakeLink {
        sent: Vec<Vec<u8>>,
        received: Option<Vec<u8>>,
    }

    impl PacketIo for FakeLink {
        fn send(&mut self, frame: &[u8]) -> Result<(), NpcapError> {
            self.sent.push(frame.to_vec());
            Ok(())
        }

        fn next_packet(&mut self) -> Result<Option<&[u8]>, NpcapError> {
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

    #[test]
    fn cycle_goes_first_and_acyclic_reply_can_cross_a_cycle_and_index_wrap() {
        let mut link = Link::new(FakeLink::default());
        link.index = u8::MAX - 1;
        // Use the same datagram for both lanes so only source/index distinguish them.
        let result = queue(&mut link, BRD, Instant::now() + Duration::from_secs(1));
        link.cycle = Some(Cycle::new(Duration::from_millis(4)));
        link.schedule(false, &mut |_| {});
        assert_eq!(link.io.sent.len(), 2);
        assert_eq!(link.io.sent[0][17], 255);
        assert_eq!(link.io.sent[1][17], 16);
        assert_ne!(link.io.sent[0][6..12], link.io.sent[1][6..12]);
        link.cyclic.as_mut().unwrap().deadline = Instant::now() + Duration::from_secs(1);
        reply(&mut link, 0, 3);
        assert!(matches!(result.try_recv(), Err(mpsc::TryRecvError::Empty)));

        link.cycle.as_mut().unwrap().next_tick = Instant::now();
        link.schedule(false, &mut |_| {});
        assert_eq!(link.io.sent.len(), 3);
        assert_eq!(link.io.sent[2][17], 17);
        link.cyclic.as_mut().unwrap().deadline = Instant::now() + Duration::from_secs(1);
        reply(&mut link, 1, 2);
        let reply_acyclic = result.try_recv().unwrap().unwrap();
        assert_eq!(reply_acyclic[0].wkc, 2);
        assert!(link.cyclic.is_some());
        reply(&mut link, 2, 3);
        assert_eq!(link.cycle.unwrap().stats.cycle_count, 2);
    }

    #[test]
    fn acyclic_frames_can_use_the_same_gap_but_wait_for_each_others_replies() {
        let mut link = Link::new(FakeLink::default());
        link.cycle = Some(Cycle::new(Duration::from_millis(50)));
        let first = queue(&mut link, 0x01, Instant::now() + Duration::from_secs(1));
        link.schedule(false, &mut |_| {});
        assert_eq!(link.io.sent.iter().map(|frame| frame[16]).collect::<Vec<_>>(), [BRD, 0x01]);
        let cycle_tick = link.cycle.as_ref().unwrap().next_tick;
        let second = queue(&mut link, 0x02, Instant::now() + Duration::from_secs(1));
        link.schedule(false, &mut |_| {});
        assert_eq!(link.io.sent.len(), 2);
        reply(&mut link, 1, 1);
        assert_eq!(first.try_recv().unwrap().unwrap()[0].wkc, 1);

        link.schedule(false, &mut |_| {});
        assert_eq!(link.cycle.as_ref().unwrap().next_tick, cycle_tick);
        assert_eq!(link.io.sent[2][16], 0x02);
        reply(&mut link, 2, 1);
        assert_eq!(second.try_recv().unwrap().unwrap()[0].wkc, 1);
    }

    #[test]
    fn expired_queue_and_transmitted_write_are_distinct_and_late_reply_is_retired() {
        let mut link = Link::new(FakeLink::default());
        let expired = queue(&mut link, 0x02, Instant::now());
        link.schedule(false, &mut |_| {});
        assert_eq!(expired.try_recv().unwrap().unwrap_err().kind, "not_sent");
        assert!(link.io.sent.is_empty());

        let written = queue(&mut link, 0x02, Instant::now() + Duration::from_secs(1));
        link.schedule(false, &mut |_| {});
        link.acyclic.as_mut().unwrap().wire.deadline = Instant::now();
        link.schedule(false, &mut |_| {});
        assert_eq!(written.try_recv().unwrap().unwrap_err().kind, "unconfirmed");
        let next = queue(&mut link, 0x02, Instant::now() + Duration::from_secs(1));
        link.schedule(false, &mut |_| {});
        reply(&mut link, 0, 1);
        assert_eq!(link.late_replies, 1);
        assert!(matches!(next.try_recv(), Err(mpsc::TryRecvError::Empty)));
        reply(&mut link, 1, 1);
        assert_eq!(next.try_recv().unwrap().unwrap()[0].wkc, 1);
        assert_eq!(link.io.sent.len(), 2);
    }

    #[test]
    fn reply_read_before_expiry_is_accepted_after_a_late_wake_up() {
        let mut link = Link::new(FakeLink::default());
        let request = queue(&mut link, 0x02, Instant::now() + Duration::from_secs(1));
        link.schedule(false, &mut |_| {});
        link.acyclic.as_mut().unwrap().wire.deadline = Instant::now();
        reply(&mut link, 0, 1);
        assert_eq!(request.try_recv().unwrap().unwrap()[0].wkc, 1);
        assert_eq!(link.late_replies, 0);
    }

    #[test]
    fn five_anomalous_rounds_fault_and_success_resets_the_streak() {
        let mut link = Link::new(FakeLink::default());
        link.cycle = Some(Cycle::new(Duration::from_millis(4)));
        let mut faults = Vec::new();
        let mut events = |event| {
            if let CycleEvent::Fault(reason) = event {
                faults.push(reason)
            }
        };
        link.cycle_result(None, &mut events);
        link.cycle_result(
            Some(vec![Reply {
                adp: 3,
                data: vec![0; 2],
                wkc: 3,
            }]),
            &mut events,
        );
        assert_eq!(link.cycle.as_ref().unwrap().stats.consecutive_errors, 0);
        for _ in 0..4 {
            link.cycle_result(None, &mut events);
        }
        assert!(link.cycle.is_some());
        link.cycle_result(
            Some(vec![Reply {
                adp: 3,
                data: vec![0; 2],
                wkc: 2,
            }]),
            &mut events,
        );
        assert!(link.cycle.is_none());
        assert_eq!(faults, ["wkc_mismatch"]);
    }
}

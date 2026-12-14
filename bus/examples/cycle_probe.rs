// Cyclic LRW timing probe for comparing Rust user-mode scheduling with the
// Python worker baseline. Expects every slave in SAFE-OP with the process data
// image already mapped (SOEM layout: logical 0, 32 B). It requests OP through
// cyclic exchange, measures for the given time, then returns to SAFE-OP.
// Outputs stay all zero.
//
// Usage: cycle_probe <adapter> <period_us> <seconds> <timer|spin> [length=32] [slaves=3]
//   timer: same scheduling as the Python worker (high-resolution waitable timer,
//          no catch-up frames when late).
//   spin:  timer until 300 us before the slot, then busy-wait, at time-critical
//          thread priority.

use benchcat_bus::frame::{encode, match_reply, Datagram, Reply};
use benchcat_bus::npcap::Handle;
use serde_json::json;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Media::timeBeginPeriod;
use windows_sys::Win32::System::Threading::{
    CreateWaitableTimerExW, GetCurrentThread, SetThreadPriority, SetWaitableTimer,
    WaitForSingleObject, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, INFINITE,
    THREAD_PRIORITY_TIME_CRITICAL,
};

const LRW: u8 = 0x0C;
const BRD: u8 = 0x07;
const BWR: u8 = 0x08;
const AL_CONTROL: u16 = 0x0120;
const AL_STATUS: u16 = 0x0130;
// The Python worker uses a 2 ms receive budget per cycle.
const CYCLE_TIMEOUT: Duration = Duration::from_micros(2000);
const STATE_CHECK: Duration = Duration::from_millis(100);
const SPIN_LEAD: Duration = Duration::from_micros(300);

struct Timer(HANDLE);

impl Timer {
    fn new() -> Self {
        // SYNCHRONIZE | TIMER_MODIFY_STATE, as in the Python worker.
        let handle = unsafe {
            CreateWaitableTimerExW(std::ptr::null(), std::ptr::null(), CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, 0x0010_0002)
        };
        assert!(!handle.is_null(), "CreateWaitableTimerExW failed");
        Self(handle)
    }

    fn wait(&self, duration: Duration) {
        let due = -((duration.as_nanos() as i64 + 99) / 100).max(1);
        unsafe {
            assert!(SetWaitableTimer(self.0, &due, 0, None, std::ptr::null(), 0) != 0);
            WaitForSingleObject(self.0, INFINITE);
        }
    }
}

struct Bus {
    handle: Handle,
    source: [u8; 6],
    index: u8,
}

impl Bus {
    fn exchange(&mut self, datagram: Datagram, timeout: Duration) -> (Instant, Option<Reply>) {
        self.index = self.index.wrapping_add(1);
        let request = encode(self.source, self.index, &[datagram]).unwrap();
        let sent = Instant::now();
        self.handle.send(&request).unwrap();
        while sent.elapsed() < timeout {
            if let Some(packet) = self.handle.next_packet().unwrap() {
                if let Some(mut replies) = match_reply(packet, &request) {
                    return (sent, replies.pop());
                }
            }
        }
        (sent, None)
    }

    fn al_status(&mut self) -> Option<(u16, u16)> {
        let datagram = Datagram { cmd: BRD, adp: 0, ado: AL_STATUS, data: vec![0; 2] };
        let (_, reply) = self.exchange(datagram, Duration::from_millis(60));
        reply.map(|r| (u16::from_le_bytes([r.data[0], r.data[1]]), r.wkc))
    }

    fn request_state(&mut self, state: u16) {
        let datagram = Datagram { cmd: BWR, adp: 0, ado: AL_CONTROL, data: state.to_le_bytes().to_vec() };
        let (_, reply) = self.exchange(datagram, Duration::from_millis(60));
        eprintln!("AL control {state:#06x}: WKC={:?}", reply.map(|r| r.wkc));
    }
}

#[derive(PartialEq)]
enum Phase {
    Warmup(u32),
    WaitOp(Instant),
    Settle(Instant),
    Measure(Instant),
    WaitSafeOp(Instant),
}

fn percentile(sorted: &[u64], numerator: usize, denominator: usize) -> u64 {
    // Same rank rule as tools/pdo_intervals.py.
    let index = (sorted.len() * numerator).div_ceil(denominator).max(1) - 1;
    sorted[index.min(sorted.len() - 1)]
}

fn summary(values_ns: &mut [u64]) -> serde_json::Value {
    values_ns.sort_unstable();
    let us = |ns: u64| ns as f64 / 1000.0;
    json!({
        "samples": values_ns.len(),
        "p50_us": us(percentile(values_ns, 50, 100)),
        "p99_us": us(percentile(values_ns, 99, 100)),
        "p99_9_us": us(percentile(values_ns, 999, 1000)),
        "max_us": us(*values_ns.last().unwrap()),
    })
}

fn epoch_ns() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let adapter = &args[1];
    let period = Duration::from_micros(args[2].parse().unwrap());
    let seconds: u64 = args[3].parse().unwrap();
    let spin = match args[4].as_str() {
        "timer" => false,
        "spin" => true,
        other => panic!("unknown mode {other}"),
    };
    let length: usize = args.get(5).map_or(32, |v| v.parse().unwrap());
    let slaves: u16 = args.get(6).map_or(3, |v| v.parse().unwrap());

    let random = RandomState::new().build_hasher().finish().to_le_bytes();
    let source = [0x02, random[0], random[1], random[2], random[3], random[4]];
    let mut handle = Handle::open(adapter).unwrap();
    handle.set_source_filter(source).unwrap();
    let mut bus = Bus { handle, source, index: 0 };

    let (state, wkc) = bus.al_status().expect("no AL status reply");
    assert!(state & 0x1F == 0x04 && wkc == slaves, "all slaves must be in SAFE-OP: 0x{state:04X}, WKC={wkc}");

    unsafe {
        timeBeginPeriod(1);
        if spin {
            SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
        }
    }
    let timer = Timer::new();
    let mut phase = Phase::Warmup(200);
    let mut next = Instant::now();
    let mut next_state_check = next + STATE_CHECK;
    let mut window = (0u128, 0u128);
    let mut sends: Vec<Instant> = Vec::new();
    let mut rtts_ns: Vec<u64> = Vec::new();
    let mut wkc_counts = std::collections::BTreeMap::<String, u64>::new();
    let mut missed = 0u64;
    let mut late_wakeups_ns: Vec<u64> = Vec::new();

    loop {
        let now = Instant::now();
        if next > now {
            if spin {
                if next - now > SPIN_LEAD {
                    timer.wait(next - now - SPIN_LEAD);
                }
                while Instant::now() < next {
                    std::hint::spin_loop();
                }
            } else {
                timer.wait(next - now);
            }
        }
        let datagram = Datagram { cmd: LRW, adp: 0, ado: 0, data: vec![0; length] };
        let (sent, reply) = bus.exchange(datagram, CYCLE_TIMEOUT);
        let measuring = matches!(phase, Phase::Measure(_));
        if measuring {
            sends.push(sent);
            late_wakeups_ns.push(sent.saturating_duration_since(next).as_nanos() as u64);
            match &reply {
                Some(r) => {
                    rtts_ns.push(sent.elapsed().as_nanos() as u64);
                    *wkc_counts.entry(r.wkc.to_string()).or_default() += 1;
                }
                None => missed += 1,
            }
        }

        // Same periodic AL status check as the Python worker (every 100 ms).
        let after = Instant::now();
        if after >= next_state_check {
            next_state_check = after + STATE_CHECK;
            let status = bus.al_status();
            match phase {
                Phase::WaitOp(started) => {
                    if status.is_some_and(|(s, w)| s & 0x1F == 0x08 && w == slaves) {
                        phase = Phase::Settle(Instant::now());
                    } else if started.elapsed() > Duration::from_secs(10) {
                        eprintln!("OP not reached: {status:?}");
                        bus.request_state(0x04);
                        std::process::exit(1);
                    }
                }
                Phase::WaitSafeOp(started) => {
                    if status.is_some_and(|(s, w)| s & 0x1F == 0x04 && w == slaves) {
                        break;
                    }
                    assert!(started.elapsed() < Duration::from_secs(10), "SAFE-OP not reached: {status:?}");
                }
                Phase::Measure(_) if !status.is_some_and(|(s, w)| s & 0x1F == 0x08 && w == slaves) => {
                    eprintln!("left OP during measurement: {status:?}");
                }
                _ => {}
            }
        }
        match phase {
            Phase::Warmup(0) => {
                bus.request_state(0x08);
                phase = Phase::WaitOp(Instant::now());
            }
            Phase::Warmup(left) => phase = Phase::Warmup(left - 1),
            Phase::Settle(started) if started.elapsed() >= Duration::from_secs(1) => {
                window.0 = epoch_ns();
                phase = Phase::Measure(Instant::now());
            }
            Phase::Measure(started) if started.elapsed() >= Duration::from_secs(seconds) => {
                window.1 = epoch_ns();
                bus.request_state(0x04);
                phase = Phase::WaitSafeOp(Instant::now());
            }
            _ => {}
        }

        // Python worker rule: advance one period, or restart from now when late.
        let candidate = next + period;
        let now = Instant::now();
        next = if candidate > now { candidate } else { now + period };
    }

    let mut intervals: Vec<u64> = sends.windows(2).map(|w| (w[1] - w[0]).as_nanos() as u64).collect();
    let period_ns = period.as_nanos() as u64;
    let over_1_5 = intervals.iter().filter(|&&v| v * 2 > period_ns * 3).count();
    let over_2 = intervals.iter().filter(|&&v| v > period_ns * 2).count();
    let result = json!({
        "mode": if spin { "spin" } else { "timer" },
        "period_us": period.as_micros() as u64,
        "window_epoch_ns": [window.0.to_string(), window.1.to_string()],
        "interval": summary(&mut intervals),
        "over_1_5_period": over_1_5,
        "over_2_period": over_2,
        "late_wakeup": summary(&mut late_wakeups_ns),
        "rtt": summary(&mut rtts_ns),
        "wkc": wkc_counts,
        "missed": missed,
    });
    println!("{result}");
}

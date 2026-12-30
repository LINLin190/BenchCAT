use crate::coe::{coe_session, CoeError, CoeSessions};
use crate::dc::{self, SyncConfig};
use crate::pdo::{
    self, CoeAssignment, CoePdo, CoeSlaveData, DirectionLayout, FmmuConfig, LayoutSource,
    LogicalAddressAllocator, LogicalSegment, SlaveLayout, SmRegister, FMMU_TYPE_READ,
    FMMU_TYPE_WRITE, SM_TYPE_INPUT, SM_TYPE_OUTPUT,
};
use crate::runtime::cycle::{
    transition_timeout, CycleStation, Station, AL_CODE, AL_STATUS, MAX_STATION_DATA,
};
use crate::runtime::{BusClient, FrameExchange};
use crate::sii::SiiData;
use crate::transport::{StateError, Transport, TransportError};
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

const INIT: u16 = 1;
const PRE_OP: u16 = 2;
const SAFE_OP: u16 = 4;
const OP: u16 = 8;
const ERROR_IND: u16 = 0x10;
const AL_CONTROL: u16 = 0x0120;
const SM_BASE: u16 = 0x0800;
const FMMU_BASE: u16 = 0x0600;
const FMMU_SIZE: u16 = 16;
const OBJECT_NOT_FOUND: u32 = 0x06020000;

#[derive(Clone, Copy, Serialize)]
pub struct AlStatus {
    al_status: u16,
    al_code: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_size: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_size: Option<u16>,
}

impl AlStatus {
    fn state(self) -> u16 {
        self.al_status & 0x0F
    }

    fn is_clean(self, state: u16) -> bool {
        self.al_status & 0x1F == state
    }
}

#[derive(Serialize)]
pub struct ProcessLayout<'a> {
    revision: u64,
    source: &'static str,
    expected_wkc: u16,
    outputs: LayoutEntries<'a>,
    inputs: LayoutEntries<'a>,
}

#[derive(Serialize)]
struct LayoutEntries<'a> {
    sm: Option<u8>,
    bytes: u16,
    entries: &'a [pdo::PdoEntry],
}

fn entries(direction: Option<&DirectionLayout>) -> LayoutEntries<'_> {
    LayoutEntries {
        sm: direction.map(|layout| layout.sm),
        bytes: direction.map_or(0, |layout| layout.byte_length),
        entries: direction.map_or(&[], |layout| layout.entries.as_slice()),
    }
}

struct Configured {
    address: u16,
    fingerprint: crate::transport::Fingerprint,
    revision: u64,
    layout: Arc<SlaveLayout>,
    source: &'static str,
    segment: LogicalSegment,
    fmmus: Vec<(u8, FmmuConfig)>,
    ready: bool,
    dc: Option<(SyncConfig, u64)>,
}

#[derive(Default)]
pub struct ProcessDataSession {
    stations: BTreeMap<i64, Configured>,
    overview_sii: BTreeMap<i64, SiiData>,
    next_revision: u64,
}

pub struct StateRequest {
    pub position: i64,
    pub state: u16,
    pub period_ms: u64,
    pub timeout_us: u64,
    pub sync: Option<SyncConfig>,
}

impl StateRequest {
    fn sync_for(&self, current: u16, applied: SyncConfig) -> SyncConfig {
        self.sync.unwrap_or(if matches!(current, SAFE_OP | OP) { applied } else { SyncConfig::Sm })
    }
}

impl ProcessDataSession {
    pub fn invalidate(&mut self) {
        self.stations.clear();
        self.overview_sii.clear();
    }

    pub fn invalidate_sii(&mut self, position: i64) {
        self.overview_sii.remove(&position);
    }

    pub fn sm_expectations(
        &mut self, channel: &mut Transport, sessions: &mut CoeSessions, position: i64, mailbox_ready: bool,
    ) -> Result<Vec<(u8, Option<usize>)>, TransportError> {
        if let std::collections::btree_map::Entry::Vacant(entry) = self.overview_sii.entry(position) {
            entry.insert(channel.read_process_sii(position)?);
        }
        let sii = &self.overview_sii[&position];
        let has_coe = sii.coe_details.is_some_and(|details| details.supported);
        let mut expected = Vec::new();
        // Re-read assignment objects independently of the master's configured layout.
        let number = |kind| sii.sync_managers.iter().take(16).position(|sm| sm.sm_type == kind);
        // The mailbox layer always uses SM0/SM1; other layouts have no expected PDO length.
        let usable = has_coe && mailbox_ready && number(1) == Some(0) && number(2) == Some(1)
            && process_sms(sii).any(|sm| sm.is_some());
        let mut mailbox = if usable {
            let mut bus = channel.mailbox_bus(position, false)?;
            match coe_session(sessions, position, &mut bus) {
                Ok(coe) => Some((coe, bus)),
                Err(error) if error.kind == "failed" => {
                    eprintln!("Slave {position}: {}", error.message);
                    None
                }
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        for (index, sm) in sii.sync_managers.iter().take(16).enumerate() {
            let size = match sm.sm_type {
                1 | 2 => Some(usize::from(sm.length)),
                SM_TYPE_OUTPUT | SM_TYPE_INPUT => {
                    let assignment = match mailbox.as_mut() {
                        Some((coe, bus)) => match read_assignment(coe, bus, index as u8) {
                            Ok(value) => Some(value),
                            Err(error) if error.kind == "failed" => {
                                eprintln!("SM{index}: {}", error.detail.unwrap_or(error.message));
                                None
                            }
                            Err(error) => return Err(error),
                        },
                        None if !has_coe => Some(CoeAssignment::Absent),
                        None => None,
                    };
                    assignment.and_then(|value| expected_pdo_bytes(sii, index, value))
                }
                _ => None,
            };
            expected.push((sm.sm_type, size));
        }
        Ok(expected)
    }

    pub fn clear_dc(&mut self, channel: &mut Transport, bus: &BusClient) -> Result<(), TransportError> {
        let positions: Vec<_> = self.stations.iter().filter(|(_, entry)| entry.dc.is_some())
            .map(|(&position, _)| position).collect();
        let mut error = None;
        for position in positions {
            if let Err(failure) = self.disable_dc(channel, bus, position) {
                error.get_or_insert(failure);
            }
        }
        error.map_or(Ok(()), Err)
    }

    pub fn clear_disconnected_dc(&mut self, channel: &mut Transport, bus: &BusClient) {
        if let Some(error) = channel.dc_cleanup(|channel| self.clear_dc(channel, bus)) {
            eprintln!("DC cleanup on disconnect: {error}");
        }
    }

    fn disable_dc(&mut self, channel: &mut Transport, bus: &BusClient, position: i64) -> Result<(), TransportError> {
        if let Some(entry) = self.stations.get_mut(&position).filter(|entry| entry.dc.is_some()) {
            channel.dc_write_checked(position, dc::ACTIVATE, &[0])?;
            entry.dc = None;
            bus.dc_detach(position)?;
        }
        Ok(())
    }

    pub fn layout(&self, position: i64) -> Result<ProcessLayout<'_>, TransportError> {
        let configured = self
            .stations
            .get(&position)
            .filter(|entry| entry.ready)
            .ok_or_else(|| {
                TransportError::new(
                    "not_configured",
                    format!("从站 {position} 尚未配置过程数据"),
                )
                .at_position(position)
            })?;
        Ok(ProcessLayout {
            revision: configured.revision,
            source: configured.source,
            expected_wkc: configured.layout.expected_wkc(),
            outputs: entries(configured.layout.output.as_ref()),
            inputs: entries(configured.layout.input.as_ref()),
        })
    }

    pub fn stop_station(
        &self, channel: &mut Transport, position: i64, deadline: Instant,
    ) -> Result<AlStatus, TransportError> {
        let entry = self.stations.get(&position).filter(|entry| entry.ready)
            .ok_or_else(|| TransportError::failed(format!("从站 {position} 未配置过程数据")))?;
        let (al_status, al_code) = channel.stop_configured_station(position, entry.address, &entry.fingerprint, deadline)?;
        Ok(AlStatus {
            al_status, al_code, input_size: Some(entry.segment.input_length), output_size: Some(entry.segment.output_length),
        })
    }

    pub fn request_state(
        &mut self,
        channel: &mut Transport,
        sessions: &mut CoeSessions,
        bus: &BusClient,
        request: StateRequest,
        arrival: Instant,
        epoch: u64,
    ) -> Result<AlStatus, TransportError> {
        let position = request.position;
        let target = request.state;
        let mut details = StateError {
            position,
            from_state: None,
            to_state: Some(target),
            al_status: None,
            al_code: None,
        };
        let result = (|| {
            if !(1..=i64::from(u16::MAX)).contains(&position) {
                return Err(TransportError::failed("从站位置无效"));
            }
            if !matches!(target, INIT | PRE_OP | SAFE_OP | OP) {
                return Err(TransportError::failed("目标从站状态无效"));
            }
            if matches!(request.sync, Some(SyncConfig::Dc { .. })) && request.period_ms < 4 {
                return Err(TransportError::new("dc_period", format!(
                    "从站 {position} 的 DC 同步需要至少 4 ms 周期，请在“设置”中修改"
                )));
            }
            if !matches!(request.period_ms, 2 | 4 | 10 | 20 | 50) {
                return Err(TransportError::failed("不支持该周期时长"));
            }
            let deadline = arrival
                .checked_add(Duration::from_micros(request.timeout_us))
                .ok_or_else(|| TransportError::failed("状态切换超时时间无效"))?;
            channel.begin_request(arrival, Some(deadline));
            channel.guard_cycle_epoch(epoch);
            let member = bus.cycle_transition(position, true, epoch)?;
            let result = (|| {
                let address = channel.confirm_process_address(position)?;
                let mut transition = Transition {
                    channel,
                    details: &mut details,
                    deadline,
                };
                let status = transition.read_status()?;
                transition.details.from_state = Some(status.state());
                let station = Station { position, address };
                let prepared = self
                    .stations
                    .get(&position)
                    .is_some_and(|entry| entry.ready && entry.address == address);
                let applied_dc = self.stations.get(&position).and_then(|entry| entry.dc);

                if matches!(target, PRE_OP | INIT) {
                    if status.state() == OP {
                        transition.change(status, SAFE_OP)?;
                    }
                    bus.cycle_leave(position)?;
                    self.disable_dc(transition.channel, bus, position)?;
                    return self.leave_safe_op(&mut transition, station, target);
                }

                let applied_sync = applied_dc.map_or(SyncConfig::Sm, |(sync, _)| sync);
                let sync = request.sync_for(status.state(), applied_sync);
                let dc_requested = matches!(sync, SyncConfig::Dc { .. });
                if prepared && matches!(status.state(), SAFE_OP | OP) {
                    if applied_sync != sync
                        || applied_dc.is_some_and(|(_, period)| period != request.period_ms && request.sync.is_some()) {
                        return Err(TransportError::failed("请先将该从站切换到 PREOP，再修改同步设置"));
                    }
                    if applied_dc.is_some() && bus.dc_grid(Some(position))?.is_none() {
                        return Err(transition.dc_error(None));
                    }
                }

                if target == OP && prepared && status.is_clean(OP) && member {
                    return Ok(status);
                }
                if prepared && matches!(status.state(), SAFE_OP | OP) {
                    transition.change(status, SAFE_OP)?;
                    bus.cycle_leave(position)?;
                } else {
                    if status.state() == INIT {
                        return Err(TransportError::failed(format!(
                            "请先将从站 {position} 切换到 PREOP"
                        )));
                    }
                    transition.change(status, PRE_OP)?;
                    bus.cycle_leave(position)?;
                    self.disable_dc(transition.channel, bus, position)?;
                    self.close_fmmus(transition.channel, station)?;
                    self.configure(transition.channel, sessions, station)?;
                    let mut result = (|| {
                        let start = if dc_requested {
                            Some(self.program_dc(&mut transition, bus, station, sync, request.period_ms, epoch)?)
                        } else { None };
                        let current = transition.read_status()?;
                        transition.change(current, SAFE_OP)?;
                        if let Some(start) = start {
                            transition.confirm_sync0(station, start, request.period_ms)?;
                            bus.dc_confirm(position).map_err(|error| transition.dc_error(Some(error)))?;
                        }
                        Ok::<(), TransportError>(())
                    })();
                    if let Err(error) = &mut result {
                        if dc_requested {
                            if let Some(cleanup) = transition.channel.dc_cleanup(|channel| self.disable_dc(channel, bus, position)) {
                                error.detail = Some(error.detail.take().map_or(cleanup.clone(), |detail| format!("{detail}；{cleanup}")));
                            }
                        }
                    }
                    result?;
                    let configured = self.stations.get_mut(&position).unwrap();
                    configured.ready = true;
                    self.next_revision += 1;
                    configured.revision = self.next_revision;
                }

                if target == SAFE_OP {
                    return Ok(transition.current());
                }
                let configured = &self.stations[&position];
                let config = CycleStation {
                    station,
                    segment: configured.segment,
                    expected_wkc: configured.layout.expected_wkc(),
                    revision: configured.revision,
                    layout: configured.layout.clone(),
                };
                let op = bus
                    .cycle_join(
                        config,
                        Duration::from_millis(configured.dc.map_or(request.period_ms, |(_, period)| period)),
                        epoch,
                        deadline,
                    )
                    .and_then(|()| {
                        let status = transition.read_status()?;
                        if status.state() != SAFE_OP {
                            return Err(TransportError::failed(format!(
                                "从站 {position} 未保持 SAFEOP"
                            )));
                        }
                        transition.change(status, OP)
                    })
                    .and_then(|status| {
                        if bus.cycle_transition(position, false, epoch)? {
                            Ok(status)
                        } else {
                            Err(TransportError::new(
                                "not_in_cycle",
                                format!("从站 {position} 的周期通信已停止"),
                            ))
                        }
                    });
                if op.is_err() {
                    bus.cycle_leave(position)?;
                }
                op
            })();
            let _ = bus.cycle_transition(position, false, epoch);
            result
        })();
        result.map(|mut status| {
            if matches!(target, SAFE_OP | OP) {
                let segment = self.stations[&position].segment;
                status.input_size = Some(segment.input_length);
                status.output_size = Some(segment.output_length);
            }
            status
        }).map_err(|mut error| {
            error.state = Some(details);
            error
        })
    }

    fn program_dc(
        &mut self, transition: &mut Transition<'_, BusClient>, bus: &BusClient,
        station: Station, sync: SyncConfig, period_ms: u64, epoch: u64,
    ) -> Result<u64, TransportError> {
        let SyncConfig::Dc { shift_us, assign_activate } = sync else { unreachable!() };
        let position = station.position;
        let period = Duration::from_millis(period_ms);
        let phase = (period_ms as i128) * 700 + i128::from(shift_us);
        if !(1_000..=i128::from(period_ms) * 1_000 - 1_000).contains(&phase) {
            // Inputs and outputs each need at least 1 ms, which bounds the shift around 70 % of the period.
            let period_ms = period_ms as i64;
            return Err(TransportError::new("dc_sync", format!("从站 {position} 移相超出范围，请设为 {} 到 {} µs",
                1_000 - period_ms * 700, period_ms * 300 - 1_000)));
        }
        if assign_activate & 0x0701 != 0x0300 || assign_activate & 0x8800 != 0 {
            return Err(TransportError::failed(format!("从站 {position}：AssignActivate 的 SYNC0 配置不受支持")));
        }
        let channel = &mut transition.channel;
        let caps = channel.fp_rd(position, 0x0008, 2)?;
        if caps[0] & 4 == 0 || channel.fp_rd(position, 0x0980, 1)?[0] & 1 != 0 {
            return Err(TransportError::failed(format!("从站 {position}：ESC 不支持由主站配置 DC 同步")));
        }
        let base = if bus.dc_prepare(period)?.is_none() {
            Some(channel.dc_initialize().map_err(|error| transition.dc_error(Some(error)))?)
        } else { None };
        let grid = bus.dc_attach(station, period, base, epoch)?;
        self.stations.get_mut(&position).unwrap().dc = Some((sync, period_ms));
        let channel = &mut transition.channel;
        channel.dc_write_checked(position, dc::ACTIVATE, &[0])?;
        channel.dc_write_checked(position, 0x09a0, &(period.as_nanos() as u32).to_le_bytes())?;
        let start = grid.start_time(period, shift_us);
        let width = if caps[0] & 8 != 0 { 8 } else { 4 };
        channel.fp_wr(position, dc::NEXT_SYNC, &start.to_le_bytes()[..width])?;
        channel.dc_write_checked(position, 0x0980, &assign_activate.to_le_bytes())?;
        Ok(start)
    }

    fn configure(
        &mut self,
        channel: &mut Transport,
        sessions: &mut CoeSessions,
        station: Station,
    ) -> Result<(), TransportError> {
        let position = station.position;
        let sii = channel
            .read_process_sii(position)
            .map_err(|error| layout_error(position, error))?;
        self.overview_sii.insert(position, sii.clone());
        let coe = if sii.coe_details.is_some_and(|details| details.supported) {
            Some(
                read_coe_mapping(channel, sessions, position, &sii)
                    .map_err(|error| layout_error(position, error))?,
            )
        } else {
            None
        };
        let layout = pdo::build_layout(&sii, coe.as_ref()).map_err(|error| match error {
            pdo::PdoError::ByteLengthOverflow => unsupported_layout(position),
            _ => layout_error(position, TransportError::failed(error.to_string())),
        })?;
        let output = entries(layout.output.as_ref()).bytes;
        let input = entries(layout.input.as_ref()).bytes;
        if usize::from(output) + usize::from(input) > MAX_STATION_DATA {
            return Err(unsupported_layout(position));
        }
        let directions = [layout.output.as_ref(), layout.input.as_ref()];
        let has_coe_entries = directions
            .iter()
            .flatten()
            .any(|layout| layout.source == LayoutSource::Coe);
        let coe_empty = output == 0
            && input == 0
            && coe.as_ref().is_some_and(|mapped| {
                mapped
                    .assignments
                    .values()
                    .any(|value| matches!(value, CoeAssignment::Present(_)))
            });
        let source = if has_coe_entries || coe_empty {
            "coe"
        } else {
            "sii"
        };
        let features = channel.fp_rd(position, 0x0004, 2)?;
        let (fmmu_count, sm_count) = (features[0], features[1]);
        if fmmu_count > 16 {
            return Err(unsupported_layout(position));
        }
        let sm_registers: Vec<_> = process_sms(&sii)
            .zip([output, input])
            .filter_map(|(sm, length)| {
                let (index, sm) = sm?;
                Some((
                    index,
                    SmRegister {
                        start_address: sm.start_address,
                        length,
                        control: sm.control,
                        activate: length != 0,
                    },
                ))
            })
            .collect();
        if sm_registers.iter().any(|(index, sm)| {
            *index >= usize::from(sm_count)
                || sm.activate
                    && (sm.start_address == 0
                        || u32::from(sm.start_address) + u32::from(sm.length) > 0x10000)
        }) {
            return Err(unsupported_layout(position));
        }
        if fmmu_count != 0 {
            // PRE-OP does not reset FMMUs left by a previous master session.
            let block = channel
                .fp_rd(position, FMMU_BASE, usize::from(fmmu_count) * usize::from(FMMU_SIZE))
                .map_err(|error| register_error(position, "FMMU 配置读取失败", error))?;
            for (index, registers) in block.chunks_exact(usize::from(FMMU_SIZE)).enumerate() {
                if registers[12] & 1 != 0 {
                    disable_fmmu(channel, position, index as u8)?;
                }
            }
        }
        for (index, sm) in sm_registers {
            let register = SM_BASE + index as u16 * 8;
            let expected = sm.encode();
            let write_error = |error| register_error(position, &format!("SM{index} 配置写入失败"), error);
            channel.fp_wr(position, register + 6, &[0]).map_err(write_error)?;
            channel.fp_wr(position, register, &expected[..5]).map_err(write_error)?;
            if sm.activate {
                channel.fp_wr(position, register + 6, &expected[6..7]).map_err(write_error)?;
            }
            let actual = channel.fp_rd(position, register, 8)
                .map_err(|error| register_error(position, &format!("SM{index} 配置回读失败"), error))?;
            if actual[..5] != expected[..5] || actual[6] & 1 != expected[6] {
                return Err(layout_error(position, TransportError::failed(format!("SM{index} 配置回读不符"))));
            }
        }

        let active = channel
            .inventory_fmmus()
            .map_err(|error| layout_error(position, error))?;
        if active.iter().any(|(owner, _, _)| *owner == position) {
            return Err(layout_error(
                position,
                TransportError::failed("从站仍有未停用的 FMMU 通道"),
            ));
        }
        let mut occupied: Vec<_> = active
            .iter()
            .filter_map(|(position, index, fmmu)| {
                let own = self
                    .stations
                    .get(position)
                    .is_some_and(|config| config.fmmus.contains(&(*index, *fmmu)));
                (!own).then_some((fmmu.logical_start, u32::from(fmmu.length)))
            })
            .collect();
        occupied.extend(
            self.stations
                .values()
                .map(|entry| (entry.segment.start, entry.segment.length())),
        );
        let segment = if output != 0 || input != 0 {
            LogicalAddressAllocator::new(&occupied)
                .allocate(position as usize, output, input)
                .map_err(|_| unsupported_layout(position))?
        } else {
            LogicalSegment {
                start: 0,
                output_length: 0,
                input_length: 0,
            }
        };
        let mut fmmus = Vec::new();
        for (direction, logical_start, kind) in [
            (
                layout.output.as_ref(),
                segment.output_start(),
                FMMU_TYPE_WRITE,
            ),
            (layout.input.as_ref(), segment.input_start(), FMMU_TYPE_READ),
        ] {
            let (Some(direction), Some(logical_start)) = (direction, logical_start) else {
                continue;
            };
            // SII function numbers are distinct from the ESC R/W bits.
            let usage = if kind == FMMU_TYPE_WRITE { 1 } else { 2 };
            let index = (0..fmmu_count)
                .filter(|index| !fmmus.iter().any(|(chosen, _)| chosen == index))
                .min_by_key(
                    |index| match sii.fmmu_usage.get(usize::from(*index)).copied() {
                        Some(function) if function == usage => 0,
                        None | Some(0 | 0xFF) => 1,
                        Some(FMMU_TYPE_READ | FMMU_TYPE_WRITE) => 2,
                        _ => 3,
                    },
                )
                .ok_or_else(|| unsupported_layout(position))?;
            fmmus.push((
                index,
                FmmuConfig {
                    logical_start,
                    length: direction.byte_length,
                    logical_start_bit: 0,
                    logical_stop_bit: 7,
                    physical_start: direction.sm_start_address,
                    physical_start_bit: 0,
                    fmmu_type: kind,
                    active: true,
                },
            ));
        }
        self.stations.insert(
            position,
            Configured {
                dc: None,
                address: station.address,
                fingerprint: channel.station_fingerprint(position)?,
                revision: 0,
                layout: Arc::new(layout),
                source,
                segment,
                fmmus: Vec::new(),
                ready: false,
            },
        );
        let configured = self.stations.get_mut(&position).unwrap();
        for (index, expected) in fmmus {
            let register = fmmu_register(index);
            // Keep the mapping accountable even if its write response is lost.
            configured.fmmus.push((index, expected));
            channel
                .fp_wr(position, register, &expected.encode())
                .map_err(|error| register_error(position, &format!("FMMU{index} 配置写入失败"), error))?;
            if read_fmmu(channel, position, register)? != expected {
                return Err(layout_error(
                    position,
                    TransportError::failed(format!("FMMU{index} 配置回读不符")),
                ));
            }
        }
        Ok(())
    }

    fn leave_safe_op<T: FrameExchange>(
        &mut self,
        transition: &mut Transition<'_, T>,
        station: Station,
        target: u16,
    ) -> Result<AlStatus, TransportError> {
        self.close_fmmus(transition.channel, station)?;
        transition.change(transition.current(), target)
    }

    fn close_fmmus<T: FrameExchange>(
        &mut self,
        channel: &mut Transport<T>,
        station: Station,
    ) -> Result<(), TransportError> {
        let position = station.position;
        if let Some(configured) = self.stations.get_mut(&position) {
            configured.ready = false;
            if configured.address == station.address {
                for &(index, owned) in &configured.fmmus {
                    let current = read_fmmu(channel, position, fmmu_register(index))?;
                    if current == owned {
                        disable_fmmu(channel, position, index)?;
                    }
                }
            }
            self.stations.remove(&position);
        }
        Ok(())
    }
}

fn process_sms(sii: &SiiData) -> impl Iterator<Item = Option<(usize, &crate::sii::SmEntry)>> {
    [SM_TYPE_OUTPUT, SM_TYPE_INPUT].into_iter().map(|kind| {
        sii.sync_managers
            .iter()
            .enumerate()
            .find(|(_, sm)| sm.sm_type == kind)
    })
}

fn read_coe_mapping(
    channel: &mut Transport,
    sessions: &mut CoeSessions,
    position: i64,
    sii: &SiiData,
) -> Result<CoeSlaveData, TransportError> {
    let mut bus = channel.mailbox_bus(position, true)?;
    let coe = coe_session(sessions, position, &mut bus)?;
    let mut data = CoeSlaveData::default();
    for (sm, _) in process_sms(sii).flatten() {
        let sm =
            u8::try_from(sm).map_err(|_| TransportError::failed("过程数据 SM 编号超出范围"))?;
        data.assignments.insert(sm, read_assignment(coe, &mut bus, sm)?);
    }
    Ok(data)
}

fn expected_pdo_bytes(sii: &SiiData, index: usize, assignment: CoeAssignment) -> Option<usize> {
    let bits: usize = match assignment {
        CoeAssignment::Present(pdos) => pdos.iter().flat_map(|pdo| &pdo.entries)
            .map(|entry| (entry & 0xff) as usize).sum(),
        CoeAssignment::Absent => {
            let pdos = if sii.sync_managers[index].sm_type == SM_TYPE_OUTPUT { &sii.rx_pdos } else { &sii.tx_pdos };
            let mut matches = pdos.iter().filter(|pdo| usize::from(pdo.sm) == index).peekable();
            matches.peek()?;
            matches.flat_map(|pdo| &pdo.entries).map(|entry| usize::from(entry.bit_length)).sum()
        }
    };
    Some(bits.div_ceil(8))
}

fn read_assignment(
    coe: &mut crate::coe::Coe, bus: &mut impl crate::mailbox::MailboxBus, sm: u8,
) -> Result<CoeAssignment, TransportError> {
    let assignment = pdo::pdo_assignment_index(sm);
    let count = match coe.sdo_read(bus, assignment, 0, 1) {
        Ok(data) => exact_sdo::<1>("分配", assignment, 0, data)?[0],
        Err(CoeError::Abort(OBJECT_NOT_FOUND)) => return Ok(CoeAssignment::Absent),
        Err(error) => return Err(sdo_error("分配", assignment, 0, error)),
    };
    let mut pdos = Vec::new();
    for subindex in 1..=count {
        let data = coe.sdo_read(bus, assignment, subindex, 2)
            .map_err(|error| sdo_error("分配", assignment, subindex, error))?;
        let index = u16::from_le_bytes(exact_sdo("分配", assignment, subindex, data)?);
        let data = coe.sdo_read(bus, index, 0, 1)
            .map_err(|error| sdo_error("映射", index, 0, error))?;
        let [count] = exact_sdo("映射", index, 0, data)?;
        let mut entries = Vec::new();
        for subindex in 1..=count {
            let data = coe.sdo_read(bus, index, subindex, 4)
                .map_err(|error| sdo_error("映射", index, subindex, error))?;
            entries.push(u32::from_le_bytes(exact_sdo("映射", index, subindex, data)?));
        }
        pdos.push(CoePdo { index, entries });
    }
    Ok(CoeAssignment::Present(pdos))
}

fn exact_sdo<const N: usize>(
    stage: &str, index: u16, subindex: u8, data: Vec<u8>,
) -> Result<[u8; N], TransportError> {
    data.try_into().map_err(|_| TransportError::failed(format!(
        "PDO {stage}（0x{index:04X}:{subindex:02X}）读取长度不符"
    )))
}

fn sdo_error(stage: &str, index: u16, subindex: u8, error: CoeError) -> TransportError {
    use crate::mailbox::{BusError, MailboxError};
    let object = format!("PDO {stage}（0x{index:04X}:{subindex:02X}）");
    let mut failure = match error {
        CoeError::Mailbox(MailboxError::Timeout("等待 SM1 响应")) =>
            TransportError::failed(format!("邮箱没有响应，读不到 {object}")),
        CoeError::Mailbox(MailboxError::Bus(BusError::Failed { kind, message }))
            if matches!(kind, "station_address" | "not_sent" | "media_disconnected" | "pcap") =>
            TransportError::new(kind, message),
        error => TransportError::failed(format!("读取 {object}失败，{error}")),
    };
    failure.detail = Some(if failure.kind == "failed" { failure.message.clone() }
        else { format!("读取 {object}失败，{}", failure.message) });
    failure
}

fn fmmu_register(index: u8) -> u16 {
    FMMU_BASE + u16::from(index) * FMMU_SIZE
}

fn disable_fmmu<T: FrameExchange>(
    channel: &mut Transport<T>,
    position: i64,
    index: u8,
) -> Result<(), TransportError> {
    let register = fmmu_register(index);
    channel
        .fp_wr(position, register + 12, &[0])
        .map_err(|error| register_error(position, &format!("FMMU{index} 停用失败"), error))?;
    if read_fmmu(channel, position, register)?.active {
        return Err(layout_error(
            position,
            TransportError::failed(format!("FMMU{index} 停用回读不符")),
        ));
    }
    Ok(())
}

fn read_fmmu<T: FrameExchange>(
    channel: &mut Transport<T>,
    position: i64,
    register: u16,
) -> Result<FmmuConfig, TransportError> {
    let index = (register - FMMU_BASE) / FMMU_SIZE;
    let bytes = channel
        .fp_rd(position, register, usize::from(FMMU_SIZE))
        .map_err(|error| register_error(position, &format!("FMMU{index} 配置回读失败"), error))?;
    FmmuConfig::decode(&bytes)
        .map_err(|_| layout_error(position, TransportError::failed(format!("FMMU{index} 回读值无效"))))
}

fn register_error(position: i64, stage: &str, mut error: TransportError) -> TransportError {
    error.detail = Some(format!("{stage}，{}", error.message));
    layout_error(position, error)
}

fn layout_error(position: i64, error: TransportError) -> TransportError {
    match error.kind {
        "station_address" | "unconfirmed" | "not_sent" | "media_disconnected" | "pcap" => error,
        _ => {
            eprintln!("从站 {position} 过程数据配置：{}", error.message);
            let mut failure = TransportError::new(
                "layout",
                format!("从站 {position}：无法确认输入和输出配置，未能切换到 SAFEOP"),
            ).at_position(position);
            failure.detail = Some(error.detail.unwrap_or(error.message));
            failure
        }
    }
}

fn unsupported_layout(position: i64) -> TransportError {
    TransportError::new(
        "unsupported_layout",
        format!("不支持从站 {position} 的过程数据配置"),
    )
}

struct Transition<'a, T> {
    channel: &'a mut Transport<T>,
    details: &'a mut StateError,
    deadline: Instant,
}

impl<T: FrameExchange> Transition<'_, T> {
    fn dc_error(&self, cause: Option<TransportError>) -> TransportError {
        let name = |state| match state {
            INIT => "INIT", PRE_OP => "PREOP", SAFE_OP => "SAFEOP", OP => "OP", _ => "未知",
        };
        let details = &self.details;
        let mut error = TransportError::new("dc_sync", format!(
            "从站 {}：{} → {} 未完成，时钟未能同步，当前为 {}",
            details.position, name(details.from_state.unwrap_or(0)), name(details.to_state.unwrap_or(0)),
            name(details.al_status.unwrap_or(0) & 0x0f),
        ));
        error.detail = cause.map(|error| error.detail.unwrap_or(error.message));
        error
    }

    fn confirm_sync0(&mut self, station: Station, start: u64, period_ms: u64) -> Result<(), TransportError> {
        let cutoff = self.deadline.min(Instant::now() + Duration::from_millis(400.max(period_ms * 5)));
        let position = station.position;
        let caps = self.channel.fp_rd(position, 0x0008, 2)?;
        let width = if caps[0] & 8 != 0 { 8 } else { 4 };
        while Instant::now() < cutoff {
            let status = self.read_status()?;
            if !status.is_clean(SAFE_OP) {
                return Err(self.al_error(status));
            }
            let mut next = [0; 8];
            next[..width].copy_from_slice(&self.channel.fp_rd(position, dc::NEXT_SYNC, width)?);
            let next = u64::from_le_bytes(next);
            let advance = if width == 8 { next.wrapping_sub(start) }
                else { u64::from((next as u32).wrapping_sub(start as u32)) };
            if advance > 0 && advance <= 600_000_000 && advance % (period_ms * 1_000_000) == 0 {
                return Ok(());
            }
            self.wait_for_status()?;
        }
        Err(self.dc_error(Some(TransportError::failed(format!("从站 {position} 的 SYNC0 启动时间（0x0990）未按周期推进")))))
    }
    fn current(&self) -> AlStatus {
        AlStatus {
            al_status: self.details.al_status.unwrap(),
            al_code: self.details.al_code.unwrap(),
            input_size: None,
            output_size: None,
        }
    }

    fn read_status(&mut self) -> Result<AlStatus, TransportError> {
        let position = self.details.position;
        let replies = self.channel.station_read_many(
            position,
            &[(AL_STATUS.into(), 2), (AL_CODE.into(), 2)],
            60_000,
        )?;
        if replies.iter().any(|reply| reply.wkc != 1) {
            return Err(TransportError::new(
                "no_response",
                format!("从站 {position} 的 AL 状态未返回有效 WKC"),
            ));
        }
        let word = |i: usize| u16::from_le_bytes([replies[i].data[0], replies[i].data[1]]);
        self.details.al_status = Some(word(0));
        self.details.al_code = Some(word(1));
        Ok(self.current())
    }

    fn change(&mut self, current: AlStatus, target: u16) -> Result<AlStatus, TransportError> {
        if current.is_clean(target) {
            return Ok(current);
        }
        if current.al_status & ERROR_IND != 0 {
            self.write_control(current.state() | ERROR_IND)?;
            loop {
                let status = self.read_status()?;
                if status.al_status & ERROR_IND == 0 {
                    break;
                }
                if self.wait_for_status().is_err() {
                    return Err(self.al_error(status));
                }
            }
        }
        self.write_control(target)?;
        loop {
            let status = self.read_status()?;
            if status.is_clean(target) {
                return Ok(status);
            }
            if status.al_status & ERROR_IND != 0 {
                return Err(self.al_error(status));
            }
            self.wait_for_status()?;
        }
    }

    fn al_error(&self, status: AlStatus) -> TransportError {
        TransportError::new(
            "al_error",
            format!(
                "从站 {} 拒绝状态切换，AL 状态码 0x{:04X}",
                self.details.position, status.al_code
            ),
        )
    }

    fn write_control(&mut self, control: u16) -> Result<(), TransportError> {
        let position = self.details.position;
        let emulated = self.channel.fp_rd(position, 0x0141, 1)?[0] & 1 != 0;
        if !emulated {
            // AL Control is a PDI mailbox until the previous request is consumed.
            while self.channel.fp_rd(position, 0x0220, 2)?[0] & 1 != 0 {
                self.wait_for_status()?;
            }
        }
        self.channel
            .fp_wr(position, AL_CONTROL, &control.to_le_bytes())
    }

    fn wait_for_status(&self) -> Result<(), TransportError> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if !remaining.is_zero() {
            sleep(remaining.min(Duration::from_millis(1)));
        }
        if Instant::now() >= self.deadline {
            return Err(transition_timeout(self.details.position));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overview_distinguishes_empty_and_missing_assignments() {
        let mut sii = SiiData::default();
        sii.sync_managers.push(crate::sii::SmEntry {
            start_address: 0, length: 99, control: 0, activate: 0, sm_type: SM_TYPE_INPUT,
        });
        assert_eq!(expected_pdo_bytes(&sii, 0, CoeAssignment::Absent), None);
        assert_eq!(expected_pdo_bytes(&sii, 0, CoeAssignment::Present(vec![])), Some(0));
        let pdo = CoePdo { index: 0x1a00, entries: vec![3, 6] };
        assert_eq!(expected_pdo_bytes(&sii, 0, CoeAssignment::Present(vec![pdo])), Some(2));
    }

    #[test]
    fn only_sm1_response_timeout_reports_an_unanswered_mailbox() {
        use crate::mailbox::MailboxError;
        for (error, reason) in [
            (CoeError::Mailbox(MailboxError::Timeout("等待 SM1 响应")), "邮箱没有响应"),
            (CoeError::Mailbox(MailboxError::Timeout("写入 SM0")), "写入 SM0"),
            (CoeError::Abort(0x06010001), "0x06010001"),
        ] {
            let detail = layout_error(2, sdo_error("映射", 0x1601, 3, error)).detail.unwrap();
            assert!(detail.contains("PDO 映射（0x1601:03）") && detail.contains(reason));
            assert_eq!(detail.contains("邮箱没有响应"), reason == "邮箱没有响应");
        }
    }

    #[test]
    fn op_request_inherits_active_dc_only_in_safe_op_or_op() {
        let dc = SyncConfig::Dc { shift_us: 50, assign_activate: 0x0300 };
        let mut request = StateRequest { position: 1, state: OP, period_ms: 20, timeout_us: 2_000_000, sync: None };
        assert_eq!(request.sync_for(SAFE_OP, dc), dc);
        assert_eq!(request.sync_for(OP, dc), dc);
        assert_eq!(request.sync_for(PRE_OP, dc), SyncConfig::Sm);
        assert_eq!(request.sync_for(INIT, dc), SyncConfig::Sm);
        request.sync = Some(SyncConfig::Sm);
        assert_eq!(request.sync_for(SAFE_OP, dc), SyncConfig::Sm);
    }
    use crate::frame::Reply;
    use crate::runtime::Exchange;

    struct StuckSafeOp {
        fmmu: [u8; 16],
        disable_read_back: bool,
    }

    impl FrameExchange for StuckSafeOp {
        fn exchange(&mut self, request: Exchange) -> Result<Vec<Reply>, TransportError> {
            let mut replies = Vec::new();
            for datagram in request.datagrams {
                let mut data = datagram.data;
                match (datagram.cmd, datagram.ado) {
                    (0x01 | 0x04, 0x0010) => data[..2].copy_from_slice(&0x1001u16.to_le_bytes()),
                    (0x02, 0x0010) => assert_eq!(data, 0x1001u16.to_le_bytes()),
                    (0x04, FMMU_BASE) => {
                        self.disable_read_back = self.fmmu[12] == 0;
                        data.copy_from_slice(&self.fmmu);
                    }
                    (0x05, 0x060c) => {
                        assert_eq!(data, [0]);
                        self.fmmu[12] = 0;
                    }
                    (0x05, AL_CONTROL) => {
                        assert_eq!(data, INIT.to_le_bytes());
                        assert!(self.disable_read_back);
                    }
                    (0x04, AL_STATUS) => data.copy_from_slice(&SAFE_OP.to_le_bytes()),
                    (0x01 | 0x04, 0 | 0x0004 | 0x0103 | 0x0141 | 0x0220 | AL_CODE) | (0x07, 0) => {}
                    _ => panic!("unexpected datagram {:02X}:{:04X}", datagram.cmd, datagram.ado),
                }
                let adp = if matches!(datagram.cmd, 0x01 | 0x02 | 0x07) {
                    datagram.adp.wrapping_add(1)
                } else {
                    datagram.adp
                };
                replies.push(Reply { adp, data, wkc: 1 });
            }
            Ok(replies)
        }
    }

    #[test]
    fn init_timeout_leaves_owned_fmmu_disabled() {
        let fmmu = FmmuConfig {
            logical_start: 0,
            length: 2,
            logical_start_bit: 0,
            logical_stop_bit: 7,
            physical_start: 0x1100,
            physical_start_bit: 0,
            fmmu_type: FMMU_TYPE_WRITE,
            active: true,
        };
        let mut channel = Transport::new(StuckSafeOp { fmmu: fmmu.encode(), disable_read_back: false });
        channel.build_topology(vec![vec![(0, vec![0, 0])]]).unwrap();
        let mut session = ProcessDataSession::default();
        session.stations.insert(1, Configured {
            dc: None,
            address: 0x1001,
            fingerprint: channel.station_fingerprint(1).unwrap(),
            revision: 1,
            layout: Arc::new(SlaveLayout { output: None, input: None, diagnostics: vec![] }),
            source: "sii",
            segment: LogicalSegment { start: 0, output_length: 2, input_length: 0 },
            fmmus: vec![(0, fmmu)],
            ready: true,
        });
        let mut details = StateError {
            position: 1,
            from_state: Some(SAFE_OP),
            to_state: Some(INIT),
            al_status: Some(SAFE_OP),
            al_code: Some(0),
        };
        let mut transition = Transition {
            channel: &mut channel,
            details: &mut details,
            deadline: Instant::now(),
        };
        let error = session.leave_safe_op(&mut transition, Station { position: 1, address: 0x1001 }, INIT).err().unwrap();
        assert_eq!(error.kind, "transition_timeout");
        assert!(!read_fmmu(&mut channel, 1, FMMU_BASE).unwrap().active);
        assert!(session.stations.is_empty());
    }
}

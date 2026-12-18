use crate::frame::Datagram;
use crate::runtime::cycle::Station;
use serde::Deserialize;
use std::time::{Duration, Instant};

pub(crate) const SYSTEM_TIME: u16 = 0x0910;
pub(crate) const TIME_DIFF: u16 = 0x092c;
pub(crate) const CONVERGED_NS: u32 = 2_000;
pub(crate) const ACTIVATE: u16 = 0x0981;
pub(crate) const NEXT_SYNC: u16 = 0x0990;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case", tag = "mode")]
pub enum SyncConfig {
    Sm,
    Dc {
        #[serde(default)]
        shift_us: i64,
        #[serde(default = "default_activate")]
        assign_activate: u16,
    },
}

fn default_activate() -> u16 {
    0x0300
}

#[derive(Clone)]
pub(crate) struct Timebase {
    pub reference: Station,
    pub reference_64: bool,
    pub followers: Vec<Station>,
    pub sample: Sample,
}

impl Timebase {
    pub fn datagram(&self) -> Datagram {
        Datagram { cmd: 0x0e, adp: self.reference.address, ado: SYSTEM_TIME, data: vec![0; 8] }
    }

    pub fn expected_wkc(&self) -> u16 {
        1 + self.followers.len() as u16
    }

    pub fn reference_time(&self, data: &[u8], sent: Instant) -> u64 {
        let raw = u64::from_le_bytes(data.try_into().unwrap());
        if self.reference_64 {
            raw
        } else {
            // Extend the low word around the preceding sample's predicted time.
            let predicted = self.sample.time_at(sent);
            let delta = (raw as u32).wrapping_sub(predicted as u32) as i32;
            predicted.wrapping_add_signed(i64::from(delta))
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Sample {
    pub time: u64,
    pub sent: Instant,
}

impl Sample {
    pub fn time_at(self, now: Instant) -> u64 {
        if now >= self.sent {
            self.time.wrapping_add((now - self.sent).as_nanos() as u64)
        } else {
            self.time.wrapping_sub((self.sent - now).as_nanos() as u64)
        }
    }

}

#[derive(Clone, Copy)]
pub(crate) struct SyncGrid {
    pub sample: Sample,
    pub phase: u64,
}

impl SyncGrid {
    pub fn start_time(self, period: Duration, shift_us: i64) -> u64 {
        let period_ns = period.as_nanos() as u64;
        let offset = (period_ns as i64 * 7 / 10 + shift_us * 1_000) as u64;
        let earliest = self.sample.time_at(Instant::now()) + Duration::from_millis(100).max(period * 3).as_nanos() as u64;
        (earliest - self.phase - offset).div_ceil(period_ns) * period_ns + self.phase + offset
    }
}

pub(crate) fn difference(raw: &[u8]) -> u32 {
    u32::from_le_bytes(raw.try_into().unwrap()) & 0x7fff_ffff
}

pub(crate) struct Node {
    pub ports: u8,
    pub times: Option<[u32; 4]>,
}

pub(crate) fn ordered_open_ports(mask: u8) -> Vec<usize> {
    const PORT_ORDER: [usize; 4] = [0, 3, 1, 2];
    PORT_ORDER.into_iter().filter(|&port| mask & (1 << port) != 0).collect()
}

// The first open port is the entry. The remaining slots are visited depth-first.
pub(crate) fn infer_parents(
    ports: &[Vec<usize>], require_port_zero: bool,
) -> (Vec<Option<(usize, usize)>>, Option<(usize, String)>) {
    let mut parents = Vec::with_capacity(ports.len());
    let mut open: Vec<(usize, usize)> = Vec::new();
    for (index, active) in ports.iter().enumerate() {
        if active.is_empty() || (require_port_zero && active[0] != 0) {
            return (parents, Some((index, "没有处于通信状态的端口".into())));
        }
        while open.last().is_some_and(|&(node, slot)| slot == ports[node].len()) {
            open.pop();
        }
        let parent = open.last_mut().map(|(node, slot)| {
            let parent = (*node, *slot);
            *slot += 1;
            parent
        });
        if index != 0 && parent.is_none() {
            return (parents, Some((index, "找不到可接入的上游端口".into())));
        }
        parents.push(parent);
        open.push((index, 1));
    }
    if let Some(&(index, slot)) = open.iter().find(|&&(node, slot)| slot < ports[node].len()) {
        let port = ports[index][slot];
        return (parents, Some((index, format!("端口 {port} 在通信，但后面没有找到从站"))));
    }
    (parents, None)
}

// Subtract the child subtree's round trip from the parent's measured excursion
// to isolate the intervening link(s).
pub(crate) fn propagation_delays(nodes: &[Node]) -> Result<Vec<Option<u32>>, usize> {
    let ports: Vec<_> = nodes.iter().map(|node| ordered_open_ports(node.ports)).collect();
    let (parents, mismatch) = infer_parents(&ports, true);
    if let Some((index, _)) = mismatch {
        return Err(index);
    }

    let delta = |later: u32, earlier: u32| {
        let ns = later.wrapping_sub(earlier);
        (ns <= i32::MAX as u32).then_some(ns)
    };
    let mut delays: Vec<Option<u32>> = vec![None; nodes.len()];
    for (index, node) in nodes.iter().enumerate() {
        let Some(times) = node.times else { continue };
        let mut edge = parents[index];
        while let Some((parent, _)) = edge {
            if nodes[parent].times.is_some() {
                break;
            }
            if ports[parent].len() > 2 {
                return Err(parent);
            }
            edge = parents[parent];
        }
        if let Some((parent, slot)) = edge {
            let parent_times = nodes[parent].times.unwrap();
            let before = parent_times[ports[parent][slot - 1]];
            let after = parent_times[ports[parent][slot]];
            let round_trip = delta(after, before).ok_or(index)?;
            let subtree = delta(times[*ports[index].last().unwrap()], times[0]).ok_or(index)?;
            let earlier_branches = delta(before, parent_times[0]).ok_or(index)?;
            let link = round_trip.checked_sub(subtree).ok_or(index)? / 2;
            delays[index] = delays[parent].and_then(|delay| delay.checked_add(earlier_branches))
                .and_then(|delay| delay.checked_add(link));
            if delays[index].is_none() {
                return Err(index);
            }
        } else if delays.iter().any(Option::is_some) {
            return Err(index);
        } else {
            delays[index] = Some(0);
        }
    }
    Ok(delays)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn topology_connects_a_line() {
        let ports = [3, 3, 1].map(ordered_open_ports);
        assert_eq!(infer_parents(&ports, false), (vec![None, Some((0, 1)), Some((1, 1))], None));
    }

    #[test]
    fn topology_visits_port_three_before_port_one() {
        let ports = [0b1011, 3, 1, 1].map(ordered_open_ports);
        let (parents, warning) = infer_parents(&ports, false);
        assert_eq!(warning, None);
        assert_eq!(parents, vec![None, Some((0, 1)), Some((1, 1)), Some((0, 2))]);
        assert_eq!(ports[0], [0, 3, 1]);
    }

    #[test]
    fn topology_uses_first_open_port_as_entry() {
        let ports = [0b1010, 0b0010].map(ordered_open_ports);
        assert_eq!(ports[0], [3, 1]);
        assert_eq!(ports[1], [1]);
        assert_eq!(infer_parents(&ports, false), (vec![None, Some((0, 1))], None));
        let nodes = [Node { ports: 0b1010, times: None }, Node { ports: 0b0010, times: None }];
        assert_eq!(propagation_delays(&nodes), Err(0));
    }

    #[test]
    fn topology_preserves_only_the_prefix_before_an_inconsistency() {
        for (masks, first_unknown) in [([3, 1, 1], 2), ([3, 0, 1], 1)] {
            let (parents, warning) = infer_parents(&masks.map(ordered_open_ports), false);
            assert_eq!(warning.map(|(index, _)| index), Some(first_unknown));
            assert_eq!(parents, [None, Some((0, 1))][..first_unknown]);
        }
    }

    #[test]
    fn topology_preserves_parents_with_an_unmatched_child_port() {
        for (mask, port) in [(3, 1), (9, 3)] {
            let ports = [mask; 3].map(ordered_open_ports);
            let (parents, warning) = infer_parents(&ports, false);
            assert_eq!(parents, [None, Some((0, 1)), Some((1, 1))]);
            assert_eq!(warning, Some((2, format!("端口 {port} 在通信，但后面没有找到从站"))));

            let nodes = [mask; 3].map(|ports| Node { ports, times: None });
            assert_eq!(propagation_delays(&nodes), Err(2));
        }
    }

    #[test]
    fn measures_linear_path_through_non_dc_and_wrap() {
        let nodes = [
            Node { ports: 0b0011, times: None },
            Node { ports: 0b0011, times: Some([u32::MAX - 5, 114, 0, 0]) },
            Node { ports: 0b0011, times: None },
            Node { ports: 0b0011, times: Some([3, 43, 0, 0]) },
            Node { ports: 1, times: Some([55, 0, 0, 0]) },
        ];
        assert_eq!(propagation_delays(&nodes), Ok(vec![None, Some(0), None, Some(40), Some(60)]));
    }

    #[test]
    fn counts_earlier_branch_in_port_order() {
        let nodes = [
            Node { ports: 0b1011, times: Some([10, 270, 0, 110]) },
            Node { ports: 1, times: Some([5, 0, 0, 0]) },
            Node { ports: 1, times: Some([1, 0, 0, 0]) },
        ];
        assert_eq!(propagation_delays(&nodes), Ok(vec![Some(0), Some(50), Some(180)]));
    }

    #[test]
    fn rejects_impossible_round_trip() {
        let nodes = [
            Node { ports: 3, times: Some([100, 140, 0, 0]) },
            Node { ports: 3, times: Some([20, 70, 0, 0]) },
            Node { ports: 1, times: Some([10, 0, 0, 0]) },
        ];
        assert_eq!(propagation_delays(&nodes), Err(1));
    }

    #[test]
    fn extends_a_wrapped_reference_clock() {
        let sent = Instant::now();
        let base = Timebase {
            reference: Station { position: 1, address: 0x1001 }, reference_64: false,
            followers: vec![], sample: Sample { time: u32::MAX.into(), sent },
        };
        assert_eq!(base.reference_time(&9u64.to_le_bytes(), sent + Duration::from_nanos(9)), (1u64 << 32) + 9);
    }
}

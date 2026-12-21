use super::{geometry::*, run};

pub(super) fn turn(a: Q, b: Q) -> f64 {
    2. * mul(conj(a), b)[3].abs().min(1.).acos() * 180. / std::f64::consts::PI
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn turn_between() -> f64 {
    run(|d| turn(quat(d), quat(&d[4..])))
}

pub(super) fn facing(base: Q, own: Q, piece: Q, step: f64) -> Q {
    if step <= 0. {
        return own;
    }
    let mut least = turn(mul(base, own), piece);
    let mut best = own;
    let mut k = 1.;
    while k * step < 360. - 1e-6 {
        let a = k * step * std::f64::consts::PI / 360.;
        let q = mul(own, [0., a.sin(), 0., a.cos()]);
        let angle = turn(mul(base, q), piece);
        if angle < least - 1e-9 {
            least = angle;
            best = q;
        }
        k += 1.;
    }
    best
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn slot_facing(step: f64) -> bool {
    run(|d| {
        let own = quat(&d[4..]);
        let best = facing(quat(d), own, quat(&d[8..]), step);
        d[..4].copy_from_slice(&best);
        best != own
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn reaches_slot(tolerance: f64, reach: f64, max_turn: f64) -> bool {
    run(|d| {
        let slot = Pose::read(d).compose(Pose::read(&d[7..]));
        let part = Pose::read(&d[14..]);
        let half = vec(&d[21..]);
        reaches(slot, part, half, tolerance, reach, max_turn)
    })
}

pub(super) fn reaches(
    slot: Pose,
    part: Pose,
    half: V,
    tolerance: f64,
    reach: f64,
    max_turn: f64,
) -> bool {
    slot.bounds(half, tolerance).overlaps(part.bounds(half, 0.))
        && (!reach.is_finite() || norm2(sub(part.p, slot.p)).sqrt() <= reach)
        && (!max_turn.is_finite() || turn(slot.q, part.q) <= max_turn)
}

#[derive(Default)]
pub(super) struct SlotState {
    pub parts: bool,
    missing: bool,
    pub holds: bool,
    pub occupied: bool,
}

impl SlotState {
    pub fn observe(&mut self, hold: bool, filled: bool) {
        if hold {
            self.holds = true;
            self.occupied |= filled;
        } else {
            self.parts = true;
            self.missing |= !filled;
        }
    }

    pub fn complete(&self) -> bool {
        self.parts && !self.missing
    }
}

// Slot flags in declaration order, then dependency indices. A missing
// prerequisite is represented by an unfilled extra slot.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn slots(count: usize) -> u32 {
    run(|d| {
        let mut state = SlotState::default();
        let mut at = count;
        for i in 0..count {
            let status = d[i] as u32;
            let filled = status & 1 != 0;
            state.observe(status & 2 != 0, filled);
            let n = status >> 2;
            let mut open = !filled;
            for j in 0..n {
                let dep = d[at + j as usize] as usize;
                open &= dep < count && d[dep] as u32 & 1 != 0;
            }
            at += n as usize;
            d[i] = f64::from((status & 3) | ((open as u32) << 2));
        }
        u32::from(state.parts)
            | (u32::from(state.complete()) << 1)
            | (u32::from(state.holds) << 2)
            | (u32::from(state.occupied) << 3)
    })
}

// A component may already carry its own subassembly. Follow seat identities,
// including members listed before their bases, in stable member order.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn riders(root: u32, count: usize) -> usize {
    run(|d| {
        let (links, out) = d.split_at_mut(count * 2);
        let mut n = 0;
        loop {
            let before = n;
            for (i, link) in links.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                if link[0] == 0. || link[0] == root as f64 || link[1] == 0. {
                    continue;
                }
                if link[1] == root as f64 || (0..n).any(|j| out[count + j] == link[1]) {
                    out[n] = i as f64;
                    out[count + n] = link[0];
                    link[0] = 0.;
                    n += 1;
                }
            }
            if before == n {
                return n;
            }
        }
    })
}

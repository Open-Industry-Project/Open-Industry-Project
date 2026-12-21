use super::{FPM, PLAN};

#[derive(Clone)]
pub(super) enum Machine {
    Tower {
        test: f64,
    },
    Scanner {
        count: f64,
        pulse: f64,
        code: f64,
    },
    Flex {
        eyes: u16,
        last_exit: f64,
    },
    Turntable {
        angle: f64,
        rate: f64,
        phase: u8,
        seeded: bool,
    },
}
use Machine::*;

fn wrap(angle: f64) -> f64 {
    let a = angle % 360.;
    if a > 180. {
        a - 360.
    } else if a <= -180. {
        a + 360.
    } else {
        a
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn machine_create(kind: u32, initial: f64) -> usize {
    PLAN.with_borrow_mut(|p| p.machine_create(kind, initial))
}

impl super::Plan {
    pub fn machine_create(&mut self, kind: u32, initial: f64) -> usize {
        let machine = match kind {
            0 => Tower { test: 0. },
            1 => Scanner {
                count: 0.,
                pulse: 0.,
                code: 0.,
            },
            2 => Flex {
                eyes: 0,
                last_exit: -1e9,
            },
            _ => Turntable {
                angle: wrap(initial),
                rate: 0.,
                phase: 0,
                seeded: false,
            },
        };

        if let Some(i) = self.free.pop() {
            self.machines[i] = machine;
            i
        } else {
            self.machines.push(machine);
            self.machines.len() - 1
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn machine_release(slot: usize) {
    PLAN.with_borrow_mut(|p| p.machine_release(slot))
}

impl super::Plan {
    pub fn machine_release(&mut self, slot: usize) {
        self.free.push(slot);
    }
}

impl Machine {
    pub(super) fn snapshot(&self) -> [f64; 5] {
        match *self {
            Tower { test } => [test, 0., 0., 0., 0.],
            Scanner { count, pulse, code } => [count, pulse, code, 0., 1.],
            Flex { eyes, last_exit } => [last_exit, eyes as f64, 0., 0., 2.],
            Turntable {
                angle,
                rate,
                phase,
                seeded,
            } => [angle, rate, phase as f64, u8::from(seeded) as f64, 3.],
        }
    }

    pub(super) fn restore(&mut self, data: &[f64; 5]) {
        match self {
            Tower { test } => *test = data[0],
            Scanner { count, pulse, code } => {
                *count = data[0];
                *pulse = data[1];
                *code = data[2];
            }
            Flex { eyes, last_exit } => {
                *last_exit = data[0];
                *eyes = data[1] as u16;
            }
            Turntable {
                angle,
                rate,
                phase,
                seeded,
            } => {
                *angle = data[0];
                *rate = data[1];
                *phase = data[2] as u8;
                *seeded = data[3] != 0.;
            }
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn machine_snapshot(slot: usize) {
    PLAN.with_borrow_mut(|p| p.machine_snapshot(slot))
}

impl super::Plan {
    pub fn machine_snapshot(&mut self, slot: usize) {
        let data = self.machines[slot].snapshot();
        self.physical[..5].copy_from_slice(&data);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tower(
    slot: usize,
    manual: bool,
    used: bool,
    raw: u32,
    mask: u32,
    dt: f64,
) -> u32 {
    PLAN.with_borrow_mut(|p| p.tower(slot, manual, used, raw, mask, dt))
}

impl super::Plan {
    pub fn tower(
        &mut self,
        slot: usize,
        manual: bool,
        used: bool,
        raw: u32,
        mask: u32,
        dt: f64,
    ) -> u32 {
        let Tower { test } = &mut self.machines[slot] else {
            unreachable!()
        };
        let press = if manual && used { 0.4 } else { 0. };
        let (value, lit) = super::lamp_pattern(test, press, raw, mask, dt);
        self.physical[0] = value as f64;
        self.physical[1] = *test;
        lit
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn scanner(
    slot: usize,
    present: u32,
    marked: u32,
    hit: bool,
    scanned: bool,
    dt: f64,
) -> u32 {
    PLAN.with_borrow_mut(|p| p.scanner(slot, present, marked, hit, scanned, dt))
}

impl super::Plan {
    pub fn scanner(
        &mut self,
        slot: usize,
        present: u32,
        marked: u32,
        hit: bool,
        scanned: bool,
        dt: f64,
    ) -> u32 {
        let Scanner { count, pulse, code } = &mut self.machines[slot] else {
            unreachable!()
        };
        let read = present > marked && hit && !scanned;
        if read {
            *count += 1.;
            *pulse = 0.25;
        } else {
            *pulse = (*pulse - dt).max(0.);
        }
        self.physical[0] = *count;
        self.physical[1] = *code;
        u32::from(read) | (u32::from(*pulse > 0.) << 1) | (u32::from(present > 0) << 2)
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn scanner_code(slot: usize, value: f64) {
    PLAN.with_borrow_mut(|p| p.scanner_code(slot, value))
}

impl super::Plan {
    pub fn scanner_code(&mut self, slot: usize, value: f64) {
        let Scanner { code, .. } = &mut self.machines[slot] else {
            unreachable!()
        };
        *code = value.trunc();
        self.physical[1] = *code;
    }
}

const EXIT: u16 = 1 << 15;

#[unsafe(no_mangle)]
pub extern "C" fn flex_changed(slot: usize, mask: u16, accumulate: bool) -> bool {
    PLAN.with_borrow_mut(|p| p.flex_changed(slot, mask, accumulate))
}

impl super::Plan {
    pub fn flex_changed(&mut self, slot: usize, mask: u16, accumulate: bool) -> bool {
        let Flex { eyes, .. } = self.machines[slot] else {
            unreachable!()
        };
        (mask ^ eyes) & if accumulate { u16::MAX } else { 1 } != 0
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn flex(
    slot: usize,
    mask: u16,
    accumulate: bool,
    speed: f64,
    fpm: bool,
    running: bool,
    released: bool,
    now: f64,
    gap: f64,
) -> u16 {
    PLAN.with_borrow_mut(|p| {
        p.flex(
            slot, mask, accumulate, speed, fpm, running, released, now, gap,
        )
    })
}

impl super::Plan {
    #[expect(clippy::too_many_arguments, reason = "Matches the Wasm binding")]
    pub fn flex(
        &mut self,
        slot: usize,
        mask: u16,
        accumulate: bool,
        speed: f64,
        fpm: bool,
        running: bool,
        released: bool,
        now: f64,
        gap: f64,
    ) -> u16 {
        let Flex { eyes, last_exit } = &mut self.machines[slot] else {
            unreachable!()
        };
        self.physical[0] = if !running {
            0.
        } else if fpm {
            speed * FPM
        } else {
            speed
        };
        self.physical[1] = f64::INFINITY;
        let previous = std::mem::replace(eyes, mask);
        if !accumulate {
            return u16::MAX;
        }
        let end = mask & EXIT != 0;
        if previous & EXIT != 0 && !end {
            *last_exit = now;
        }
        let ready = now - *last_exit >= gap;
        if !end || (released && ready) {
            return u16::MAX;
        }
        if released {
            self.physical[1] = *last_exit + gap;
        }
        // Only the contiguous occupied sections ending at the exit stop.
        u16::MAX.checked_shr(mask.leading_ones()).unwrap_or(0)
    }
}

// The grip engages one step before the turn and releases after the landing step.
#[unsafe(no_mangle)]
pub extern "C" fn turntable(
    slot: usize,
    initial: f64,
    command: f64,
    enabled: bool,
    top: f64,
    speed: f64,
    fpm: bool,
    dt: f64,
) -> u32 {
    PLAN.with_borrow_mut(|p| p.turntable(slot, initial, command, enabled, top, speed, fpm, dt))
}

impl super::Plan {
    #[expect(clippy::too_many_arguments, reason = "Matches the Wasm binding")]
    pub fn turntable(
        &mut self,
        slot: usize,
        initial: f64,
        command: f64,
        enabled: bool,
        top: f64,
        speed: f64,
        fpm: bool,
        dt: f64,
    ) -> u32 {
        let Turntable {
            angle,
            rate,
            phase,
            seeded,
        } = &mut self.machines[slot]
        else {
            unreachable!()
        };
        let seed = !*seeded;
        let target = if seed { initial } else { command };
        *seeded = true;
        let delta = wrap(target - *angle);
        let remaining = delta.abs();
        let pending = remaining > 1e-6;
        *phase = match *phase {
            3 => 0,
            0 if pending && enabled => 1,
            1 => 2,
            other => other,
        };
        if *phase == 2 {
            let accel = top / 0.5;
            *rate = if !enabled {
                (*rate - top / 0.3 * dt).max(0.)
            } else if remaining <= *rate * *rate / (2. * accel) {
                (*rate - accel * dt).max(0.)
            } else {
                (*rate + accel * dt).min(top)
            };
            let travel = *rate * dt;
            if remaining <= travel || !pending {
                *angle = wrap(*angle + delta);
                *phase = 3;
                *rate = 0.;
            } else {
                *angle = wrap(*angle + delta.signum() * travel);
            }
        }
        let settled = !pending || *phase == 3;
        let speed = if fpm { speed * FPM } else { speed };
        self.physical[0] = angle.to_radians();
        self.physical[1] = target;
        self.physical[2] = speed;
        self.physical[3] = if settled { speed } else { 0. };
        self.physical[4] = (delta.signum() * *rate).to_radians();
        u32::from(seed) | (u32::from(settled) << 1) | (u32::from(*phase != 0) << 2)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eye_chain_and_release_deadline() {
        let slot = machine_create(2, 0.);
        let run = |mask, t| flex(slot, mask, true, 1., false, true, true, t, 1.);
        assert_eq!(run(EXIT, 0.), 0xffff);
        assert!(!flex_changed(slot, EXIT, true));
        assert_eq!(run(0, 1.), 0xffff);
        assert_eq!(run(0xe400, 1.5), 0x1fff);
        assert_eq!(PLAN.with_borrow(|p| p.physical[1]), 2.);
        assert_eq!(run(0xffff, 1.9), 0);
        assert_eq!(run(0xffff, 2.), 0xffff);
        machine_release(slot);
    }

    #[test]
    fn turn_arms_and_lands_before_releasing() {
        let slot = machine_create(3, 179.);
        let step = || turntable(slot, 179., -179., true, 100., 1., false, 0.1);
        assert_eq!(step(), 3);
        assert_eq!(step(), 4);
        assert_eq!(step(), 6);
        assert_eq!(step(), 2);
        machine_snapshot(slot);
        assert_eq!(PLAN.with_borrow(|p| p.physical[0]), -179.);
        machine_release(slot);
    }
}

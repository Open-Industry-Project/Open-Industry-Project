//! Drive replay through the same tick boundary as a live run. A PLC check
//! happens after the scan and can reject a tick before physics advances.

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Position {
    pub step: f64,
    pub next: usize,
    pub checked: usize,
}

#[derive(Clone, Copy)]
pub struct ScanCheck {
    expected: f64,
    compare: bool,
}

#[repr(u32)]
#[derive(Debug, PartialEq)]
pub enum Advance {
    Rejected,
    Matched,
    Different,
}

impl ScanCheck {
    pub fn verify(self, actual: Option<f64>) -> Advance {
        if actual.map_or(self.expected.is_nan(), |hash| hash == self.expected) {
            Advance::Matched
        } else if self.compare {
            Advance::Different
        } else {
            Advance::Rejected
        }
    }
}

pub trait Host {
    fn tick(&mut self, check: Option<ScanCheck>) -> Advance;
    fn input(&mut self, index: usize);
    fn world_hash(&mut self) -> f64;
    fn checkpoint(&mut self, position: Position);
    fn probe(&mut self, step: f64);
    fn difference(&mut self, step: f64, plc: bool);
}

#[repr(u32)]
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Finished,
    Stopped,
    PlcMismatch,
    WorldMismatch,
    FinalMismatch,
    Invalid,
}

/// Only the interval being replayed is needed. Each check is (step, plc, world).
/// The absent PLC marker is NaN. Steps are JavaScript safe integers.
pub struct Plan<'a> {
    pub inputs: &'a [f64],
    pub checks: &'a [[f64; 3]],
    pub probes: &'a [f64],
    pub stop: f64,
    pub end: f64,
    pub final_world: f64,
}

impl Plan<'_> {
    fn valid(&self, from: f64) -> bool {
        let valid = |t: f64| t >= from && t <= self.stop && t.trunc() == t;
        if from < 0.
            || self.end > 9_007_199_254_740_991.
            || self.end.trunc() != self.end
            || !valid(from)
            || !valid(self.stop)
            || self.end < self.stop
            || !self.final_world.is_finite()
        {
            return false;
        }
        for times in [self.inputs, self.probes] {
            if !times.is_sorted() || !times.iter().copied().all(valid) {
                return false;
            }
        }
        let mut last = from;
        for &[step, plc, world] in self.checks {
            if !valid(step) || step <= last || plc.is_infinite() || !world.is_finite() {
                return false;
            }
            last = step;
        }
        true
    }

    pub fn run(mut self, host: &mut impl Host, pos: &mut Position, compare: bool) -> Outcome {
        if !self.valid(pos.step) {
            return Outcome::Invalid;
        }
        let mut verified = true;
        loop {
            // A seek resumes just before the inputs for the restored step.
            while self.probes.first() == Some(&pos.step) {
                host.probe(pos.step);
                self.probes = &self.probes[1..];
            }
            if pos.step == self.stop && self.stop < self.end {
                return Outcome::Stopped;
            }
            while self.inputs.first() == Some(&pos.step) {
                host.input(pos.next);
                pos.next += 1;
                self.inputs = &self.inputs[1..];
            }
            if pos.step == self.end {
                return if host.world_hash() == self.final_world {
                    Outcome::Finished
                } else {
                    host.difference(pos.step, false);
                    Outcome::FinalMismatch
                };
            }
            pos.step += 1.;
            let check = self.checks.first().filter(|row| row[0] == pos.step);
            match host.tick(check.map(|row| ScanCheck {
                expected: row[1],
                compare,
            })) {
                Advance::Rejected => return Outcome::PlcMismatch,
                Advance::Different => {
                    verified = false;
                    host.difference(pos.step, true);
                }
                Advance::Matched => {}
            }
            if let Some(&[_, _, expected]) = check {
                if host.world_hash() != expected {
                    if !compare {
                        return Outcome::WorldMismatch;
                    }
                    verified = false;
                    host.difference(pos.step, false);
                }
                self.checks = &self.checks[1..];
                pos.checked += 1;
                if verified {
                    host.checkpoint(*pos);
                }
            }
        }
    }
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod bridge {
    use super::*;
    use std::cell::RefCell;

    #[link(wasm_import_module = "replay")]
    unsafe extern "C" {
        fn tick(check: bool, expected: f64, compare: bool) -> u32;
        fn input(index: usize);
        fn world() -> f64;
        fn checkpoint(step: f64, next: usize, checked: usize);
        fn probe(step: f64);
        fn difference(step: f64, plc: bool);
    }

    struct Engine;

    impl Host for Engine {
        fn tick(&mut self, check: Option<ScanCheck>) -> Advance {
            let result = unsafe {
                match check {
                    Some(c) => tick(true, c.expected, c.compare),
                    None => tick(false, 0., false),
                }
            };
            match result {
                1 => Advance::Matched,
                2 => Advance::Different,
                _ => Advance::Rejected,
            }
        }

        fn input(&mut self, index: usize) {
            unsafe { input(index) }
        }
        fn world_hash(&mut self) -> f64 {
            unsafe { world() }
        }
        fn checkpoint(&mut self, p: Position) {
            unsafe { checkpoint(p.step, p.next, p.checked) }
        }
        fn probe(&mut self, step: f64) {
            unsafe { probe(step) }
        }
        fn difference(&mut self, step: f64, plc: bool) {
            unsafe { difference(step, plc) }
        }
    }

    // Per replay instance. A probe may create its own instance and run another replay.
    thread_local! {
        static DATA: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plan_data(inputs: usize, checks: usize, probes: usize) -> *mut f64 {
        DATA.with_borrow_mut(|data| {
            data.resize(2 + inputs + 3 * checks + probes, 0.);
            data[0] = inputs as f64;
            data[1] = checks as f64;
            data.as_mut_ptr()
        })
    }

    // Called only inside the checked tick, before the world step.
    #[unsafe(no_mangle)]
    pub extern "C" fn plan_plc(expected: f64, actual: f64, compare: bool) -> u32 {
        ScanCheck { expected, compare }.verify((!actual.is_nan()).then_some(actual)) as u32
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plan_run(
        from: f64,
        next: usize,
        checked: usize,
        stop: f64,
        end: f64,
        final_world: f64,
        compare: bool,
    ) -> u32 {
        DATA.with_borrow_mut(|data| {
            let (result, rows) = data.split_at_mut(2);
            let (inputs, rows) = rows.split_at(result[0] as usize);
            let (checks, probes) = rows.split_at(3 * result[1] as usize);
            let plan = Plan {
                inputs,
                checks: checks.as_chunks::<3>().0,
                probes,
                stop,
                end,
                final_world,
            };
            let mut pos = Position {
                step: from,
                next,
                checked,
            };
            let status = plan.run(&mut Engine, &mut pos, compare);
            result[0] = pos.step;
            result[1] = pos.checked as f64;
            status as u32
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct World {
        ticks: u32,
        inputs: Vec<(usize, u32)>,
        probes: Vec<(f64, usize)>,
        saved: Vec<Position>,
        differences: Vec<(f64, bool)>,
    }

    impl Host for World {
        fn tick(&mut self, check: Option<ScanCheck>) -> Advance {
            let result = check.map_or(Advance::Matched, |check| check.verify(None));
            if result != Advance::Rejected {
                self.ticks += 1;
            }
            result
        }
        fn input(&mut self, index: usize) {
            self.inputs.push((index, self.ticks));
        }
        fn world_hash(&mut self) -> f64 {
            self.ticks as f64 + self.inputs.len() as f64
        }
        fn checkpoint(&mut self, pos: Position) {
            self.saved.push(pos);
        }
        fn probe(&mut self, step: f64) {
            self.probes.push((step, self.inputs.len()));
        }
        fn difference(&mut self, step: f64, plc: bool) {
            self.differences.push((step, plc));
        }
    }

    fn start() -> Position {
        Position {
            step: 0.,
            next: 0,
            checked: 0,
        }
    }

    fn example() -> Plan<'static> {
        Plan {
            inputs: &[0., 2., 2., 3.],
            checks: &[[2., f64::NAN, 3.], [3., f64::NAN, 6.]],
            probes: &[0., 2., 2., 3.],
            stop: 3.,
            end: 3.,
            final_world: 7.,
        }
    }

    #[test]
    fn stop_before_writes_and_resume_at_a_verified_checkpoint() {
        let mut pos = start();
        let mut world = World::default();
        let first = Plan {
            inputs: &[0., 2., 2.],
            checks: &[[2., f64::NAN, 3.]],
            probes: &[0., 2.],
            stop: 2.,
            ..example()
        };
        assert_eq!(first.run(&mut world, &mut pos, false), Outcome::Stopped);
        assert_eq!(world.saved, [pos]);
        assert_eq!(
            pos,
            Position {
                step: 2.,
                next: 1,
                checked: 1
            }
        );
        let last = Plan {
            inputs: &[2., 2., 3.],
            checks: &[[3., f64::NAN, 6.]],
            probes: &[2., 2., 3.],
            ..example()
        };
        assert_eq!(last.run(&mut world, &mut pos, false), Outcome::Finished);
        assert_eq!(world.inputs, [(0, 0), (1, 2), (2, 2), (3, 3)]);
        assert_eq!(world.probes, [(0., 0), (2., 1), (2., 1), (2., 1), (3., 3)]);
        assert_eq!(
            world.saved[1],
            Position {
                step: 3.,
                next: 3,
                checked: 2
            }
        );
    }

    #[test]
    fn scan_mismatch_can_prevent_physics_and_comparison_never_saves_after_divergence() {
        let bad = || Plan {
            checks: &[[2., 0., 7.], [3., f64::NAN, 6.]],
            ..example()
        };
        let mut world = World::default();
        assert_eq!(
            bad().run(&mut world, &mut start(), false),
            Outcome::PlcMismatch
        );
        assert_eq!(world.ticks, 1);
        let mut world = World::default();
        assert_eq!(bad().run(&mut world, &mut start(), true), Outcome::Finished);
        assert_eq!(world.ticks, 3);
        assert!(world.saved.is_empty());
        assert_eq!(world.differences, [(2., true), (2., false)]);
        let mut world = World::default();
        let bad_world = Plan {
            checks: &[[2., f64::NAN, 7.]],
            ..example()
        };
        assert_eq!(
            bad_world.run(&mut world, &mut start(), false),
            Outcome::WorldMismatch
        );
        assert_eq!(world.ticks, 2);
        assert_eq!(world.inputs, [(0, 0)]);
    }

    #[test]
    fn rejects_bad_events_before_any_input_or_tick() {
        let mut world = World::default();
        for plan in [
            Plan {
                inputs: &[3., 1.],
                ..example()
            },
            Plan {
                inputs: &[4.],
                ..example()
            },
            Plan {
                checks: &[[0., f64::NAN, 3.]],
                ..example()
            },
            Plan {
                checks: &[[0.5, f64::NAN, 3.]],
                ..example()
            },
            Plan {
                probes: &[2., 1.],
                ..example()
            },
        ] {
            assert_eq!(plan.run(&mut world, &mut start(), false), Outcome::Invalid);
        }
        assert!(world.inputs.is_empty());
        assert_eq!(world.ticks, 0);
    }
}

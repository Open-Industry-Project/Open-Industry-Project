//! PLC releases on the simulation clock. The host runs each body synchronously
//! so the next task can see its outputs and a fault stops the current step.

pub const OVERRUN_SUSTAIN_FRAMES: u32 = 3;
const RELEASE_EPSILON_SEC: f64 = 1e-9;

pub mod dispatch;
#[cfg(any(target_arch = "wasm32", test))]
pub mod forces;
mod timeline;
pub use timeline::TaskTimeline;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Periodic,
    Event,
    Step,
}

#[repr(u32)]
enum Release {
    Normal = 0,
    Periodic = 1,
    Both = 2,
    Sample = 3,
}

#[derive(Clone)]
struct Task {
    kind: Kind,
    period: f64,
    priority: f64,
    trigger: bool,
    ran: u32,
}

impl Task {
    fn due(&self, elapsed: f64) -> bool {
        // A fractional step can end just below its deadline after subtraction.
        self.kind == Kind::Periodic && elapsed >= self.period * (1. - 1e-6)
    }
}

#[derive(Clone)]
pub struct Scheduler {
    period: f64,
    max_catch_up: u32,
    tasks: Vec<Task>,
    boundary: Vec<usize>,
    elapsed: Vec<f64>,
    scans: f64,
    overruns: f64,
    consecutive_sheds: u32,
}

impl Scheduler {
    pub fn new(period: f64, max_catch_up: u32) -> Result<Self, &'static str> {
        if max_catch_up == 0 {
            return Err("Invalid PLC catch-up limit");
        }
        if !period.is_finite() || period <= 0. {
            return Err("Invalid PLC period");
        }
        Ok(Self {
            period,
            max_catch_up,
            tasks: Vec::new(),
            boundary: Vec::new(),
            elapsed: vec![0.],
            scans: 0.,
            overruns: 0.,
            consecutive_sheds: 0,
        })
    }

    /// One row per task in declaration order. The host supplies kind (periodic,
    /// event or step), period in seconds, priority and presence of a trigger.
    /// No rows means a single program on the host's adjustable period.
    pub fn configure(&mut self, rows: &[f64]) -> Result<(), &'static str> {
        let (rows, extra) = rows.as_chunks::<4>();
        if !extra.is_empty()
            || rows.len() as u64 * (1 + u64::from(self.max_catch_up)) > u64::from(u32::MAX)
        {
            return Err("Invalid PLC task count");
        }
        let mut tasks = Vec::with_capacity(rows.len());
        let mut boundary = Vec::new();
        for (index, &[kind, period, priority, edge]) in rows.iter().enumerate() {
            let kind = match kind {
                0. if period.is_finite() && period > 0. => Kind::Periodic,
                1. => Kind::Event,
                2. => Kind::Step,
                _ => return Err("Invalid PLC task kind or period"),
            };
            // An untasked program has infinite priority number and runs last.
            if priority.is_nan() || !matches!(edge, 0. | 1.) {
                return Err("Invalid PLC task priority or trigger");
            }
            let trigger = edge != 0.;
            if kind == Kind::Event || trigger {
                boundary.push(index);
            }
            tasks.push(Task {
                kind,
                period,
                priority,
                trigger,
                ran: 0,
            });
        }
        boundary.sort_by(|&a, &b| tasks[a].priority.partial_cmp(&tasks[b].priority).unwrap());
        boundary.extend((0..tasks.len()).filter(|&i| tasks[i].kind == Kind::Step));
        self.tasks = tasks;
        self.boundary = boundary;
        Ok(())
    }

    pub fn period(&self) -> f64 {
        self.period
    }

    pub fn set_period(&mut self, period: f64) -> Result<(), &'static str> {
        if !period.is_finite() || period <= 0. {
            return Err("Invalid PLC period");
        }
        self.period = period;
        Ok(())
    }

    pub fn scans_run(&self) -> f64 {
        self.scans
    }

    pub fn overruns(&self) -> f64 {
        self.overruns
    }

    pub fn reset(&mut self) {
        self.elapsed.fill(0.);
        self.consecutive_sheds = 0;
    }

    /// A live edit or a restored run keeps scan phase and diagnostics.
    /// Periods and task definitions belong to the receiving program.
    pub fn timing(&self) -> Vec<f64> {
        let mut values = Vec::with_capacity(3 + self.elapsed.len());
        values.extend([self.scans, self.overruns, f64::from(self.consecutive_sheds)]);
        values.extend_from_slice(&self.elapsed);
        values
    }

    pub fn restore(&mut self, values: &[f64]) -> Result<(), &'static str> {
        let &[scans, overruns, sheds, ref elapsed @ ..] = values else {
            return Err("Missing PLC timing");
        };
        if elapsed.is_empty()
            || !values.iter().all(|v| v.is_finite())
            || scans < 0.
            || scans.fract() != 0.
            || overruns < 0.
            || overruns.fract() != 0.
            || sheds != f64::from(sheds as u32)
        {
            return Err("Invalid PLC timing");
        }
        self.scans = scans;
        self.overruns = overruns;
        self.consecutive_sheds = sheds as u32;
        self.elapsed.clear();
        self.elapsed.extend_from_slice(elapsed);
        Ok(())
    }

    /// The callback receives the task index (-1 for a single program), dt,
    /// release kind and seconds behind the step boundary (-1 for a sample).
    /// A sample counts as a scan only if the host reports that its body ran.
    pub fn advance<E>(
        &mut self,
        seconds: f64,
        mut tick: impl FnMut(i32, f64, u32, f64) -> Result<bool, E>,
    ) -> Result<(u32, bool), E> {
        let count = self.tasks.len().max(1);
        if self.elapsed.len() != count {
            self.elapsed.clear();
            self.elapsed.resize(count, 0.);
        }
        let mut scans = 0;
        let mut shed = false;
        if self.tasks.is_empty() {
            let elapsed = &mut self.elapsed[0];
            *elapsed += seconds.max(0.);
            let threshold = self.period * (1. - 1e-6);
            while *elapsed >= threshold && scans < self.max_catch_up {
                let remainder = *elapsed - self.period;
                tick(-1, self.period, Release::Normal as u32, remainder.max(0.))?;
                *elapsed = remainder;
                scans += 1;
            }
            shed = *elapsed >= threshold;
            if shed {
                *elapsed = 0.;
            }
        } else {
            for (task, elapsed) in self.tasks.iter_mut().zip(&mut self.elapsed) {
                task.ran = 0;
                if task.kind == Kind::Periodic {
                    *elapsed += seconds.max(0.);
                }
            }
            while let Some(index) = self.next_due() {
                let task = &mut self.tasks[index];
                let behind = self.elapsed[index] - task.period;
                let mut dt = task.period;
                let mut release = Release::Normal;
                if task.trigger {
                    // The previous boundary sampled the edge and advanced its
                    // clock, even when the input was low.
                    if task.ran == 0 {
                        dt = (seconds - behind).max(0.);
                    }
                    release = if behind <= RELEASE_EPSILON_SEC {
                        Release::Both
                    } else {
                        Release::Periodic
                    };
                }
                tick(index as i32, dt, release as u32, behind.max(0.))?;
                self.elapsed[index] = behind;
                task.ran += 1;
                scans += 1;
            }
            if seconds > 0. {
                for &index in &self.boundary {
                    let task = &self.tasks[index];
                    let mut dt = seconds;
                    let mut release = Release::Normal;
                    if task.kind == Kind::Periodic {
                        if task.ran != 0 {
                            dt = self.elapsed[index];
                            if dt <= RELEASE_EPSILON_SEC {
                                continue; // The coincident release sampled the edge.
                            }
                        }
                        release = Release::Sample;
                    }
                    scans += u32::from(tick(index as i32, dt, release as u32, -1.)?);
                }
            }
            for (task, elapsed) in self.tasks.iter().zip(&mut self.elapsed) {
                if task.due(*elapsed) {
                    shed = true;
                    *elapsed = 0.;
                }
            }
        }
        if shed {
            self.consecutive_sheds = self.consecutive_sheds.saturating_add(1);
            if self.consecutive_sheds >= OVERRUN_SUSTAIN_FRAMES {
                self.overruns += 1.;
            }
        } else {
            self.consecutive_sheds = 0;
        }
        self.scans += f64::from(scans);
        Ok((scans, shed))
    }

    // Earliest release first. A tie uses priority, then declaration order.
    fn next_due(&self) -> Option<usize> {
        let mut pick: Option<usize> = None;
        for (i, task) in self.tasks.iter().enumerate() {
            if task.ran >= self.max_catch_up || !task.due(self.elapsed[i]) {
                continue;
            }
            if let Some(p) = pick {
                let delta =
                    (self.elapsed[i] - task.period) - (self.elapsed[p] - self.tasks[p].period);
                if delta.abs() <= RELEASE_EPSILON_SEC {
                    if task.priority >= self.tasks[p].priority {
                        continue;
                    }
                } else if delta < 0. {
                    continue;
                }
            }
            pick = Some(i);
        }
        pick
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn advance(clock: &mut Scheduler, seconds: f64) -> (u32, bool) {
        clock
            .advance(seconds, |_, _, _, _| Ok::<_, ()>(true))
            .unwrap()
    }

    #[test]
    fn single_program_retunes_without_losing_the_remainder() {
        let mut clock = Scheduler::new(0.01, 8).unwrap();
        assert_eq!(advance(&mut clock, 0.007), (0, false));
        assert_eq!(advance(&mut clock, -0.1), (0, false));
        clock.set_period(0.005).unwrap();
        assert_eq!(clock.period(), 0.005);
        let mut calls = vec![];
        clock
            .advance(0.008, |i, dt, kind, behind| {
                assert_eq!((i, dt, kind), (-1, 0.005, 0));
                calls.push((behind * 1e6).round() as i32);
                Ok::<_, ()>(true)
            })
            .unwrap();
        assert_eq!(calls, [10000, 5000, 0]);
        assert_eq!(clock.scans_run(), 3.);
    }

    #[test]
    fn periodic_order_then_edge_priority_then_step() {
        let mut clock = Scheduler::new(0.01, 8).unwrap();
        clock
            .configure(&[
                2.,
                0.,
                f64::INFINITY,
                0.,
                0.,
                0.01,
                9.,
                0.,
                1.,
                0.,
                8.,
                1.,
                0.,
                0.02,
                2.,
                0.,
                1.,
                0.,
                1.,
                1.,
                0.,
                0.02,
                2.,
                0.,
            ])
            .unwrap();
        assert_eq!(advance(&mut clock, 0.), (0, false));
        let mut calls = vec![];
        let result = clock
            .advance(0.02, |index, _, _, behind| {
                calls.push((index, behind));
                Ok::<_, ()>(index != 4)
            })
            .unwrap();
        assert_eq!(
            calls,
            [
                (1, 0.01),
                (3, 0.),
                (5, 0.),
                (1, 0.),
                (4, -1.),
                (2, -1.),
                (0, -1.)
            ]
        );
        assert_eq!(result, (6, false));
    }

    #[test]
    fn combined_trigger_advances_once_per_release_and_samples_the_remainder() {
        let mut clock = Scheduler::new(0.01, 8).unwrap();
        clock.configure(&[0., 0.02, 1., 1.]).unwrap();
        let mut calls = vec![];
        for dt in [0.005, 0.04, 0.015] {
            clock
                .advance(dt, |_, dt, release, _| {
                    calls.push((release, (dt * 1000.).round() as i32));
                    Ok::<_, ()>(release != 3)
                })
                .unwrap();
        }
        assert_eq!(calls, [(3, 5), (1, 15), (1, 20), (3, 5), (2, 15)]);
        assert_eq!(clock.scans_run(), 3.);
    }

    #[test]
    fn restore_preserves_each_tasks_phase_and_sustained_overruns() {
        let rows = [0., 0.001, 1., 0., 0., 0.03, 2., 0.];
        let mut clock = Scheduler::new(0.01, 2).unwrap();
        clock.configure(&rows).unwrap();
        for _ in 0..2 {
            assert_eq!(advance(&mut clock, 0.01), (2, true));
        }
        assert_eq!(clock.overruns(), 0.);
        let state = clock.timing();
        let mut fresh = Scheduler::new(0.01, 2).unwrap();
        fresh.restore(&state).unwrap();
        fresh.configure(&rows).unwrap();
        assert_eq!(advance(&mut fresh, 0.01), (3, true));
        assert_eq!((fresh.scans_run(), fresh.overruns()), (7., 1.));
        fresh.reset();
        assert_eq!(advance(&mut fresh, 0.01), (2, true));
        assert_eq!(fresh.overruns(), 1.);
        fresh.configure(&[]).unwrap();
        assert_eq!(advance(&mut fresh, 0.005), (0, false));
        assert_eq!(advance(&mut fresh, 0.005), (1, false));
    }

    #[test]
    fn fault_stops_at_the_offending_release() {
        let mut clock = Scheduler::new(0.01, 8).unwrap();
        clock
            .configure(&[0., 0.01, 1., 0., 0., 0.01, 2., 0.])
            .unwrap();
        let mut calls = vec![];
        let result = clock.advance(0.02, |i, _, _, _| {
            calls.push(i);
            if i == 1 { Err("fault") } else { Ok(true) }
        });
        assert_eq!(result, Err("fault"));
        assert_eq!(calls, [0, 1]);
        assert_eq!(advance(&mut clock, 0.), (3, false));
    }

    #[test]
    fn invalid_input_leaves_existing_controller_intact() {
        assert!(Scheduler::new(0., 1).is_err());
        assert!(Scheduler::new(0.01, 0).is_err());
        let mut clock = Scheduler::new(0.01, 8).unwrap();
        clock.configure(&[0., 0.005, 3., 0.]).unwrap();
        assert!(clock.set_period(f64::NAN).is_err());
        assert!(clock.configure(&[0., 0., 1., 0.]).is_err());
        assert!(clock.configure(&[1., 0., f64::NAN, 1.]).is_err());
        assert!(clock.configure(&[1.]).is_err());
        assert!(clock.restore(&[1., 2., 3., f64::NAN]).is_err());
        assert_eq!(advance(&mut clock, 0.01), (2, false));
    }
}

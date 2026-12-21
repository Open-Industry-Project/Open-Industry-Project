//! Fixed-step execution shared by the worker, replay and desktop.
//! Host calls borrow a whole phase. No host handle or world pointer survives a call.
use std::collections::VecDeque;

pub mod plc;
pub mod plc_io;
mod plc_port;

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Phase {
    Scan = 1,
    Begin = 2,
    Parts = 3,
    AfterParts = 4,
    Flow = 5,
    Drives = 6,
    Surfaces = 7,
    Solve = 8,
    Commit = 9,
    Checkpoint = 10,
    Breakpoint = 11,
    HasController = 12,
    Publish = 13,
    Reply = 14,
    Interrupted = 15,
    Hit = 16,
}

#[repr(u32)]
pub enum Command {
    Start = 1,
    Scale = 2,
    Pause = 3,
    Step = 4,
    Dirty = 5,
}

pub trait Host {
    type Error;
    fn now(&self) -> f64;
    fn call(&mut self, op: Phase, a: f64, b: f64) -> Result<u32, Self::Error>;
    fn solve(&mut self, world: u32, dt: f64) -> Result<u32, Self::Error>;
    /// Optional hook giving the native publisher the step's scheduled wall time
    /// and nominal publication cadence before `Phase::Publish`.
    fn publish_timing(&mut self, _scheduled_ms: f64, _cadence_ms: f64) {}
}

#[derive(PartialEq, Eq)]
#[repr(u32)]
pub enum Outcome {
    Complete = 0,
    Mismatch = 1,
    Deferred = 2,
}

/// Sample the controller before another thread can start its next scan.
/// A deferred line transition has already run parts. On resumption the host
/// has finished the transition and committed the step.
pub fn advance<H: Host>(
    host: &mut H,
    step: u64,
    dt: f64,
    resume: bool,
) -> Result<Outcome, H::Error> {
    use Phase::*;
    let next = (step + 1) as f64;
    if !resume {
        if host.call(Scan, next, 0.)? != 0 {
            return Ok(Outcome::Mismatch);
        }
        let flags = match host.call(Begin, step as f64, 0.)? {
            0 => {
                host.call(Parts, 0., 0.)?;
                host.call(AfterParts, 0., 0.)?;
                host.call(Flow, 0., 0.)?;
                host.call(Drives, 0., 0.)?;
                let world = host.call(Surfaces, 0., 0.)?;
                host.solve(world, dt)?
            }
            1 => 0, // Compiled line or an opaque test world.
            _ => return Ok(Outcome::Deferred),
        };
        host.call(Commit, next, flags as f64)?;
    }
    host.call(Checkpoint, next, 0.)?;
    Ok(Outcome::Complete)
}

// Allow roughly 50 ms of backlog even at high rates. Slow motion keeps
// three steps of headroom. Discard the rest after a long stall.
pub fn catch_up(scale: f64, hz: u32) -> u32 {
    (3. * scale * hz as f64 / 60.).ceil().max(3.) as u32
}

struct Request {
    count: u64,
    until: f64,
    seq: f64,
    done: u64,
}

impl Request {
    fn complete(&self, time: f64) -> bool {
        if self.until.is_nan() {
            self.done >= self.count
        } else {
            time + 1e-9 >= self.until
        }
    }

    fn reply<H: Host>(&self, host: &mut H, op: Phase) -> Result<(), H::Error> {
        if !self.seq.is_nan() {
            host.call(op, self.seq, self.done as f64)?;
        }
        Ok(())
    }
}

pub struct Runtime {
    hz: u32,
    step: u64,
    scale: f64,
    last_ms: f64,
    credit_ms: f64,
    started: bool,
    paused: bool,
    was_paused: bool,
    dirty: bool,
    // Preserve the number already executed in this burst across a module load.
    deferred: Option<u32>,
    requests: VecDeque<Request>,
    finished: usize,
}

impl Runtime {
    pub fn new(hz: u32, now: f64) -> Self {
        Self {
            hz,
            step: 0,
            scale: 1.,
            last_ms: now,
            credit_ms: 0.,
            started: false,
            paused: false,
            was_paused: false,
            dirty: false,
            deferred: None,
            requests: VecDeque::new(),
            finished: 0,
        }
    }

    fn interrupt<H: Host>(&mut self, host: &mut H) -> Result<(), H::Error> {
        for request in self.requests.drain(..) {
            request.reply(host, Phase::Interrupted)?;
        }
        self.finished = 0;
        Ok(())
    }

    fn running(&self) -> bool {
        self.started && !self.paused && !self.was_paused && self.deferred.is_none()
    }

    /// A worker with coarse timers can also wake on a matching refresh.
    /// Keep an independent timer a quarter step beyond the next refresh
    /// in case the browser stops delivering frames.
    pub fn refresh_backup_ms(&self, frame: f64, interval: f64) -> Option<f64> {
        let period = 1000. / self.hz as f64 / self.scale;
        (self.running()
            && (8.0..=20.).contains(&period)
            && frame.is_finite()
            && (interval - period).abs() <= period / 8.)
            .then_some(frame + period * 1.25)
    }

    /// Absolute host time for the next wake. Account for fractional steps
    /// here so late timers and time spent solving do not shift the clock.
    /// A display sample gives the last refresh time and interval in ms.
    pub fn next_wake_ms(&self, display: Option<(f64, f64)>) -> f64 {
        const POLL: f64 = 8.;
        if !self.running() {
            return self.last_ms + POLL;
        }
        let step = 1000. / self.hz as f64;
        // Group fast steps into one publication. At slow rates keep checking
        // for commands between steps without sleeping past the next one.
        let period = step / self.scale;
        let batch = (POLL / period).ceil().max(1.);
        let remaining = (batch * step - self.credit_ms) / self.scale;
        if remaining > 20. {
            return self.last_ms + POLL;
        }
        let due = self.last_ms + remaining.max(0.);
        // At matching rates a timer can land on the display refresh every
        // time. Leave room for timer jitter and delivery on either side.
        // Only delay the wake. The elapsed time and step count stay real.
        if let Some((frame, interval)) = display
            && (POLL..=20.).contains(&period)
            && (interval - period).abs() <= 0.25
            && (self.last_ms - frame).abs() < 2000.
        {
            let phase = (frame - due) / period + 1. / 3.;
            let slack = (phase - phase.floor()) * period;
            if slack <= period * 0.6 {
                return due + slack;
            }
        }
        due
    }

    /// The worker serializes commands with complete ticks, including deferred ones.
    pub fn command<H: Host>(
        &mut self,
        code: u32,
        a: f64,
        b: f64,
        c: f64,
        host: &mut H,
    ) -> Result<(), H::Error> {
        if code == Command::Start as u32 && !self.started {
            self.started = true;
            self.last_ms = host.now();
        } else if code == Command::Scale as u32 {
            if a.is_finite() && a > 0. {
                self.scale = a;
            }
        } else if code == Command::Pause as u32 {
            self.paused = a != 0.;
            if !self.paused {
                self.interrupt(host)?;
            }
        } else if code == Command::Step as u32 {
            let request = Request {
                count: a as u64,
                until: b,
                seq: c,
                done: 0,
            };
            if self.paused {
                self.requests.push_back(request);
            } else {
                request.reply(host, Phase::Interrupted)?;
            }
        } else if code == Command::Dirty as u32 {
            self.dirty = self.paused;
        }
        Ok(())
    }

    /// The host put the world back at `step`. Requested steps belonged to the
    /// run that was left.
    pub fn rewind<H: Host>(&mut self, step: u64, host: &mut H) -> Result<(), H::Error> {
        self.interrupt(host)?;
        self.step = step;
        self.credit_ms = 0.;
        self.last_ms = host.now();
        self.deferred = None;
        self.dirty = self.paused;
        Ok(())
    }

    /// Resume queued requests on another host at a completed step boundary.
    pub fn pending_steps(&self) -> impl ExactSizeIterator<Item = (u64, f64, f64, u64)> + '_ {
        self.requests.iter().map(|r| (r.count.saturating_sub(r.done), r.until, r.seq, r.done))
    }

    pub fn pump<H: Host>(&mut self, host: &mut H) -> Result<(), H::Error> {
        if !self.started {
            return Ok(());
        }
        let now = host.now();
        let elapsed = (now - self.last_ms).max(0.);
        self.last_ms = now;
        let was_paused = self.was_paused;
        self.was_paused = self.paused;
        let period = 1000. / self.hz as f64;
        let resumed = self.deferred.is_some();
        if self.paused {
            if self.requests.is_empty() {
                let table =
                    !was_paused && self.step != 0 && host.call(Phase::HasController, 0., 0.)? != 0;
                if self.dirty || table {
                    host.publish_timing(0., 0.);
                    host.call(Phase::Publish, 1., table as u8 as f64)?;
                    self.dirty = false;
                }
                return Ok(());
            }
        } else if was_paused {
            self.credit_ms = 0.;
            return Ok(());
        } else if !resumed {
            self.credit_ms += elapsed * self.scale;
        }

        let cap = catch_up(self.scale, self.hz);
        let mut steps = self.deferred.unwrap_or_default();
        let mut hit = false;
        loop {
            if self.paused {
                let Some(request) = self.requests.get(self.finished) else {
                    break;
                };
                if request.complete(self.step as f64 / self.hz as f64) {
                    self.finished += 1;
                    continue;
                }
                // A deferred step has already changed the world. Account for
                // it before yielding to edits or the watchdog.
                if self.deferred.is_none() && (resumed || host.now() - now >= 40.) {
                    break;
                }
            } else if self.deferred.is_none()
                && (resumed || steps >= cap || self.credit_ms < period)
            {
                break;
            }

            match advance(
                host,
                self.step,
                1. / self.hz as f64,
                self.deferred.is_some(),
            )? {
                Outcome::Complete => self.deferred = None,
                Outcome::Deferred => {
                    self.deferred = Some(steps);
                    return Ok(());
                }
                Outcome::Mismatch => return Ok(()),
            }
            self.step += 1;
            steps += 1;
            if self.paused {
                self.requests[self.finished].done += 1;
            } else {
                self.credit_ms -= period;
            }
            if host.call(Phase::Breakpoint, self.step as f64, 0.)? != 0 {
                hit = true;
                self.paused = true;
                self.was_paused = true;
                break;
            }
        }
        if steps == cap && self.credit_ms >= period {
            self.credit_ms = 0.;
        }
        if !self.paused && steps == 0 {
            return Ok(());
        }
        self.dirty = false;
        // A group of replies observes one published frame and one timestamp.
        let held = self.paused as u8 as f64;
        if !self.paused {
            let wall_step = period / self.scale;
            let cadence_ms = (8. / wall_step).ceil().max(1.) * wall_step;
            let scheduled_ms = self.last_ms - (self.credit_ms / self.scale).max(0.);
            host.publish_timing(scheduled_ms, cadence_ms);
        } else {
            host.publish_timing(0., 0.);
        }
        host.call(Phase::Publish, held, held)?;
        for request in self.requests.drain(..self.finished) {
            request.reply(host, Phase::Reply)?;
        }
        self.finished = 0;
        if hit && let Some(request) = self.requests.pop_front() {
            request.reply(host, Phase::Hit)?;
            self.interrupt(host)?;
        }
        Ok(())
    }
}

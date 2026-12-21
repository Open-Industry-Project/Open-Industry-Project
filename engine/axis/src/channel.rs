//! A channel has one scan baseline and one observable sample. Commands
//! replace the baseline plan and resample the same interval. A home that
//! finishes in this interval makes the sample the new starting point.
use super::profile::{Profile, Sample};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
pub struct Limits {
    enabled: bool,
    lo: f64,
    hi: f64,
    dec: f64,
}

impl Limits {
    pub fn new(on: bool, positive: f64, negative: f64, dec: f64) -> Self {
        Self {
            enabled: on && positive.is_finite() && negative.is_finite(),
            lo: positive.min(negative),
            hi: positive.max(negative),
            dec,
        }
    }
    fn outside(&self, x: f64) -> bool {
        let epsilon = 1e-12 * 1.0_f64.max(self.hi.abs()).max(self.lo.abs());
        self.enabled && (x > self.hi + epsilon || x < self.lo - epsilon)
    }
    fn crosses(&self, point: Sample, dec: f64) -> bool {
        self.enabled
            && (self.outside(point.x)
                || self.outside(point.x + point.v * point.v.abs() / (2. * dec)))
    }
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
pub struct Input {
    pub cmd: i32,
    pub position: f64,
    pub velocity: f64,
    pub acc: f64,
    pub dec: f64,
    pub buffered: bool,
}

#[derive(Default, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[repr(i16)]
enum State {
    #[default]
    Disabled,
    Standstill,
    Homing,
    Discrete,
    Continuous,
    Stopping = 6,
    ErrorStop = 7,
}

#[derive(Default, Clone, Copy, PartialEq, Serialize, Deserialize)]
enum Mode {
    #[default]
    Idle,
    Home,
    Position,
    Velocity,
    Brake,
}

// CMD values sent by the compiled motion library.
const POWER_ON: i32 = 1;
const POWER_OFF: i32 = 2;
const MOVE_ABSOLUTE: i32 = 3;
const MOVE_RELATIVE: i32 = 4;
const MOVE_VELOCITY: i32 = 5;
const HALT: i32 = 6;
const STOP: i32 = 7;
const RELEASE_STOP: i32 = 8;
const RESET: i32 = 9;
const HOME: i32 = 10;

const NOT_POWERED: i32 = 1;
const IN_ERROR: i32 = 2;
const STOP_ACTIVE: i32 = 3;
const INVALID_TARGET: i32 = 4;
const BAD_DYNAMICS: i32 = 5;
const LIMIT_REACHED: i16 = 6;
const STILL_MOVING: i32 = 7;

#[derive(Default, Clone, Copy, Serialize, Deserialize)]
struct Axis {
    point: Sample,
    profile: Profile,
    goal: f64,
    dec: f64,
    state: State,
    mode: Mode,
    powered: bool,
    homed: bool,
    home_pending: bool,
    stop_held: bool,
    fault: bool,
    id: i32,
    done: i32,
    next: i32,
    // Each snapshot sees a suffix of the channel's pending commands.
    // Sampling may start one move without consuming it from the baseline.
    waiting: usize,
}

impl Axis {
    fn accept(&mut self) -> i32 {
        self.next = self.next.wrapping_add(1);
        self.id = self.next;
        self.waiting = 0;
        self.id
    }

    fn start(&mut self, i: Input, id: i32) {
        self.id = id;
        self.dec = i.dec;
        if i.cmd == MOVE_VELOCITY {
            self.profile = Profile::velocity(self.point, i.velocity, i.acc, i.dec);
            self.mode = Mode::Velocity;
            self.state = State::Continuous;
        } else {
            self.goal = if i.cmd == MOVE_RELATIVE {
                self.point.x + i.position
            } else {
                i.position
            };
            self.profile = Profile::position(self.point, self.goal, i.velocity.abs(), i.acc, i.dec);
            self.mode = Mode::Position;
            self.state = State::Discrete;
        }
    }

    fn start_queued(&mut self, queue: &VecDeque<Input>) {
        if self.waiting > 0 {
            let i = queue[queue.len() - self.waiting];
            self.waiting -= 1;
            self.start(i, self.next.wrapping_sub(self.waiting as i32));
        }
    }

    fn command(&mut self, i: Input, queue: &mut VecDeque<Input>) -> i32 {
        use State::*;
        match i.cmd {
            POWER_ON | POWER_OFF => {
                let on = i.cmd == POWER_ON;
                if on != self.powered {
                    self.powered = on;
                    if on {
                        self.state = if self.fault { ErrorStop } else { Standstill };
                    } else {
                        self.point.v = 0.;
                        self.waiting = 0;
                        self.stop_held = false;
                        self.mode = Mode::Idle;
                        self.state = Disabled;
                    }
                }
                return self.id;
            }
            RELEASE_STOP => {
                self.stop_held = false;
                if self.state == Stopping && self.point.v == 0. {
                    self.state = Standstill;
                }
                return self.id;
            }
            RESET => {
                if self.state == ErrorStop {
                    if self.point.v != 0. {
                        return -STILL_MOVING;
                    }
                    self.fault = false;
                    self.mode = Mode::Idle;
                    self.state = if self.powered { Standstill } else { Disabled };
                }
                return self.id;
            }
            MOVE_ABSOLUTE | MOVE_RELATIVE | MOVE_VELOCITY | HALT | STOP | HOME => {}
            _ => return -BAD_DYNAMICS,
        }
        if !self.powered {
            return -NOT_POWERED;
        }
        if self.state == ErrorStop {
            return -IN_ERROR;
        }
        if self.state == Stopping && i.cmd != STOP {
            return -STOP_ACTIVE;
        }
        if i.cmd == HOME {
            if self.point.v != 0. {
                return -STILL_MOVING;
            }
            if !i.position.is_finite() {
                return -INVALID_TARGET;
            }
            self.mode = Mode::Home;
            self.home_pending = true;
            self.goal = i.position;
            self.state = Homing;
            return self.accept();
        }
        if matches!(i.cmd, MOVE_ABSOLUTE | MOVE_RELATIVE) && !i.position.is_finite() {
            return -INVALID_TARGET;
        }
        if !i.dec.is_finite() || i.dec <= 0. {
            return -BAD_DYNAMICS;
        }
        if matches!(i.cmd, HALT | STOP) {
            self.dec = i.dec;
            self.profile = Profile::brake(self.point, i.dec);
            self.stop_held = i.cmd == STOP;
            self.mode = Mode::Brake;
            self.state = if self.stop_held { Stopping } else { Discrete };
            return self.accept();
        }
        if !i.acc.is_finite()
            || i.acc <= 0.
            || (if i.cmd == MOVE_VELOCITY {
                !i.velocity.is_finite()
            } else {
                i.velocity == 0. || i.velocity.is_nan()
            })
        {
            return -BAD_DYNAMICS;
        }
        let busy = self.waiting > 0 || (self.mode != Mode::Idle && self.done != self.id);
        if i.buffered && busy {
            queue.push_back(i);
            self.waiting += 1;
            self.next = self.next.wrapping_add(1);
            return self.next;
        }
        let id = self.accept();
        self.start(i, id);
        id
    }

    fn finish(&mut self) {
        self.point.v = 0.;
        self.profile.finish();
        if self.state == State::ErrorStop {
            self.mode = Mode::Idle;
            return;
        }
        self.done = self.id;
        if self.state != State::Stopping || !self.stop_held {
            self.state = State::Standstill;
        }
        if self.mode == Mode::Brake {
            self.mode = Mode::Idle;
        }
    }

    fn step(&mut self, dt: f64, limits: Limits, queue: &VecDeque<Input>) {
        if dt <= 0. || !self.powered {
            return;
        }
        match self.mode {
            Mode::Idle => {
                if self.state == State::Stopping && !self.stop_held {
                    self.state = State::Standstill;
                }
                return;
            }
            Mode::Home => {
                if self.home_pending {
                    self.home_pending = false;
                } else {
                    self.point.x = self.goal;
                    self.homed = true;
                    self.mode = Mode::Idle;
                    self.state = State::Standstill;
                    self.done = self.id;
                    self.start_queued(queue);
                }
                return;
            }
            _ => {}
        }
        let before = self.point;
        let (mut sample, mut over) = self.profile.advance(dt);
        if over && self.mode == Mode::Position && !limits.outside(self.goal) {
            self.point.x = self.goal;
            self.finish();
            self.start_queued(queue);
            return;
        }
        let dec = if limits.dec > 0. && limits.dec.is_finite() {
            limits.dec
        } else {
            self.dec
        };
        if self.state != State::ErrorStop && limits.crosses(sample, dec) {
            // Never expose a point from which the axis cannot stop in range.
            self.waiting = 0;
            self.fault = true;
            self.state = State::ErrorStop;
            self.mode = Mode::Brake;
            self.profile = Profile::brake(before, dec);
            (sample, over) = self.profile.advance(dt);
        }
        self.point = sample;
        if self.fault && limits.enabled {
            self.point.x = self.point.x.clamp(limits.lo, limits.hi);
        }
        if self.mode == Mode::Brake && over {
            self.finish();
            if self.state == State::Standstill {
                self.start_queued(queue);
            }
        } else if self.mode == Mode::Velocity && over && self.done != self.id {
            self.done = self.id;
            if self.waiting > 0 {
                // InVelocity hands off in the same scan, unlike a position move.
                self.point = before;
                self.start_queued(queue);
                self.point = self.profile.advance(dt).0;
            }
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Channel {
    baseline: Axis,
    current: Axis,
    queue: VecDeque<Input>,
    limits: Limits,
    now: Option<f64>,
    dt: f64,
    settled: bool,
}

#[derive(Debug, PartialEq)]
pub struct Output {
    pub ids: [i32; 5],
    pub state: i16,
    pub x: f64,
    pub v: f64,
    pub error: i16,
    pub powered: bool,
    pub homed: bool,
}

impl Channel {
    pub fn valid(&self) -> bool {
        let limits = self.limits;
        (!limits.enabled || limits.lo <= limits.hi)
            && self.baseline.waiting.max(self.current.waiting) == self.queue.len()
            && self.baseline.profile.valid()
            && self.current.profile.valid()
    }

    pub fn pending_bytes(&self) -> usize {
        self.queue.capacity() * size_of::<Input>()
    }

    pub fn call(&mut self, now: f64, i: Input, limits: Limits) -> Output {
        if self.now != Some(now) {
            self.dt = self.now.map_or(0., |old| (now - old).max(0.) / 1e9);
            self.now = Some(now);
            self.baseline = self.current;
            self.current.step(self.dt, self.limits, &self.queue);
            self.settled = self.baseline.mode == Mode::Home && self.current.mode != Mode::Home;
        }
        self.limits = limits;
        let id = if i.cmd == 0 {
            0
        } else if self.settled {
            let id = self.current.command(i, &mut self.queue);
            self.baseline = self.current;
            id
        } else {
            let id = self.baseline.command(i, &mut self.queue);
            self.current = self.baseline;
            self.current.step(self.dt, self.limits, &self.queue);
            id
        };
        let axis = &self.current;
        let waiting = self.baseline.waiting.max(axis.waiting);
        while self.queue.len() > waiting {
            self.queue.pop_front();
        }
        if self.queue.capacity() > 128 && self.queue.capacity() > waiting * 4 {
            self.queue.shrink_to_fit();
        }
        let (lo, hi) = if axis.waiting == 0 {
            (0, -1)
        } else {
            (axis.next.wrapping_sub(axis.waiting as i32 - 1), axis.next)
        };
        Output {
            ids: [id, axis.id, axis.done, lo, hi],
            state: axis.state as i16,
            x: axis.point.x,
            v: axis.point.v,
            error: if axis.state == State::ErrorStop {
                LIMIT_REACHED
            } else {
                0
            },
            powered: axis.powered,
            homed: axis.homed,
        }
    }
}

pub(super) mod servo;

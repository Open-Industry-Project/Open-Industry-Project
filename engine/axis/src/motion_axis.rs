//! Standalone PLCopen single-axis trapezoidal motion kernel (`core/motionAxis.ts`).
//! Keeps exact double-precision kinematics, software-limit braking, modulo wrapping,
//! and buffered command queue semantics shared by browser and native callers.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum AxisState {
    Disabled = 0,
    Standstill = 1,
    Homing = 2,
    Discrete = 3,
    Continuous = 4,
    Stopping = 5,
    ErrorStop = 6,
}

impl AxisState {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Standstill,
            2 => Self::Homing,
            3 => Self::Discrete,
            4 => Self::Continuous,
            5 => Self::Stopping,
            6 => Self::ErrorStop,
            _ => Self::Disabled,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum AxisMode {
    None = 0,
    Position = 1,
    Velocity = 2,
    Follow = 3,
    Brake = 4,
    Home = 5,
}

impl AxisMode {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Position,
            2 => Self::Velocity,
            3 => Self::Follow,
            4 => Self::Brake,
            5 => Self::Home,
            _ => Self::None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum ModuloDirection {
    Shortest = 0,
    Positive = 1,
    Negative = 2,
    Current = 3,
}

impl ModuloDirection {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Positive,
            2 => Self::Negative,
            3 => Self::Current,
            _ => Self::Shortest,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum QueueKind {
    Absolute = 0,
    Relative = 1,
    Velocity = 2,
}

impl QueueKind {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Relative,
            2 => Self::Velocity,
            _ => Self::Absolute,
        }
    }
}

pub const ERR_NONE: i32 = 0;
pub const ERR_NOT_POWERED: i32 = 1;
pub const ERR_IN_ERROR_STOP: i32 = 2;
pub const ERR_STOP_ACTIVE: i32 = 3;
pub const ERR_TARGET_OUT_OF_RANGE: i32 = 4;
pub const ERR_BAD_DYNAMICS: i32 = 5;
pub const ERR_LIMIT_REACHED: i32 = 6;
pub const ERR_STILL_MOVING: i32 = 7;

pub const FLAG_HAS_ACCEL: u32 = 1;
pub const FLAG_HAS_DECEL: u32 = 2;
pub const FLAG_BUFFERED: u32 = 4;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AxisConfig {
    pub min: f64,
    pub max: f64,
    pub max_velocity: f64,
    pub max_accel: f64,
    pub max_decel: f64,
    pub limit_decel: f64,
    pub modulo: f64,
    pub tolerance: f64,
    pub homing_ticks: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct MoveDynamics {
    pub velocity: f64,
    pub accel: Option<f64>,
    pub decel: Option<f64>,
    pub buffered: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct Phase {
    pub dur: f64,
    pub a: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct Queued {
    pub id: i32,
    pub kind: QueueKind,
    pub p: f64,
    pub d: MoveDynamics,
    pub direction: ModuloDirection,
}

#[derive(Clone, Debug)]
pub struct MotionAxis {
    pub cfg: AxisConfig,
    pub x: f64,
    pub v: f64,
    pub a: f64,
    pub dec: f64,
    pub state: AxisState,
    pub powered: bool,
    pub homed: bool,
    pub error: i32,
    pub cmd: i32,
    pub done_cmd: i32,
    pub next_id: i32,
    pub queue: Vec<Queued>,
    pub outcomes: Vec<(i32, bool)>,
    pub mode: AxisMode,
    pub plan: Vec<Phase>,
    pub px: f64,
    pub pv: f64,
    pub pa: f64,
    pub t: f64,
    pub goal: f64,
    pub homing: u32,
    pub stop_held: bool,
}

fn positive(n: f64) -> bool {
    n > 0.0 && !n.is_nan()
}

fn wrap(x: f64, m: f64) -> f64 {
    ((x % m) + m) % m
}

fn sgn(n: f64) -> f64 {
    if n > 0.0 {
        1.0
    } else if n < 0.0 {
        -1.0
    } else {
        0.0
    }
}

fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

fn plan_position(x: f64, v: f64, goal: f64, cap_v: f64, cap_a: f64, cap_d: f64) -> Vec<Phase> {
    let e = goal - x;
    let dist = e.abs();
    let s = if e != 0.0 {
        sgn(e)
    } else {
        let sv = sgn(v);
        if sv != 0.0 { sv } else { 1.0 }
    };
    let u = v * s;
    if u < 0.0 || (u * u) / (2.0 * cap_d) > dist * (1.0 + 1e-12) + 1e-12 {
        let tb = v.abs() / cap_d;
        let xb = x + (v * tb) / 2.0;
        let mut out = Vec::with_capacity(4);
        out.push(Phase { a: -sgn(v) * cap_d, dur: tb });
        out.extend(plan_position(xb, 0.0, goal, cap_v, cap_a, cap_d));
        return out;
    }
    if dist == 0.0 {
        return Vec::new();
    }
    let mut phases = Vec::with_capacity(3);
    let vp;
    let d1;
    if u > cap_v {
        vp = cap_v;
        phases.push(Phase { a: -s * cap_d, dur: (u - cap_v) / cap_d });
        d1 = (u * u - cap_v * cap_v) / (2.0 * cap_d);
    } else {
        vp = js_min(cap_v, ((2.0 * cap_a * cap_d * dist + cap_d * u * u) / (cap_a + cap_d)).sqrt());
        if vp > u {
            phases.push(Phase { a: s * cap_a, dur: (vp - u) / cap_a });
        }
        d1 = (vp * vp - u * u) / (2.0 * cap_a);
    }
    let cruise = dist - d1 - (vp * vp) / (2.0 * cap_d);
    if cruise > 0.0 && vp > 0.0 {
        phases.push(Phase { a: 0.0, dur: cruise / vp });
    }
    if vp > 0.0 {
        phases.push(Phase { a: -s * cap_d, dur: vp / cap_d });
    }
    phases
}

fn plan_velocity(mut v: f64, w: f64, cap_a: f64, cap_d: f64) -> Vec<Phase> {
    let mut phases = Vec::with_capacity(3);
    if v != 0.0 && sgn(v) != sgn(w) {
        phases.push(Phase { a: -sgn(v) * cap_d, dur: v.abs() / cap_d });
        v = 0.0;
    }
    if w != v {
        let faster = w.abs() > v.abs();
        let rate = if faster { cap_a } else { cap_d };
        phases.push(Phase { a: sgn(w - v) * rate, dur: (w - v).abs() / rate });
    }
    phases.push(Phase { a: 0.0, dur: f64::INFINITY });
    phases
}

fn brake_plan(v: f64, cap_d: f64) -> Vec<Phase> {
    if v == 0.0 {
        Vec::new()
    } else {
        vec![Phase { a: -sgn(v) * cap_d, dur: v.abs() / cap_d }]
    }
}

fn advance(p: Phase, t: f64, x: f64, v: f64) -> (f64, f64, f64) {
    if t == 0.0 {
        return (x, v, p.a);
    }
    (x + v * t + 0.5 * p.a * t * t, v + p.a * t, p.a)
}

struct Sample {
    x: f64,
    v: f64,
    a: f64,
    over: bool,
}

impl MotionAxis {
    /// A powered-off axis at rest. The caller has checked the limits.
    pub fn new(cfg: AxisConfig, position: f64) -> Self {
        Self {
            cfg,
            x: position,
            v: 0.0,
            a: 0.0,
            dec: cfg.max_decel,
            state: AxisState::Disabled,
            powered: false,
            homed: false,
            error: ERR_NONE,
            cmd: 0,
            done_cmd: 0,
            next_id: 0,
            queue: Vec::new(),
            outcomes: Vec::new(),
            mode: AxisMode::None,
            plan: Vec::new(),
            px: position,
            pv: 0.0,
            pa: 0.0,
            t: 0.0,
            goal: position,
            homing: 0,
            stop_held: false,
        }
    }

    /// The position a program reads. A wrapping axis reports 0 to its modulo.
    pub fn position(&self) -> f64 {
        if self.cfg.modulo > 0.0 { wrap(self.x, self.cfg.modulo) } else { self.x }
    }

    /// At rest at the target of the last completed position move.
    pub fn in_position(&self) -> bool {
        self.v == 0.0
            && matches!(self.state, AxisState::Standstill | AxisState::Disabled)
            && (self.mode != AxisMode::Position
                || (self.goal - self.x).abs() <= self.cfg.tolerance)
    }

    fn sample(&self, t: f64) -> Sample {
        let (mut sx, mut sv, mut sa) = (self.px, self.pv, self.pa);
        let mut left = t;
        for &p in &self.plan {
            if p.dur.is_infinite() {
                return Sample { x: sx + sv * left, v: sv, a: 0.0, over: true };
            }
            let dt = left.min(p.dur);
            (sx, sv, sa) = advance(p, dt, sx, sv);
            left -= dt;
            if left <= 0.0 && dt < p.dur {
                return Sample { x: sx, v: sv, a: sa, over: false };
            }
        }
        Sample { x: sx, v: sv, a: sa, over: true }
    }

    fn start_plan(&mut self, mode: AxisMode, plan: Vec<Phase>) {
        self.mode = mode;
        self.plan = plan;
        self.px = self.x;
        self.pv = self.v;
        self.pa = self.a;
        self.t = 0.0;
    }

    fn record(&mut self, id: i32, done: bool) {
        if id <= 0 {
            return;
        }
        self.outcomes.push((id, done));
        if self.outcomes.len() > 32 {
            let excess = self.outcomes.len() - 32;
            self.outcomes.drain(0..excess);
        }
    }

    fn abort_all(&mut self) {
        if self.cmd > 0
            && (self.done_cmd != self.cmd
                || self.mode == AxisMode::Velocity
                || self.mode == AxisMode::Follow)
        {
            self.record(self.cmd, false);
        }
        let queued: Vec<i32> = self.queue.iter().map(|q| q.id).collect();
        self.queue.clear();
        for id in queued {
            self.record(id, false);
        }
    }

    fn accept(&mut self) -> i32 {
        self.abort_all();
        self.next_id += 1;
        self.cmd = self.next_id;
        self.cmd
    }

    fn busy(&self) -> bool {
        !self.queue.is_empty()
            || (self.done_cmd != self.cmd
                && matches!(
                    self.mode,
                    AxisMode::Position | AxisMode::Velocity | AxisMode::Brake | AxisMode::Home
                ))
    }

    fn enqueue(&mut self, kind: QueueKind, p: f64, d: MoveDynamics, direction: ModuloDirection) -> i32 {
        self.next_id += 1;
        let id = self.next_id;
        self.queue.push(Queued { id, kind, p, d, direction });
        id
    }

    fn refuse(&self) -> i32 {
        if !self.powered {
            return ERR_NOT_POWERED;
        }
        if self.state == AxisState::ErrorStop {
            return ERR_IN_ERROR_STOP;
        }
        if self.state == AxisState::Stopping {
            return ERR_STOP_ACTIVE;
        }
        ERR_NONE
    }

    fn dyn_caps(&self, d: MoveDynamics, need_velocity: bool) -> Option<(f64, f64, f64)> {
        let vel = d.velocity.abs();
        if need_velocity && !positive(vel) {
            return None;
        }
        let acc = d.accel.unwrap_or(self.cfg.max_accel);
        let dec = match d.decel {
            Some(v) => v,
            None => match d.accel {
                Some(_) => acc,
                None => self.cfg.max_decel,
            },
        };
        if !positive(acc) || !positive(dec) || !acc.is_finite() || !dec.is_finite() {
            return None;
        }
        Some((
            js_min(vel, self.cfg.max_velocity),
            js_min(acc, self.cfg.max_accel),
            js_min(dec, self.cfg.max_decel),
        ))
    }

    fn absolute_goal(&self, position: f64, direction: ModuloDirection) -> f64 {
        let m = self.cfg.modulo;
        if m == 0.0 {
            return position;
        }
        let here = wrap(self.x, m);
        let to = wrap(position, m);
        let mut delta = to - here;
        match direction {
            ModuloDirection::Positive => {
                if delta < 0.0 {
                    delta += m;
                }
            }
            ModuloDirection::Negative => {
                if delta > 0.0 {
                    delta -= m;
                }
            }
            ModuloDirection::Current => {
                if self.v < 0.0 {
                    if delta > 0.0 {
                        delta -= m;
                    }
                } else if delta < 0.0 {
                    delta += m;
                }
            }
            ModuloDirection::Shortest => {
                if delta > m / 2.0 {
                    delta -= m;
                } else if delta < -m / 2.0 {
                    delta += m;
                }
            }
        }
        self.x + delta
    }

    fn begin_move(&mut self, goal: f64, vel: f64, acc: f64, dec: f64, id: i32) -> i32 {
        self.goal = goal;
        self.dec = dec;
        let plan = plan_position(self.x, self.v, goal, vel, acc, dec);
        self.start_plan(AxisMode::Position, plan);
        self.state = AxisState::Discrete;
        self.cmd = id;
        id
    }

    fn begin_velocity(&mut self, velocity: f64, acc: f64, dec: f64, id: i32) -> i32 {
        let w = sgn(velocity) * js_min(velocity.abs(), self.cfg.max_velocity);
        self.dec = dec;
        let plan = plan_velocity(self.v, w, acc, dec);
        self.start_plan(AxisMode::Velocity, plan);
        self.state = AxisState::Continuous;
        self.cmd = id;
        id
    }

    fn start_queued(&mut self) -> bool {
        if self.queue.is_empty() {
            return false;
        }
        let q = self.queue.remove(0);
        if q.kind == QueueKind::Velocity {
            let mut d = q.d;
            d.velocity = 1.0;
            if let Some((_, acc, dec)) = self.dyn_caps(d, false) {
                self.begin_velocity(q.p, acc, dec, q.id);
            }
        } else if let Some((vel, acc, dec)) = self.dyn_caps(q.d, true) {
            let goal = if q.kind == QueueKind::Absolute {
                self.absolute_goal(q.p, q.direction)
            } else {
                self.x + q.p
            };
            self.begin_move(goal, vel, acc, dec, q.id);
        }
        true
    }

    pub fn power(&mut self, on: bool) {
        if on == self.powered {
            return;
        }
        self.powered = on;
        if !on {
            self.v = 0.0;
            self.a = 0.0;
            self.abort_all();
            self.mode = AxisMode::None;
            self.plan.clear();
            self.stop_held = false;
            self.state = AxisState::Disabled;
            return;
        }
        self.state = if self.error != ERR_NONE {
            AxisState::ErrorStop
        } else {
            AxisState::Standstill
        };
    }

    pub fn reset(&mut self) -> i32 {
        if self.state != AxisState::ErrorStop {
            return self.cmd;
        }
        if self.v != 0.0 {
            return -ERR_STILL_MOVING;
        }
        self.error = ERR_NONE;
        self.mode = AxisMode::None;
        self.plan.clear();
        self.state = if self.powered {
            AxisState::Standstill
        } else {
            AxisState::Disabled
        };
        self.cmd
    }

    pub fn move_absolute(&mut self, position: f64, d: MoveDynamics, direction: ModuloDirection) -> i32 {
        let r = self.refuse();
        if r != ERR_NONE {
            return -r;
        }
        if !position.is_finite() {
            return -ERR_TARGET_OUT_OF_RANGE;
        }
        let Some((vel, acc, dec)) = self.dyn_caps(d, true) else {
            return -ERR_BAD_DYNAMICS;
        };
        if d.buffered && self.busy() {
            return self.enqueue(QueueKind::Absolute, position, d, direction);
        }
        let goal = self.absolute_goal(position, direction);
        let id = self.accept();
        self.begin_move(goal, vel, acc, dec, id)
    }

    pub fn move_relative(&mut self, distance: f64, d: MoveDynamics) -> i32 {
        let r = self.refuse();
        if r != ERR_NONE {
            return -r;
        }
        if !distance.is_finite() {
            return -ERR_TARGET_OUT_OF_RANGE;
        }
        let Some((vel, acc, dec)) = self.dyn_caps(d, true) else {
            return -ERR_BAD_DYNAMICS;
        };
        if d.buffered && self.busy() {
            return self.enqueue(QueueKind::Relative, distance, d, ModuloDirection::Shortest);
        }
        let goal = self.x + distance;
        let id = self.accept();
        self.begin_move(goal, vel, acc, dec, id)
    }

    pub fn move_velocity(&mut self, velocity: f64, mut d: MoveDynamics) -> i32 {
        let r = self.refuse();
        if r != ERR_NONE {
            return -r;
        }
        if !velocity.is_finite() {
            return -ERR_BAD_DYNAMICS;
        }
        d.velocity = 1.0;
        let Some((_, acc, dec)) = self.dyn_caps(d, false) else {
            return -ERR_BAD_DYNAMICS;
        };
        if d.buffered && self.busy() {
            return self.enqueue(QueueKind::Velocity, velocity, d, ModuloDirection::Shortest);
        }
        let id = self.accept();
        self.begin_velocity(velocity, acc, dec, id)
    }

    pub fn follow(&mut self, setpoint: f64) -> i32 {
        let r = self.refuse();
        if r != ERR_NONE {
            return -r;
        }
        if !setpoint.is_finite() {
            return -ERR_TARGET_OUT_OF_RANGE;
        }
        let m = self.cfg.modulo;
        let goal = if m != 0.0 {
            let mut delta = wrap(setpoint, m) - wrap(self.x, m);
            if delta > m / 2.0 {
                delta -= m;
            } else if delta < -m / 2.0 {
                delta += m;
            }
            self.x + delta
        } else {
            js_min(js_max(setpoint, self.cfg.min), self.cfg.max)
        };
        let fresh = self.mode != AxisMode::Follow;
        self.mode = AxisMode::Follow;
        self.plan.clear();
        self.goal = goal;
        self.state = AxisState::Continuous;
        if fresh { self.accept() } else { self.cmd }
    }

    pub fn halt(&mut self, decel: Option<f64>) -> i32 {
        let r = self.refuse();
        if r != ERR_NONE {
            return -r;
        }
        let dec = decel.unwrap_or(self.cfg.max_decel);
        if !positive(dec) || !dec.is_finite() {
            return -ERR_BAD_DYNAMICS;
        }
        let d = js_min(dec, self.cfg.max_decel);
        let id = self.accept();
        self.dec = d;
        let plan = brake_plan(self.v, d);
        self.start_plan(AxisMode::Brake, plan);
        self.state = AxisState::Discrete;
        id
    }

    pub fn stop(&mut self, decel: Option<f64>) -> i32 {
        if !self.powered {
            return -ERR_NOT_POWERED;
        }
        if self.state == AxisState::ErrorStop {
            return -ERR_IN_ERROR_STOP;
        }
        let dec = decel.unwrap_or(self.cfg.max_decel);
        if !positive(dec) || !dec.is_finite() {
            return -ERR_BAD_DYNAMICS;
        }
        let d = js_min(dec, self.cfg.max_decel);
        let id = self.accept();
        self.dec = d;
        let plan = brake_plan(self.v, d);
        self.start_plan(AxisMode::Brake, plan);
        self.state = AxisState::Stopping;
        self.stop_held = true;
        id
    }

    pub fn release_stop(&mut self) {
        self.stop_held = false;
        if self.state == AxisState::Stopping && self.v == 0.0 {
            self.state = AxisState::Standstill;
        }
    }

    pub fn home(&mut self, position: f64) -> i32 {
        let r = self.refuse();
        if r != ERR_NONE {
            return -r;
        }
        if self.v != 0.0 {
            return -ERR_STILL_MOVING;
        }
        if !position.is_finite() {
            return -ERR_TARGET_OUT_OF_RANGE;
        }
        self.mode = AxisMode::Home;
        self.plan.clear();
        self.goal = position;
        self.homing = self.cfg.homing_ticks;
        self.state = AxisState::Homing;
        let id = self.accept();
        if self.homing == 0 {
            self.finish_home();
        }
        id
    }

    fn finish_home(&mut self) {
        self.x = self.goal;
        self.homed = true;
        self.mode = AxisMode::None;
        self.state = AxisState::Standstill;
        self.done_cmd = self.cmd;
        self.record(self.cmd, true);
    }

    fn finish(&mut self) {
        self.v = 0.0;
        self.a = 0.0;
        self.plan.clear();
        if self.state == AxisState::ErrorStop {
            self.mode = AxisMode::None;
            return;
        }
        if self.done_cmd != self.cmd {
            self.record(self.cmd, true);
        }
        self.done_cmd = self.cmd;
        if self.state == AxisState::Stopping {
            if !self.stop_held {
                self.state = AxisState::Standstill;
            }
        } else {
            self.state = AxisState::Standstill;
        }
        if self.mode == AxisMode::Brake {
            self.mode = AxisMode::None;
        }
    }

    fn hold_inside(&mut self) {
        if self.state == AxisState::ErrorStop
            && self.error == ERR_LIMIT_REACHED
            && self.cfg.modulo == 0.0
        {
            self.x = js_min(js_max(self.x, self.cfg.min), self.cfg.max);
        }
    }

    fn limit_eps(&self) -> f64 {
        let hi = if self.cfg.max == f64::INFINITY { 0.0 } else { self.cfg.max.abs() };
        let lo = if self.cfg.min == f64::NEG_INFINITY { 0.0 } else { self.cfg.min.abs() };
        1e-12 * 1.0_f64.max(hi).max(lo)
    }

    fn outside(&self, x: f64) -> bool {
        if self.cfg.modulo != 0.0 {
            return false;
        }
        let eps = self.limit_eps();
        x > self.cfg.max + eps || x < self.cfg.min - eps
    }

    fn limit_decel(&self) -> f64 {
        if self.cfg.limit_decel.is_finite() {
            self.cfg.limit_decel
        } else {
            self.dec
        }
    }

    fn crosses_limit(&self, x: f64, v: f64) -> bool {
        if self.cfg.modulo != 0.0
            || (self.cfg.min == f64::NEG_INFINITY && self.cfg.max == f64::INFINITY)
        {
            return false;
        }
        let stop = x + (v * v.abs()) / (2.0 * self.limit_decel());
        let eps = self.limit_eps();
        x > self.cfg.max + eps
            || x < self.cfg.min - eps
            || stop > self.cfg.max + eps
            || stop < self.cfg.min - eps
    }

    pub fn step(&mut self, dt: f64) {
        if !(dt > 0.0) || !self.powered {
            return;
        }
        match self.mode {
            AxisMode::Home => {
                if self.homing > 0 {
                    self.homing -= 1;
                } else {
                    self.finish_home();
                    self.start_queued();
                }
            }
            AxisMode::Follow => {
                let e = self.goal - self.x;
                let cap = self.cfg.max_velocity * dt;
                let step = js_max(-cap, js_min(cap, e));
                self.v = step / dt;
                self.a = 0.0;
                self.x += step;
                if (self.goal - self.x).abs() <= self.cfg.tolerance {
                    self.x = self.goal;
                }
            }
            AxisMode::Position | AxisMode::Velocity | AxisMode::Brake => {
                let (bx, bv, ba) = (self.x, self.v, self.a);
                self.t += dt;
                let s = self.sample(self.t);
                if s.over
                    && self.mode == AxisMode::Position
                    && (self.state == AxisState::ErrorStop || !self.outside(self.goal))
                {
                    self.x = self.goal;
                    self.finish();
                    self.start_queued();
                    return;
                }
                if self.state != AxisState::ErrorStop && self.crosses_limit(s.x, s.v) {
                    self.x = bx;
                    self.v = bv;
                    self.a = 0.0;
                    self.abort_all();
                    self.error = ERR_LIMIT_REACHED;
                    self.state = AxisState::ErrorStop;
                    let plan = brake_plan(self.v, self.limit_decel());
                    self.start_plan(AxisMode::Brake, plan);
                    self.t = dt;
                    let b = self.sample(dt);
                    self.x = b.x;
                    self.v = if b.over { 0.0 } else { b.v };
                    self.a = if b.over { 0.0 } else { b.a };
                    self.hold_inside();
                    if b.over {
                        self.finish();
                    }
                    return;
                }
                self.x = s.x;
                self.v = if s.over && self.mode == AxisMode::Brake { 0.0 } else { s.v };
                self.a = if s.over { 0.0 } else { s.a };
                self.hold_inside();
                if self.mode == AxisMode::Brake && s.over {
                    self.finish();
                    if self.state == AxisState::Standstill {
                        self.start_queued();
                    }
                    return;
                }
                if self.mode == AxisMode::Velocity && s.over && self.done_cmd != self.cmd {
                    self.done_cmd = self.cmd;
                    self.record(self.cmd, true);
                    if !self.queue.is_empty() {
                        self.x = bx;
                        self.v = bv;
                        self.a = ba;
                        self.start_queued();
                        self.t = dt;
                        let q = self.sample(dt);
                        self.x = q.x;
                        self.v = q.v;
                        self.a = if q.over { 0.0 } else { q.a };
                    }
                }
            }
            AxisMode::None => {
                if self.state == AxisState::Stopping && !self.stop_held {
                    self.state = AxisState::Standstill;
                }
            }
        }
    }

    pub fn from_flat(buf: &[f64]) -> Option<Self> {
        if buf.len() < 31 {
            return None;
        }
        let plan_len = buf[28] as usize;
        let queue_len = buf[29] as usize;
        let out_len = buf[30] as usize;
        let need = 31 + plan_len * 2 + queue_len * 8 + out_len * 2;
        if buf.len() < need {
            return None;
        }
        let mut at = 31;
        let mut plan = Vec::with_capacity(plan_len);
        for _ in 0..plan_len {
            plan.push(Phase { dur: buf[at], a: buf[at + 1] });
            at += 2;
        }
        let mut queue = Vec::with_capacity(queue_len);
        for _ in 0..queue_len {
            let flags = buf[at + 6] as u32;
            queue.push(Queued {
                id: buf[at] as i32,
                kind: QueueKind::from_u8(buf[at + 1] as u8),
                p: buf[at + 2],
                d: MoveDynamics {
                    velocity: buf[at + 3],
                    accel: (flags & FLAG_HAS_ACCEL != 0).then_some(buf[at + 4]),
                    decel: (flags & FLAG_HAS_DECEL != 0).then_some(buf[at + 5]),
                    buffered: flags & FLAG_BUFFERED != 0,
                },
                direction: ModuloDirection::from_u8(buf[at + 7] as u8),
            });
            at += 8;
        }
        let mut outcomes = Vec::with_capacity(out_len);
        for _ in 0..out_len {
            outcomes.push((buf[at] as i32, buf[at + 1] != 0.0));
            at += 2;
        }
        Some(Self {
            cfg: AxisConfig {
                min: buf[0],
                max: buf[1],
                max_velocity: buf[2],
                max_accel: buf[3],
                max_decel: buf[4],
                limit_decel: buf[5],
                modulo: buf[6],
                tolerance: buf[7],
                homing_ticks: buf[8] as u32,
            },
            x: buf[9],
            v: buf[10],
            a: buf[11],
            dec: buf[12],
            px: buf[13],
            pv: buf[14],
            pa: buf[15],
            t: buf[16],
            goal: buf[17],
            homing: buf[18] as u32,
            cmd: buf[19] as i32,
            done_cmd: buf[20] as i32,
            next_id: buf[21] as i32,
            state: AxisState::from_u8(buf[22] as u8),
            mode: AxisMode::from_u8(buf[23] as u8),
            error: buf[24] as i32,
            powered: buf[25] != 0.0,
            homed: buf[26] != 0.0,
            stop_held: buf[27] != 0.0,
            plan,
            queue,
            outcomes,
        })
    }

    pub fn write_flat(&self, out: &mut Vec<f64>) {
        out.clear();
        out.reserve(31 + self.plan.len() * 2 + self.queue.len() * 8 + self.outcomes.len() * 2);
        out.extend_from_slice(&[
            self.cfg.min,
            self.cfg.max,
            self.cfg.max_velocity,
            self.cfg.max_accel,
            self.cfg.max_decel,
            self.cfg.limit_decel,
            self.cfg.modulo,
            self.cfg.tolerance,
            f64::from(self.cfg.homing_ticks),
            self.x,
            self.v,
            self.a,
            self.dec,
            self.px,
            self.pv,
            self.pa,
            self.t,
            self.goal,
            f64::from(self.homing),
            f64::from(self.cmd),
            f64::from(self.done_cmd),
            f64::from(self.next_id),
            f64::from(self.state as u8),
            f64::from(self.mode as u8),
            f64::from(self.error),
            if self.powered { 1.0 } else { 0.0 },
            if self.homed { 1.0 } else { 0.0 },
            if self.stop_held { 1.0 } else { 0.0 },
            self.plan.len() as f64,
            self.queue.len() as f64,
            self.outcomes.len() as f64,
        ]);
        for p in &self.plan {
            out.push(p.dur);
            out.push(p.a);
        }
        for q in &self.queue {
            let mut flags = 0u32;
            if q.d.accel.is_some() {
                flags |= FLAG_HAS_ACCEL;
            }
            if q.d.decel.is_some() {
                flags |= FLAG_HAS_DECEL;
            }
            if q.d.buffered {
                flags |= FLAG_BUFFERED;
            }
            out.extend_from_slice(&[
                f64::from(q.id),
                f64::from(q.kind as u8),
                q.p,
                q.d.velocity,
                q.d.accel.unwrap_or(0.0),
                q.d.decel.unwrap_or(0.0),
                f64::from(flags),
                f64::from(q.direction as u8),
            ]);
        }
        for &(id, done) in &self.outcomes {
            out.push(f64::from(id));
            out.push(if done { 1.0 } else { 0.0 });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trapezoidal_move_reaches_goal_and_stops() {
        let mut ax = MotionAxis {
            cfg: AxisConfig {
                min: -10.0,
                max: 10.0,
                max_velocity: 2.0,
                max_accel: 4.0,
                max_decel: 4.0,
                limit_decel: 4.0,
                modulo: 0.0,
                tolerance: 1e-6,
                homing_ticks: 0,
            },
            x: 0.0,
            v: 0.0,
            a: 0.0,
            dec: 4.0,
            state: AxisState::Disabled,
            powered: false,
            homed: false,
            error: ERR_NONE,
            cmd: 0,
            done_cmd: 0,
            next_id: 0,
            queue: Vec::new(),
            outcomes: Vec::new(),
            mode: AxisMode::None,
            plan: Vec::new(),
            px: 0.0,
            pv: 0.0,
            pa: 0.0,
            t: 0.0,
            goal: 0.0,
            homing: 0,
            stop_held: false,
        };
        ax.power(true);
        let id = ax.move_absolute(
            3.0,
            MoveDynamics { velocity: 2.0, accel: None, decel: None, buffered: false },
            ModuloDirection::Shortest,
        );
        assert_eq!(id, 1);
        for _ in 0..300 {
            ax.step(0.01);
        }
        assert_eq!(ax.state, AxisState::Standstill);
        assert_eq!(ax.done_cmd, id);
        assert!((ax.x - 3.0).abs() < 1e-9);
    }
}

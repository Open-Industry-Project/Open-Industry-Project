//! One controller per arm. A scan can ask the rig for a pattern slot or a
//! straight path. Resume that same scan before ticking the motion or timers.
use crate::profile::{Control, Motion, landing};
#[cfg(target_arch = "wasm32")]
use std::cell::RefCell;

const MIN_BUSY_SEC: f64 = 0.1;
const GRIP_SEC: f64 = 0.3;
const HOME_TOLERANCE: f64 = 0.05;
const MAX_STEPS_PER_TICK: usize = 64;

// The authored job table uses these opcodes (ROBOT_OP).
const MOVE: f64 = 1.;
const GRIP: f64 = 2.;
const WAIT: f64 = 3.;
const WAIT_FOR: f64 = 4.;
const SET_OUTPUT: f64 = 5.;
const INDEXED: f64 = 6.;
const PATTERN: f64 = 7.;
type Row = [f64; 5];

fn bit(value: bool) -> f64 {
    f64::from(value)
}

fn round(value: f64) -> f64 {
    // The PLC tag adapter rounds half-way values toward positive infinity.
    let lo = value.floor();
    if value - lo >= 0.5 { lo + 1. } else { lo }
}

fn channel(value: f64) -> Option<usize> {
    ((0.0..4.0).contains(&value) && value.fract() == 0.).then_some(value as usize)
}

#[derive(Clone, Default)]
struct Finger {
    open: f64,
    closed: f64,
    at: f64,
}

impl Finger {
    fn new(open: f64, closed: f64) -> Self {
        Self {
            open,
            closed,
            at: open,
        }
    }

    fn tick(&mut self, dt: f64, closing: bool, load: f64) -> bool {
        let goal = if !closing {
            self.open
        } else if load.is_finite() {
            load.clamp(self.open.min(self.closed), self.open.max(self.closed))
        } else {
            self.closed
        };
        let step = ((self.open - self.closed).abs() / GRIP_SEC * dt).abs();
        let d = goal - self.at;
        self.at = if d > step {
            self.at + step
        } else if d < -step {
            self.at - step
        } else {
            goal
        };
        self.at != goal
    }
}

#[derive(Clone, Default)]
struct Program {
    limits: Vec<[f64; 3]>,
    home: Vec<f64>,
    speed: f64,
    accel: f64,
    line_speed: f64,
    speeds: Vec<f64>,
    accels: Vec<f64>,
    blend: f64,
    line_blend: f64,
    tool_size: f64,
    own_hand: bool,
    has_command: bool,
    has_reset: bool,
    latch: bool,
    poses: Vec<f64>,
    pose_count: usize,
    via: Vec<f64>,
    rows: Vec<Row>,
    jobs: f64,
}

impl Program {
    fn select(&self, job: f64, steps: &mut Vec<usize>) {
        steps.clear();
        steps.extend(
            self.rows
                .iter()
                .enumerate()
                .filter_map(|(i, r)| (r[0] == job).then_some(i)),
        );
    }

    fn waypoint(&self, number: f64) -> Option<&[f64]> {
        if number < 0. || number.fract() != 0. || number >= self.pose_count as f64 {
            return None;
        }
        let n = self.limits.len();
        let at = number as usize * n;
        Some(&self.poses[at..at + n])
    }

    fn goal(&self, from: &[f64], to: &[f64], goal: &mut Vec<f64>) {
        goal.clear();
        for (i, &[lo, hi, turn]) in self.limits.iter().enumerate() {
            let end = to
                .get(i)
                .copied()
                .filter(|x| x.is_finite())
                .unwrap_or(from[i]);
            goal.push(landing([lo, hi, turn, from[i], end]));
        }
    }

    fn at_home(&self, current: &[f64]) -> bool {
        // A turn by a whole revolution leaves the joint in the same pose.
        current.iter().enumerate().all(|(i, pos)| {
            let d = (pos - self.home[i]).abs();
            let distance = if self.limits[i][2] != 0. {
                ((d + 180.) % 360. - 180.).abs()
            } else {
                d
            };
            distance <= HOME_TOLERANCE
        })
    }
}

#[derive(Clone, Default)]
struct Scan {
    dt: f64,
    enabled: bool,
    inputs: u32,
    check_hold: bool,
    reach: f64,
    end: usize,
}

#[derive(Clone, Default)]
enum Run {
    #[default]
    Idle,
    Single(f64),
    Job(f64),
}

#[derive(Clone, Default)]
struct Controller {
    program: Program,
    motion: Motion,
    current: Vec<f64>,
    goal: Vec<f64>,
    tool: Finger,
    hand: Finger,
    grip: bool,
    outputs: [bool; 4],
    active: Run,
    ended: bool,
    fault: bool,
    stopped: bool,
    interrupted: Option<f64>,
    steps: Vec<usize>,
    pc: usize,
    started: bool,
    index: f64,
    wait_left: f64,
    busy_sec: f64,
    scan: Scan,
}

/// Optional replies from the host. No motion is committed until a required
/// line has been solved.
enum Solution<'a> {
    Slot(&'a [f64]),
    Line(&'a [f64], f64),
    Failed,
}

enum Failure {
    Stop(f64, usize),
    Step(f64, usize, usize, f64),
}

impl Controller {
    fn load(data: &[f64], n: usize, poses: usize, blends: usize, jobs: f64) -> Self {
        let (base, data) = data.split_at(14);
        let [
            speed,
            accel,
            line_speed,
            blend,
            line_blend,
            tool_size,
            own_hand,
            command,
            reset,
            fault,
            tool_open,
            tool_closed,
            hand_open,
            hand_closed,
        ]: [f64; 14] = base.try_into().unwrap();
        let (joints, data) = data.split_at(n * 7);
        let (poses_data, data) = data.split_at(n * poses);
        let (via, rows) = data.split_at(blends);
        let joints = joints.as_chunks::<7>().0;
        let current: Vec<_> = joints.iter().map(|j| j[3]).collect();
        let mut motion = Motion::default();
        motion.reset(&current);
        Self {
            program: Program {
                limits: joints.iter().map(|j| [j[0], j[1], j[2]]).collect(),
                home: joints.iter().map(|j| j[4]).collect(),
                speed,
                accel,
                line_speed,
                blend,
                line_blend,
                tool_size,
                speeds: joints
                    .iter()
                    .map(|j| j[5])
                    .take_while(|v| !v.is_nan())
                    .collect(),
                accels: joints
                    .iter()
                    .map(|j| j[6])
                    .take_while(|v| !v.is_nan())
                    .collect(),
                own_hand: own_hand != 0.,
                has_command: command != 0.,
                has_reset: reset != 0.,
                latch: fault != 0. || reset != 0.,
                poses: poses_data.to_vec(),
                pose_count: poses,
                via: via.to_vec(),
                rows: rows.as_chunks::<5>().0.to_vec(),
                jobs,
            },
            motion,
            current,
            tool: Finger::new(tool_open, tool_closed),
            hand: Finger::new(hand_open, hand_closed),
            ..Self::default()
        }
    }

    /// Between scans the program is fixed and the next begin replaces the
    /// scan inputs. Save just the job cursor, feedback and ongoing motion.
    fn capture(&self, out: &mut Vec<f64>) {
        let (kind, command) = match self.active {
            Run::Idle => (0., 0.),
            Run::Single(target) => (1., target),
            Run::Job(job) => (2., job),
        };
        out.extend([
            kind,
            command,
            self.interrupted.unwrap_or(0.),
            self.pc as f64,
            bit(self.started),
            self.index,
            self.wait_left,
            self.busy_sec,
            bit(self.ended),
            bit(self.fault),
            bit(self.stopped),
            self.tool.at,
            self.hand.at,
            bit(self.grip),
        ]);
        out.extend(self.outputs.map(bit));
        out.extend(&self.current);
        self.motion.capture(out);
    }

    fn restore(&mut self, data: &[f64]) -> Option<()> {
        let (
            &[
                kind,
                command,
                interrupted,
                pc,
                started,
                index,
                wait_left,
                busy_sec,
                ended,
                fault,
                stopped,
                tool,
                hand,
                grip,
            ],
            data,
        ) = data.split_first_chunk()?;
        let (&outputs, data) = data.split_first_chunk::<4>()?;
        let (current, data) = data.split_at_checked(self.current.len())?;
        let active = match kind {
            0. => Run::Idle,
            1. => Run::Single(command),
            2. => Run::Job(command),
            _ => return None,
        };
        let interrupted = (interrupted != 0.).then_some(interrupted);
        let job = if let Run::Job(job) = active {
            Some(job)
        } else {
            interrupted
        };
        let mut steps = Vec::new();
        if let Some(job) = job {
            self.program.select(job, &mut steps);
            if pc as usize > steps.len() {
                return None;
            }
        }
        self.motion = Motion::restore(data, current.len())?;
        self.current.copy_from_slice(current);
        self.active = active;
        self.interrupted = interrupted;
        self.pc = if job.is_some() { pc as usize } else { 0 };
        self.steps = steps;
        self.started = started != 0.;
        self.index = index;
        self.wait_left = wait_left;
        self.busy_sec = busy_sec;
        self.ended = ended != 0.;
        self.fault = fault != 0.;
        self.stopped = stopped != 0.;
        self.tool.at = tool;
        self.hand.at = hand;
        self.grip = grip != 0.;
        self.outputs = outputs.map(|v| v != 0.);
        Some(())
    }

    fn execute(&mut self, command: f64, index: f64) {
        let p = &self.program;
        if p.jobs > 0. {
            let job = if p.has_command { round(command) } else { 1. };
            if !(1.0..=p.jobs).contains(&job) {
                return;
            }
            // A stop keeps the selected rows and the original index. The
            // interrupted step restarts from the arm's braking position.
            if self.interrupted != Some(job) {
                p.select(job, &mut self.steps);
                self.pc = 0;
                self.index = round(index);
            }
            self.active = Run::Job(job);
        } else {
            let target = round(command);
            let Some(pose) = p.waypoint(target) else {
                return;
            };
            p.goal(&self.motion.endpoint, pose, &mut self.goal);
            self.motion.start(&self.goal, 1., -1.);
            self.active = Run::Single(target);
        }
        self.interrupted = None;
        self.started = false;
        self.ended = false;
        self.busy_sec = 0.;
    }

    fn stop(&mut self) -> Option<Failure> {
        self.stopped = true;
        self.fault = true;
        self.ended = false;
        self.interrupted = None;
        match std::mem::take(&mut self.active) {
            Run::Idle => None,
            Run::Single(_) => Some(Failure::Stop(0., 0)),
            Run::Job(job) => {
                if self.pc < self.steps.len() {
                    self.interrupted = Some(job);
                }
                Some(Failure::Stop(job, (self.pc + 1).min(self.steps.len())))
            }
        }
    }

    fn begin(&mut self, sample: [f64; 12], out: &mut Vec<f64>) {
        let [
            dt,
            hold,
            enable,
            stop,
            execute,
            reset,
            command,
            index,
            grip,
            inputs,
            check_hold,
            reach,
        ] = sample;
        // Unwired and not-yet-written circuits have no low signal. An
        // open stop takes precedence over Reset and Execute in this scan.
        let open = stop == 0.;
        let failure = if open && !self.stopped {
            self.stop()
        } else {
            None
        };
        let enabled = !self.stopped && hold == 0. && enable != 0.;
        let clear = if self.program.has_reset {
            reset
        } else {
            execute
        };
        if self.fault && !open && clear != 0. {
            self.fault = false;
            self.ended = false;
            if self.stopped {
                self.stopped = false;
                self.motion.reset(&self.current);
            }
        }
        if execute != 0. && matches!(self.active, Run::Idle) && !self.fault {
            self.execute(command, index);
        }
        if self.program.jobs == 0. {
            self.grip = grip != 0.;
        }
        self.scan = Scan {
            dt,
            enabled,
            inputs: inputs as u32,
            check_hold: check_hold != 0.,
            reach,
            end: (self.pc + MAX_STEPS_PER_TICK).min(self.steps.len()),
        };
        if enabled && matches!(self.active, Run::Job(_)) {
            self.run_job(None, out)
        } else {
            self.finish(failure, out)
        }
    }

    fn fail(&mut self, out: &mut Vec<f64>) {
        let Run::Job(job) = self.active else {
            unreachable!()
        };
        let row = self.steps[self.pc];
        let failure = Failure::Step(job, self.pc + 1, row, self.index);
        self.pc = self.steps.len();
        self.started = false;
        self.fault = self.program.latch;
        self.finish(Some(failure), out);
    }

    fn solved(&mut self, data: &[f64], length: f64, out: &mut Vec<f64>) {
        let reply = if length >= 0. {
            Solution::Line(data, length)
        } else if length == -1. {
            Solution::Slot(data)
        } else {
            Solution::Failed
        };
        self.run_job(Some(reply), out)
    }

    fn run_job(&mut self, mut reply: Option<Solution<'_>>, out: &mut Vec<f64>) {
        let p = &self.program;
        while self.pc < self.scan.end {
            let [_, op, a, b, c] = p.rows[self.steps[self.pc]];
            match op {
                MOVE | INDEXED | PATTERN => {
                    if !self.started {
                        let scale = if c > 0. { c.min(100.) / 100. } else { 1. };
                        match reply.take() {
                            Some(Solution::Failed) => return self.fail(out),
                            Some(Solution::Line(path, length)) => {
                                self.motion.start(path, scale, length)
                            }
                            solved => {
                                let to = if op == INDEXED { a + self.index } else { a };
                                let Some(taught) = p.waypoint(to) else {
                                    return self.fail(out);
                                };
                                let target = if let Some(Solution::Slot(slot)) = solved {
                                    slot
                                } else if op == PATTERN {
                                    out.extend([1., self.index]);
                                    out.extend(taught);
                                    return;
                                } else {
                                    taught
                                };
                                p.goal(&self.motion.endpoint, target, &mut self.goal);
                                if b == 2. || b == 3. {
                                    out.push(2.);
                                    out.extend(&self.motion.endpoint);
                                    out.extend(&self.goal);
                                    return;
                                }
                                self.motion.start(&self.goal, scale, -1.);
                            }
                        }
                        self.started = true;
                    }
                    if !self.motion.over(b == 1. || b == 3., p.blend, p.line_blend) {
                        break;
                    }
                }
                GRIP => {
                    self.grip = a == 1.;
                    if self.grip && b == 1. && self.scan.check_hold && self.scan.reach.is_nan() {
                        if !self.started {
                            self.wait_left = GRIP_SEC;
                            self.started = true;
                        }
                        if self.wait_left <= 1e-9 {
                            return self.fail(out);
                        }
                        break;
                    }
                }
                WAIT | WAIT_FOR => {
                    if !self.started {
                        self.wait_left = if op == WAIT { a } else { c };
                        self.started = true;
                    }
                    if op == WAIT {
                        if self.wait_left > 1e-9 {
                            break;
                        }
                    } else {
                        let input = channel(a).is_some_and(|i| self.scan.inputs & (1 << i) != 0);
                        if input != (b == 1.) {
                            if c > 0. && self.wait_left <= 1e-9 {
                                return self.fail(out);
                            }
                            break;
                        }
                    }
                }
                SET_OUTPUT => {
                    if let Some(i) = channel(a) {
                        self.outputs[i] = b == 1.;
                    }
                }
                _ => {}
            }
            self.pc += 1;
            self.started = false;
        }
        self.finish(None, out);
    }

    fn finish(&mut self, failure: Option<Failure>, out: &mut Vec<f64>) {
        let p = &self.program;
        let Scan {
            dt, enabled, reach, ..
        } = self.scan;
        self.motion.tick(
            Control {
                enabled,
                dt,
                speed: p.speed,
                accel: p.accel,
                line_speed: p.line_speed,
                speeds: &p.speeds,
                accels: &p.accels,
            },
            &mut self.current,
        );

        let over = match self.active {
            Run::Job(_) => {
                if enabled {
                    self.wait_left -= dt;
                }
                self.pc == self.steps.len()
            }
            Run::Single(target) => self
                .motion
                .over(p.via.contains(&target), p.blend, p.line_blend),
            Run::Idle => false,
        };
        if !matches!(self.active, Run::Idle) {
            // Keep even an instant job visible across a PLC scan.
            self.busy_sec += dt;
            if over && self.busy_sec >= MIN_BUSY_SEC {
                self.active = Run::Idle;
                self.ended = true;
            }
        }
        let busy = !matches!(self.active, Run::Idle);
        let still = self.motion.over(false, 0., 0.);
        let row = if matches!(self.active, Run::Job(_)) {
            self.steps.get(self.pc).map_or(-1., |r| *r as f64)
        } else {
            -1.
        };
        let tool = self.grip && !p.own_hand;
        let hand = self.grip && p.own_hand;
        // The clamp pads are tool_size apart at zero travel.
        let moving_tool = self.tool.tick(dt, tool, reach - p.tool_size / 2.);
        let moving_hand = self.hand.tick(dt, hand, f64::NAN);
        let needs_tick = busy || !still || moving_tool || moving_hand;
        let available = !busy && !self.fault;
        out.extend([
            0.,
            bit(needs_tick),
            row,
            bit(tool),
            bit(hand),
            self.tool.at,
            self.hand.at,
            bit(self.ended && available),
            bit(enabled && available),
            bit(busy),
            bit(self.fault),
            bit(self.stopped),
            bit(still && p.at_home(&self.current)),
        ]);
        out.extend(self.outputs.map(bit));
        out.extend(&self.current);
        match failure {
            None => {}
            Some(Failure::Stop(job, step)) => out.extend([job, step as f64, -1.]),
            Some(Failure::Step(job, step, row, index)) => {
                out.extend([job, step as f64, row as f64, index, GRIP_SEC]);
            }
        }
    }
}

/// A linked host owns one controller per placement. Only the rig request or
/// finished sample crosses the boundary. A reply resumes the same scan.
#[derive(Clone, Default)]
pub struct JobController {
    arm: Option<Controller>,
    result: Vec<f64>,
}

impl JobController {
    pub fn checkpoint(&self, out: &mut [f64]) -> u32 {
        let Some(arm) = &self.arm else { return 0 };
        if self.result.first().is_some_and(|&x| x != 0.) {
            return 0;
        }
        let mut data = Vec::new();
        arm.capture(&mut data);
        if out.len() >= data.len() {
            out[..data.len()].copy_from_slice(&data);
        }
        data.len() as u32
    }

    pub fn restore(&mut self, data: &[f64]) -> bool {
        if self
            .arm
            .as_mut()
            .and_then(|arm| arm.restore(data))
            .is_none()
        {
            return false;
        }
        self.result.clear();
        true
    }

    pub fn load(&mut self, data: &[f64], n: u32, poses: u32, blends: u32, jobs: f64) -> bool {
        let prefix = poses
            .checked_add(7)
            .and_then(|width| width.checked_mul(n))
            .and_then(|count| count.checked_add(blends))
            .and_then(|count| count.checked_add(14));
        let Some(rows) = prefix.and_then(|len| data.len().checked_sub(len as usize)) else {
            return false;
        };
        if !rows.is_multiple_of(5) {
            return false;
        }
        let n = n as usize;
        self.arm = Some(Controller::load(
            data,
            n,
            poses as usize,
            blends as usize,
            jobs,
        ));
        self.result = Vec::with_capacity(Self::capacity(n));
        true
    }

    // Seventeen fields, a joint row and up to five failure fields, or two
    // joint rows and a request code for the straight-line solver.
    fn capacity(n: usize) -> usize {
        (22 + n).max(1 + 2 * n)
    }

    fn publish(&self, out: &mut [f64]) -> u32 {
        out[..self.result.len()].copy_from_slice(&self.result);
        self.result.len() as u32
    }

    pub fn tick(&mut self, input: &[f64], out: &mut [f64]) -> u32 {
        let (Some(arm), Ok(sample)) = (&mut self.arm, input.try_into()) else {
            return 0;
        };
        if out.len() < Self::capacity(arm.current.len())
            || self.result.first().is_some_and(|&x| x != 0.)
        {
            return 0;
        }
        self.result.clear();
        arm.begin(sample, &mut self.result);
        self.publish(out)
    }

    pub fn solved(&mut self, data: &[f64], length: f64, out: &mut [f64]) -> u32 {
        let Some(arm) = self.arm.as_mut() else {
            return 0;
        };
        let n = arm.current.len();
        let valid = match self.result.first().copied() {
            Some(1.) => length == -2. || (length == -1. && data.len() == n),
            Some(2.) => {
                length == -2.
                    || (length >= 0.
                        && n > 0
                        && data.len() >= 2 * n
                        && data.len().is_multiple_of(n))
            }
            _ => false,
        };
        if !valid || out.len() < Self::capacity(n) {
            return 0;
        }
        self.result.clear();
        arm.solved(data, length, &mut self.result);
        self.publish(out)
    }
}

#[cfg(target_arch = "wasm32")]
thread_local! { static ARM: RefCell<Controller> = RefCell::default(); }

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn robot_checkpoint() -> *const f64 {
    crate::run(|_, out| ARM.with_borrow(|arm| arm.capture(out)))
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn robot_restore() -> bool {
    let mut ok = false;
    crate::run(|data, _| ok = ARM.with_borrow_mut(|arm| arm.restore(data).is_some()));
    ok
}

/// Static per attachment. Fourteen settings, seven fields per joint,
/// waypoint rows, blend indices and five fields per job instruction.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn robot_load(n: usize, poses: usize, blends: usize, jobs: f64) {
    crate::run(|data, _| {
        ARM.with_borrow_mut(|arm| *arm = Controller::load(data, n, poses, blends, jobs))
    });
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn robot_tick() -> *const f64 {
    crate::run(|data, out| ARM.with_borrow_mut(|arm| arm.begin(data.try_into().unwrap(), out)))
}

/// A nonnegative length supplies a solved line, -1 a slot and -2 a failure.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn robot_solved(length: f64) -> *const f64 {
    crate::run(|data, out| ARM.with_borrow_mut(|arm| arm.solved(data, length, out)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(rows: &[Row]) -> Vec<f64> {
        let mut data = vec![
            120.,
            720.,
            250.,
            12.,
            20.,
            f64::NAN,
            0.,
            1.,
            1.,
            1.,
            0.,
            0.,
            0.,
            0.,
            -180.,
            180.,
            1.,
            0.,
            0.,
            f64::NAN,
            f64::NAN,
            0.,
            90.,
        ];
        data.extend(rows.as_flattened());
        data
    }

    fn arm(rows: &[Row]) -> Controller {
        Controller::load(&table(rows), 1, 2, 0, 1.)
    }

    const SCAN: [f64; 12] = [0.05, 0., 1., 1., 0., 0., 1., 0., 0., 0., 1., f64::NAN];

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn native_arms_resume_their_own_scan_after_a_solver_request() {
        let mut first = JobController::default();
        let mut second = JobController::default();
        let mut out = [0.; 23];
        let mut start = SCAN;
        start[4] = 1.;
        start[7] = 3.;
        let program = table(&[[1., PATTERN, 1., 2., 0.]]);
        assert!(first.load(&program, 1, 2, 0, 1.));
        assert!(second.load(&program, 1, 2, 0, 1.));
        assert_eq!(first.tick(&start, &mut out), 3);
        assert_eq!(first.checkpoint(&mut []), 0);
        assert_eq!(&out[..3], &[1., 3., 90.]);
        assert_eq!(second.tick(&SCAN, &mut out), 18);
        assert_eq!(second.solved(&[95.], -1., &mut out), 0);
        assert_eq!(first.tick(&SCAN, &mut out), 0);
        assert_eq!(first.solved(&[95.], -1., &mut out), 3);
        assert_eq!(&out[..3], &[2., 0., 95.]);
        assert_eq!(first.solved(&[1.], 95., &mut out), 0);
        assert_eq!(first.solved(&[1., 0., 95.], 95., &mut out), 18);
        assert!(out[17] > 0.);
        let mut saved = vec![0.; first.checkpoint(&mut []) as usize];
        assert_eq!(first.checkpoint(&mut saved) as usize, saved.len());
        assert_eq!(second.tick(&SCAN, &mut out), 18);
        assert_eq!(out[17], 0.);
        assert!(!second.restore(&saved[..saved.len() - 1]));
        let mut expected = [[0.; 23]; 40];
        for frame in &mut expected {
            assert_eq!(first.tick(&SCAN, frame), 18);
        }
        for _ in 0..2 {
            assert!(second.restore(&saved));
            for frame in &expected {
                assert_eq!(second.tick(&SCAN, &mut out), 18);
                assert_eq!(out[..18], frame[..18]);
            }
            assert_eq!(out[17], 95.);
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn native_rejects_truncated_columns_before_advancing_the_arm() {
        let mut robot = JobController::default();
        let data = table(&[[1., PATTERN, 1., 2., 0.]]);
        assert!(!robot.load(&data[..data.len() - 1], 1, 2, 0, 1.));
        assert!(!robot.load(&data, u32::MAX, u32::MAX, 0, 1.));
        assert!(robot.load(&data, 1, 2, 0, 1.));
        let mut out = [0.; 23];
        let mut start = SCAN;
        start[4] = 1.;
        assert_eq!(robot.tick(&start, &mut out[..17]), 0);
        assert_eq!(robot.tick(&start[..11], &mut out), 0);
        assert_eq!(robot.tick(&start, &mut out), 3);
        assert_eq!(robot.solved(&[], -2., &mut out), 23);
        assert_eq!(&out[18..], &[1., 1., 0., 0., GRIP_SEC]);
    }

    #[test]
    fn stop_preserves_the_index_and_restarts_the_interrupted_wait() {
        let program = [[1., WAIT, 0.1, 0., 0.], [1., INDEXED, 0., 0., 0.]];
        let mut robot = arm(&program);
        let mut scan = SCAN;
        scan[4] = 1.;
        scan[7] = 1.;
        robot.begin(scan, &mut vec![]);
        assert_eq!(robot.wait_left, 0.05);
        scan[3] = 0.;
        scan[5] = 1.;
        robot.begin(scan, &mut vec![]);
        assert!(robot.stopped && robot.fault);
        assert_eq!(robot.interrupted, Some(1.));
        let mut saved = Vec::new();
        robot.capture(&mut saved);
        let mut robot = arm(&program);
        robot.restore(&saved).unwrap();
        assert!(robot.stopped && robot.fault);
        assert_eq!(robot.interrupted, Some(1.));
        scan = SCAN;
        scan[5] = 1.;
        robot.begin(scan, &mut vec![]);
        assert!(!robot.stopped && !robot.fault);
        assert!(matches!(robot.active, Run::Idle));
        scan = SCAN;
        scan[4] = 1.;
        robot.begin(scan, &mut vec![]);
        assert_eq!(robot.wait_left, 0.05);
        robot.begin(SCAN, &mut vec![]);
        robot.begin(SCAN, &mut vec![]);
        assert_eq!(robot.motion.endpoint, [90.]);
    }

    #[test]
    fn a_pattern_line_is_one_scan_and_a_failure_commits_no_motion() {
        let mut robot = arm(&[[1., PATTERN, 1., 2., 0.], [1., SET_OUTPUT, 0., 1., 0.]]);
        let mut scan = SCAN;
        scan[4] = 1.;
        scan[7] = 3.;
        let mut out = vec![];
        robot.begin(scan, &mut out);
        assert_eq!(out, [1., 3., 90.]);
        out.clear();
        robot.run_job(Some(Solution::Slot(&[95.])), &mut out);
        assert_eq!(out, [2., 0., 95.]);
        assert_eq!(robot.busy_sec, 0.);
        out.clear();
        robot.run_job(Some(Solution::Failed), &mut out);
        assert_eq!(robot.busy_sec, SCAN[0]);
        assert!(robot.fault);
        assert!(!robot.outputs[0]);
        assert_eq!(robot.motion.endpoint, [0.]);
        assert_eq!(robot.current, [0.]);
    }

    #[test]
    fn solver_replies_share_the_step_budget() {
        let mut robot = arm(&[[1., PATTERN, 0., 0., 0.]; MAX_STEPS_PER_TICK + 1]);
        let mut scan = SCAN;
        scan[4] = 1.;
        let mut out = vec![];
        robot.begin(scan, &mut out);
        for _ in 0..MAX_STEPS_PER_TICK {
            assert_eq!(out[0], 1.);
            out.clear();
            robot.run_job(Some(Solution::Slot(&[0.])), &mut out);
        }
        assert_eq!(out[0], 0.);
        assert_eq!(robot.pc, MAX_STEPS_PER_TICK);
        assert!(!robot.ended);
        robot.begin(SCAN, &mut vec![]);
        robot.run_job(Some(Solution::Slot(&[0.])), &mut vec![]);
        assert!(robot.ended);
    }
}

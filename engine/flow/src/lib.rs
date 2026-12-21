//! Cargo observations never write to the physics world. Each tracker owns
//! a reusable arena and can save it with its event metadata at a checkpoint.
// A native world owns its tracker directly. Each Wasm instance forwards
// scalar calls to its own tracker. Array arguments use target-specific views.
macro_rules! flow_methods {
    ($(
        fn $name:ident(&mut $this:ident $(, $arg:ident: $kind:ty)* $(,)?) $(-> $result:ty)? $body:block
    )*) => {
        impl crate::FlowTracker {
            $(pub fn $name(&mut $this $(, $arg: $kind)*) $(-> $result)? $body)*
        }
        $(
            #[cfg(any(all(target_arch = "wasm32", not(feature = "embedded")), test))]
            #[unsafe(no_mangle)]
            pub extern "C" fn $name($($arg: $kind),*) $(-> $result)? {
                crate::FLOW.with_borrow_mut(|state| state.$name($($arg),*))
            }
        )*
    };
}

mod breakpoints;

pub const ELEVATED: f64 = 0.08;
const FLOOR_TOUCH: f64 = 0.03;
const SUPPORTED_VY: f64 = 0.55;
const ARM_TIME: f64 = 0.2;
pub const DROP_CONFIRM: f64 = 0.25;
const BELOW_FLOOR: f64 = -0.2;
const SAMPLE: f64 = 0.1;
const TRAIL: usize = 5;
const STILL: f64 = 0.01;
pub const SUPPORT_LOOKUP_AFTER: f64 = 0.2;
pub const STALL_TIME: f64 = 1.;
pub const STALL_MERGE_GAP: f64 = 2.;
pub const FLICKER_GAP: f64 = 0.1;
const FLICKER_MERGE: f64 = 1.;
pub const THROUGH_MERGE: f64 = 30.;
pub const TIP_DEG: f64 = 40.;
const RIGHT_DEGREES: f64 = 20.;
pub const SUPPORT_TOL: f64 = 0.06;
const LOOKUPS: usize = 64;
pub const MAX_FACTS: usize = 2000;

const SLEEP: u32 = 1;
const CONFIRM: u32 = 2;
const CANCEL: u32 = 4;
const DROP: u32 = 8;
const TIP: u32 = 16;
const MOVED: u32 = 32;
const LOOK_UP: u32 = 64;
const CHECK_SPEED: u32 = 128;
const BACKLOG: u32 = 256;

// The first twelve doubles are also the host's read-only observation view.
// Numeric fields only, including flags, for copying an arena between worlds.
#[derive(Clone, Copy)]
#[repr(C)]
pub struct Body {
    pos: [f64; 3],
    bottom: f64,
    up: f64,
    support: [f64; 3],
    trail_t: f64,
    run_from: f64,
    at: f64,
    supported_for: f64,
    anchor: [f64; 3],
    armed: u32,
    tipped: u32,
    trail_at: u32,
    trail: [[f32; 3]; TRAIL],
}
const _: () = assert!(size_of::<Body>() == 15 * 8 + 3 * 4 + TRAIL * 3 * 4);

#[derive(Clone, Default)]
pub struct FlowTracker {
    bodies: Vec<Body>,
    free: Vec<usize>,
    lookups: usize,
    time: f64,
    dt: f64,
    rest: Rest,
    breakpoints: breakpoints::Breakpoints,
}

#[derive(Clone, Default)]
struct Rest {
    groups: Vec<(f64, Vec<usize>)>,
    waiting: Vec<(usize, u32)>,
    earliest: f64,
    ready: Vec<u32>,
}

#[derive(Clone, Copy)]
struct Sample {
    pos: [f64; 3],
    bottom: f64,
    up: f64,
    held: bool,
    heavy: bool,
}

impl Sample {
    fn new(pos: [f64; 3], quat: [f64; 4], half: [f64; 3], held: bool, heavy: bool) -> Self {
        let [x, y, z, w] = quat;
        let right = 2. * (x * y + w * z);
        let up = 1. - 2. * (x * x + z * z);
        let front = 2. * (y * z - w * x);
        let bottom = pos[1] - (right.abs() * half[0] + up.abs() * half[1] + front.abs() * half[2]);
        Self {
            pos,
            bottom,
            up,
            held,
            heavy,
        }
    }
}

impl Body {
    fn new(s: Sample, t: f64) -> Self {
        let [x, _, z] = s.pos;
        Self {
            pos: s.pos,
            bottom: s.bottom,
            up: s.up,
            support: [x, z, s.bottom],
            trail_t: f64::NEG_INFINITY,
            run_from: f64::NAN,
            at: t,
            supported_for: 0.,
            anchor: s.pos,
            armed: u32::from(!s.held && !s.heavy && s.bottom > ELEVATED),
            tipped: u32::from(s.up < TIP_DEG.to_radians().cos()),
            trail_at: 0,
            trail: [[f32::NAN; 3]; TRAIL],
        }
    }

    fn record(&mut self, t: f64, sample: [f64; 3]) {
        self.trail_at = (self.trail_at + 1) % TRAIL as u32;
        self.trail[self.trail_at as usize] = sample.map(|v| v as f32);
        self.trail_t = t;
    }

    fn moved(&mut self, t: f64, held: bool) -> bool {
        let [x, y, z] = std::array::from_fn(|i| self.pos[i] - self.anchor[i]);
        if !held && x * x + y * y + z * z <= STILL * STILL {
            return false;
        }
        self.anchor = self.pos;
        self.at = t;
        self.run_from = f64::NAN;
        true
    }

    fn support(&mut self, dt: f64) {
        self.supported_for = (self.supported_for + dt).min(ARM_TIME);
        self.support = [self.pos[0], self.pos[2], self.bottom];
        if self.supported_for >= ARM_TIME {
            self.armed = 1
        }
    }

    fn travel(&mut self, t: f64, dt: f64, x: f64, z: f64) {
        self.pos[0] = x;
        self.pos[2] = z;
        self.support(dt);
        if t - self.trail_t >= SAMPLE {
            self.record(t, self.support)
        }
        self.moved(t, false);
    }

    fn observe(&mut self, s: Sample, t: f64, dt: f64, pending: f64, support: i32) -> u32 {
        if self.pos == s.pos
            && self.bottom == s.bottom
            && self.up == s.up
            && pending.is_nan()
            && support == 0
        {
            return SLEEP;
        }
        let vy = if dt > 0. {
            (s.pos[1] - self.pos[1]) / dt
        } else {
            0.
        };
        self.pos = s.pos;
        self.up = s.up;
        self.bottom = s.bottom;
        let mut out = 0;
        // Waiting distinguishes a fall from removal at a floor outlet.
        if t - pending >= DROP_CONFIRM {
            out |= if self.bottom > BELOW_FLOOR {
                CONFIRM
            } else {
                CANCEL
            };
        }
        if !s.heavy {
            if !s.held && self.bottom > ELEVATED && t - self.trail_t >= SAMPLE {
                self.record(t, [s.pos[0], s.pos[2], s.bottom]);
            }
            if s.held {
                self.armed = 0;
                self.supported_for = 0.;
            } else if self.bottom > ELEVATED && vy.abs() < SUPPORTED_VY {
                self.support(dt);
            } else {
                self.supported_for = 0.;
                if self.armed == 1 && self.bottom < FLOOR_TOUCH {
                    self.armed = 0;
                    out |= DROP;
                }
            }
        }
        if !s.held {
            if self.tipped == 0 && self.up < TIP_DEG.to_radians().cos() {
                self.tipped = 1;
                out |= TIP;
            } else if self.tipped != 0 && self.up > RIGHT_DEGREES.to_radians().cos() {
                self.tipped = 0;
            }
        }
        if self.moved(t, s.held) {
            return out | MOVED;
        }
        if t - self.at >= SUPPORT_LOOKUP_AFTER {
            if support < 0 {
                out |= LOOK_UP
            }
            if support != 0 {
                out |= CHECK_SPEED
            }
        }
        out
    }
}

#[cfg(any(all(target_arch = "wasm32", not(feature = "embedded")), test))]
thread_local! {
    static FLOW: std::cell::RefCell<FlowTracker> = Default::default();
}

flow_methods! {
    fn begin(&mut self, t: f64, dt: f64) {
        self.time = t;
        self.dt = dt;
        self.lookups = 0;
    }

    // The host supplies its current pose and shape, and only resolves names and
    // deck geometry for rows requesting those observations.
    fn observe(
        &mut self, slot: i32, x: f64, y: f64, z: f64, qx: f64, qy: f64, qz: f64, qw: f64,
        hx: f64, hy: f64, hz: f64, held: bool, heavy: bool, pending: f64, support: i32,
    ) -> u32 {
        let s = Sample::new([x, y, z], [qx, qy, qz, qw], [hx, hy, hz], held, heavy);
        if slot < 0 {
            let row = Body::new(s, self.time);
            if let Some(i) = self.free.pop() {
                self.bodies[i] = row;
                return i as u32;
            }
            self.bodies.push(row);
            return (self.bodies.len() - 1) as u32;
        }
        let flags = self.bodies[slot as usize].observe(s, self.time, self.dt, pending, support);
        if flags & LOOK_UP != 0 {
            // A queue can settle on the same tick. Defer excess geometry in row order.
            if self.lookups == LOOKUPS {
                return (flags & !(LOOK_UP | CHECK_SPEED)) | BACKLOG;
            }
            self.lookups += 1;
        }
        flags
    }

    fn remove_body(&mut self, slot: usize) {
        self.bodies[slot].armed = 2;
        self.free.push(slot);
    }

    fn stall(&mut self, slot: usize, running: bool) -> f64 {
        let row = &mut self.bodies[slot];
        if !running {
            row.run_from = f64::NAN
        } else if row.run_from.is_nan() {
            row.run_from = row.at.max(self.time)
        }
        if self.time - row.run_from >= STALL_TIME {
            row.run_from
        } else {
            f64::NAN
        }
    }

    fn can_travel(&mut self, slot: usize) -> bool {
        let b = &self.bodies[slot];
        b.armed == 1
            && b.tipped == 0
            && b.up >= TIP_DEG.to_radians().cos()
            && b.bottom > ELEVATED
            && self.time - b.at < SUPPORT_LOOKUP_AFTER
    }

    fn travel(&mut self, slot: usize, x: f64, z: f64) -> f64 {
        let b = &mut self.bodies[slot];
        b.travel(self.time, self.dt, x, z);
        b.at
    }

    fn rest_begin(&mut self) {
        self.rest.earliest = f64::INFINITY;
        self.rest.waiting.clear();
        self.rest.groups.clear();
    }

    fn rest_add(&mut self, slot: usize, index: u32, stalling: bool, partial: bool) -> bool {
        let row = &self.bodies[slot];
        let rest = &mut self.rest;
        if row.armed != 1 || row.supported_for < ARM_TIME {
            return false;
        }
        if partial && (stalling || !row.run_from.is_nan()) {
            return false;
        }
        if !stalling && !row.run_from.is_nan() {
            rest.waiting.push((slot, index));
            rest.earliest = rest.earliest.min(row.run_from);
        }
        // Resting bodies can share a trail update only at the same sample phase.
        if let Some((_, rows)) = rest.groups.iter_mut().find(|(t, _)| *t == row.trail_t) {
            rows.push(slot);
        } else {
            rest.groups.push((row.trail_t, vec![slot]));
        }
        true
    }

    fn rest_step(&mut self) -> usize {
        let rest = &mut self.rest;
        for (t, rows) in &mut rest.groups {
            if self.time - *t < SAMPLE {
                continue;
            }
            *t = self.time;
            for &slot in rows.iter() {
                let body = &mut self.bodies[slot];
                body.record(self.time, [body.pos[0], body.pos[2], body.support[2]]);
            }
        }
        if self.time - rest.earliest < STALL_TIME {
            return 0;
        }
        rest.ready.clear();
        rest.earliest = f64::INFINITY;
        // Keep simultaneous entries in row order for deterministic contact queries.
        rest.waiting.retain(|&(slot, index)| {
            let from = self.bodies[slot].run_from;
            if self.time - from >= STALL_TIME {
                rest.ready.push(index);
                false
            } else {
                rest.earliest = rest.earliest.min(from);
                true
            }
        });
        rest.ready.len()
    }

    fn byte_len(&mut self) -> usize {
        self.bodies.len() * size_of::<Body>()
    }

    fn reserve(&mut self, bytes: usize) {
        assert!(bytes.is_multiple_of(size_of::<Body>()));
        let blank = Sample::new([0.; 3], [0.; 4], [0.; 3], false, false);
        self.bodies.resize(bytes / size_of::<Body>(), Body::new(blank, 0.));
    }

    fn restored(&mut self) {
        self.free.clear();
        for (i, b) in self.bodies.iter().enumerate().rev() {
            if b.armed == 2 {
                self.free.push(i)
            }
        }
    }

    // A short clear interval is only a flicker if the same cargo blocks the ray.
    fn beam(&mut self, blocked: bool, hit: bool, baseline: bool, same: bool, gap: f64, since: f64) -> u32 {
        if blocked {
            return if hit { 0 } else { 1 };
        }
        if baseline && gap < FLICKER_GAP {
            if !hit {
                return 2;
            }
            if same {
                return if since < FLICKER_MERGE { 5 } else { 4 };
            }
        }
        3
    }

    fn through(&mut self, open_depth: f64, depth: f64, since: f64) -> u32 {
        if !open_depth.is_nan() {
            return u32::from(depth > open_depth);
        }
        if since <= THROUGH_MERGE { 2 } else { 3 }
    }
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
#[unsafe(no_mangle)]
pub extern "C" fn rest_ready() -> *const u32 {
    FLOW.with_borrow(|f| f.rest.ready.as_ptr())
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
#[unsafe(no_mangle)]
pub extern "C" fn body(slot: usize) -> *const Body {
    FLOW.with_borrow(|f| &raw const f.bodies[slot])
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
#[unsafe(no_mangle)]
pub extern "C" fn arena() -> *mut Body {
    FLOW.with_borrow_mut(|f| f.bodies.as_mut_ptr())
}

impl FlowTracker {
    pub fn ready(&self, out: &mut [u32]) {
        let rows = &self.rest.ready;
        out[..rows.len()].copy_from_slice(rows);
    }

    pub fn read(&self, slot: usize, out: &mut [f64]) {
        let row = &self.bodies[slot];
        out[..3].copy_from_slice(&row.pos);
        out[3] = row.bottom;
        out[4] = row.up;
        out[5..8].copy_from_slice(&row.support);
        out[8..].copy_from_slice(&[row.trail_t, row.run_from, row.at, row.supported_for]);
    }

    pub fn trail(&self, slot: usize, out: &mut [f32]) -> u32 {
        let row = &self.bodies[slot];
        out.copy_from_slice(row.trail.as_flattened());
        row.trail_at
    }

    pub fn snapshot(&self) -> Vec<u8> {
        let rows = self.bodies.as_slice();
        // SAFETY: repr(C) and the size assertion above exclude padding.
        // Copy before releasing this borrow, so a later resize cannot invalidate it.
        unsafe { std::slice::from_raw_parts(rows.as_ptr().cast::<u8>(), size_of_val(rows)) }
            .to_vec()
    }

    pub fn restore(&mut self, data: &[u8]) -> bool {
        if !data.len().is_multiple_of(size_of::<Body>()) {
            return false;
        }
        self.reserve(data.len());
        // SAFETY: reserve initialized exactly this many bytes. Every bit
        // pattern is valid for the integer and floating-point fields.
        unsafe {
            std::slice::from_raw_parts_mut(self.bodies.as_mut_ptr().cast::<u8>(), data.len())
        }
        .copy_from_slice(data);
        self.restored();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(y: f64) -> Sample {
        Sample::new([0., y, 0.], [0., 0., 0., 1.], [0.1; 3], false, false)
    }

    #[test]
    fn native_branch_keeps_its_own_motion_columns_and_reuses_freed_rows() {
        let mut live = FlowTracker::default();
        let mut copy = FlowTracker::default();
        let insert = |tracker: &mut FlowTracker| {
            tracker.observe(
                -1,
                0.,
                1.,
                0.,
                0.,
                0.,
                0.,
                1.,
                0.1,
                0.1,
                0.1,
                false,
                false,
                f64::NAN,
                -1,
            )
        };
        live.begin(0., 0.1);
        assert_eq!(insert(&mut live), 0);
        assert_eq!(insert(&mut live), 1);
        live.travel(0, 3., 2.);
        live.remove_body(1);
        let saved = live.snapshot();
        assert!(!copy.restore(&saved[1..]));
        assert!(copy.restore(&saved));
        assert_eq!(copy.snapshot(), saved);
        assert_eq!(insert(&mut copy), 1);
        let mut trail = [0.; 15];
        assert_eq!(copy.trail(0, &mut trail), 1);
        assert_eq!(&trail[3..5], &[3., 2.]);
        copy.travel(0, 4., 0.);
        let mut row = [0.; 12];
        copy.read(0, &mut row);
        assert_eq!(&row[..3], &[4., 1., 0.]);
        live.read(0, &mut row);
        assert_eq!(&row[..3], &[3., 1., 2.]);
        assert_eq!(live.snapshot(), saved);
    }

    #[test]
    fn floor_confirm_and_tip_hysteresis() {
        let mut b = Body::new(sample(1.), 0.);
        assert_ne!(b.observe(sample(0.1), 0.5, 0.1, f64::NAN, -1) & DROP, 0);
        assert_ne!(b.observe(sample(0.1), 0.75, 0.1, 0.5, -1) & CONFIRM, 0);
        let mut tilted = sample(0.1);
        tilted.up = 0.5;
        assert_ne!(b.observe(tilted, 1., 0.1, f64::NAN, -1) & TIP, 0);
        assert_eq!(b.observe(tilted, 2., 0.1, f64::NAN, -1) & TIP, 0);
        b.observe(sample(0.1), 3., 0.1, f64::NAN, -1);
        assert_ne!(b.observe(tilted, 4., 0.1, f64::NAN, -1) & TIP, 0);
    }

    #[test]
    fn gaps_are_scoped_to_a_blocker_and_open_pair() {
        assert_eq!(beam(false, true, true, true, 0.05, 10.), 4);
        assert_eq!(beam(false, true, true, false, 0.05, 10.), 3);
        assert_eq!(beam(false, true, true, true, 0.1, 10.), 3);
        assert_eq!(beam(false, true, true, true, 0.05, 0.1), 5);
        assert_eq!(through(f64::NAN, 0.02, 30.), 2);
        assert_eq!(through(0.01, 0.02, 31.), 1);
    }
}

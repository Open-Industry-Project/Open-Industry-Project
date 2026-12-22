//! A magazine holds real cargo with a moving array of grippers. Queue entries are
//! gripper indices, so closing a gap moves the cargo with the gripper that took it.

type Point = [f64; 3];
const PARK: Point = [0., -40., 0.];
const START_SETTLE: f64 = 0.25;
const RELEASE_DWELL: f64 = 0.25;
const INTAKE_SETTLE: f64 = 0.3;
const INTAKE_GIVE_UP: f64 = 0.5;

fn same(a: Point, b: Point) -> bool {
    (0..3).all(|i| (a[i] - b[i]).abs() < 1e-6)
}

fn distance(a: Point, b: Point) -> f64 {
    let [x, y, z] = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    (x * x + y * y + z * z).sqrt()
}

fn towards(at: Point, to: Point, step: f64) -> Point {
    let d = distance(at, to);
    if d <= step || d < 1e-9 {
        return to;
    }
    let k = step / d;
    std::array::from_fn(|i| at[i] + (to[i] - at[i]) * k)
}

#[derive(Default, PartialEq, Eq, Clone, Copy)]
enum Phase {
    #[default]
    Report,
    Make,
    Take,
    Idle,
    Out,
    Release,
}

#[derive(PartialEq, Eq, Clone, Copy)]
struct Status {
    count: usize,
    started: bool,
    blocked: bool,
    busy: bool,
    dispensed: usize,
}

#[derive(Clone, Default)]
pub struct Magazine {
    places: Vec<Point>,
    at: Vec<Point>,
    held: Vec<u8>,
    closed: Vec<u8>,
    outlet: Point,
    travel: f64,
    speed: f64,
    move_speed: f64,
    stock: Option<usize>,
    missing: Vec<usize>,
    queue: Vec<usize>,
    phase: Phase,
    start_for: f64,
    dwell: f64,
    pending: usize,
    dispensed: usize,
    blocked: bool,
    taking: Option<usize>,
    intake_for: f64,
    refused: bool,
    told: Option<Status>,
    state: [f64; 8],
    #[cfg(target_arch = "wasm32")]
    image: Vec<f64>,
}

impl Magazine {
    // The host borrows the feedback and command columns for the lifetime of the
    // instance. Reserve both lists now so no step can grow Wasm memory.
    fn new(n: usize) -> Self {
        Self {
            places: vec![PARK; n],
            at: vec![PARK; n],
            held: vec![0; n],
            closed: vec![1; n],
            missing: Vec::with_capacity(n),
            queue: Vec::with_capacity(n),
            #[cfg(target_arch = "wasm32")]
            image: vec![0.; image_size(n)],
            ..Self::default()
        }
    }

    fn configure(
        &mut self,
        stock: Option<usize>,
        speed: f64,
        move_time: f64,
        travel: f64,
        dir: Point,
    ) {
        self.stock = stock.map(|n| n.min(self.places.len()));
        self.at.copy_from_slice(&self.places);
        self.speed = speed.max(0.01);
        self.travel = travel.max(0.);
        let pitch = match self.places.as_slice() {
            [a, b, ..] => distance(*a, *b),
            _ => 0.,
        };
        self.move_speed = if pitch > 0. && move_time > 0. {
            pitch / move_time
        } else {
            self.speed
        };
        if let Some(first) = self.places.first() {
            self.outlet = std::array::from_fn(|i| first[i] + dir[i] * self.travel);
        }
    }

    fn started(&self) -> bool {
        matches!(self.phase, Phase::Idle | Phase::Out | Phase::Release)
    }

    fn status(&self) -> Status {
        let started = self.started();
        Status {
            // PLC scans can read the configured stock before the first feedback.
            count: if started {
                self.queue.len()
            } else {
                self.stock.unwrap_or(0)
            },
            started,
            blocked: self.blocked,
            busy: self.pending > 0 || matches!(self.phase, Phase::Out | Phase::Release),
            dispensed: self.dispensed,
        }
    }

    /// The stored count, and whether a magazine that has reported is empty.
    pub fn stock(&self) -> (usize, bool) {
        let s = self.status();
        (s.count, (s.started || self.stock.is_some()) && s.count == 0)
    }

    fn settled(&self) -> bool {
        self.places.is_empty()
            || (self.phase == Phase::Idle
                && self.pending == 0
                && self.taking.is_none()
                && self.intake_for == 0.
                && self
                    .queue
                    .iter()
                    .enumerate()
                    .all(|(j, &i)| same(self.at[i], self.places[j])))
    }

    fn start(&mut self, dt: f64, sim_time: f64) {
        // Rebuilding a part after startup must not replenish dispensed stock.
        if self.phase == Phase::Report && self.start_for == 0. && sim_time > 2. * START_SETTLE + 0.1
        {
            self.stock = None;
        }
        self.start_for += dt;
        if self.phase == Phase::Make || self.start_for < START_SETTLE {
            return;
        }
        if self.phase == Phase::Report {
            self.missing.extend(
                (0..self.stock.unwrap_or(0))
                    .rev()
                    .filter(|&i| self.held[i] == 0),
            );
            if !self.missing.is_empty() {
                self.phase = Phase::Make;
                return;
            }
        }
        for (i, &held) in self.held.iter().enumerate() {
            if held != 0 {
                self.queue.push(i);
            } else {
                self.at[i] = PARK;
            }
        }
        self.phase = Phase::Idle;
    }

    fn made(&mut self) {
        self.missing.pop();
        if self.missing.is_empty() {
            // Give the grips time to report the last batch before taking stock.
            self.phase = Phase::Take;
            self.start_for = 0.;
        }
    }

    fn check_holds(&mut self) {
        let front = self.queue.first().copied();
        self.closed.fill(0);
        self.queue.retain(|&i| {
            if Some(i) == front && self.phase == Phase::Release {
                return true;
            }
            if self.held[i] != 0 {
                self.closed[i] = 1;
                return true;
            }
            self.at[i] = PARK;
            if Some(i) == front && self.phase == Phase::Out {
                // A hand took this item on its way out. The request still stands.
                self.pending += 1;
                self.phase = Phase::Idle;
            }
            false
        });
    }

    fn dispense(&mut self, dt: f64, occupied: bool) {
        self.blocked = self.phase == Phase::Idle && occupied;
        let Some(&front) = self.queue.first() else {
            self.pending = 0;
            return;
        };
        match self.phase {
            Phase::Idle => {
                if self.pending > 0 && !self.blocked && same(self.at[front], self.places[0]) {
                    self.pending -= 1;
                    self.phase = Phase::Out;
                }
            }
            Phase::Out => {
                self.at[front] = towards(self.at[front], self.outlet, self.speed * dt);
                if same(self.at[front], self.outlet) {
                    self.closed[front] = 0;
                    self.phase = Phase::Release;
                    self.dwell = RELEASE_DWELL;
                }
            }
            Phase::Release if self.dwell > 0. => self.dwell -= dt,
            Phase::Release => {
                self.queue.remove(0);
                self.at[front] = PARK;
                self.dispensed += 1;
                self.phase = Phase::Idle;
            }
            _ => unreachable!(),
        }
    }

    fn intake(&mut self, dt: f64, loose: bool) {
        if !loose {
            self.refused = false;
        }
        if let Some(i) = self.taking {
            self.intake_for += dt;
            if self.held[i] != 0 {
                self.queue.push(i);
                self.closed[i] = 1;
            } else if self.intake_for >= INTAKE_GIVE_UP {
                // Leave an unreachable item alone until the intake clears.
                self.at[i] = PARK;
                self.refused = true;
            } else {
                self.closed[i] = 1;
                return;
            }
            self.taking = None;
            self.intake_for = 0.;
        } else if loose
            && !self.refused
            && self.phase == Phase::Idle
            && self.queue.len() < self.places.len()
        {
            self.intake_for += dt;
            if self.intake_for >= INTAKE_SETTLE {
                let i = self.closed.iter().position(|&v| v == 0).unwrap();
                self.at[i] = self.places[self.queue.len()];
                self.taking = Some(i);
                self.closed[i] = 1;
                self.intake_for = 0.;
            }
        } else {
            self.intake_for = 0.;
        }
    }

    fn step(&mut self, dt: f64, sim_time: f64, occupied: bool, loose: bool) {
        if self.places.is_empty() {
            return;
        }
        if !self.started() {
            self.start(dt, sim_time);
            return;
        }
        self.check_holds();
        self.dispense(dt, occupied);
        self.intake(dt, loose);
        for (j, &i) in self.queue.iter().enumerate() {
            if j > 0 || self.phase == Phase::Idle {
                self.at[i] = towards(self.at[i], self.places[j], self.move_speed * dt);
            }
        }
    }

    fn read_state(&mut self) -> *const f64 {
        let s = self.status();
        let n = self.places.len();
        let empty = self.stock().1;
        let full = n > 0 && s.count >= n;
        let front = self.queue.first().copied();
        let mut going = 0.;
        if let Some(i) = front
            && self.phase != Phase::Idle
            && self.travel > 1e-9
        {
            going = (distance(self.at[i], self.places[0]) / self.travel).min(1.);
        }
        self.state = [
            s.count as f64,
            f64::from(empty),
            f64::from(full),
            f64::from(s.blocked),
            f64::from(s.busy),
            s.dispensed as f64,
            front.map_or(-1., |i| i as f64),
            going,
        ];
        self.state.as_ptr()
    }
}

// One row per gripper with its pose, grip command and indices in the two
// ordered lists. The host supplies fresh hold feedback before each step.
const HEADER: usize = 18;
fn image_size(n: usize) -> usize {
    HEADER + 6 * n
}

impl Magazine {
    pub fn save(&self, out: &mut [f64]) {
        let last = self.told.unwrap_or(self.status());
        out[..HEADER].copy_from_slice(&[
            self.phase as u8 as f64,
            self.start_for,
            self.dwell,
            self.pending as f64,
            self.dispensed as f64,
            f64::from(self.blocked),
            self.taking.map_or(-1., |i| i as f64),
            self.intake_for,
            f64::from(self.refused),
            self.stock.map_or(-1., |n| n as f64),
            self.queue.len() as f64,
            self.missing.len() as f64,
            f64::from(self.told.is_some()),
            last.count as f64,
            f64::from(last.started),
            f64::from(last.blocked),
            f64::from(last.busy),
            last.dispensed as f64,
        ]);
        for (i, row) in out[HEADER..].as_chunks_mut::<6>().0.iter_mut().enumerate() {
            row[..3].copy_from_slice(&self.at[i]);
            row[3] = self.closed[i] as f64;
            row[4] = self.queue.get(i).copied().unwrap_or(0) as f64;
            row[5] = self.missing.get(i).copied().unwrap_or(0) as f64;
        }
    }

    pub fn restore(&mut self, data: &[f64]) -> bool {
        let n = self.at.len();
        if data.len() != image_size(n)
            || data[10] > n as f64
            || data[11] > n as f64
            || data[6] >= n as f64
            || data[9] > n as f64
            || data[HEADER..]
                .as_chunks::<6>()
                .0
                .iter()
                .any(|row| row[4] >= n as f64 || row[5] >= n as f64)
        {
            return false;
        }
        let phases = [
            Phase::Report,
            Phase::Make,
            Phase::Take,
            Phase::Idle,
            Phase::Out,
            Phase::Release,
        ];
        let Some(&phase) = phases.get(data[0] as usize) else {
            return false;
        };
        self.phase = phase;
        self.start_for = data[1];
        self.dwell = data[2];
        self.pending = data[3] as usize;
        self.dispensed = data[4] as usize;
        self.blocked = data[5] != 0.;
        self.taking = (data[6] >= 0.).then_some(data[6] as usize);
        self.intake_for = data[7];
        self.refused = data[8] != 0.;
        self.stock = (data[9] >= 0.).then_some(data[9] as usize);
        self.told = (data[12] != 0.).then_some(Status {
            count: data[13] as usize,
            started: data[14] != 0.,
            blocked: data[15] != 0.,
            busy: data[16] != 0.,
            dispensed: data[17] as usize,
        });
        self.queue.clear();
        self.missing.clear();
        for (i, row) in data[HEADER..].as_chunks::<6>().0.iter().enumerate() {
            self.at[i].copy_from_slice(&row[..3]);
            self.closed[i] = row[3] as u8;
            if i < data[10] as usize {
                self.queue.push(row[4] as usize);
            }
            if i < data[11] as usize {
                self.missing.push(row[5] as usize);
            }
        }
        true
    }

    pub fn restore_columns(&mut self, data: &[f64], positions: &mut [f64]) -> bool {
        if positions.len() != self.at.len() * 3 || !self.restore(data) {
            return false;
        }
        positions.copy_from_slice(self.at.as_flattened());
        true
    }
}

signal_methods! {
    Magazine, MAGAZINE,

    fn magazine_words(&mut self) -> usize {
        image_size(self.places.len())
    }

    fn magazine_configure(
        &mut self, starts_full: bool, stock: f64, speed: f64, move_time: f64,
        travel: f64, x: f64, y: f64, z: f64,
    ) {
        self.configure(
            starts_full.then_some(stock.round() as usize),
            speed, move_time, travel, [x, y, z],
        );
    }

    fn magazine_request(&mut self) {
        self.pending = (self.pending + 1).min(self.places.len().max(1));
    }

    fn magazine_settled(&mut self) -> bool {
        self.settled()
    }

    fn magazine_change(&mut self) -> bool {
        let now = self.status();
        self.told.replace(now) != Some(now)
    }

    fn magazine_started(&mut self) -> bool {
        self.started()
    }

    fn magazine_step(&mut self, dt: f64, sim_time: f64, occupied: bool, loose: bool) -> i32 {
        self.step(dt, sim_time, occupied, loose);
        self.missing.last().map_or(-1, |&i| i as i32)
    }

    // The host acknowledges accepted spawns only. A rejected item stays first next tick.
    fn magazine_made(&mut self) -> i32 {
        self.made();
        self.missing.last().map_or(-1, |&i| i as i32)
    }
}

impl Magazine {
    pub fn from_places(places: &[f64]) -> Self {
        let mut m = Self::new(places.len() / 3);
        m.places.as_flattened_mut().copy_from_slice(places);
        m
    }

    pub fn state(&mut self, out: &mut [f64]) {
        self.read_state();
        out.copy_from_slice(&self.state);
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "Native binding with three borrowed columns"
    )]
    pub fn step_columns(
        &mut self,
        dt: f64,
        sim_time: f64,
        occupied: bool,
        loose: bool,
        held: &[u8],
        closed: &mut [u8],
        positions: &mut [f64],
    ) -> i32 {
        self.held.copy_from_slice(held);
        let next = self.magazine_step(dt, sim_time, occupied, loose);
        closed.copy_from_slice(&self.closed);
        positions.copy_from_slice(self.at.as_flattened());
        next
    }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn magazine_places(n: usize) -> *mut Point {
    MAGAZINE.with_borrow_mut(|m| {
        *m = Magazine::new(n);
        m.places.as_mut_ptr()
    })
}
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn magazine_held() -> *mut u8 {
    MAGAZINE.with_borrow_mut(|m| m.held.as_mut_ptr())
}
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn magazine_closed() -> *const u8 {
    MAGAZINE.with_borrow(|m| m.closed.as_ptr())
}
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn magazine_positions() -> *const Point {
    MAGAZINE.with_borrow(|m| m.at.as_ptr())
}
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn magazine_state() -> *const f64 {
    MAGAZINE.with_borrow_mut(Magazine::read_state)
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn magazine_image(save: bool) -> *mut f64 {
    MAGAZINE.with_borrow_mut(|m| {
        if save {
            let mut data = std::mem::take(&mut m.image);
            m.save(&mut data);
            m.image = data;
        }
        m.image.as_mut_ptr()
    })
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn magazine_restore() -> bool {
    MAGAZINE.with_borrow_mut(|m| {
        let data = std::mem::take(&mut m.image);
        let ok = m.restore(&data);
        m.image = data;
        ok
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn magazine() -> Magazine {
        let mut m = Magazine::new(3);
        m.places
            .copy_from_slice(&[[0.; 3], [0., 1., 0.], [0., 2., 0.]]);
        m.configure(None, 1., 1., 0.25, [1., 0., 0.]);
        m
    }

    #[test]
    fn checkpoint_preserves_stock_retries_pending_requests_and_release() {
        let mut m = magazine();
        m.stock = Some(3);
        m.step(START_SETTLE, 0., false, false);
        m.made();
        m.magazine_request();
        m.magazine_change();
        let mut data = vec![0.; m.magazine_words()];
        let mut restored = magazine();
        for tick in 0..24 {
            m.save(&mut data);
            assert!(restored.restore(&data));
            assert_eq!(m.magazine_change(), restored.magazine_change());
            for part in [&mut m, &mut restored] {
                if part.phase == Phase::Make {
                    part.made();
                }
                part.held.copy_from_slice(&part.closed);
                part.step(0.125, tick as f64 * 0.125, false, false);
            }
            let mut actual = vec![0.; data.len()];
            restored.save(&mut actual);
            m.save(&mut data);
            assert_eq!(actual, data);
        }
        assert_eq!(m.dispensed, 1);
        assert_eq!(m.queue, [1, 2]);
    }

    #[test]
    fn release_keeps_the_front_until_dwell_expires() {
        let mut m = magazine();
        m.held = vec![1, 1, 0];
        m.step(START_SETTLE, 0., false, false);
        m.pending = 1;
        m.step(0.25, 1., false, false);
        m.step(0.25, 1., false, false);
        assert_eq!(m.closed, [0, 1, 0]);
        m.held[0] = 0;
        m.step(RELEASE_DWELL, 1., false, false);
        assert_eq!(m.at[0], m.outlet);
        assert_eq!(m.status().count, 2);
        m.step(0.25, 1., false, false);
        assert_eq!(m.at[0], PARK);
        assert_eq!(m.at[1], [0., 0.75, 0.]);
        assert_eq!(m.status().dispensed, 1);
        assert!(!m.settled());
    }

    #[test]
    fn intake_retries_only_after_the_zone_clears() {
        let mut m = magazine();
        m.step(START_SETTLE, 0., false, false);
        m.step(INTAKE_SETTLE, 1., false, true);
        assert_eq!(m.taking, Some(0));
        m.step(INTAKE_GIVE_UP, 1., false, true);
        m.step(INTAKE_SETTLE, 1., false, true);
        assert!(m.settled());
        assert_eq!(m.closed, [0; 3]);
        m.step(0.1, 1., false, false);
        m.step(INTAKE_SETTLE, 1., false, true);
        m.held[0] = 1;
        m.step(0.1, 1., false, false);
        assert_eq!(m.queue, [0]);
        assert_eq!(m.closed, [1, 0, 0]);
        assert!(m.settled());
    }
}

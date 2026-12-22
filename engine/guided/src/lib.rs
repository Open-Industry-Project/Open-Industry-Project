//! Straight, independent conveyor lanes. A row points to the preceding
//! case in its lane. Contact links follow travel order, while output rows
//! follow creation order even when a line starts with placed cases.
#![cfg_attr(all(target_arch = "wasm32", not(feature = "embedded")), no_std)]

#[cfg(any(not(target_arch = "wasm32"), feature = "embedded"))]
mod native;
#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;
#[cfg(any(not(target_arch = "wasm32"), feature = "embedded"))]
pub use native::{Pass, Solver};

const GRAVITY: f64 = 9.81;
mod contact;
mod facets;
mod image;
pub use image::edit;
mod queue;
mod stop;
mod transfer;
pub use transfer::Traction;
#[cfg(feature = "embedded")]
pub mod local;
use transfer::Transfers;

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
use wasm::{Rows, Scratch};
#[cfg(not(all(target_arch = "wasm32", not(feature = "embedded"))))]
type Rows<T> = Vec<T>;

#[cfg(not(all(target_arch = "wasm32", not(feature = "embedded"))))]
#[derive(Clone, Default)]
struct Scratch {
    contacts: Vec<contact::Constraint>,
    blocks: Vec<queue::Block>,
}

#[cfg(not(all(target_arch = "wasm32", not(feature = "embedded"))))]
impl Scratch {
    fn contacts(&mut self) -> &mut Vec<contact::Constraint> {
        self.contacts.clear();
        &mut self.contacts
    }

    fn blocks(&mut self) -> &mut Vec<queue::Block> {
        self.blocks.clear();
        &mut self.blocks
    }
}

// The host builds these rows in guidedLayout.ts. All lanes are independent,
// with the forward direction chosen once from the signed drive setting.
#[repr(C)]
#[derive(Default)]
struct Belt {
    x: f64,
    z: f64,
    dx: f64,
    dz: f64,
    hx: f64,
    hy: f64,
    deck: f64,
    end: f64,
    mu: f64,
    floor_mu: f64,
    speed: f64,
    first: f64,
    last: f64,
    thickness: f64,
    length: f64,
    qy: f64,
    qw: f64,
    carton_mu: f64,
    tail: f64,
    lo: f64,
    hi: f64,
    quiet: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Case {
    lane: f64,
    previous: f64,
    pin: f64,
    s: f64,
    y: f64,
    v: f64,
    vy: f64,
    support: f64,
    qw: f64,
    qz: f64,
    spin: f64,
    rigid: f64,
}

const _: () = assert!(size_of::<Belt>() == 22 * 8 && size_of::<Case>() == 12 * 8);

impl Case {
    // A step with identical motion can be reused until an input changes.
    // Include velocities so a turning point cannot put a lane to sleep.
    fn motion(&self) -> [f64; 6] {
        [self.s, self.y, self.v, self.vy, self.qz, self.spin]
    }

    fn axis(&self) -> (f64, f64) {
        (1. - 2. * self.qz * self.qz, 2. * self.qw * self.qz)
    }

    fn guided(&mut self, belt: &Belt, joins: &[[f64; 3]], leader: Option<&Case>, dt: f64) -> bool {
        if self.pin != 0. {
            self.v = 0.;
            self.vy = 0.;
            return true;
        }
        // The landing impulse supplies traction even on the first contact.
        // Integrate constant acceleration over the fall, then resolve impact.
        self.y += (self.vy - 0.5 * GRAVITY * dt) * dt;
        self.vy -= GRAVITY * dt;
        self.support = 0.;
        let mut travel = self.v * dt;
        if self.y <= belt.deck + belt.hy {
            let traction = belt.traction(joins, self.s);
            let v = self.v + traction.impulse(self.v, -self.vy, 0., 1.);
            travel = traction.travel(self.v, v, dt);
            self.v = v;
            self.y = belt.deck + belt.hy;
            self.vy = 0.;
            self.support = 1.;
        }
        self.s += travel;
        if let Some(front) = leader {
            let (c, s) = front.axis();
            if front.y + s.abs() * belt.hx + c.abs() * belt.hy <= self.y - belt.hy {
                return true;
            }
            let limit = front.s - (1. + c.abs()) * belt.hx - s.abs() * belt.hy;
            // A blocked feed cannot insert another case into a full queue.
            if limit < -1e-9 {
                return false;
            }
            if self.s >= limit {
                self.s = limit.max(0.);
                self.v = self.v.min(front.v).max(0.);
            }
        }
        true
    }

    // Lift a release above a blocked case if that is its nearest face.
    // Leave horizontal overlaps for the contact solver so both boxes
    // can move, subject to the queue and any pins ahead.
    fn release(&mut self, belt: &Belt, front: &Case) {
        let (c, s) = front.axis();
        let rx = (1. + c.abs()) * belt.hx + s.abs() * belt.hy;
        let ry = (1. + c.abs()) * belt.hy + s.abs() * belt.hx;
        let back = self.s - (front.s - rx);
        let lift = front.y + ry - self.y;
        if lift <= 0. || back <= 0. || self.y + ry <= front.y || self.s - front.s >= rx {
            return;
        }
        if lift <= back {
            self.y += lift;
        }
    }

    fn write_pose(&self, belt: &Belt, xyz: &mut [f32], quat: &mut [f32]) {
        xyz[0] = (belt.x + self.s * belt.dx) as f32;
        xyz[1] = self.y as f32;
        xyz[2] = (belt.z + self.s * belt.dz) as f32;
        // Pitch about the world-space transverse axis, then compose with
        // the feed's authored yaw. A quarter turn swaps the footprint axes.
        quat[0] = (-self.qz * (belt.dz * belt.qw + belt.dx * belt.qy)) as f32;
        quat[1] = (self.qw * belt.qy) as f32;
        quat[2] = (self.qz * (belt.dx * belt.qw - belt.dz * belt.qy)) as f32;
        quat[3] = (self.qw * belt.qw) as f32;
    }
}

// A ray has already been clipped across the width of the moving cases.
// Clip the remaining segment along the belt and the vertical axis.
fn interval(lo: &mut f64, hi: &mut f64, x: f64, d: f64, half: f64) -> bool {
    if d.abs() < 1e-12 {
        return x.abs() <= half;
    }
    let a = (-half - x) / d;
    let b = (half - x) / d;
    *lo = lo.max(a.min(b));
    *hi = hi.min(a.max(b));
    *lo <= *hi
}

fn rows<const N: usize>(data: &mut [f64], count: usize) -> Option<(&mut [[f64; N]], &mut [f64])> {
    let (head, rest) = data.split_at_mut_checked(count.checked_mul(N)?)?;
    Some((head.as_chunks_mut::<N>().0, rest))
}

fn index(value: f64) -> Result<usize, usize> {
    let i = value as usize;
    if i as f64 == value { Ok(i) } else { Err(0) }
}

/// The same contiguous image is passed by the native runner and the Wasm
/// host. One-based case ids reserve zero for an empty queue or a clear ray.
/// True means another step with unchanged inputs would repeat the image.
/// Error zero means invalid data. A positive id names a blocked feed.
/// An id plus the case count indicates a case outside the lane boundaries.
#[cfg(not(all(target_arch = "wasm32", not(feature = "embedded"))))]
pub fn advance(
    data: &mut [f64],
    counts: [usize; 6],
    dt: f64,
    frame: &mut [f32],
) -> Result<bool, usize> {
    step(
        data,
        counts,
        dt,
        frame,
        &mut Scratch::default(),
        Activity::default(),
    )
}

/// Fill poses, beam hits and outlet candidates at time zero. Authored
/// cases are already present when the first parts phase samples the line.
#[cfg(not(all(target_arch = "wasm32", not(feature = "embedded"))))]
pub fn sample(data: &mut [f64], counts: [usize; 6], frame: &mut [f32]) -> Result<(), usize> {
    step(
        data,
        counts,
        1.,
        frame,
        &mut Scratch::default(),
        Activity {
            sample: true,
            ..Activity::default()
        },
    )
    .map(|_| ())
}

// The host may reuse a lane only with the same bodies, inputs, step
// duration and output storage. Lanes sharing a ray wake together.
#[derive(Default)]
struct Activity<'a> {
    lanes: &'a mut [u8],
    backup: &'a mut [Case],
    reuse: bool,
    sample: bool,
}

impl Activity<'_> {
    fn parked(&self, lane: usize) -> bool {
        self.reuse && self.lanes[lane] == 0
    }

    fn moving(&mut self, lane: usize) {
        if !self.lanes.is_empty() {
            self.lanes[lane] = 1;
        }
    }
}

fn step(
    data: &mut [f64],
    counts: [usize; 6],
    dt: f64,
    frame: &mut [f32],
    scratch: &mut Scratch,
    mut activity: Activity<'_>,
) -> Result<bool, usize> {
    let [lanes, segments, eyes, count, junctions, outlets] = counts;
    if !(0.0..=1.).contains(&dt) || dt == 0. || Some(frame.len()) != count.checked_mul(7) {
        return Err(0);
    }
    let (belts, rest) = rows::<22>(data, lanes).ok_or(0usize)?;
    let (rays, rest) = rows::<7>(rest, segments).ok_or(0usize)?;
    let (hits, rest) = rows::<2>(rest, eyes).ok_or(0usize)?;
    let (ends, rest) = rest
        .split_at_mut_checked(if junctions == 0 { 0 } else { lanes })
        .ok_or(0usize)?;
    let (joins, rest) = rows::<3>(rest, junctions).ok_or(0usize)?;
    if outlets != 0 && outlets != lanes {
        return Err(0);
    }
    let (bounds, rest) = rows::<4>(rest, outlets).ok_or(0usize)?;
    let output_words = if outlets == 0 { 0 } else { count + 1 };
    let case_words = count
        .checked_mul(12)
        .and_then(|w| w.checked_add(output_words))
        .ok_or(0usize)?;
    let (blades, panels, rest) = if rest.len() == case_words {
        (0, 0, rest)
    } else {
        let (n, rest) = rest.split_at_mut_checked(2).ok_or(0usize)?;
        (index(n[0])?, index(n[1])?, rest)
    };
    let (stops, rest) = facets::Facets::read(rest, lanes, blades, |grip, _| grip >= 0.)?;
    let (decks, rest) = facets::Facets::read(rest, lanes, panels, |x, y| {
        x > 0. && (x * x + y * y - 1.).abs() < 1e-8
    })?;
    let (cases, rest) = rows::<12>(rest, count).ok_or(0usize)?;
    let (exits, order) = rest.split_at_mut_checked(output_words).ok_or(0usize)?;
    // A placed prefix can use a different order for contacts and outputs.
    // Verify the inverse so every output slot is written exactly once.
    let (slots, inverse) = order.split_at(order.len() / 2);
    if slots.len() != inverse.len() || slots.len() > count {
        return Err(0);
    }
    for (i, &slot) in slots.iter().enumerate() {
        if inverse.get(index(slot)?) != Some(&(i as f64)) {
            return Err(0);
        }
    }
    // SAFETY: both repr(C) records consist entirely of f64, accept all bit
    // patterns, and have the checked array strides. The slices are disjoint.
    let belts =
        unsafe { core::slice::from_raw_parts_mut(belts.as_mut_ptr().cast::<Belt>(), lanes) };
    let cases =
        unsafe { core::slice::from_raw_parts_mut(cases.as_mut_ptr().cast::<Case>(), count) };

    let transfers = Transfers::new(ends, joins, belts)?;
    if (activity.reuse || !activity.lanes.is_empty()) && activity.lanes.len() != lanes {
        return Err(0);
    }
    if !activity.reuse {
        activity.lanes.fill(0);
    }
    if !activity.backup.is_empty() {
        activity.backup.copy_from_slice(cases);
    }
    for (i, belt) in belts.iter_mut().enumerate() {
        let first = index(belt.first)?;
        let last = index(belt.last)?;
        if first > last
            || last > segments
            || !belt.mu.is_finite()
            || belt.mu < 0.
            || !belt.speed.is_finite()
            || !(belt.hx > 0.
                && belt.hy > 0.
                && belt.length > 0.
                && belt.thickness > 0.
                && belt.hi > belt.lo)
        {
            return Err(0);
        }
        if !activity.sample && !activity.parked(i) {
            belt.tail = 0.;
        }
    }
    for ray in rays.iter() {
        if index(ray[0])? >= eyes || !(ray[5] >= 0. && ray[5] <= ray[6]) {
            return Err(0);
        }
    }
    for i in 0..count {
        let (ahead, rest) = cases.split_at_mut(i);
        let body = &mut rest[0];
        let belt = belts.get_mut(index(body.lane)?).ok_or(0usize)?;
        if activity.parked(body.lane as usize) {
            continue;
        }
        let previous = index(body.previous)?;
        if previous > i || (previous > 0 && ahead[previous - 1].lane != body.lane) {
            return Err(0);
        }
        if activity.sample {
            continue;
        }
        // At the lip a case can tip. A blocked feed can stack cases or
        // push them backwards, so include its whole interacting queue.
        let blocked = previous > 0 && ahead[previous - 1].s < 2. * belt.hx;
        if blocked && body.rigid == 0. && body.s == 0. && body.pin == 0. {
            body.release(belt, &ahead[previous - 1]);
        }
        // A downstream belt can stop while the upstream one still pushes
        // the queue. Include both cases before they exchange momentum.
        let pushing = previous > 0
            && (ahead[previous - 1].rigid != 0. || !transfers.lane(body.lane as usize).is_empty())
            && {
                let front = &ahead[previous - 1];
                let (c, s) = front.axis();
                let x = c.abs() * belt.hx + s.abs() * belt.hy;
                let y = c.abs() * belt.hy + s.abs() * belt.hx;
                let travel = (body.v - front.v).max(0.) * dt;
                front.s - body.s <= x + belt.hx + travel + contact::SKIN
                    && body.y - front.y <= y + belt.hy + contact::SKIN
            };
        // The one-way guide constrains a follower against its leader.
        // Reverse travel can push the queue from either end.
        if body.rigid != 0.
            || belt.speed < 0.
            || transfers.reversing(body.lane as usize)
            || !decks.lane(body.lane as usize).is_empty()
            || body.s + belt.hx >= belt.end
            || blocked
            || pushing
            || stop::near(stops.lane(body.lane as usize), belt, body, dt)
        {
            if body.rigid == 0. {
                belt.quiet = 0.;
            }
            let mut at = previous;
            while at > 0 && ahead[at - 1].rigid == 0. {
                let row = &mut ahead[at - 1];
                row.rigid = 1.;
                at = row.previous as usize;
            }
            if at != belt.tail as usize {
                return Err(0);
            }
            body.rigid = 1.;
            belt.tail = (i + 1) as f64;
        }
    }
    let mut settled = true;
    if !activity.reuse {
        hits.fill([f64::INFINITY, 0.]);
    }
    for (i, belt) in belts.iter_mut().enumerate() {
        if activity.parked(i) {
            continue;
        }
        if activity.reuse {
            for ray in &rays[belt.first as usize..belt.last as usize] {
                hits[ray[0] as usize] = [f64::INFINITY, 0.];
            }
        }
        if !activity.sample
            && belt.tail != 0.
            && !contact::solve(
                belt,
                facets::Surfaces {
                    joins: transfers.lane(i),
                    stops: stops.lane(i),
                    panels: decks.lane(i),
                    floor: true,
                },
                cases,
                dt,
                scratch,
            )?
        {
            settled = false;
            activity.moving(i);
        }
    }
    let (xyz, quats) = frame.split_at_mut(count * 3);
    exits.fill(0.);
    let mut candidates = 0;
    let mut declined = 0;
    for i in 0..count {
        let (ahead, tail) = cases.split_at_mut(i);
        let body = &mut tail[0];
        let lane = body.lane as usize;
        let belt = &belts[lane];
        let slot = slots.get(i).map_or(i, |v| *v as usize);
        let position = &mut xyz[3 * slot..];
        let parked = activity.parked(lane);
        if !parked {
            if !activity.sample && body.rigid == 0. {
                let leader = (body.previous as usize).checked_sub(1).map(|j| &ahead[j]);
                let before = body.motion();
                if !body.guided(belt, transfers.lane(lane), leader, dt) {
                    declined = i + 1;
                    break;
                }
                if (settled || !activity.lanes.is_empty()) && body.motion() != before {
                    settled = false;
                    activity.moving(lane);
                }
            }
            body.write_pose(belt, position, &mut quats[4 * slot..]);
        }
        // The next parts phase tests the published f32 centres against
        // the enabled zones in attachment order. Only send nearby rows.
        if !bounds.is_empty() {
            let [x0, x1, z0, z1] = bounds[body.lane as usize];
            let x = position[0] as f64;
            let z = position[2] as f64;
            if x >= x0 && x <= x1 && z >= z0 && z <= z1 {
                candidates += 1;
                exits[candidates] = slot as f64;
            }
        }
        if parked {
            continue;
        }
        let (c, s) = body.axis();
        let radius = c.abs() * belt.hx + s.abs() * belt.hy;
        if !body.s.is_finite() || !body.y.is_finite() || !radius.is_finite() {
            return Err(0);
        }
        if body.s - radius < belt.lo - 1e-7 || body.s + radius > belt.hi + 1e-7 {
            declined = count + i + 1;
            break;
        }
        for &[eye, origin, height, along, vertical, mut lo, mut hi] in
            &rays[belt.first as usize..belt.last as usize]
        {
            let hit = &mut hits[eye as usize];
            let x = origin - body.s;
            let y = height - body.y;
            if lo <= hit[0]
                && interval(
                    &mut lo,
                    &mut hi,
                    c * x + s * y,
                    c * along + s * vertical,
                    belt.hx,
                )
                && interval(
                    &mut lo,
                    &mut hi,
                    c * y - s * x,
                    c * vertical - s * along,
                    belt.hy,
                )
                && (lo < hit[0] || (lo == hit[0] && ((slot + 1) as f64) < hit[1]))
            {
                *hit = [lo, (slot + 1) as f64];
            }
        }
    }
    if declined != 0 {
        // Contacts must start from one instant even when a later row left
        // the lane after earlier poses and velocities had advanced.
        if !activity.backup.is_empty() {
            cases.copy_from_slice(activity.backup);
            for (i, body) in cases.iter().enumerate() {
                let slot = slots.get(i).map_or(i, |v| *v as usize);
                body.write_pose(
                    &belts[body.lane as usize],
                    &mut xyz[3 * slot..],
                    &mut quats[4 * slot..],
                );
            }
        }
        return Err(declined);
    }
    if !exits.is_empty() {
        exits[0] = candidates as f64;
    }
    Ok(settled)
}

#[cfg(test)]
mod tests {
    use super::advance;

    // A horizontal lane, one ray across it, one case. The schema is
    // independently produced by the TypeScript layout compiler.
    const LANE: [f64; 22] = [
        0., 0., 1., 0., 0.3, 0.2, 1., 4., 0.5, 0.5, 1., 0., 1., 0.2, 5., 0., 1., 0.5, 0., -10.,
        10., 0.,
    ];
    const RAY: [f64; 7] = [0., 0., 1.2, 0., 0., 0.3, 0.7];
    const CASE: [f64; 12] = [0., 0., 0., 0., 1.2, 0., 0., 0., 1., 0., 0., 0.];
    const START: usize = LANE.len() + RAY.len() + 2;

    fn input() -> Vec<f64> {
        [LANE.as_slice(), &RAY, &[0., 0.], &CASE].concat()
    }

    #[test]
    fn sample_reads_authored_poses_without_consuming_a_step() {
        let mut data = input();
        data[START + 5] = 1.;
        let mut frame = [0.; 7];
        let counts = [1, 1, 1, 1, 0, 0];
        let before = data[START..].to_vec();
        super::sample(&mut data, counts, &mut frame).unwrap();
        assert_eq!(&data[START..], before);
        assert_eq!(frame, [0., 1.2, 0., 0., 0., 0., 1.]);
        assert_eq!(&data[START - 2..START], [0.3, 1.]);
        advance(&mut data, counts, 1. / 60., &mut frame).unwrap();
        assert!(frame[0] > 0.);
    }

    #[test]
    fn placed_cases_keep_public_pose_and_beam_slots_across_a_queue() {
        let mut data = input();
        data[START + 3] = 1.;
        data.extend_from_slice(&CASE);
        data[START + 12 + 1] = 1.;
        data.splice(START..START, [0., 0.]);
        let end = data.len();
        data.extend_from_slice(&[1., 0., 1., 0.]);
        let mut frame = [0.; 14];
        let counts = [1, 1, 1, 2, 0, 0];
        super::sample(&mut data, counts, &mut frame).unwrap();
        assert_eq!(&frame[..6], [0., 1.2, 0., 1., 1.2, 0.]);
        assert_eq!(&data[START - 2..START], [0.3, 1.]);
        advance(&mut data, counts, 1. / 60., &mut frame).unwrap();
        assert!(frame[0] > 0. && frame[3] > 1.);
        data[end] = 0.;
        assert_eq!(advance(&mut data, counts, 1. / 60., &mut frame), Err(0));
        data[end] = 2.;
        assert_eq!(advance(&mut data, counts, 1. / 60., &mut frame), Err(0));
    }

    #[test]
    fn a_raised_stop_holds_a_case_then_releases_it_when_lowered() {
        let mut data = input();
        let mut pose = [0.; 7];
        let counts = [1, 1, 1, 1, 0, 0];
        let dt = 1. / 60.;
        data.splice(START..START, [1., 0., 1., 2., 1., 0.02, 0.1, 0.3, 0.]);
        for _ in 0..240 {
            advance(&mut data, counts, dt, &mut pose).unwrap();
        }
        assert!((pose[0] - 1.68).abs() < 0.01, "{pose:?}");
        for i in 0..120 {
            data[START + 4] = 1. - i.min(12) as f64 * dt;
            data[START + 8] = if i < 12 { -1. } else { 0. };
            advance(&mut data, counts, dt, &mut pose).unwrap();
        }
        assert!(pose[0] > 3., "{pose:?}");
        data[START + 2] = 2.;
        assert_eq!(advance(&mut data, counts, dt, &mut pose), Err(0));
    }

    #[test]
    fn a_rising_stop_can_lift_a_case_over_the_deck() {
        let mut data = input();
        let mut pose = [0.; 7];
        data[10] = 0.;
        data.splice(START..START, [1., 0., 1., 0., 0.9, 0.02, 0.1, 0.3, 0.6]);
        for i in 0..10 {
            data[START + 4] = 0.9 + i as f64 * 0.01;
            advance(&mut data, [1, 1, 1, 1, 0, 0], 1. / 60., &mut pose).unwrap();
        }
        assert!((pose[1] - 1.3).abs() < 0.01, "{pose:?}");
    }

    #[test]
    fn a_pitched_drive_lifts_the_case_and_carries_it_back_down() {
        let mut data = input();
        let mut pose = [0.; 7];
        let counts = [1, 1, 1, 1, 0, 0];
        let (s, c) = 0.2_f64.sin_cos();
        data[START + 4] = 1.3;
        data.splice(
            START..START,
            [
                0.,
                1.,
                1.,
                1.5 + s * 0.1,
                1. + 1.5 * s / c - 0.1 * c,
                2.5 / c,
                0.1,
                c,
                s,
            ],
        );
        for _ in 0..120 {
            advance(&mut data, counts, 1. / 60., &mut pose).unwrap();
        }
        assert!(pose[0] > 1.5 && pose[1] > 1.5, "{pose:?}");
        assert!((pose[5] - 0.1_f32.sin()).abs() < 0.01, "{pose:?}");
        data[10] = -1.;
        for _ in 0..90 {
            advance(&mut data, counts, 1. / 60., &mut pose).unwrap();
        }
        assert!(pose[0] < 0.8 && pose[1] < 1.4, "{pose:?}");
        data[START + 7] = 0.;
        assert_eq!(advance(&mut data, counts, 1. / 60., &mut pose), Err(0));
    }

    #[test]
    fn sleep_requires_a_repeatable_step_including_velocity() {
        let mut data = input();
        let mut frame = [0.; 7];
        let counts = [1, 1, 1, 1, 0, 0];
        let mut run = |data: &mut [f64]| advance(data, counts, 1. / 60., &mut frame).unwrap();
        data[10] = 0.;
        data[START + 4] += 0.02;
        assert!(!run(&mut data));
        for _ in 0..12 {
            run(&mut data);
        }
        assert!(run(&mut data));
        let saved = data.clone();
        assert!(run(&mut data));
        assert_eq!(saved, data);
        // The first braking step can finish at the same position.
        data[START + 5] = 0.01;
        assert!(!run(&mut data));
        assert!(run(&mut data));
        data[10] = 1.;
        assert!(!run(&mut data));
        assert!(data[START + 3] > 0.);
    }

    #[test]
    fn the_ray_and_pose_sample_the_same_step() {
        let mut data = input();
        let mut pose = [0.; 7];
        for i in 0..120 {
            advance(&mut data, [1, 1, 1, 1, 0, 0], 1. / 60., &mut pose).unwrap();
            let hit = data[START - 1] == 1.;
            assert_eq!(hit, pose[0] <= 0.3);
            assert_eq!(data[START - 2], if hit { 0.3 } else { f64::INFINITY });
            assert_eq!(pose[1..], [1.2, 0., 0., 0., 0., 1.]);
            if i == 0 {
                // Grip of 0.5 g from rest covers a t^2 / 2 in the first step.
                assert!((pose[0] - 0.5 * 0.5 * 9.81 / 3600.).abs() < 1e-7);
            }
        }
        assert!(pose[0] > 1.8);
    }

    #[test]
    fn a_fallen_case_slides_as_far_as_friction_allows() {
        for hz in [30., 60., 120.] {
            let mut data = input();
            let mut pose = [0.; 7];
            // Flat on the floor past the belt, still moving at 1 m/s.
            data[START + 3] = 6.;
            data[START + 4] = 0.2;
            data[START + 5] = 1.;
            data[START + 11] = 1.;
            for _ in 0..hz as usize {
                advance(&mut data, [1, 1, 1, 1, 0, 0], 1. / hz, &mut pose).unwrap();
            }
            let travel = data[START + 3] - 6.;
            assert!((travel - 1. / 9.81).abs() < 0.001, "{hz}Hz {travel}");
        }
    }

    fn queue(positions: impl Iterator<Item = f64>) -> Vec<f64> {
        let mut data = input();
        data.truncate(START);
        for (i, s) in positions.enumerate() {
            let mut row = CASE;
            row[1] = i as f64;
            row[3] = s;
            row[11] = 1.;
            data.extend(row);
        }
        data
    }

    #[test]
    fn reverse_drive_pushes_toward_a_pinned_tail_then_carries_both_cases() {
        let mut data = queue([1.5, 0.5].into_iter());
        data[10] = -1.;
        data[START + 11] = 0.;
        data[START + CASE.len() + 11] = 0.;
        data[START + CASE.len() + 2] = 1.;
        let mut pose = [0.; 14];
        let counts = [1, 1, 1, 2, 0, 0];
        for _ in 0..120 {
            advance(&mut data, counts, 1. / 60., &mut pose).unwrap();
        }
        assert!((pose[0] - 1.1).abs() < 1e-6);
        assert_eq!(pose[3], 0.5);
        assert_eq!(data[START + 5], 0.);
        data[START + CASE.len() + 2] = 0.;
        for _ in 0..45 {
            advance(&mut data, counts, 1. / 60., &mut pose).unwrap();
        }
        assert!(pose[3] < 0.);
        assert!((pose[0] - pose[3] - 0.6).abs() < 1e-6);
        assert_eq!(data[START + 5], -1.);
        assert_eq!(data[START + CASE.len() + 5], -1.);
    }

    #[test]
    fn a_reverse_discharge_tips_off_the_infeed_edge_and_reaches_the_floor() {
        let mut data = input();
        data[10] = -1.;
        let mut pose = [0.; 7];
        for _ in 0..180 {
            advance(&mut data, [1, 1, 1, 1, 0, 0], 1. / 60., &mut pose).unwrap();
        }
        assert!(pose[0] < -1.);
        assert!(pose[1] >= 0.19 && pose[1] < 0.31);
    }

    #[test]
    fn a_pinned_queue_does_not_creep_and_releases_as_one() {
        const N: usize = 512;
        let counts = [1, 1, 1, N, 0, 0];
        let width = 2. * LANE[4];
        let mut data = queue((0..N).rev().map(|i| i as f64 * width));
        data[7] = N as f64 * width + 2.;
        data[14] = data[7] + 1.;
        data[20] = data[14];
        data[START + 2] = 1.;
        let mut pose = vec![0.; N * 7];
        for step in 0..360 {
            if step == 300 {
                data[START + 2] = 0.;
            }
            advance(&mut data, counts, 1. / 60., &mut pose).unwrap();
            let head = &data[START..];
            for (i, row) in head.as_chunks::<{ CASE.len() }>().0.iter().enumerate() {
                assert!((row[3] - (head[3] - i as f64 * width)).abs() < 1e-8);
                assert!((row[5] - head[5]).abs() < 1e-8);
                assert_eq!(row[4], CASE[4]);
            }
            if step < 300 {
                assert_eq!(head[3], (N - 1) as f64 * width);
                assert_eq!(head[5], 0.);
            } else if step == 300 {
                assert!((head[5] - LANE[8] * super::GRAVITY / 60.).abs() < 1e-9);
            }
        }
        assert_eq!(data[START + 5], LANE[10]);
    }

    #[test]
    fn a_discharge_does_not_compress_a_separate_queue() {
        const N: usize = 128;
        let width = 2. * LANE[4];
        let end = N as f64 * width + 2.;
        let mut data =
            queue(core::iter::once(end + 1.).chain((0..N).rev().map(|i| i as f64 * width)));
        data[7] = end;
        data[14] = end + 1.;
        data[20] = end + 5.;
        let head = START + CASE.len();
        let mut isolated = data[..head].to_vec();
        data[head + 2] = 1.;
        let mut pose = vec![0.; (N + 1) * 7];
        for step in 0..120 {
            if step == 90 {
                data[head + 2] = 0.;
            }
            advance(&mut data, [1, 1, 1, N + 1, 0, 0], 1. / 60., &mut pose).unwrap();
            advance(&mut isolated, [1, 1, 1, 1, 0, 0], 1. / 60., &mut [0.; 7]).unwrap();
            assert_eq!(&data[START..head], &isolated[START..]);
            for (i, row) in data[head..]
                .as_chunks::<{ CASE.len() }>()
                .0
                .iter()
                .enumerate()
            {
                assert!((row[3] - (data[head + 3] - i as f64 * width)).abs() < 1e-8);
                assert_eq!(row[1], (i + 1) as f64);
            }
        }
        assert!(data[START + 4] < LANE[5] + super::contact::SKIN);
        assert!(data[head + 3] > (N - 1) as f64 * width + 0.3);
    }

    #[test]
    fn a_distant_predecessor_does_not_hide_a_nearer_contact_after_reordering() {
        let mut data = queue([0.45, 2.9, 0.].into_iter());
        let mut pose = [0.; 21];
        advance(&mut data, [1, 1, 1, 3, 0, 0], 1. / 60., &mut pose).unwrap();
        assert!(pose[0] - pose[6] > 0.59);
        assert!(pose[3] > 2.9);
    }

    #[test]
    fn opposing_belts_hold_a_centred_case_then_release_backwards() {
        let mut data = input();
        data.splice(START..START, [1., 0., 0.5, -1.]);
        let mut pose = [0.; 7];
        let counts = [1, 1, 1, 1, 1, 0];
        for _ in 0..90 {
            advance(&mut data, counts, 1. / 60., &mut pose).unwrap();
        }
        assert_eq!(pose[0], 0.);
        data[10] = -1.;
        for _ in 0..30 {
            advance(&mut data, counts, 1. / 60., &mut pose).unwrap();
        }
        assert!(pose[0] < -0.35);
    }

    #[test]
    fn junction_ranges_cover_all_rows_in_travel_order() {
        let mut data = input();
        data.splice(START..START, [2., 1., 0.5, 0.9, 2., 0.4, 0.]);
        let mut pose = [0.; 7];
        let counts = [1, 1, 1, 1, 2, 0];
        advance(&mut data, counts, 1. / 60., &mut pose).unwrap();
        for (at, value) in [
            (0, 1.),
            (0, 3.),
            (0, f64::NAN),
            (1, -2.),
            (2, -0.1),
            (3, f64::INFINITY),
            (4, 1.2),
            (4, 4.),
            (4, 0.5),
            (5, f64::NAN),
            (6, f64::NEG_INFINITY),
        ] {
            let mut bad = data.clone();
            bad[START + at] = value;
            assert_eq!(advance(&mut bad, counts, 1. / 60., &mut pose), Err(0));
        }
    }

    #[test]
    fn invalid_indices_and_lengths_are_rejected_before_following_a_link() {
        let mut pose = [0.; 7];
        for (at, value) in [
            (11, -1.),
            (12, 2.),
            (LANE.len(), 0.5),
            (START, f64::NAN),
            (START, -1.),
            (START, 1.),
            (START + 1, 1.),
            (START + 1, 0.5),
        ] {
            let mut data = input();
            data[at] = value;
            assert_eq!(
                advance(&mut data, [1, 1, 1, 1, 0, 0], 1. / 60., &mut pose),
                Err(0)
            );
        }
        for counts in [
            [1, 0, 1, 1, 0, 0],
            [1, 1, 2, 1, 0, 0],
            [usize::MAX, 1, 1, 1, 0, 0],
            [1, 1, 1, usize::MAX, 0, 0],
        ] {
            assert_eq!(advance(&mut input(), counts, 1. / 60., &mut pose), Err(0));
        }
        for dt in [-1., 0., f64::INFINITY, f64::NAN] {
            assert_eq!(
                advance(&mut input(), [1, 1, 1, 1, 0, 0], dt, &mut pose),
                Err(0)
            );
        }
        assert_eq!(
            advance(&mut input(), [1, 1, 1, 1, 0, 0], 1. / 60., &mut pose[..6]),
            Err(0)
        );
    }
}

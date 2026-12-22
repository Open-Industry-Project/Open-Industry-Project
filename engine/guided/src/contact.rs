//! Planar box contacts at discharges and backed-up feeds. Other
//! cases stay out of the iterative solve.
use super::{Belt, Case, GRAVITY, Scratch, facets::Surfaces, queue, transfer::Traction};
use core::ops::{Add, Mul, Sub};

#[derive(Clone, Copy, Default)]
struct V {
    x: f64,
    y: f64,
}

impl Add for V {
    type Output = V;
    fn add(self, v: Self) -> Self {
        V {
            x: self.x + v.x,
            y: self.y + v.y,
        }
    }
}

impl Sub for V {
    type Output = V;
    fn sub(self, v: Self) -> Self {
        V {
            x: self.x - v.x,
            y: self.y - v.y,
        }
    }
}

impl Mul<f64> for V {
    type Output = V;
    fn mul(self, k: f64) -> Self {
        V {
            x: self.x * k,
            y: self.y * k,
        }
    }
}

impl V {
    fn dot(self, v: V) -> f64 {
        self.x * v.x + self.y * v.y
    }
    fn cross(self, v: V) -> f64 {
        self.x * v.y - self.y * v.x
    }
    fn perp(self) -> V {
        V {
            x: -self.y,
            y: self.x,
        }
    }
}

#[derive(Clone, Copy)]
struct Rect {
    slot: usize,
    center: V,
    u: V,
    hx: f64,
    hy: f64,
    free: f64,
    rise: f64,
    open: [bool; 2],
}

const STATIC: usize = usize::MAX;
pub(super) const SKIN: f64 = 0.004;
const SLOP: f64 = 0.005;
const SETTLE_TIME: f64 = 0.25;
const SETTLE_SPEED: f64 = SLOP / SETTLE_TIME;

impl Rect {
    fn fixed(x: f64, y: f64, hx: f64, hy: f64) -> Rect {
        Rect {
            slot: STATIC,
            center: V { x, y },
            u: V { x: 1., y: 0. },
            hx,
            hy,
            free: 0.,
            rise: 0.,
            open: [false; 2],
        }
    }

    fn body(slot: usize, b: &Case, belt: &Belt) -> Rect {
        let (x, y) = b.axis();
        Rect {
            slot,
            center: V { x: b.s, y: b.y },
            u: V { x, y },
            hx: belt.hx,
            hy: belt.hy,
            rise: 0.,
            open: [false; 2],
            free: if b.pin != 0. { 0. } else { 1. },
        }
    }

    fn extent(self, axis: V) -> f64 {
        self.hx * self.u.dot(axis).abs() + self.hy * self.u.cross(axis).abs()
    }

    // Face whose outward normal most closely follows d.
    fn edge(self, d: V) -> (V, V) {
        let (u, v) = (self.u, self.u.perp());
        let (a, b) = (u.dot(d), v.dot(d));
        if a.abs() > b.abs() {
            (self.center + u * self.hx.copysign(a), v * self.hy)
        } else {
            (self.center + v * self.hy.copysign(b), u * self.hx)
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Constraint {
    a: usize,
    b: usize,
    n: V,
    // Each component holds the lever arm of one end of the contact face.
    ra: V,
    rb: V,
    ta: f64,
    tb: f64,
    inverse_a: f64,
    inverse_b: f64,
    diagonal: V,
    off: f64,
    det_inv: f64,
    inverse_t: f64,
    separation: f64,
    bias: V,
    traction: Traction,
    rise: f64,
    normal: V,
    tangent: f64,
}

fn apply(body: &mut Case, impulse: V, torque: f64, inertia: f64) {
    body.v += impulse.x;
    body.vy += impulse.y;
    body.spin += torque * inertia;
}

impl Constraint {
    // A release into a blocked lane can overlap a previous case by most
    // of its height. Remove the overlap without adding kinetic energy.
    fn separate(&self, rows: &mut [Case]) {
        let a = &rows[self.a];
        let mut gap = a.s * self.n.x + a.y * self.n.y;
        if self.b != STATIC {
            let b = &rows[self.b];
            gap -= b.s * self.n.x + b.y * self.n.y;
        }
        if gap >= self.separation {
            return;
        }
        let d = self.n * ((self.separation - gap) / (self.inverse_a + self.inverse_b));
        rows[self.a].s += d.x * self.inverse_a;
        rows[self.a].y += d.y * self.inverse_a;
        if self.b != STATIC {
            rows[self.b].s -= d.x * self.inverse_b;
            rows[self.b].y -= d.y * self.inverse_b;
        }
    }

    // A flat face can support both corners. Solve the two normal
    // impulses together, or just the loaded corner if the other lifts.
    fn pressure(&self, v: V) -> V {
        let k = self.diagonal;
        let m = self.off;
        let x = k.x * self.normal.x + m * self.normal.y - v.x;
        if self.det_inv != 0. {
            let y = k.y * self.normal.y + m * self.normal.x - v.y;
            let a = x * k.y - y * m;
            let b = y * k.x - x * m;
            if a >= 0. && b >= 0. {
                return V { x: a, y: b } * self.det_inv;
            }
            if b > 0. && y > 0. {
                return V { x: 0., y: y / k.y };
            }
        }
        V {
            x: x.max(0.) / k.x,
            y: 0.,
        }
    }

    fn solve(&mut self, rows: &mut [Case], inertia: f64) {
        let a = &rows[self.a];
        let mut speed = V {
            x: a.v,
            y: a.vy - self.rise,
        };
        let spin_b = if self.b != STATIC {
            let b = &rows[self.b];
            speed = speed - V { x: b.v, y: b.vy };
            b.spin
        } else {
            0.
        };
        let approach = speed.dot(self.n);
        let v = V {
            x: approach,
            y: approach,
        } + self.ra * a.spin
            - self.rb * spin_b
            - self.bias;
        let normal = self.pressure(v);
        let dn = normal - self.normal;
        let torque_a = self.ra.dot(dn);
        let torque_b = self.rb.dot(dn);
        // Friction sees the angular velocity after the normal impulses.
        let wa = a.spin + torque_a * inertia * self.inverse_a;
        let wb = spin_b - torque_b * inertia * self.inverse_b;
        let dir = self.n.perp();
        let slip = speed.dot(dir) + self.ta * wa - self.tb * wb;
        let t = self
            .traction
            .impulse(slip, normal.x + normal.y, self.tangent, self.inverse_t);
        let dt = t - self.tangent;
        let impulse = self.n * (dn.x + dn.y) + dir * dt;
        self.tangent = t;
        self.normal = normal;
        apply(
            &mut rows[self.a],
            impulse * self.inverse_a,
            torque_a + self.ta * dt,
            inertia * self.inverse_a,
        );
        if self.b != STATIC {
            apply(
                &mut rows[self.b],
                impulse * -self.inverse_b,
                -torque_b - self.tb * dt,
                inertia * self.inverse_b,
            )
        }
    }
}

type ContactRows = super::Rows<Constraint>;

// A lone carton slipping on a fixed surface travels at its average speed.
// The solved speed already holds all of this step's friction, so take back
// half of it. Cartons in a pile keep the solved speed.
fn average_slip(contacts: &[Constraint], rows: &mut [Case], dt: f64) {
    for c in contacts {
        let load = c.normal.x + c.normal.y;
        if c.b != STATIC || load <= 0. || c.tangent.abs() < c.traction.limit(load) * 0.999 {
            continue;
        }
        let shared = |o: &Constraint| o.b != STATIC && (o.a == c.a || o.b == c.a);
        if contacts.iter().any(shared) {
            continue;
        }
        let shift = c.n.perp() * (-0.5 * dt * c.tangent * c.inverse_a);
        rows[c.a].s += shift.x;
        rows[c.a].y += shift.y;
    }
}

struct Contacts<'a> {
    rows: &'a mut ContactRows,
    inertia: f64,
    dt: f64,
    overlap: bool,
}

impl Contacts<'_> {
    fn pair(&mut self, a: Rect, b: Rect, traction: Traction) -> Result<(), usize> {
        if a.free + b.free == 0. {
            return Ok(());
        }
        // The least overlap chooses a reference face. A belt corner can
        // support the middle of a pitched face even with no corner on top.
        let delta = a.center - b.center;
        let mut min = f64::INFINITY;
        let mut n = a.u;
        let mut from_a = false;
        for (axis, own) in [
            (b.u, false),
            (b.u.perp(), false),
            (a.u, true),
            (a.u.perp(), true),
        ] {
            let d = axis.dot(delta);
            let overlap = a.extent(axis) + b.extent(axis) - d.abs();
            if overlap < -SKIN {
                return Ok(());
            }
            if overlap < min {
                min = overlap;
                n = axis * 1.0_f64.copysign(d);
                from_a = own;
            }
        }
        // Consecutive panels share their upper corners. Their side faces
        // are inside the deck and would catch the leading edge of a box.
        let along = n.dot(b.u);
        if along * along > 0.5 && b.open[usize::from(along > 0.)] {
            return Ok(());
        }
        let (face, other, outward) = if from_a { (a, b, n * -1.) } else { (b, a, n) };
        let tangent = outward.perp();
        let (mid, side) = other.edge(outward * -1.);
        let u = tangent.dot(mid - face.center);
        let du = tangent.dot(side);
        let radius = face.extent(tangent);
        let mut lo = -1.;
        let mut hi = 1.;
        if !super::interval(&mut lo, &mut hi, u, du, radius) {
            return Ok(());
        }
        let plane = face.extent(outward);
        let endpoint = |k| {
            let p = mid + side * k;
            let depth = plane - (p - face.center).dot(outward);
            (p + outward * (0.5 * depth), depth)
        };
        let (mut left, mut right) = (endpoint(lo), endpoint(hi));
        if left.1 < right.1 {
            core::mem::swap(&mut left, &mut right);
        }
        let (p, depth) = left;
        if depth < -SKIN {
            return Ok(());
        }
        let two = right.1 >= -SKIN && (hi - lo) * du.abs() > 1e-6;
        let q = if two { right.0 } else { p };
        let arms = |r: Rect| V {
            x: (p - r.center).cross(n),
            y: (q - r.center).cross(n),
        };
        let ra = arms(a);
        let rb = arms(b);
        let center = (p + q) * 0.5;
        let ta = (center - a.center).dot(n);
        let tb = (center - b.center).dot(n);
        // As with the rigid-body stack setting, a supported carton sees
        // its carrier as four times as heavy on a vertical contact.
        let mut inverse_a = a.free;
        let mut inverse_b = b.free;
        if a.free != 0. && b.free != 0. {
            if n.y >= 0.7 {
                inverse_b *= 0.25;
            }
            if n.y <= -0.7 {
                inverse_a *= 0.25;
            }
        }
        let k = |x, y| inverse_a + inverse_b + self.inertia * (inverse_a * x + inverse_b * y);
        let diagonal = V {
            x: k(ra.x * ra.x, rb.x * rb.x),
            y: k(ra.y * ra.y, rb.y * rb.y),
        };
        let off = k(ra.x * ra.y, rb.x * rb.y);
        let det = diagonal.x * diagonal.y - off * off;
        self.overlap |= depth > SLOP;
        self.rows.try_reserve(1).map_err(|_| 0usize)?;
        self.rows.push(Constraint {
            a: a.slot,
            b: b.slot,
            n,
            ra,
            rb,
            ta,
            tb,
            inverse_a,
            inverse_b,
            diagonal,
            off,
            det_inv: if two && det > diagonal.x * diagonal.y * 1e-8 {
                1. / det
            } else {
                0.
            },
            inverse_t: 1. / k(ta * ta, tb * tb),
            separation: n.dot(if b.slot == STATIC { a.center } else { delta }) + depth - SLOP,
            bias: V {
                x: depth.min(0.) / self.dt,
                y: right.1.min(0.) / self.dt,
            },
            traction: traction.tangent(n.dot(b.u.perp())),
            rise: b.rise,
            normal: V::default(),
            tangent: 0.,
        });
        Ok(())
    }
}

fn advance_body(b: &mut Case, dt: f64) {
    if b.pin != 0. {
        return;
    }
    b.s += b.v * dt;
    b.y += b.vy * dt;
    let w = b.spin * (0.5 * dt);
    let a = b.qw - w * b.qz;
    let c = b.qz + w * b.qw;
    let k = 1. / libm::sqrt(a * a + c * c);
    b.qw = a * k;
    b.qz = c * k;
}

// A pile can change the longitudinal order. Bound how far any earlier
// box can lie behind one we visit, preserving the exact pair order.
fn backtrack(rows: &[Case], span: Group) -> f64 {
    let mut next = span.tail;
    let mut high = f64::NEG_INFINITY;
    let mut distance = 0_f64;
    while next != span.stop {
        let b = &rows[next - 1];
        high = high.max(b.s);
        distance = distance.max(high - b.s);
        next = b.previous as usize;
    }
    distance
}

// Follow the original links up to, but excluding, stop. Never disconnect
// cargo when a contact group separates or during a failed solve.
#[derive(Clone, Copy)]
pub(super) struct Group {
    pub tail: usize,
    pub stop: usize,
}

pub(super) fn solve(
    belt: &mut Belt,
    surfaces: Surfaces,
    rows: &mut [Case],
    dt: f64,
    scratch: &mut Scratch,
) -> Result<bool, usize> {
    let Surfaces {
        joins,
        stops,
        panels,
        ..
    } = surfaces;
    let whole = Group {
        tail: belt.tail as usize,
        stop: 0,
    };
    if belt.quiet >= SETTLE_TIME {
        return Ok(true);
    }
    if panels.is_empty()
        && let Some(settled) = queue::solve(belt, joins, stops, rows, dt, scratch.blocks(), whole)?
    {
        belt.quiet = 0.;
        return Ok(settled);
    }
    // A fallen box must not put a separate supported queue into the
    // iterative solve. Allow for travel, rotation and any earlier box
    // that ended up behind its successor during a pileup.
    let reach = belt.hx + belt.hy;
    let mut speed = joins
        .iter()
        .fold(belt.speed.abs(), |v, j| v.max(j[2].abs()));
    let mut next = whole.tail;
    while next != 0 {
        let body = &rows[next - 1];
        speed = speed.max(body.v.abs() + body.vy.abs() + reach * body.spin.abs());
        next = body.previous as usize;
    }
    let gap = 2. * (reach + SKIN + dt * (speed + GRAVITY * dt)) + backtrack(rows, whole);
    let mut quiet = true;
    let mut tail = whole.tail;
    let mut high = f64::NEG_INFINITY;
    next = tail;
    while next != 0 {
        let b = &rows[next - 1];
        high = high.max(b.s);
        next = b.previous as usize;
        if next != 0 && rows[next - 1].s - high <= gap {
            continue;
        }
        let span = Group { tail, stop: next };
        let split = tail != whole.tail || next != 0;
        if split
            && panels.is_empty()
            && queue::solve(belt, joins, stops, rows, dt, scratch.blocks(), span)?.is_some()
        {
            quiet = false;
        } else {
            quiet &= planar(belt, surfaces, rows, dt, scratch.contacts(), span)?;
        }
        high = f64::NEG_INFINITY;
        tail = next;
    }
    // A new contact, pin edit or drive change wakes the lane.
    belt.quiet = if quiet { belt.quiet + dt } else { 0. };
    if belt.quiet >= SETTLE_TIME {
        let mut next = whole.tail;
        while next > 0 {
            let body = &mut rows[next - 1];
            body.v = 0.;
            body.vy = 0.;
            body.spin = 0.;
            next = body.previous as usize;
        }
    }
    Ok(false)
}

/// All boxes on a lane share the feed's mass and dimensions. Mass cancels
/// from the impulse equations, so the inverse moment is for unit mass.
#[inline(never)]
fn planar(
    belt: &Belt,
    surfaces: Surfaces,
    rows: &mut [Case],
    dt: f64,
    scratch: &mut ContactRows,
    span: Group,
) -> Result<bool, usize> {
    let Surfaces {
        joins,
        stops,
        panels,
        floor,
    } = surfaces;
    let mut quiet = true;
    let steps = (dt * 120. - 1e-9) as usize + 1;
    let h = dt / steps as f64;
    let radius_sq = belt.hx * belt.hx + belt.hy * belt.hy;
    let inertia = 3. / radius_sq;
    let mut contacts = Contacts {
        rows: scratch,
        dt: h,
        overlap: false,
        inertia,
    };
    let deck = Rect::fixed(
        belt.end - belt.length * 0.5,
        belt.deck - belt.thickness * 0.5,
        belt.length * 0.5,
        belt.thickness * 0.5,
    );
    let reach = belt.hx + belt.hy + SKIN;
    for tick in 0..steps {
        contacts.rows.clear();
        contacts.overlap = false;
        let mut blade_contact = false;
        let mut next = span.tail;
        let far = 2. * reach + backtrack(rows, span) + SKIN;
        while next != span.stop {
            let slot = next - 1;
            let body = &mut rows[slot];
            next = body.previous as usize;
            if body.pin == 0. {
                body.vy -= GRAVITY * h;
            } else {
                body.v = 0.;
                body.vy = 0.;
                body.spin = 0.;
            }
            let rect = Rect::body(slot, body, belt);
            let before = contacts.rows.len();
            if panels.is_empty() {
                if body.s < belt.end + reach {
                    contacts.pair(rect, deck, belt.traction(joins, body.s))?;
                }
            } else {
                for (k, &[s, y, hx, hy, c, sn]) in panels.iter().enumerate() {
                    if (body.s - s).abs() > hx * c + hy * sn.abs() + reach {
                        continue;
                    }
                    let mut panel = Rect::fixed(s, y, hx, hy);
                    panel.u = V { x: c, y: sn };
                    panel.open = [k > 0, k + 1 < panels.len()];
                    contacts.pair(rect, panel, belt.traction(joins, body.s))?;
                }
            }
            body.support = if contacts.rows.len() > before { 1. } else { 0. };
            for &[s, y, hx, hy, grip, rise] in stops {
                if (body.s - s).abs() > hx + reach {
                    continue;
                }
                let mut blade = Rect::fixed(s, y + rise * (tick as f64 * h), hx, hy);
                blade.rise = rise;
                let before = contacts.rows.len();
                contacts.pair(rect, blade, Traction::single(0., grip))?;
                blade_contact |= contacts.rows.len() != before;
            }
            if floor && body.y < reach {
                contacts.pair(
                    rect,
                    Rect::fixed(body.s, -1., 2. * reach, 1.),
                    Traction::single(0., belt.floor_mu),
                )?;
            }
            let mut other = next;
            while other != span.stop {
                let b = &rows[other - 1];
                let ahead = b.s - rect.center.x;
                if ahead > far {
                    break;
                }
                if ahead.abs() < 2. * reach && (b.y - rect.center.y).abs() < 2. * reach {
                    contacts.pair(
                        rect,
                        Rect::body(other - 1, b, belt),
                        Traction::single(0., belt.carton_mu),
                    )?;
                }
                other = b.previous as usize;
            }
        }
        if contacts.overlap {
            for _ in 0..12 {
                for contact in contacts.rows.as_mut_slice() {
                    contact.separate(rows);
                }
            }
        }
        // During retraction the upward support and blade friction depend on
        // the load from the entire queue. Converge that pressure locally.
        let passes = if blade_contact { 32 } else { 8 };
        for _ in 0..passes {
            for contact in contacts.rows.as_mut_slice() {
                contact.solve(rows, inertia);
            }
        }
        average_slip(contacts.rows.as_mut_slice(), rows, h);
        next = span.tail;
        while next != span.stop {
            let body = &mut rows[next - 1];
            advance_body(body, h);
            quiet &= (body.support == 0. || belt.traction(joins, body.s).stopped())
                && body.v * body.v + body.vy * body.vy + radius_sq * body.spin * body.spin
                    < SETTLE_SPEED * SETTLE_SPEED;
            next = body.previous as usize;
        }
    }
    Ok(quiet)
}

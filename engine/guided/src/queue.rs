//! Longitudinal contacts on a fully supported line. Project the predicted
//! positions onto the ordered set with one box length between neighbours.
use super::{Belt, Case, GRAVITY, Rows, contact::Group, transfer::Traction};

#[derive(Clone, Copy)]
pub(super) struct Block {
    count: usize,
    initial: f64,
    momentum: f64,
    surface: Traction,
    back: f64,
    velocity: f64,
    pinned: bool,
}

impl Block {
    fn merge(&mut self, rear: Self, width: f64, dt: f64) -> bool {
        let tail = self.back - width * rear.count as f64;
        if self.pinned {
            if rear.pinned && (rear.back - tail).abs() > 1e-8 {
                return false;
            }
            self.back = tail;
        } else if rear.pinned {
            self.pinned = true;
            self.back = rear.back;
            self.velocity = 0.;
        } else {
            // A box straddling a running and a stopped belt can rock
            // under impact as the load shifts between its supports.
            let resting = |b: &Self| b.momentum == 0. && b.velocity == 0. && b.surface.split_stop();
            if (resting(self) && rear.momentum > 0.) || (resting(&rear) && self.momentum < 0.) {
                return false;
            }
            // A common feed gives equal masses. A joining pair shares
            // momentum without a bounce or a correction impulse.
            let Some(surface) = self.surface.combine(rear.surface) else {
                return false;
            };
            self.surface = surface;
            self.momentum += rear.momentum;
            let n = (self.count + rear.count) as f64;
            let base = self.initial - width * rear.count as f64;
            self.initial = base + (rear.initial - base) * (rear.count as f64 / n);
            let v = self.momentum / n;
            self.velocity = v + surface.impulse(v, GRAVITY * dt / n, 0., 1.);
            let travel = surface.travel(v, self.velocity, dt);
            self.back = (self.initial + travel).max(tail).min(rear.back);
        }
        self.count += rear.count;
        true
    }
}

// None requests planar contacts. A solved queue reports whether it
// would repeat the same motion with unchanged inputs.
pub(super) fn solve(
    belt: &Belt,
    joins: &[[f64; 3]],
    stops: &[super::facets::Facet],
    rows: &mut [Case],
    dt: f64,
    blocks: &mut Rows<Block>,
    span: Group,
) -> Result<Option<bool>, usize> {
    let width = 2. * belt.hx;
    let left = belt.end - belt.length + belt.hx;
    let right = belt.end - belt.hx;
    let mut next = span.tail;
    let mut last = f64::NEG_INFINITY;
    let mut bounds = [f64::NEG_INFINITY, f64::INFINITY];
    let mut count = 0;
    // Traverse the predecessor links from the tail. A group can only
    // merge with its neighbour, so the stack needs at most one row per box.
    while next != span.stop {
        let body = &rows[next - 1];
        // A planar impulse on a flat face leaves roundoff at the corners.
        // Only ignore a residual too small to affect the published pose.
        if body.qz.abs() > 1e-10
            || body.spin.abs() > 1e-10
            || body.vy.abs() > 1e-10
            || (body.y - (belt.deck + belt.hy)).abs() > 1e-10
            || body.s < left
            || body.s >= right
            || body.s < last + width - 1e-8
        {
            return Ok(None);
        }
        if !stops.is_empty() {
            // A fixed face through the load centre can arrest a flat row
            // without pitching it. A moving or low blade needs contact torques.
            for blade in stops {
                let &[x, y, hx, hy, _, rise] = blade;
                if !super::stop::reaches(blade, belt, body, dt) {
                    continue;
                }
                if rise != 0. || y - hy > belt.deck || y + hy < body.y {
                    return Ok(None);
                }
                if x > body.s {
                    bounds[1] = bounds[1].min(x - hx - belt.hx);
                } else {
                    bounds[0] = bounds[0].max(x + hx + belt.hx);
                }
            }
        }
        count += 1;
        last = body.s;
        let pinned = body.pin != 0.;
        let surface = belt.traction(joins, body.s);
        let velocity = if pinned {
            0.
        } else {
            let impulse = surface.impulse(body.v, GRAVITY * dt, 0., 1.);
            // Traction outside the footprint can overturn a narrow load.
            if impulse.abs() * belt.hy >= GRAVITY * dt * belt.hx {
                return Ok(None);
            }
            body.v + impulse
        };
        let mut group = Block {
            count: 1,
            initial: body.s,
            momentum: body.v,
            surface,
            back: if pinned {
                body.s
            } else {
                body.s + surface.travel(body.v, velocity, dt)
            },
            velocity,
            pinned,
        };
        while let Some(&rear) = blocks.as_mut_slice().last() {
            if rear.back + width * rear.count as f64 <= group.back {
                break;
            }
            blocks.pop();
            if !group.merge(rear, width, dt) {
                return Ok(None);
            }
        }
        blocks.try_reserve(1).map_err(|_| 0usize)?;
        blocks.push(group);
        next = body.previous as usize;
    }

    if bounds != [f64::NEG_INFINITY, f64::INFINITY] {
        // Subtract one width per body. The ordered positions then share
        // a single interval. Clamp each merged block to that interval so
        // a long queue does not accumulate penetration at every contact.
        let [mut low, mut high] = bounds;
        if rows[span.tail - 1].s < low - 1e-6 || last > high + 1e-6 {
            return Ok(None);
        }
        high -= (count - 1) as f64 * width;
        if low > high {
            return Ok(None);
        }
        for block in blocks.as_mut_slice() {
            if block.back < low || block.back > high {
                if block.pinned {
                    return Ok(None);
                }
                block.back = block.back.max(low).min(high);
                block.velocity = 0.;
            }
            let length = block.count as f64 * width;
            low += length;
            high += length;
        }
    }
    // Commit only after seeing the entire group. Any tipping, stacked
    // or unsupported box needs the untouched input for planar contacts.
    let mut settled = true;
    next = span.tail;
    for group in blocks.as_mut_slice() {
        for i in 0..group.count {
            let body = &mut rows[next - 1];
            let before = body.motion();
            if body.pin == 0. {
                body.s = group.back + width * i as f64;
                body.y = belt.deck + belt.hy;
                body.qz = 0.;
            }
            body.vy = 0.;
            body.spin = 0.;
            body.v = group.velocity;
            body.support = 1.;
            settled = settled && body.motion() == before;
            next = body.previous as usize;
        }
    }
    Ok(Some(settled))
}

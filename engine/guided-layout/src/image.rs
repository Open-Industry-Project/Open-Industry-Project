use super::*;
use lanes::{Interval, Plan};

#[derive(Default)]
struct Blades {
    rows: Vec<f64>,
    ends: Vec<f64>,
    attachments: Vec<f64>,
}
fn blades(p: &Project, plan: &Plan) -> Check<Blades> {
    let mut out = Blades::default();
    if p.stops.is_empty() {
        return Ok(out);
    }
    for (lane, &origin) in plan.origins.iter().enumerate() {
        let pos = &plan.placements[origin];
        let strip = &plan.spans[pos.span];
        let feed = p.feeds[origin].b;
        let axis = strip.axis;
        let first = out.rows.len();
        for (i, stop) in p.stops.iter().enumerate() {
            let b = stop.b;
            let x = b.x - feed.x;
            let z = b.z - feed.z;
            let along = axis.along(x, z);
            let cross = axis.across(x, z).abs();
            let (c, s) = heading(b.yaw - p.belts[strip.belt()].b.yaw);
            let hx = b.hx.max(stop.base_hx);
            let reach = hx * c.abs() + b.hz * s.abs();
            if cross >= pos.hz + hx * s.abs() + b.hz * c.abs()
                || along + reach < pos.travel.lo
                || along - reach > pos.travel.hi
            {
                continue;
            }
            let top = if strip.panels.is_empty() {
                pos.deck
            } else {
                profile::support(&strip.panels, axis.along(b.x, b.z), hx, true)?
            };
            if s.abs() > EPS
                || cross + pos.hz > b.hz + EPS
                || (stop.y - top).abs() > EPS
                || stop.base_top > top - EPS
                || stop.stroke <= 0.
                || along - hx < pos.end - pos.length
                || along + hx > pos.end
            {
                return Err((Blade, i));
            }
            if lane < p.spawners
                && along.abs() < b.hx + pos.hx
                && feed.y - feed.hy < b.y + b.hy + stop.stroke
            {
                return Err((Intersects, i));
            }
            if out.rows[first..]
                .as_chunks::<6>()
                .0
                .iter()
                .any(|row| (along - row[0]).abs() < b.hx + row[2])
            {
                return Err((Overlap, i));
            }
            out.attachments.extend([lane as f64, i as f64, b.y]);
            out.rows.extend([
                along,
                b.y,
                b.hx,
                b.hy,
                (b.friction * feed.friction).sqrt(),
                0.,
            ]);
        }
        out.ends.push((out.rows.len() / 6) as f64);
    }
    if out.rows.is_empty() {
        out.ends.clear()
    }
    if out.rows.iter().any(|v| !v.is_finite()) {
        return Err((InvalidBlade, 0));
    }
    Ok(out)
}

/// The first words describe variable-length host metadata. The trailing
/// image is copied directly into the guided solver on each new run.
pub fn compile(p: &Project, out: &mut Vec<f64>) -> Check<()> {
    let plan = lanes::plan(p)?;
    let n = plan.origins.len();
    let mut lanes = Vec::with_capacity(n * 22);
    let mut rays = vec![];
    let mut joins = vec![];
    let mut ends = vec![];
    let mut bounds = vec![];
    let mut panels = vec![];
    let mut panel_ends = vec![];
    let mut owners = vec![-1.; p.eyes.len()];
    let mut shared = vec![false; n];
    let ordered = plan.slots.iter().enumerate().any(|(i, &slot)| i != slot);
    out.resize(12, 0.);
    for (lane, &origin) in plan.origins.iter().enumerate() {
        let pos = &plan.placements[origin];
        let strip = &plan.spans[pos.span];
        let belt = &p.belts[strip.belt()];
        let f = p.feeds[origin].b;
        let axis = strip.axis;
        let first = rays.len() / 7;
        for &i in &strip.eyes {
            let [x, y, z, dx, dy, dz, range] = p.eyes[i];
            let mut cross = Interval { lo: 0., hi: range };
            cross.clip(axis.across(x - f.x, z - f.z), axis.across(dx, dz), pos.hz);
            if cross.lo > cross.hi {
                continue;
            }
            rays.extend([
                i as f64,
                axis.along(x - f.x, z - f.z),
                y,
                axis.along(dx, dz),
                dy,
                cross.lo,
                cross.hi,
            ]);
            // When a ray crosses lanes, a parked case may become the nearest hit.
            if owners[i] < 0. {
                owners[i] = lane as f64
            } else {
                shared[owners[i] as usize] = true;
                shared[lane] = true
            }
        }
        let (c, s) = heading(f.yaw / 2.);
        lanes.extend([
            f.x,
            f.z,
            axis.dx,
            axis.dz,
            pos.hx,
            f.hy,
            pos.deck,
            pos.end,
            (belt.b.friction * f.friction).sqrt(),
            (p.ground_mu * f.friction).sqrt(),
            0.,
            first as f64,
            (rays.len() / 7) as f64,
            belt.b.hy * 2.,
            pos.length,
            s,
            c,
            f.friction,
            0.,
            pos.travel.lo,
            pos.travel.hi,
            0.,
        ]);
        out.extend([
            origin as f64,
            strip.belt() as f64,
            belt.sign,
            (strip.sections.len() - 1) as f64,
            strip.sinks.len() as f64,
        ]);
        for pair in strip.sections.windows(2) {
            let k = pair[1].belt;
            let next = &p.belts[k];
            let at = (pair[0].end + pair[1].start) / 2. - pos.at;
            let mu = (next.b.friction * f.friction).sqrt();
            joins.extend([at, mu, 0.]);
            out.extend([at, k as f64, next.sign, mu]);
        }
        ends.push((joins.len() / 3) as f64);
        for &face in &strip.panels {
            panels.extend(
                Panel {
                    x: face.x - pos.at,
                    ..face
                }
                .words(),
            );
        }
        panel_ends.push((panels.len() / 6) as f64);
        if !p.sinks.is_empty() {
            let (mut x0, mut x1) = (f64::INFINITY, f64::NEG_INFINITY);
            let (mut z0, mut z1) = (x0, x1);
            for &i in &strip.sinks {
                out.push(i as f64);
                let [x, z, hx, hz, c, s] = p.sinks[i];
                let rx = c.abs() * hx + s.abs() * hz + EPS;
                let rz = s.abs() * hx + c.abs() * hz + EPS;
                x0 = x0.min(x - rx);
                x1 = x1.max(x + rx);
                z0 = z0.min(z - rz);
                z1 = z1.max(z + rz);
            }
            bounds.extend([x0, x1, z0, z1]);
        }
    }
    if lanes
        .iter()
        .chain(&rays)
        .chain(&joins)
        .chain(&panels)
        .any(|v| !v.is_finite())
    {
        return Err((Invalid, 0));
    }

    let stops = blades(p, &plan)?;
    let stop_count = stops.rows.len() / 6;
    for (i, pos) in plan.placements.iter().enumerate() {
        out.extend([pos.lane as f64, pos.s, p.feeds[i].b.y]);
    }
    out.extend(stops.attachments);
    out.extend(owners);
    out.extend(shared.into_iter().map(f64::from));
    if ordered {
        out.extend(plan.slots.into_iter().map(|i| i as f64))
    }

    // Solver image order is shared with the native and standalone solvers.
    let start = out.len();
    let segments = rays.len() / 7;
    out.extend(lanes);
    out.extend(rays);
    let hits = out.len() - start;
    out.resize(out.len() + 2 * p.eyes.len(), 0.);
    if !joins.is_empty() {
        out.extend(ends)
    }
    let junctions = out.len() - start;
    let join_count = joins.len() / 3;
    out.extend(joins);
    let bound_offset = out.len() - start;
    let outlets = bounds.len() / 4;
    out.extend(bounds);
    if stop_count > 0 || ordered || !panels.is_empty() {
        out.extend([stop_count as f64, (panels.len() / 6) as f64]);
        out.extend(stops.ends);
    }
    let stop_rows = out.len() - start;
    out.extend(stops.rows);
    if !panels.is_empty() {
        out.extend(panel_ends);
        out.extend(panels)
    }
    out[1..12].copy_from_slice(&[
        n as f64,
        hits as f64,
        junctions as f64,
        join_count as f64,
        bound_offset as f64,
        outlets as f64,
        stop_rows as f64,
        stop_count as f64,
        segments as f64,
        f64::from(ordered),
        start as f64,
    ]);
    Ok(())
}

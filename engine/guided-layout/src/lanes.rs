use super::*;
use cells::{Bounds, Cell};

#[derive(Clone, Copy)]
pub struct Axis {
    pub dx: f64,
    pub dz: f64,
}
impl Axis {
    fn of(b: &Belt) -> Self {
        let (c, s) = heading(b.b.yaw);
        Self {
            dx: b.sign * c,
            dz: -b.sign * s,
        }
    }
    pub fn across(self, x: f64, z: f64) -> f64 {
        z * self.dx - x * self.dz
    }
    pub fn along(self, x: f64, z: f64) -> f64 {
        x * self.dx + z * self.dz
    }
}

pub struct Section {
    pub belt: usize,
    pub start: f64,
    pub end: f64,
}
pub struct Span {
    lo: f64,
    hi: f64,
    bounds: Bounds,
    pub axis: Axis,
    pub sections: Vec<Section>,
    pub panels: Vec<Panel>,
    pub eyes: Vec<usize>,
    pub sinks: Vec<usize>,
    walls: Vec<usize>,
}
impl Span {
    pub fn belt(&self) -> usize {
        self.sections[0].belt
    }
}

fn aligned(p: &Project, cell: &Cell) -> Check<Vec<Span>> {
    let axis = Axis::of(&p.belts[*cell.belts.first().ok_or((NoBelt, 0))?]);
    let mut beds = Vec::with_capacity(cell.belts.len());
    for &i in &cell.belts {
        let b = p.belts[i].b;
        let dir = Axis::of(&p.belts[i]);
        if axis.across(dir.dx, dir.dz).abs() > EPS {
            return Err((Parallel, i));
        }
        let center = axis.across(b.x, b.z);
        let at = dir.along(b.x, b.z);
        beds.push((
            center - b.hz,
            center + b.hz,
            dir,
            Section {
                belt: i,
                start: at - b.hx,
                end: at + b.hx,
            },
        ));
    }
    beds.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut spans: Vec<Span> = Vec::new();
    for (lo, hi, dir, section) in beds {
        if let Some(last) = spans.last_mut().filter(|s| lo < s.hi - EPS) {
            if (lo - last.lo).abs() > EPS
                || (hi - last.hi).abs() > EPS
                || last.axis.along(dir.dx, dir.dz) < 0.
            {
                return Err((Alignment, section.belt));
            }
            last.sections.push(section);
        } else {
            spans.push(Span {
                lo,
                hi,
                bounds: cell.bounds,
                axis: dir,
                sections: vec![section],
                panels: vec![],
                eyes: vec![],
                sinks: vec![],
                walls: vec![],
            });
        }
    }
    for span in &mut spans {
        span.sections.sort_by(|a, b| a.start.total_cmp(&b.start));
        for pair in span.sections.windows(2) {
            let (a, b) = (&pair[0], &pair[1]);
            let (x, y) = (&p.belts[a.belt], &p.belts[b.belt]);
            let overlap = a.end - b.start;
            if overlap < -EPS || overlap > x.b.hy + y.b.hy + EPS || b.end <= a.end {
                return Err((Adjoining, b.belt));
            }
            if x.panels.is_empty()
                && y.panels.is_empty()
                && ((x.b.y - y.b.y).abs() > EPS || (x.b.hy - y.b.hy).abs() > EPS)
            {
                return Err((Level, b.belt));
            }
        }
        span.panels = profile::profile(p, &span.sections)?;
    }

    // Disjoint transverse spans let each short sensor query skip other lanes.
    let mut assign = |lo: f64, hi: f64, kind: usize, i: usize| {
        let first = spans.partition_point(|s| s.hi < lo - EPS);
        for span in spans[first..].iter_mut().take_while(|s| s.lo <= hi + EPS) {
            match kind {
                0 => span.eyes.push(i),
                1 => span.sinks.push(i),
                _ => span.walls.push(i),
            }
        }
    };
    for &i in &cell.eyes {
        let [x, _, z, dx, _, dz, range] = p.eyes[i];
        let a = axis.across(x, z);
        let b = a + axis.across(dx, dz) * range;
        assign(a.min(b), a.max(b), 0, i);
    }
    let mut project = |[x, z, hx, hz, c, s]: [f64; 6], kind: usize, i: usize| {
        let center = axis.across(x, z);
        let radius = axis.across(c, -s).abs() * hx + axis.across(s, c).abs() * hz;
        assign(center - radius, center + radius, kind, i)
    };
    for &i in &cell.sinks {
        project(p.sinks[i], 1, i)
    }
    for &i in &cell.walls {
        let w = p.walls[i].b;
        let (c, s) = heading(w.yaw);
        project([w.x, w.z, w.hx, w.hz, c, s], 2, i)
    }
    Ok(spans)
}

pub struct Interval {
    pub lo: f64,
    pub hi: f64,
}
impl Interval {
    pub fn clip(&mut self, x: f64, dx: f64, r: f64) {
        self.range(x, dx, -r, r)
    }
    fn range(&mut self, x: f64, dx: f64, lo: f64, hi: f64) {
        if lo > hi || (dx.abs() < 1e-12 && (x < lo || x > hi)) {
            self.hi = f64::NEG_INFINITY
        }
        if dx.abs() < 1e-12 {
            return;
        }
        let a = (lo - x) / dx;
        let b = (hi - x) / dx;
        self.lo = self.lo.max(a.min(b));
        self.hi = self.hi.min(a.max(b));
    }
}

fn travel(p: &Project, span: &Span, feed: Body, hz: f64) -> Check<Interval> {
    let Axis { dx, dz } = span.axis;
    let mut path = Interval {
        lo: -f64::MAX,
        hi: f64::MAX,
    };
    if p.floor.is_finite() {
        path.clip(feed.x, dx, p.floor - hz * dz.abs());
        path.clip(feed.z, dz, p.floor - hz * dx.abs());
    }
    for &i in &span.walls {
        let wall = p.walls[i].b;
        let x = wall.x - feed.x;
        let z = wall.z - feed.z;
        let (c, s) = heading(wall.yaw);
        let u = dx * c - dz * s;
        let v = dz * c + dx * s;
        if span.axis.across(x, z).abs() >= hz + wall.hx * v.abs() + wall.hz * u.abs() - EPS {
            continue;
        }
        if span.sections.iter().any(|s| s.belt == p.walls[i].belt) {
            return Err((Guard, i));
        }
        let mut cut = Interval {
            lo: f64::NEG_INFINITY,
            hi: f64::INFINITY,
        };
        cut.clip(-x * c + z * s, u, wall.hx + hz * v.abs());
        cut.clip(-z * c - x * s, v, wall.hz + hz * u.abs());
        if cut.lo > cut.hi {
            continue;
        }
        if cut.hi < 0. {
            path.lo = path.lo.max(cut.hi)
        } else {
            path.hi = path.hi.min(cut.lo)
        }
    }
    let [[x0, x1], [z0, z1]] = span.bounds;
    path.range(feed.x, dx, x0 + hz * dz.abs(), x1 - hz * dz.abs());
    path.range(feed.z, dz, z0 + hz * dx.abs(), z1 - hz * dx.abs());
    Ok(path)
}

pub struct Placement {
    pub lane: usize,
    pub span: usize,
    pub s: f64,
    pub at: f64,
    pub hx: f64,
    pub hz: f64,
    pub deck: f64,
    pub end: f64,
    pub length: f64,
    pub travel: Interval,
}

fn position(p: &Project, spans: &[Span], span: usize, i: usize) -> Check<Placement> {
    let feed = p.feeds[i].b;
    let strip = &spans[span];
    let belt = p.belts[strip.belt()].b;
    let at = strip.axis.along(feed.x, feed.z);
    let start = strip.sections[0].start - at;
    let end = strip.sections.last().unwrap().end - at;
    let cross = strip.axis.across(feed.x - belt.x, feed.z - belt.z);
    let (c, s) = heading(feed.yaw - belt.yaw);
    if c.abs().min(s.abs()) > EPS {
        return Err((Angle, i));
    }
    let (hx, hz) = if c.abs() > s.abs() {
        (feed.hx, feed.hz)
    } else {
        (feed.hz, feed.hx)
    };
    let deck = if strip.panels.is_empty() {
        belt.y + belt.hy
    } else {
        profile::support(&strip.panels, at, hx, false)?
    };
    if !(hx > 0. && hz > 0. && feed.hy > 0. && p.feeds[i].mass > 0. && deck > 0.)
        || feed.y - feed.hy < deck - EPS
        || start > -hx + EPS
        || end < hx - EPS
        || cross.abs() + hz > belt.hz + EPS
    {
        return Err((Fit, i));
    }
    let mut last = f64::NEG_INFINITY;
    for pair in strip.sections.windows(2) {
        let join = (pair[0].end + pair[1].start) / 2. - at;
        if join - last < 2. * hx - EPS {
            return Err((TooLong, i));
        }
        last = join
    }
    let travel = travel(p, strip, feed, hz)?;
    if travel.lo > -hx + EPS || travel.hi < end - EPS {
        return Err((Edge, strip.belt()));
    }
    Ok(Placement {
        lane: 0,
        span,
        s: 0.,
        at,
        hx,
        hz,
        deck,
        end,
        length: end - start,
        travel,
    })
}

pub struct Plan {
    pub spans: Vec<Span>,
    pub placements: Vec<Placement>,
    pub origins: Vec<usize>,
    pub slots: Vec<usize>,
}

pub fn plan(p: &Project) -> Check<Plan> {
    let mut spans = vec![];
    let mut lookup = vec![None; p.feeds.len()];
    let all = Cell::all(p);
    if !p.feeds.is_empty() {
        let cells = match aligned(p, &all) {
            Ok(rows) => vec![(all, rows)],
            Err(reason) => {
                if p.belts.is_empty() || p.feeds.len() < 2 {
                    return Err(reason);
                }
                let parts = cells::split(p);
                if parts.len() < 2 || parts.iter().any(|c| c.feeds.is_empty()) {
                    return Err(reason);
                }
                parts
                    .into_iter()
                    .map(|c| aligned(p, &c).map(|r| (c, r)))
                    .collect::<Check<Vec<_>>>()?
            }
        };
        for (cell, rows) in cells {
            let axis = Axis::of(&p.belts[cell.belts[0]]);
            for i in cell.feeds {
                let feed = p.feeds[i].b;
                let c = axis.across(feed.x, feed.z);
                let k = rows.partition_point(|s| s.hi < c - EPS);
                if k < rows.len() && c >= rows[k].lo - EPS {
                    lookup[i] = Some(spans.len() + k)
                }
            }
            spans.extend(rows);
        }
    }

    let mut placements = Vec::with_capacity(lookup.len());
    let mut groups: Vec<Vec<usize>> = vec![];
    let mut origins = vec![];
    let mut lanes = vec![None; spans.len()];
    for (i, span) in lookup.into_iter().enumerate() {
        let span = span.ok_or((Missing, i))?;
        let mut pos = position(p, &spans, span, i)?;
        if lanes[span].is_some() && i < p.spawners {
            return Err((Multiple, spans[span].belt()));
        }
        pos.lane = *lanes[span].get_or_insert_with(|| {
            groups.push(vec![]);
            origins.push(i);
            origins.len() - 1
        });
        if i >= p.spawners {
            groups[pos.lane].push(i)
        }
        placements.push(pos);
    }

    // Keep authored row order for the public image and motion order for contacts.
    let mut slots = vec![0; p.feeds.len() - p.spawners];
    for (lane, boxes) in groups.iter().enumerate() {
        let mut travel = boxes.clone();
        travel.sort_by(|&a, &b| placements[b].at.total_cmp(&placements[a].at));
        if origins[lane] >= p.spawners {
            origins[lane] = *travel.last().unwrap()
        }
        let origin = origins[lane];
        let feed = p.feeds[origin].b;
        let axis = spans[placements[origin].span].axis;
        let mut ahead = f64::INFINITY;
        for (&row, i) in boxes.iter().zip(travel) {
            let b = p.feeds[i].b;
            let s = placements[i].at - placements[origin].at;
            let cross = axis.across(b.x - feed.x, b.z - feed.z);
            if cross.abs() > EPS
                || (b.hx - feed.hx).abs() > EPS
                || (b.hy - feed.hy).abs() > EPS
                || (b.hz - feed.hz).abs() > EPS
                || (p.feeds[i].mass - p.feeds[origin].mass).abs() > EPS
                || b.friction != feed.friction
                || heading((b.yaw - feed.yaw) / 2.).1.abs() > EPS
                || s < -EPS
                || ahead - s < 2. * placements[origin].hx - EPS
            {
                return Err((Cases, i));
            }
            slots[row - p.spawners] = i - p.spawners;
            placements[i].s = s;
            ahead = s;
        }
    }
    Ok(Plan {
        spans,
        placements,
        origins,
        slots,
    })
}

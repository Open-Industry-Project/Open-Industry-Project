//! Pressed frame and side guards. Straight pieces share unit templates.
//! Curves, panel openings and mitres use distances along the extended frame.
use super::{Belt, Error, Mesh, Pair, Part, Point, extrude, sweep};
use crate::math::{atan2, cos, hypot, max, min, sin};
use crate::mesh::MAX_VERTICES;
use crate::primitives::transform;
use std::collections::{BTreeMap, btree_map::Entry};
use std::f64::consts::PI;

const UNIT: [Point; 2] = [[0.; 3], [1., 0., 0.]];
const LIP: f64 = 0.025;
const THICKNESS: f64 = 0.005;
const HALF_PANEL: f64 = 0.05;
const SIDES: [f64; 2] = [-1., 1.];

pub(super) fn on_side<const N: usize>(mut section: [Pair; N], z: f64, side: f64) -> [Pair; N] {
    if side < 0. {
        section.reverse();
    }
    section.map(|[y, d]| [y, z + side * d])
}

pub(super) fn frame_section(bottom: f64, z: f64, side: f64) -> [Pair; 14] {
    on_side(
        [
            [bottom, 0.],
            [0., 0.],
            [0., 0.027],
            [-0.003, 0.03],
            [-0.005, 0.03],
            [-0.005, 0.014],
            [-0.009, 0.01],
            [bottom + 0.009, 0.01],
            [bottom + 0.005, 0.014],
            [bottom + 0.005, 0.021],
            [bottom + 0.012, 0.021],
            [bottom + 0.012, 0.025],
            [bottom + 0.003, 0.025],
            [bottom, 0.022],
        ],
        z,
        side,
    )
}

fn guard_base(b: &Belt<'_>) -> f64 {
    if b.rails { 0. } else { -THICKNESS }
}

pub(super) fn guard_return(h: f64) -> [Pair; 7] {
    [
        [h, THICKNESS],
        [h, LIP],
        [h - 0.003, LIP],
        [h - THICKNESS, 0.023],
        [h - THICKNESS, 0.019],
        [h - 0.003, 0.017],
        [h - 0.003, THICKNESS],
    ]
}

pub(super) fn guard_section(b: &Belt<'_>, z: f64, side: f64) -> [Pair; 18] {
    let h = b.gh;
    let base = guard_base(b);
    let low = 0.12 * (h + THICKNESS) - THICKNESS;
    let high = h - 0.12 * (h + THICKNESS);
    let [_, a, c, d, e, f, g] = guard_return(h);
    on_side(
        [
            [base, 0.],
            [low, 0.],
            [low + 0.002, 0.002],
            [high - 0.002, 0.002],
            [high, 0.],
            [h, 0.],
            a,
            c,
            d,
            e,
            f,
            g,
            [h - THICKNESS, 0.003],
            [high + 0.001, 0.003],
            [high - 0.001, THICKNESS],
            [low + 0.001, THICKNESS],
            [low - 0.001, 0.003],
            [base, 0.003],
        ],
        z,
        side,
    )
}

pub(super) fn append(out: &mut Mesh, piece: Mesh) -> Result<(), Error> {
    let total = out.count() + piece.count();
    if total > MAX_VERTICES {
        return Err(Error::Vertices(total));
    }
    out.append(&piece);
    Ok(())
}

fn distance(a: Point, b: Point) -> f64 {
    hypot(b[0] - a[0], b[1] - a[1])
}

fn lerp(a: Point, b: Point, t: f64) -> Point {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, 0.]
}

fn overlap(a: Pair, b: Pair) -> Option<Pair> {
    let lo = max(a[0], b[0]);
    let hi = min(a[1], b[1]);
    (hi - lo >= 1e-4).then_some([lo, hi])
}

struct Run {
    a: Point,
    b: Point,
    span: Pair,
}

impl Run {
    fn at(&self, s: f64) -> Point {
        lerp(
            self.a,
            self.b,
            (s - self.span[0]) / (self.span[1] - self.span[0]),
        )
    }
}

struct Frame<'a> {
    path: &'a [Point],
    arc: Vec<f64>,
    length: f64,
    runs: Vec<Run>,
    bends: Vec<Pair>,
    extents: [Pair; 2],
}

impl<'a> Frame<'a> {
    fn new(b: &Belt<'_>, path: &'a [Point], tangents: Pair) -> Result<Self, Error> {
        if path.len() < 2 {
            return Err(Error::Invalid);
        }
        b.charge(path.len() + b.extents.len())?;
        let last = path.len() - 1;
        let mut arc = Vec::with_capacity(path.len());
        let mut runs = Vec::new();
        let mut bends = Vec::new();
        let mut bend_start = None;
        let mut start = 0;
        arc.push(0.);
        for i in 1..=last {
            let (a, p) = (path[i - 1], path[i]);
            let d = distance(a, p);
            arc.push(arc[i - 1] + d);
            if i < last {
                let q = path[i + 1];
                let turn = (p[0] - a[0]) * (q[1] - p[1]) - (p[1] - a[1]) * (q[0] - p[0]);
                if turn.abs() <= 1e-9 * max(1e-9, d * distance(p, q)) {
                    continue;
                }
            }
            // Sweep consecutive short chords together to close the bend joints.
            if arc[i] - arc[start] >= 0.15 {
                if let Some(lo) = bend_start.take() {
                    bends.push([lo, arc[start]]);
                }
                runs.push(Run {
                    a: path[start],
                    b: p,
                    span: [arc[start], arc[i]],
                });
            } else {
                bend_start.get_or_insert(arc[start]);
            }
            start = i;
        }
        let length = arc[last];
        if let Some(lo) = bend_start {
            bends.push([lo, length]);
        }

        // Host extents are plan X coordinates. Project onto each end tangent.
        let [first, end] = tangents.map(|x| max(x.abs(), 0.25));
        let mut extents = [[0., length]; 2];
        for &[side, lo, hi] in b.extents {
            if side.abs() == 1. {
                let span = &mut extents[usize::from(side > 0.)];
                span[0] = max(span[0], (lo - path[0][0]) / first);
                span[1] = min(span[1], length - (path[last][0] - hi) / end);
            }
        }
        Ok(Self {
            path,
            arc,
            length,
            runs,
            bends,
            extents,
        })
    }

    fn at(&self, s: f64) -> Point {
        let i = self
            .arc
            .partition_point(|&x| x < s)
            .clamp(1, self.path.len() - 1);
        let (a, b) = (self.path[i - 1], self.path[i]);
        let len = distance(a, b);
        lerp(
            a,
            b,
            if len > 1e-9 {
                (s - self.arc[i - 1]) / len
            } else {
                0.
            },
        )
    }

    fn bend(&self, bend: Pair, [mut lo, mut hi]: Pair) -> Vec<Point> {
        // Extend a millimetre onto each adjoining straight to square the sweep to it.
        if lo == bend[0] && lo > 1e-4 {
            lo -= 0.001;
        }
        if hi == bend[1] && hi < self.length - 1e-4 {
            hi += 0.001;
        }
        let i = self.arc.partition_point(|&s| s <= lo + 1e-6);
        let j = self.arc.partition_point(|&s| s < hi - 1e-6);
        let mut points = vec![self.at(lo)];
        points.extend_from_slice(&self.path[i..j.max(i)]);
        points.push(self.at(hi));
        points
    }
}

struct Piece {
    position: Point,
    rotation: Option<[f64; 4]>,
    length: f64,
    angle: f64,
}

impl Piece {
    fn new(run: &Run, span: Pair, side: f64, z: f64) -> Self {
        let [a, b] = span.map(|s| run.at(s));
        let angle = atan2(b[1] - a[1], b[0] - a[0]);
        let [x, y, _] = if side < 0. { b } else { a };
        let rotation = (side < 0. || angle.abs() > 1e-9).then(|| orientation(angle, side));
        Self {
            position: [x, y, side * z],
            rotation,
            length: distance(a, b),
            angle,
        }
    }

    fn place(&self, part: &mut Part) -> Result<(), Error> {
        part.instance(self.position, self.rotation, Some([self.length, 1., 1.]))
    }

    fn fill(&self, mesh: &mut Mesh, outline: &[Pair], lo: f64, hi: f64) -> Result<(), Error> {
        let mut band = extrude(outline, &[], lo, hi, 1)?;
        transform(&mut band.positions, [1.; 3], self.rotation, self.position);
        append(mesh, band)
    }
}

// The left piece runs backwards under a half turn. A mirror would reverse winding.
fn orientation(angle: f64, side: f64) -> [f64; 4] {
    let (s, c) = (sin(angle / 2.), cos(angle / 2.));
    if side < 0. {
        [-s, c, 0., 0.]
    } else {
        [0., 0., s, c]
    }
}

fn end_frame(i: usize, side: f64, len: f64) -> Pair {
    if (i == 0) == (side > 0.) {
        [0., 1.]
    } else {
        [len, -1.]
    }
}

pub(super) fn cut(b: &Belt<'_>, rows: &[Point], side: f64, x: f64) -> Result<Option<f64>, Error> {
    b.charge(rows.len())?;
    Ok(rows
        .iter()
        .find(|p| p[2] == side && (p[0] - x).abs() < 1e-3)
        .map(|p| p[1]))
}

// The web meets the host's outer wall. Its flange stops a flange width earlier.
pub(super) fn rail_end(
    [x, into]: Pair,
    c: f64,
    bottom: f64,
    mut fill: impl FnMut(&mut [Pair], f64, f64) -> Result<(), Error>,
) -> Result<f64, Error> {
    let flange = 0.02 * (1. + c * c).sqrt();
    let deepest = max(
        max(-0.01 * c, 0.),
        max(flange - 0.01 * c, 0.02 * c + flange),
    );
    let square = x + into * deepest;
    for (d, offset, lo, hi) in [(0., 0., bottom, -THICKNESS), (0.02, flange, -THICKNESS, 0.)] {
        let at = |z: f64| x + into * (c * z + offset);
        let raw = [[square, -0.01], [at(-0.01), -0.01], [at(d), d], [square, d]];
        let mut prev = raw[3];
        let mut outline = Vec::with_capacity(4);
        for p in raw {
            if (p[0] - prev[0]).abs() > 1e-6 || (p[1] - prev[1]).abs() > 1e-6 {
                outline.push(p);
                prev = p;
            }
        }
        if outline.len() >= 3 {
            fill(&mut outline, lo, hi)?;
        }
    }
    Ok(square)
}

struct Banks {
    straight: Part,
    curves: Mesh,
    fills: Mesh,
}

impl Banks {
    fn new(kind: u32, section: &[Pair]) -> Result<Self, Error> {
        Ok(Self {
            straight: Part::new(kind, sweep(section, &UNIT)?),
            curves: Mesh::default(),
            fills: Mesh::default(),
        })
    }

    fn finish(self, out: &mut Vec<Part>) -> Mesh {
        let kind = self.straight.kind;
        if self.straight.instances > 0 {
            out.push(self.straight);
        }
        if self.curves.count() > 0 {
            out.push(Part::new(kind, self.curves));
        }
        self.fills
    }

    fn rail(&mut self, b: &Belt<'_>, run: &Run, side: f64, limits: Pair) -> Result<(), Error> {
        let Some(span) = overlap(run.span, limits) else {
            return Ok(());
        };
        let full = Piece::new(run, span, side, b.hw);
        let len = span[1] - span[0];
        let mut square = span;
        for i in 0..2 {
            if span[i] != limits[i] {
                continue;
            }
            if let Some(c) = cut(b, b.cuts, side, run.at(span[i])[0])? {
                let slope = 1. / max(cos(full.angle).abs(), 0.25);
                let end = end_frame(i, side, len);
                let x = rail_end(end, c * slope, b.fb, |outline, lo, hi| {
                    for p in outline.iter_mut() {
                        p[1] += 0.01;
                    }
                    full.fill(&mut self.fills, outline, lo, hi)
                })?;
                let pull = (x - end[0]).abs();
                square[i] += if i == 0 { pull } else { -pull };
            }
        }
        if square == span {
            full.place(&mut self.straight)?;
        } else if square[1] - square[0] > 1e-4 {
            Piece::new(run, square, side, b.hw).place(&mut self.straight)?;
        }
        Ok(())
    }

    fn guard(&mut self, b: &Belt<'_>, run: &Run, side: f64, kept: Pair) -> Result<(), Error> {
        let Some(span) = overlap(run.span, kept) else {
            return Ok(());
        };
        let z = b.hw + 0.01;
        let len = span[1] - span[0];
        let full = Piece::new(run, span, side, z);
        let slope = 1. / max(cos(full.angle).abs(), 0.25);
        let mut cuts = [0.; 2];
        for i in 0..2 {
            if span[i] == kept[i] {
                cuts[i] = cut(b, b.mitres, side, run.at(span[i])[0])?.unwrap_or(0.) * slope;
            }
        }
        // A guard too short for both cuts keeps square ends.
        if cuts == [0.; 2] || (cuts[0] + cuts[1]) * LIP >= len - 1e-4 {
            return full.place(&mut self.straight);
        }
        let square = [span[0] + cuts[0] * LIP, span[1] - cuts[1] * LIP];
        Piece::new(run, square, side, z).place(&mut self.straight)?;
        for (i, c) in cuts.into_iter().enumerate() {
            if c <= 0. {
                continue;
            }
            let [x, into] = end_frame(i, side, len);
            let end = x + into * c * LIP;
            let tip = [x + into * c * THICKNESS, THICKNESS];
            let corner = [end, THICKNESS];
            full.fill(
                &mut self.fills,
                &[[x, 0.], tip, corner, [end, 0.]],
                guard_base(b),
                b.gh,
            )?;
            full.fill(
                &mut self.fills,
                &[tip, [end, LIP], corner],
                b.gh - THICKNESS,
                b.gh,
            )?;
        }
        Ok(())
    }
}

// Complement of the union of all openings, clamped to the frame.
fn kept_spans(length: f64, removed: &mut [Pair]) -> Vec<Pair> {
    let (start, end, epsilon) = (0., length, 1e-4);
    removed.sort_unstable_by(|a, b| a[0].total_cmp(&b[0]));
    let mut kept = Vec::new();
    let mut at = start;
    for &[lo, hi] in removed.iter() {
        let (lo, hi) = (max(start, lo), min(end, hi));
        if hi <= lo {
            continue;
        }
        if lo > at + epsilon {
            kept.push([at, lo]);
        }
        at = max(at, hi);
    }
    if at < end - epsilon {
        kept.push([at, end]);
    }
    kept
}

// Arc and spur cutouts already lie inside the guard. Compare the remaining
// length directly. Offsetting an endpoint first can drop a borderline panel.
pub(super) fn runs([mut start, end]: Pair, removed: &mut [Pair], epsilon: f64) -> Vec<Pair> {
    removed.sort_unstable_by(|a, b| a[0].total_cmp(&b[0]));
    let mut kept = Vec::new();
    for &[lo, hi] in removed.iter() {
        if lo - start > epsilon {
            kept.push([start, lo]);
        }
        start = max(start, hi);
    }
    if end - start > epsilon {
        kept.push([start, end]);
    }
    kept
}

fn hole_panel(b: &Belt<'_>, y: f64, lip: bool) -> Result<Mesh, Error> {
    let base = guard_base(b);
    let h = b.gh;
    let w = HALF_PANEL;
    let hole: [Pair; 16] = std::array::from_fn(|i| {
        let a = i as f64 * PI / 8.;
        [0.02 * cos(a), y + 0.02 * sin(a)]
    });
    let mut panel = extrude(
        &[[-w, base], [w, base], [w, h], [-w, h]],
        &[&hole],
        0.,
        THICKNESS,
        2,
    )?;
    // The return would intersect a photo eye on a lower guard.
    if lip && h >= 0.145 {
        append(
            &mut panel,
            sweep(&guard_return(h), &[[-w, 0., 0.], [w, 0., 0.]])?,
        )?;
    }
    Ok(panel)
}

// Host sensor heights are below 0.5 m. Their four-decimal keys sort by
// height. Multiply the significand by 625 and shift by four more bits
// (10,000 = 625 × 16) to round once, with decimal half ties away from zero.
fn height_key(y: f64) -> (bool, u64) {
    const HIDDEN: u64 = 1 << 52;
    let bits = y.abs().to_bits();
    let mantissa = ((bits & (HIDDEN - 1)) | HIDDEN) * 625;
    let shift = 1023 + 52 - 4 - (bits >> 52) as i32;
    let rounded = match shift {
        64.. => 0,
        1..=63 => (mantissa + (1 << (shift - 1))) >> shift,
        _ => bits | (1 << 63),
    };
    (y >= 0., rounded)
}

#[derive(Default)]
pub(super) struct Panels {
    parts: BTreeMap<(bool, u64), Part>,
    vertices: usize,
}

impl Panels {
    pub(super) fn at_height(
        &mut self,
        b: &Belt<'_>,
        y: f64,
        lip: bool,
    ) -> Result<&mut Part, Error> {
        match self.parts.entry(height_key(y)) {
            Entry::Occupied(e) => Ok(e.into_mut()),
            Entry::Vacant(e) => {
                let mesh = hole_panel(b, y, lip)?;
                self.vertices += mesh.count();
                if self.vertices > MAX_VERTICES {
                    return Err(Error::Vertices(self.vertices));
                }
                Ok(e.insert(Part::new(4, mesh)))
            }
        }
    }
    pub(super) fn bake(self, parts: &mut Vec<Part>) -> Result<(), Error> {
        let mut n = 0usize;
        for panel in self.parts.into_values() {
            n = n.saturating_add(panel.mesh.count().saturating_mul(panel.instances));
            if n > MAX_VERTICES {
                return Err(Error::Vertices(n));
            }
            parts.push(panel.baked()?);
        }
        Ok(())
    }

    fn guard_spans(
        &mut self,
        b: &Belt<'_>,
        frame: &Frame<'_>,
        index: usize,
    ) -> Result<Vec<Pair>, Error> {
        let side = SIDES[index];
        let r = b.h / 2.;
        let mut removed = Vec::new();
        b.charge(b.openings.len() + b.holes.len())?;
        for &[lo, hi, sign] in b.openings {
            if sign == side || sign == 0. {
                removed.push([lo + r, hi + r]);
            }
        }
        let [lo, hi] = frame.extents[index];
        if lo > 1e-4 {
            removed.push([-1., lo]);
        }
        if hi < frame.length - 1e-4 {
            removed.push([hi, frame.length + 1.]);
        }
        let kept = kept_spans(frame.length, &mut removed);
        let before = removed.len();
        for &[station, y, sign] in b.holes {
            if sign != side {
                continue;
            }
            let s = station + r;
            let gap = [s - HALF_PANEL, s + HALF_PANEL];
            let fits = |span: Pair| gap[0] >= span[0] && gap[1] <= span[1];
            // A sensor panel must fit wholly on one straight and outside all openings.
            let Some(run) = frame
                .runs
                .get(frame.runs.partition_point(|p| p.span[1] < gap[1]))
            else {
                continue;
            };
            let span = kept.get(kept.partition_point(|p| p[1] < gap[1]));
            if !fits(run.span) || !span.is_some_and(|&p| fits(p)) {
                continue;
            }
            removed.push(gap);
            let panel = self.at_height(b, y, true)?;
            let [x, y, _] = run.at(s);
            let angle = atan2(run.b[1] - run.a[1], run.b[0] - run.a[0]);
            panel.instance(
                [x, y, side * (b.hw + 0.01)],
                Some(orientation(angle, side)),
                None,
            )?;
        }
        if before == removed.len() {
            Ok(kept)
        } else {
            Ok(kept_spans(frame.length, &mut removed))
        }
    }
}

pub(super) fn build(
    b: &Belt<'_>,
    path: &[Point],
    tangents: Pair,
) -> Result<(Vec<Part>, Vec<Part>), Error> {
    let mut out = Vec::new();
    let mut panels = Panels::default();
    let mut rail_fills = Mesh::default();
    let mut guard_fills = Mesh::default();
    let frame = Frame::new(b, path, tangents)?;
    if b.rails {
        let mut rails = Banks::new(2, &frame_section(b.fb, 0., 1.))?;
        for run in &frame.runs {
            for (side, span) in SIDES.into_iter().zip(frame.extents) {
                rails.rail(b, run, side, span)?;
            }
        }
        for &bend in &frame.bends {
            for (side, span) in SIDES.into_iter().zip(frame.extents) {
                if let Some(range) = overlap(bend, span) {
                    let section = frame_section(b.fb, side * b.hw, side);
                    append(
                        &mut rails.curves,
                        sweep(&section, &frame.bend(bend, range))?,
                    )?;
                }
            }
        }
        rail_fills = rails.finish(&mut out);
    }
    if b.left || b.right {
        let mut guards = Banks::new(3, &guard_section(b, 0., 1.))?;
        for (i, side) in SIDES.into_iter().enumerate() {
            if ![b.left, b.right][i] {
                continue;
            }
            let section = guard_section(b, side * (b.hw + 0.01), side);
            for span in panels.guard_spans(b, &frame, i)? {
                b.charge(frame.runs.len() + frame.bends.len())?;
                for run in &frame.runs {
                    guards.guard(b, run, side, span)?;
                }
                for &bend in &frame.bends {
                    if let Some(range) = overlap(bend, span) {
                        append(
                            &mut guards.curves,
                            sweep(&section, &frame.bend(bend, range))?,
                        )?;
                    }
                }
            }
        }
        guard_fills = guards.finish(&mut out);
    }
    // Optional visual inserts follow the supports so bank indices stay stable.
    let mut inserts: Vec<_> = panels.parts.into_values().collect();
    if guard_fills.count() > 0 {
        inserts.push(Part::new(4, guard_fills));
    }
    if rail_fills.count() > 0 {
        inserts.push(Part::new(2, rail_fills));
    }
    Ok((out, inserts))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panel_keys_round_once_at_four_decimal_places() {
        assert_eq!(height_key(0.03125), height_key(0.0313));
        assert_eq!(height_key(0.03125_f64.next_down()), height_key(0.0312));
        assert_eq!(height_key(0.08001), height_key(0.08));
        assert_eq!(height_key(-0.), height_key(0.));
    }

    #[test]
    fn openings_share_a_gap_and_trim_both_ends() {
        let mut cuts = [[3., 6.], [1.5, 2.5], [-1., 0.25], [1., 2.], [2.5, 2.]];
        assert_eq!(kept_spans(4., &mut cuts), [[0.25, 1.], [2.5, 3.]]);
    }
}

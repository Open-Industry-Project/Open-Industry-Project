//! Paths for swept meshes and conveyor drawings. The SDK transports flat XYZ triples.
use crate::math::{atan2, cos, hypot, max, min, sin, tan};
use crate::mesh::{Error, MAX_VERTICES};
use std::f64::consts::PI;

type Point = [f64; 3];

fn reserve(out: &mut Vec<f64>, points: usize) -> Result<(), Error> {
    // The SDK result starts with one status word. Direct callers start empty.
    let count = (out.len() / 3).saturating_add(points);
    if count > MAX_VERTICES {
        return Err(Error::Vertices(count));
    }
    out.reserve(3 * points);
    Ok(())
}

pub(crate) fn arc(
    center: Point,
    radius: f64,
    start: f64,
    end: f64,
    segments: usize,
    out: &mut Vec<f64>,
) -> Result<(), Error> {
    let n = segments.max(1);
    reserve(out, n.saturating_add(1))?;
    for i in 0..=n {
        let angle = start + (end - start) * (i as f64 / n as f64);
        out.extend([
            center[0] + radius * cos(angle),
            center[1] + radius * sin(angle),
            center[2],
        ]);
    }
    Ok(())
}

pub(crate) fn fillet(
    points: &[Point],
    radius: f64,
    segments: usize,
    out: &mut Vec<f64>,
) -> Result<(), Error> {
    reserve(out, points.len())?;
    if points.len() < 3 || radius <= 0. {
        out.extend_from_slice(points.as_flattened());
        return Ok(());
    }
    let n = segments.max(1);
    out.extend(points[0]);
    for (i, corners) in points.windows(3).enumerate() {
        let [a, p, b] = [corners[0], corners[1], corners[2]];
        let (ix, iy) = (p[0] - a[0], p[1] - a[1]);
        let (ox, oy) = (b[0] - p[0], b[1] - p[1]);
        let (before, after) = (hypot(ix, iy), hypot(ox, oy));
        if before < 1e-9 || after < 1e-9 {
            out.extend(p);
            continue;
        }
        let (ix, iy) = (ix / before, iy / before);
        let (ox, oy) = (ox / after, oy / after);
        let turn = atan2(ix * oy - iy * ox, ix * ox + iy * oy);
        let half = turn.abs() / 2.;
        if half < 1e-6 {
            out.extend(p);
            continue;
        }
        // Keep the same tangent inset as the simulated belt in filletCorner.ts.
        // Adjacent arcs may each use at most half the shared edge.
        let slope = tan(half);
        let want = radius * slope;
        let inset = min(want, min(before * 0.5, after * 0.5));
        let r = if inset < want { inset / slope } else { radius };
        let sign = turn.signum();
        let (x, y) = (p[0] - ix * inset, p[1] - iy * inset);
        let (cx, cy) = (x - iy * sign * r, y + ix * sign * r);
        let (dx, dy) = (x - cx, y - cy);
        // Each rounded corner adds n points beyond the original path.
        reserve(out, n.saturating_add(points.len() - i - 1))?;
        for k in 0..=n {
            let angle = turn * k as f64 / n as f64;
            let (c, s) = (cos(angle), sin(angle));
            out.extend([cx + dx * c - dy * s, cy + dx * s + dy * c, p[2]]);
        }
    }
    out.extend(points[points.len() - 1]);
    Ok(())
}

struct Row {
    start: f64,
    length: f64,
    heading: f64,
    radius: f64,
    grade: f64,
    // Start of a straight run or centre of a turn, both at the initial height.
    origin: Point,
    steps: usize,
}

impl Row {
    fn point(&self, distance: f64) -> Point {
        let t = min(max(distance - self.start, 0.), self.length);
        let [x, y, z] = self.origin;
        let y = y + self.grade * t;
        if self.radius == 0. {
            [x + cos(self.heading) * t, y, z - sin(self.heading) * t]
        } else {
            let h = self.heading + t / self.radius;
            [x + self.radius * sin(h), y, z + self.radius * cos(h)]
        }
    }
}

// readSweepRows resolves the declared extent to a horizontal arc length. Match
// the collision deck's station distances and its rule for points on row seams.
fn swept_path(rows: &[Point], degrees: f64, out: &mut Vec<f64>) -> Result<(), Error> {
    if rows.is_empty() || rows.len() > 64 {
        return Err(Error::Invalid);
    }
    let step = max(degrees, 1.) * (PI / 180.);
    let (mut x, mut y, mut z, mut heading, mut distance) = (0., 0., 0., 0., 0.);
    let mut frames = Vec::with_capacity(rows.len());
    let mut count = 1usize;
    for &[length, radius, rise] in rows {
        let length = max(length, 1e-6);
        let straight = radius.abs() < 1e-9 || radius.abs() >= 1000.;
        let turn = if straight { 0. } else { length / radius };
        let steps = ((turn.abs() / step).ceil() as usize).max(1);
        count = count.saturating_add(steps);
        let (c, s) = (cos(heading), sin(heading));
        let origin = if straight {
            [x, y, z]
        } else {
            [x - radius * s, y, z - radius * c]
        };
        frames.push(Row {
            start: distance,
            length,
            heading,
            radius: if straight { 0. } else { radius },
            grade: rise / length,
            origin,
            steps,
        });
        if straight {
            x += c * length;
            z += -s * length;
        } else {
            heading += turn;
            x = origin[0] + radius * sin(heading);
            z = origin[2] + radius * cos(heading);
        }
        y += rise;
        distance += length;
    }
    reserve(out, count)?;
    out.extend(frames[0].point(0.));
    let mut current = 0;
    for frame in &frames {
        for k in 1..=frame.steps {
            let s = min(
                frame.start + frame.length * k as f64 / frame.steps as f64,
                distance,
            );
            while current + 1 < frames.len()
                && s > frames[current].start + frames[current].length + 1e-9
            {
                current += 1;
            }
            out.extend(frames[current].point(s));
        }
    }
    Ok(())
}

pub(crate) fn path(mode: u32, data: &[f64], out: &mut Vec<f64>) -> Result<(), Error> {
    if data.iter().any(|n| !n.is_finite()) {
        return Err(Error::Coordinate);
    }
    match (mode, data) {
        (11, [radius, segments, points @ ..]) if points.len().is_multiple_of(3) => {
            fillet(points.as_chunks::<3>().0, *radius, *segments as usize, out)
        }
        (12, &[x, y, z, radius, start, end, segments]) => {
            arc([x, y, z], radius, start, end, segments as usize, out)
        }
        (13, [degrees, rows @ ..]) if rows.len().is_multiple_of(3) => {
            swept_path(rows.as_chunks::<3>().0, *degrees, out)
        }
        _ => Err(Error::Invalid),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fillets_tighten_to_half_the_shorter_edge_and_keep_corner_height() {
        let mut out = vec![0.];
        let points = [[0., 0., -0.], [2., 0., 7.], [2., 1., 8.]];
        fillet(&points, 2., 2, &mut out).unwrap();
        let path = out[1..].as_chunks::<3>().0;
        assert_eq!(path.len(), 5);
        assert_eq!(path[0][2].to_bits(), (-0_f64).to_bits());
        assert_eq!(path[1], [1.5, 0., 7.]);
        assert!((path[3][0] - 2.).abs() < 1e-15);
        assert!((path[3][1] - 0.5).abs() < 1e-15);
        assert_eq!(path[3][2], 7.);
        assert_eq!(path[4], points[2]);
    }

    #[test]
    fn coincident_and_straight_corners_preserve_the_path() {
        let points = [
            [0., 0., 0.],
            [1., 0., 1.],
            [1., 0., 2.],
            [2., 0., 3.],
            [3., 0., 4.],
        ];
        let mut out = Vec::new();
        fillet(&points, 1., 6, &mut out).unwrap();
        assert_eq!(out, points.as_flattened());
    }

    #[test]
    fn arc_includes_both_ends_and_floors_the_segment_count() {
        let mut out = vec![0.];
        path(12, &[1., 2., 3., 2., PI, 0., 2.9], &mut out).unwrap();
        assert_eq!(out.len(), 10);
        assert_eq!(out[1], -1.);
        assert_eq!(out[5], 4.);
        assert_eq!(&out[7..], &[3., 2., 3.]);
    }

    #[test]
    fn sweep_joins_straights_and_signed_turns_at_shared_stations() {
        let mut out = Vec::new();
        let rows = [[2., 0., 1.], [PI / 2., -1., 2.], [2., 1000., -1.]];
        swept_path(&rows, 45., &mut out).unwrap();
        let path = out.as_chunks::<3>().0;
        assert_eq!(path.len(), 5);
        assert_eq!(path[1], [2., 1., 0.]);
        assert_eq!(path[2][1], 2.);
        for (value, expected) in path[4].into_iter().zip([3., 2., 3.]) {
            assert!((value - expected).abs() < 1e-14);
        }
    }

    #[test]
    fn bounds_output_before_sampling_large_arcs() {
        let mut out = Vec::new();
        assert_eq!(
            arc([0.; 3], 1., 0., PI, MAX_VERTICES, &mut out),
            Err(Error::Vertices(MAX_VERTICES + 1))
        );
        let points = [[0., 0., 0.], [1., 0., 0.], [1., 1., 0.]];
        assert_eq!(
            fillet(&points, 1., MAX_VERTICES - 2, &mut out),
            Err(Error::Vertices(MAX_VERTICES + 1))
        );
        assert_eq!(path(13, &[1., 2., 3.], &mut out), Err(Error::Invalid));
        assert_eq!(path(11, &[1., f64::NAN], &mut out), Err(Error::Coordinate));
    }
}

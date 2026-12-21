//! A narrow shaft can cross several pixels while its detailed ends miss
//! every sample. Retain the original mesh and pick tree at every scale.
use super::{Bounds, Index, Vec3};
use crate::{Scene, scene::Draw};

#[repr(C)]
#[derive(Clone, Copy, Default, bytemuck::Pod, bytemuck::Zeroable)]
struct Cap {
    center: Vec3,
    radius: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Default, bytemuck::Pod, bytemuck::Zeroable)]
pub(crate) struct Ends {
    pair: [Cap; 2],
    axis: Vec3,
    pub command: u32,
    half: [f32; 2],
    pub visible: u32,
    mode: u32,
}

// Shared with indirect.wgsl. A deformation invalidates the bounds
// and the optional second pair of index ranges.
const DEFORMED: u32 = 1;
const PROFILED: u32 = 2;
const FITTING: u32 = 3;

impl Ends {
    pub(crate) fn split(&self) -> bool {
        self.command != 0 && self.mode != FITTING
    }

    pub(crate) fn distant(&self) -> bool {
        self.mode == FITTING
    }

    pub(crate) fn reduced_ranges(&self) -> std::ops::Range<u32> {
        match self.mode {
            PROFILED => 2..4,
            FITTING => 0..1,
            _ => 0..0,
        }
    }

    pub(crate) fn fitting(&self) -> Option<([f32; 4], usize, Vec3)> {
        let Cap {
            center: [x, y, z],
            radius,
        } = self.pair[0];
        if self.split() || radius == 0. || self.mode == DEFORMED {
            return None;
        }
        let axis = self.axis.iter().position(|&v| v == 1.)?;
        Some(([x, y, z, radius], axis, self.pair[1].center))
    }
}

fn cap(positions: &[Vec3], triangles: &[[u32; 3]], axis: usize) -> (Cap, f32) {
    let b = Bounds::of(positions, triangles);
    let center = std::array::from_fn(|k| (b.low[k] + b.high[k]) * 0.5);
    let mut r2 = 0_f32;
    for &i in triangles.iter().flatten() {
        let mut offset = super::sub(positions[i as usize], center);
        offset[axis] = 0.;
        r2 = r2.max(super::dot(offset, offset));
    }
    (
        Cap {
            center,
            radius: r2.sqrt(),
        },
        (b.high[axis] - b.low[axis]) * 0.5,
    )
}

// The indirect commands already hold the index range. Use those words
// for the extents around the draw's sphere centre in indirect.wgsl.
#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
pub(crate) struct DrawBounds {
    pub(super) sphere: [f32; 4],
    half: Vec3,
    first_instance: u32,
}

impl DrawBounds {
    pub(super) fn new(first_instance: u32, sphere: [f32; 4], b: Bounds) -> Self {
        Self {
            sphere,
            half: b.half_size(sphere),
            first_instance,
        }
    }
}

pub(crate) struct Sections {
    pub draws: Vec<DrawBounds>,
    pub ends: Vec<Ends>,
    pub commands: Vec<[u32; 5]>,
    pub rows: u32,
    pub coarse: Vec<u32>,
}

// Unsplit meshes use the second cap slot for the half extents of the local box.
// It shares the cylinder centre and bounds the thin dimension of a fitting.
fn fitting(positions: &[Vec3], triangles: &[[u32; 3]], bounds: Bounds) -> Ends {
    let center: Vec3 = std::array::from_fn(|k| (bounds.low[k] + bounds.high[k]) * 0.5);
    let mut radii = [0_f32; 3];
    for &i in triangles.iter().flatten() {
        let [x, y, z] = super::sub(positions[i as usize], center).map(|v| v * v);
        for (r, d) in radii.iter_mut().zip([y + z, x + z, x + y]) {
            *r = r.max(d);
        }
    }
    let radii = radii.map(f32::sqrt);
    let span = super::sub(bounds.high, bounds.low);
    let area = |i: usize| radii[i] * (radii[i] + span[i]);
    let i = (0..3).min_by(|&i, &j| area(i).total_cmp(&area(j))).unwrap();
    let mut result = Ends::default();
    result.axis[i] = 1.;
    result.pair[0] = Cap {
        center,
        radius: radii[i],
    };
    result.pair[1].center = span.map(|d| d * 0.5);
    result.half[0] = result.pair[1].center[i];
    result
}

fn divide(positions: &[Vec3], triangles: &[[u32; 3]], b: Bounds) -> Option<[usize; 3]> {
    let extent = super::sub(b.high, b.low);
    let axis = (0..3)
        .max_by(|&i, &j| extent[i].total_cmp(&extent[j]))
        .unwrap();
    let length = extent[axis];
    if length <= 0. || (0..3).any(|i| i != axis && extent[i] * 3. > length) {
        return None;
    }
    let low = b.low[axis] + length * 0.1;
    let high = b.high[axis] - length * 0.1;
    let side = |tri: &[u32; 3]| {
        if tri.iter().all(|&i| positions[i as usize][axis] <= low) {
            -1
        } else if tri.iter().all(|&i| positions[i as usize][axis] >= high) {
            1
        } else {
            0
        }
    };
    let first = side(triangles.first()?);
    if first == 0 || side(triangles.last()?) != -first {
        return None;
    }
    let left = triangles.iter().take_while(|t| side(t) == first).count();
    let right = triangles
        .iter()
        .rev()
        .take_while(|t| side(t) == -first)
        .count();
    // Do not add two indirect draws to save a few triangles.
    (left >= 32
        && right >= 32
        && left + right < triangles.len()
        && (left + right) * 2 >= triangles.len())
    .then_some([left, right, axis])
}

impl Index {
    pub(crate) fn shaft(&self, draw: usize, d: &Draw) -> Option<&[[u32; 3]]> {
        let (positions, triangles) = self.mesh(d);
        let [a, b, _] = divide(positions, triangles, self.trees[draw].bounds)?;
        Some(&triangles[a..triangles.len() - b])
    }

    pub(crate) fn sections(&self, scene: &Scene) -> Sections {
        let mut rows = scene.instances.len() as u32;
        // Each draw has its own slice of visible rows. A zero firstInstance
        // also works on adapters without indirect-first-instance.
        let mut commands: Vec<_> = scene
            .draws
            .iter()
            .map(|d| [d.index_count, 0, d.first_index, 0, 0])
            .collect();
        let mut coarse = vec![];
        let mut ends = vec![Ends::default(); scene.draws.len()];
        let mut draws = Vec::with_capacity(scene.draws.len());
        for (i, d) in scene.draws.iter().enumerate() {
            let bounds = self.trees[i].bounds;
            draws.push(DrawBounds::new(d.first_instance, d.sphere, bounds));
            let flags = scene.surfaces[d.first_instance as usize].flags;
            if d.instance_count < 64
                || d.index_count < 3 * 32
                || flags & (crate::scene::QUERY_ONLY | 128 | 512) != 0
            {
                continue;
            }
            let (_, tris) = self.mesh(d);
            let Some([a, b, axis]) = divide(&self.positions, tris, bounds) else {
                let end = &mut ends[i];
                *end = fitting(&self.positions, tris, bounds);
                // Only high-volume opaque hardware warrants an extra command.
                if d.instance_count >= 512
                    && d.instance_count.saturating_mul(d.index_count) >= 3 * 131_072
                    && flags & (crate::scene::PHYSICAL | 8) == crate::scene::PHYSICAL
                    && !(flags & 1 != 0 && self.vertex_alpha(i))
                    && let Some(indices) = curved_strips(&self.positions, tris, end)
                {
                    end.command = commands.len() as u32;
                    end.visible = rows;
                    end.mode = FITTING;
                    rows += d.instance_count;
                    commands.push([indices.len() as u32, 0, coarse.len() as u32, 0, 0]);
                    coarse.extend(indices);
                }
                continue;
            };
            let last = tris.len() - b;
            let (left, l) = cap(&self.positions, &tris[..a], axis);
            let (right, r) = cap(&self.positions, &tris[last..], axis);
            let mut unit = [0.; 3];
            unit[axis] = 1.;
            ends[i] = Ends {
                pair: [left, right],
                axis: unit,
                command: commands.len() as u32,
                half: [l, r],
                visible: rows,
                mode: 0,
            };
            commands[i] = [3 * (last - a) as u32, 0, d.first_index + 3 * a as u32, 0, 0];
            commands.push([3 * a as u32, 0, d.first_index, 0, 0]);
            commands.push([3 * b as u32, 0, d.first_index + 3 * last as u32, 0, 0]);
            rows += 2 * d.instance_count;

            // Only large repeated batches of opaque rollers justify
            // two additional draws. Keep masked paint at full detail.
            if d.instance_count < 128
                || flags & (3 << 27) != 1 << 27
                || (flags & 1 != 0 && self.vertex_alpha(i))
                || !(last - a).is_multiple_of(2)
            {
                continue;
            }
            let sides = (last - a) / 2;
            let start = coarse.len();
            if !bevels(
                &mut coarse,
                &self.positions,
                &tris[..a],
                sides,
                true,
                left.radius,
                axis,
            ) {
                coarse.truncate(start);
                continue;
            }
            let mid = coarse.len();
            if !bevels(
                &mut coarse,
                &self.positions,
                &tris[last..],
                sides,
                false,
                right.radius,
                axis,
            ) {
                coarse.truncate(start);
                continue;
            }
            for range in [start..mid, mid..coarse.len()] {
                commands.push([range.len() as u32, 0, range.start as u32, 0, 0]);
            }
            ends[i].mode = PROFILED;
            rows += 2 * d.instance_count;
        }
        Sections {
            draws,
            ends,
            coarse,
            commands,
            rows,
        }
    }
}

impl crate::Culling {
    pub(super) fn write_bounds(&self, queue: &wgpu::Queue, first: usize, draws: &[DrawBounds]) {
        queue.write_buffer(
            &self.groups,
            (first * size_of::<DrawBounds>()) as u64,
            bytemuck::cast_slice(draws),
        );
    }

    // A deformed mesh retains its index ranges but the bounds for
    // individual sections only describe the rest pose.
    pub(crate) fn deform(&mut self, queue: &wgpu::Queue, i: usize) {
        let ends = &mut self.ends[i];
        if (ends.command == 0 && ends.pair[0].radius == 0.) || ends.mode == DEFORMED {
            return;
        }
        if ends.distant() {
            ends.command = 0;
        }
        ends.mode = DEFORMED;
        queue.write_buffer(
            &self.sections,
            (i * size_of::<Ends>()) as u64,
            bytemuck::bytes_of(ends),
        );
    }
}

// Join two adjacent quads on a curved strip. Bound displacement in both
// the box and the cylinder used by the shader, even under nonuniform scale.
fn curved_strips(points: &[Vec3], faces: &[[u32; 3]], shape: &Ends) -> Option<Vec<u32>> {
    if faces.len() > 512 || !faces.len().is_multiple_of(2) {
        return None;
    }
    let quads = faces.as_chunks::<2>().0;
    let (_, axis, half) = shape.fitting()?;
    let near = |a: u32, b: u32, c: u32| {
        let mut error: Vec3 = std::array::from_fn(|k| {
            (points[a as usize][k] + points[c as usize][k]) * 0.5 - points[b as usize][k]
        });
        if (0..3).any(|k| error[k].abs() > 0.2 * half[k]) {
            return false;
        }
        error[axis] = 0.;
        super::dot(error, error) <= (0.2 * shape.pair[0].radius).powi(2)
    };
    let position = |i: u32| points[i as usize].map(|v| if v == 0. { 0 } else { v.to_bits() });
    let mut removed = std::collections::HashSet::new();
    let mut used = [false; 256];
    let mut out = Vec::with_capacity(faces.len() * 3);
    for (i, &[[a, b, c], [p, q, d]]) in quads.iter().enumerate() {
        if used[i] {
            continue;
        }
        if a != p || c != q {
            return None;
        }
        let next = (i + 1..quads.len()).find(|&j| {
            let [[s, x, y], [t, z, u]] = quads[j];
            !used[j] && s == b && t == b && z == y && u == c && near(a, b, x) && near(d, c, y)
        });
        if let Some(j) = next {
            used[j] = true;
            let [_, x, y] = quads[j][0];
            out.extend([a, x, y, a, y, d]);
            removed.extend([position(b), position(c)]);
        } else {
            out.extend([a, b, c, a, c, d]);
        }
    }
    // Split normals can give the same position several vertex indices.
    // Keep full detail if a neighbour still uses a removed edge.
    if out.len() * 4 > faces.len() * 9 || out.iter().any(|&i| removed.contains(&position(i))) {
        return None;
    }
    Some(out)
}

// A profiled roller has a disk, strips of bevels and a final strip next
// to the shaft. Preserve the disk and outer strip exactly. On the inner
// strips replace three adjacent quads with one. Stitch both boundaries
// to their original vertices so no gap opens at the change in detail.
fn bevels(
    out: &mut Vec<u32>,
    points: &[Vec3],
    faces: &[[u32; 3]],
    sides: usize,
    left: bool,
    radius: f32,
    axis: usize,
) -> bool {
    const STEP: usize = 3;
    if !(18..=128).contains(&sides) || !sides.is_multiple_of(STEP) {
        return false;
    }
    let strip = 2 * sides;
    let (before, after) = if left {
        (sides - 2, strip)
    } else {
        (strip, sides - 2)
    };
    if faces.len() < before + after + 4 * strip {
        return false;
    }
    let bands = &faces[before..faces.len() - after];
    if !bands.len().is_multiple_of(strip) {
        return false;
    }
    let near = |i: u32, a: u32, b: u32, t: f32| {
        let x = points[i as usize];
        let y = points[a as usize];
        let z = points[b as usize];
        let v = std::array::from_fn(|k| x[k] - (y[k] + t * (z[k] - y[k])));
        x[axis] == y[axis] && y[axis] == z[axis] && super::dot(v, v) <= (0.14 * radius).powi(2)
    };
    out.extend_from_slice(faces[..before].as_flattened());
    let mut previous: Option<&[[u32; 3]]> = None;
    for (band, ring) in bands.chunks_exact(strip).enumerate() {
        let first = band == 0;
        let last = (band + 1) * strip == bands.len();
        for i in (0..strip).step_by(2 * STEP) {
            let a = ring[i][0];
            let d = ring[i + 1][2];
            let [_, b, c] = ring[i + 2 * STEP - 2];
            for j in 0..STEP {
                let k = i + 2 * j;
                let [p, q, r] = ring[k];
                let u = ring[k + 1][2];
                let next = (k + 2) % strip;
                // Reject other topologies and sharp bends. Adjacent
                // bands can have split normals at the same position.
                let t = j as f32 / STEP as f32;
                if ring[k + 1] != [p, r, u]
                    || q != ring[next][0]
                    || r != ring[next + 1][2]
                    || previous
                        .is_some_and(|prev| points[p as usize] != points[prev[k + 1][2] as usize])
                    || !near(p, a, b, t)
                    || !near(u, d, c, t)
                {
                    return false;
                }
                if first {
                    out.extend([p, q, c]);
                }
                if last {
                    out.extend([a, r, u]);
                }
            }
            if !first {
                out.extend([a, b, c]);
            }
            if !last {
                out.extend([a, c, d]);
            }
        }
        previous = Some(ring);
    }
    out.extend_from_slice(faces[faces.len() - after..].as_flattened());
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reflected_bounds_include_both_sides_of_an_offset_sphere() {
        let limits = Bounds {
            low: [-3., 0., -0.5],
            high: [1., 1., 0.5],
        };
        let draw = DrawBounds::new(12, [0., 0.25, 0., 4.], limits);
        assert_eq!(size_of::<DrawBounds>(), 32);
        assert_eq!(draw.half, [3., 0.75, 0.5]);
    }

    #[test]
    fn distant_strips_share_their_boundary_and_reject_unmatched_seams() {
        let mut points = vec![];
        let mut faces = vec![];
        for i in 0..10 {
            let (y, x) = (i as f32 * std::f32::consts::TAU / 10.).sin_cos();
            points.extend([[x, y, -0.1], [x, y, 0.1]]);
            let (a, b) = (2 * i, 2 * ((i + 1) % 10));
            faces.extend([[a, b, b + 1], [a, b + 1, a + 1]]);
        }
        let shape = fitting(&points, &faces, Bounds::of(&points, &faces));
        let reduced = curved_strips(&points, &faces, &shape).unwrap();
        assert_eq!(reduced.len(), 30);
        assert_eq!(&reduced[0..6], &[0, 4, 5, 0, 5, 1]);
        assert_eq!(&reduced[24..], &[16, 0, 1, 16, 1, 17]);
        let mut seam = faces.clone();
        points.push(points[2]);
        seam.extend([[20, 4, 5], [20, 5, 3]]);
        assert!(curved_strips(&points, &seam, &shape).is_none());
        points[2][2] += 0.8;
        assert!(curved_strips(&points, &faces, &shape).unwrap().contains(&2));
    }

    #[test]
    fn cap_reduction_keeps_the_disk_rim_and_closed_seams() {
        const N: usize = 18;
        // A disk, six bevels and an outer lip. Each band owns both
        // edges so adjacent strips can have different normals.
        let point = |i: usize, j: usize| {
            let t = i as f32 * std::f32::consts::TAU / N as f32;
            let r = 0.60 + j as f32 * 0.05;
            [r * t.cos(), r * t.sin(), j as f32 * 0.01]
        };
        let mut points: Vec<_> = (0..N).map(|i| point(i, 0)).collect();
        let mut faces: Vec<_> = (1..N as u32 - 1).map(|i| [0, i + 1, i]).collect();
        for j in 0..7 {
            let base = points.len() as u32;
            for i in 0..N {
                points.extend([point(i, j), point(i, j + 1)]);
                let a = base + 2 * i as u32;
                let b = base + 2 * ((i + 1) % N) as u32;
                faces.extend([[a, b, b + 1], [a, b + 1, a + 1]]);
            }
        }
        let mut out = vec![];
        assert!(bevels(&mut out, &points, &faces, N, true, 1., 2));
        assert!(out.len() < 2 * faces.len());
        assert!(out.starts_with(faces[..N - 2].as_flattened()));
        assert!(out.ends_with(faces[faces.len() - 2 * N..].as_flattened()));

        // Count directed edges by position, including split vertices.
        let mut edges = std::collections::HashMap::new();
        let key = |i: u32| points[i as usize].map(f32::to_bits);
        for &[a, b, c] in out.as_chunks::<3>().0 {
            for (u, v) in [(a, b), (b, c), (c, a)] {
                *edges.entry((key(u), key(v))).or_insert(0) += 1;
            }
        }
        let mut open = 0;
        for (&(u, v), &count) in &edges {
            assert_eq!(count, 1);
            if !edges.contains_key(&(v, u)) {
                assert_eq!(u[2], point(0, 7)[2].to_bits());
                assert_eq!(v[2], u[2]);
                open += 1;
            }
        }
        assert_eq!(open, N);

        let original = points[N + 2];
        points[N + 2][0] += 0.5;
        assert!(!bevels(&mut vec![], &points, &faces, N, true, 1., 2));
        points[N + 2] = original;
        faces[N][1] += 1;
        assert!(!bevels(&mut vec![], &points, &faces, N, true, 1., 2));
        assert!(!bevels(&mut vec![], &points, &faces, 0, true, 1., 2));
    }
}

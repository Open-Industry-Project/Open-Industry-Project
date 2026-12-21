//! Blend two immutable samples. Live playback keeps the newer sample's rows
//! and replay keeps the older ones. In both cases the second sample owns them.
use std::collections::HashMap;

#[derive(Default)]
pub struct PoseBlend {
    first: usize,
    ids: Vec<u32>,
    values: Vec<f32>,
    output: Vec<f32>,
    rows: HashMap<u32, usize>,
}

fn lerp(a: f32, b: f32, t: f64) -> f64 {
    f64::from(a) + (f64::from(b) - f64::from(a)) * t
}

fn rotation(a: &[f32], b: &[f32], out: &mut [f32], t: f64) {
    // q and -q give the same orientation. Match signs before normalizing.
    let dot: f64 = a
        .iter()
        .zip(b)
        .map(|(&x, &y)| f64::from(x) * f64::from(y))
        .sum();
    let sign = if dot < 0. { -1. } else { 1. };
    let mut norm = 0.;
    for k in 0..4 {
        let v = lerp(sign * a[k], b[k], t);
        out[k] = v as f32;
        norm += v * v;
    }
    if norm > 0. {
        let length = norm.sqrt();
        for v in out {
            *v = (f64::from(*v) / length) as f32;
        }
    }
}

impl PoseBlend {
    /// Input order is ids A, ids B in the first buffer and XYZ A, XYZW A,
    /// XYZ B, XYZW B, matching mesh coordinates A then B in the second.
    pub fn prepare(&mut self, a: usize, b: usize, coordinates: usize) -> (&mut [u32], &mut [f32]) {
        self.first = a;
        self.ids.resize(a + b, 0);
        self.values.resize(7 * (a + b) + 2 * coordinates, 0.);
        self.output.resize(7 * b + coordinates, 0.);
        self.rows.clear();
        (&mut self.ids, &mut self.values)
    }

    /// The input columns remain in place for all display frames between samples.
    pub fn sample(&mut self, t: f64) -> &[f32] {
        let (ids_a, ids_b) = self.ids.split_at(self.first);
        let (a, rest) = self.values.split_at(7 * ids_a.len());
        let (b, vertices) = rest.split_at(7 * ids_b.len());
        let (pos_a, rot_a) = a.split_at(3 * ids_a.len());
        let (pos_b, rot_b) = b.split_at(3 * ids_b.len());
        let (poses, mesh) = self.output.split_at_mut(b.len());
        let (pos, rot) = poses.split_at_mut(pos_b.len());
        for (i, &id) in ids_b.iter().enumerate() {
            let p = 3 * i;
            let q = 4 * i;
            let j = if ids_a.get(i) == Some(&id) {
                i
            } else {
                // Most pairs have the same layout. Index only a changed one.
                if self.rows.is_empty() {
                    self.rows.extend(ids_a.iter().copied().zip(0..));
                }
                let Some(&row) = self.rows.get(&id) else {
                    pos[p..p + 3].copy_from_slice(&pos_b[p..p + 3]);
                    rot[q..q + 4].copy_from_slice(&rot_b[q..q + 4]);
                    continue;
                };
                row
            };
            for k in 0..3 {
                pos[p + k] = lerp(pos_a[3 * j + k], pos_b[p + k], t) as f32;
            }
            rotation(
                &rot_a[4 * j..4 * j + 4],
                &rot_b[q..q + 4],
                &mut rot[q..q + 4],
                t,
            );
        }
        let (from, to) = vertices.split_at(mesh.len());
        for ((v, &x), &y) in mesh.iter_mut().zip(from).zip(to) {
            *v = lerp(x, y, t) as f32;
        }
        &self.output
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::PoseBlend;
    use std::cell::RefCell;

    thread_local! {
        static BLEND: RefCell<PoseBlend> = RefCell::default();
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn pose_prepare(a: usize, b: usize, coordinates: usize) -> *mut u32 {
        BLEND.with_borrow_mut(|s| s.prepare(a, b, coordinates).0.as_mut_ptr())
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn pose_values() -> *mut f32 {
        BLEND.with_borrow_mut(|s| s.values.as_mut_ptr())
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn pose_sample(t: f64) -> *const f32 {
        BLEND.with_borrow_mut(|s| s.sample(t).as_ptr())
    }
}

#[cfg(test)]
mod tests {
    use super::PoseBlend;

    #[test]
    fn reordered_rows_new_bodies_and_opposite_signs() {
        let mut blend = PoseBlend::default();
        let (ids, data) = blend.prepare(1, 2, 3);
        ids.copy_from_slice(&[9, 7, 9]);
        data[..7].copy_from_slice(&[4., 0., 0., 0., 1., 0., 0.]);
        data[7..13].copy_from_slice(&[1., 2., 3., 8., 0., 0.]);
        data[13..21].copy_from_slice(&[0., 0., 0., 1., 0., -1., 0., 0.]);
        data[21..].copy_from_slice(&[1., 2., 3., 5., 6., 7.]);
        let halfway = blend.sample(0.5);
        assert_eq!(halfway[..6], [1., 2., 3., 6., 0., 0.]);
        assert_eq!(halfway[6..14], [0., 0., 0., 1., 0., -1., 0., 0.]);
        assert_eq!(halfway[14..], [3., 4., 5.]);
        assert_eq!(blend.sample(0.25)[3], 5.);
        let (ids, data) = blend.prepare(1, 1, 0);
        ids.copy_from_slice(&[7, 9]);
        data[7] = 15.;
        assert_eq!(blend.sample(0.25)[0], 15.);
    }
}

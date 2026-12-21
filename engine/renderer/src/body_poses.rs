//! One motion row may position several meshes. Bind their local transforms
//! once, then read the simulation's column order until the layout changes.
use crate::scene::Instance;
use oip_motion::{Columns, Cursor, Sample};

#[derive(Default)]
pub(crate) struct BodyPoses {
    starts: Vec<usize>,
    slots: Vec<u32>,
    local: Vec<[f64; 16]>,
    scales: Vec<[f64; 3]>,
    centered: bool,
    // Keep offsets in double precision until the draw translation is rounded.
    offsets: Vec<[f64; 3]>,
    staged: Vec<[f64; 3]>,
    cursor: Option<Cursor>,
    models: Vec<[f32; 16]>,
    pub(crate) translated: Vec<u32>,
    pub(crate) moved: Vec<u32>,
}

impl BodyPoses {
    pub fn bind(
        &mut self,
        count: usize,
        ends: &[u32],
        slots: &[u32],
        local: &[f64],
    ) -> Result<(), String> {
        let compact = slots.len().checked_mul(3) == Some(local.len());
        if ends.last().copied().unwrap_or(0) as usize != slots.len()
            || ends.windows(2).any(|e| e[0] > e[1])
            || (!compact && slots.len().checked_mul(16) != Some(local.len()))
            || slots.len() > count
        {
            return Err("Invalid body layout".into());
        }
        if !local.iter().all(|v| v.is_finite()) {
            return Err("Invalid body attachment".into());
        }
        let matrices: &[[f64; 16]] = if compact {
            &[]
        } else {
            bytemuck::cast_slice(local)
        };
        if matrices
            .iter()
            .any(|m| m[3] != 0. || m[7] != 0. || m[11] != 0. || m[15] != 1.)
        {
            return Err("Invalid body attachment".into());
        }
        let mut occupied = vec![false; count];
        for &slot in slots {
            if slot as usize >= count || std::mem::replace(&mut occupied[slot as usize], true) {
                return Err(format!("Invalid body attachment at row {slot}"));
            }
        }
        self.cursor = None;
        self.starts.clear();
        self.starts.push(0);
        self.starts.extend(ends.iter().map(|&end| end as usize));
        self.slots.clear();
        self.slots.extend_from_slice(slots);
        self.offsets.clear();
        self.local.clear();
        self.scales.clear();
        self.centered = matrices.iter().all(|m| m[12..15] == [0.; 3]);
        if compact {
            self.scales.extend_from_slice(local.as_chunks::<3>().0);
        } else if self.centered
            && matrices
                .iter()
                .all(|m| [1, 2, 4, 6, 8, 9].iter().all(|&i| m[i] == 0.))
        {
            self.scales
                .extend(matrices.iter().map(|m| [m[0], m[5], m[10]]));
        } else {
            self.local.extend_from_slice(matrices);
        }
        Ok(())
    }

    fn range(&self, i: usize) -> std::ops::Range<usize> {
        self.starts[i]..self.starts[i + 1]
    }

    fn validate(&self, rows: &[u32], values: usize) -> Result<(), String> {
        let Some(n) = self.starts.len().checked_sub(1) else {
            return Err("Unbound body motion".into());
        };
        if values != (if rows.is_empty() { n } else { rows.len() })
            || rows.last().is_some_and(|&row| row as usize >= n)
            || rows.windows(2).any(|pair| pair[1] <= pair[0])
        {
            return Err("Invalid body indices".into());
        }
        Ok(())
    }

    /// Empty indices mean every source in order. Sparse columns have one value
    /// per index. A translation never overwrites an editor tint or visibility.
    pub fn apply(
        &mut self,
        instances: &mut [Instance],
        rows: &[u32],
        input: Columns<'_>,
    ) -> Result<(), String> {
        self.validate(rows, input.positions.len())?;
        let Columns {
            positions,
            rotations,
        } = input;
        if (!rotations.is_empty() && rotations.len() != positions.len())
            || (!self.centered && rotations.is_empty() && self.offsets.len() != self.slots.len())
            || !positions.iter().flatten().all(|x| x.is_finite())
        {
            return Err("Invalid body motion".into());
        }
        self.invalidate();
        self.translated.clear();
        self.moved.clear();
        if rotations.is_empty() {
            return self.translate(instances, rows, positions.len(), |i| positions[i]);
        }
        self.compose::<true>(instances, rows, positions.len(), |i| {
            (
                positions[i].map(f64::from),
                basis(rotations[i].map(f64::from)),
            )
        })
    }

    fn translate(
        &mut self,
        instances: &mut [Instance],
        rows: &[u32],
        count: usize,
        read: impl Fn(usize) -> [f32; 3],
    ) -> Result<(), String> {
        let source = |i| if rows.is_empty() { i } else { rows[i] as usize };
        if self.centered {
            for i in 0..count {
                let p = read(i);
                for &slot in &self.slots[self.range(source(i))] {
                    let model = &mut instances[slot as usize].model;
                    if model[12..15] != p {
                        model[12..15].copy_from_slice(&p);
                        self.translated.push(slot);
                    }
                }
            }
            return Ok(());
        }
        self.staged.clear();
        for i in 0..count {
            let p = read(i).map(f64::from);
            for &offset in &self.offsets[self.range(source(i))] {
                let next = std::array::from_fn(|axis| offset[axis] + p[axis]);
                if !next.iter().all(|&x| (x as f32).is_finite()) {
                    return Err("Invalid composed body pose".into());
                }
                self.staged.push(next);
            }
        }
        let mut staged = self.staged.iter();
        for i in 0..count {
            for &slot in &self.slots[self.range(source(i))] {
                let p = staged.next().unwrap().map(|x| x as f32);
                let model = &mut instances[slot as usize].model;
                if model[12..15] != p {
                    model[12..15].copy_from_slice(&p);
                    self.translated.push(slot);
                }
            }
        }
        Ok(())
    }

    pub fn invalidate(&mut self) {
        if let Some(c) = &mut self.cursor {
            c.invalidate();
        }
    }

    /// The packed poses, row order and change history belong to one sample.
    pub fn snapshot(
        &mut self,
        instances: &mut [Instance],
        sample: Sample<'_>,
    ) -> Result<(), String> {
        let poses = sample.poses();
        self.validate(&[], poses.len())?;
        let update = sample.since(self.cursor.as_ref())?;
        let rows = update.rows.unwrap_or_default();
        let count = update.rows.map_or(poses.len(), <[u32]>::len);
        let pose = |i: usize| poses[if rows.is_empty() { i } else { rows[i] as usize }];
        self.translated.clear();
        self.moved.clear();
        if !update.rotated {
            let position = |i| {
                let [x, y, z, ..] = pose(i);
                [x, y, z]
            };
            if !(0..count).all(|i| position(i).iter().all(|v| v.is_finite())) {
                return Err("Invalid body motion".into());
            }
            self.translate(instances, rows, count, position)?;
        } else {
            self.compose::<true>(instances, rows, count, |i| {
                let [x, y, z, qx, qy, qz, qw] = pose(i);
                (
                    [x, y, z].map(f64::from),
                    basis([qx, qy, qz, qw].map(f64::from)),
                )
            })?;
        }
        self.cursor = Some(sample.cursor());
        Ok(())
    }

    pub fn links(
        &mut self,
        instances: &mut [Instance],
        rows: &[u32],
        poses: &[oip_motion::rig::Pose],
        adjustments: &[[f64; 4]],
    ) -> Result<(), String> {
        self.validate(rows, poses.len())?;
        let mut last = -1.;
        for &[i, scale, shrink, anchor] in adjustments {
            if i <= last
                || i >= poses.len() as f64
                || i != (i as usize) as f64
                || !scale.is_finite()
                || !shrink.is_finite()
                || !anchor.is_finite()
            {
                return Err("Invalid link adjustment".into());
            }
            last = i;
        }
        let mut pending = adjustments.iter().peekable();
        self.translated.clear();
        self.moved.clear();
        self.compose::<false>(instances, rows, poses.len(), |i| {
            let mut p = poses[i].p;
            let r = basis(poses[i].q);
            let Some(&[_, scale, shrink, anchor]) = pending.next_if(|a| a[0] == i as f64) else {
                return (p, r);
            };
            let mut r = r.map(|v| v * scale);
            if shrink != 0. {
                // Compress along the tool's local Y axis about the contact rim.
                let shift = anchor * shrink;
                for k in 0..3 {
                    p[k] += r[k + 3] * shift;
                    r[k + 3] *= 1. - shrink;
                }
            }
            (p, r)
        })
    }

    fn compose<const BODIES: bool>(
        &mut self,
        instances: &mut [Instance],
        rows: &[u32],
        len: usize,
        mut world: impl FnMut(usize) -> ([f64; 3], [f64; 9]),
    ) -> Result<(), String> {
        let source = |i| if rows.is_empty() { i } else { rows[i] as usize };
        // Validate every composition before updating the picking and draw tables.
        let cache = BODIES && !self.centered && (rows.is_empty() || !self.offsets.is_empty());
        self.staged.clear();
        self.models.clear();
        for i in 0..len {
            let (p, rot) = world(i);
            for j in self.range(source(i)) {
                let model = if !self.scales.is_empty() {
                    scaled(p, &rot, self.scales[j])
                } else {
                    let (model, shift) = placed(p, &rot, &self.local[j]);
                    if cache {
                        self.staged.push(shift);
                    }
                    model
                };
                if !model.iter().all(|v| v.is_finite()) {
                    return Err("Invalid composed body pose".into());
                }
                self.models.push(model);
            }
        }
        if cache && self.offsets.is_empty() {
            self.offsets.resize(self.slots.len(), [0.; 3]);
        }
        let mut at = 0;
        for i in 0..len {
            for j in self.range(source(i)) {
                let slot = self.slots[j];
                if cache {
                    self.offsets[j] = self.staged[at];
                }
                let old = &mut instances[slot as usize].model;
                let next = self.models[at];
                at += 1;
                if old[..12] != next[..12] {
                    self.moved.push(slot);
                } else if old[12..15] != next[12..15] {
                    self.translated.push(slot);
                } else {
                    continue;
                }
                *old = next;
            }
        }
        Ok(())
    }
}

// Match the editor's column-major composition, rounding once at the draw table.
fn basis([x, y, z, w]: [f64; 4]) -> [f64; 9] {
    let (xx, yy, zz) = (x * (x + x), y * (y + y), z * (z + z));
    let (xy, xz, yz) = (x * (y + y), x * (z + z), y * (z + z));
    let (wx, wy, wz) = (w * (x + x), w * (y + y), w * (z + z));
    [
        1. - (yy + zz),
        xy + wz,
        xz - wy,
        xy - wz,
        1. - (xx + zz),
        yz + wx,
        xz + wy,
        yz - wx,
        1. - (xx + yy),
    ]
}

fn scaled(p: [f64; 3], r: &[f64; 9], s: [f64; 3]) -> [f32; 16] {
    let mut out = [0.; 16];
    for j in 0..3 {
        for i in 0..3 {
            out[j * 4 + i] = (r[j * 3 + i] * s[j] + 0.) as f32;
        }
        out[12 + j] = (p[j] + 0.) as f32;
    }
    out[15] = 1.;
    out
}

fn placed(p: [f64; 3], r: &[f64; 9], local: &[f64; 16]) -> ([f32; 16], [f64; 3]) {
    let mut out = [0.; 16];
    let mut shift = [0.; 3];
    for j in [0, 4, 8, 12] {
        for i in 0..3 {
            let v = r[i] * local[j] + r[i + 3] * local[j + 1] + r[i + 6] * local[j + 2];
            out[j + i] = if j == 12 {
                shift[i] = v;
                (v + p[i]) as f32
            } else {
                (v + 0.) as f32
            };
        }
    }
    out[15] = 1.;
    (out, shift)
}

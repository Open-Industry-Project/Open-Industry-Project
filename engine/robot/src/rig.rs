use oip_motion::rig::{self, Link, Pose, Vector};

pub fn valid_links(links: &[Link]) -> bool {
    let n = links.len();
    links.iter().all(|link| {
        (link.row as usize) < n
            && (link.parent < 0 || (link.parent as usize) < n)
            && (link.target < 0 || (link.target as usize) < n)
    })
}

/// Drives are in leader order. A source is a joint column, an earlier
/// drive (-1 - index), or NaN for a joint held at its seed value.
#[derive(Clone)]
pub struct Forward<D = Vec<f64>> {
    links: Vec<Link>,
    targets: Vec<Vector>,
    commands: Vec<f64>,
    drives: D,
    stride: usize,
    scale: f64,
}

impl<'a> Forward<&'a [f64]> {
    pub fn new(data: &'a [f64], n: usize, seeds: usize, joints: usize, scale: f64) -> Option<Self> {
        let (links, drives) = data.split_at_checked(n.checked_mul(17)?)?;
        let links: &[Link] = bytemuck::try_cast_slice(links).ok()?;
        let stride = 7usize.checked_add(seeds.max(1))?;
        if !valid_links(links) || !drives.len().is_multiple_of(stride) {
            return None;
        }
        for (i, row) in drives.chunks_exact(stride).enumerate() {
            let source = row[1];
            if row[0] >= n as f64 || source >= joints as f64 || source < -(i as f64) {
                return None;
            }
        }
        let aim = links.iter().any(|l| l.flags & rig::AIM != 0);
        Some(Self {
            links: links.to_vec(),
            targets: vec![[0.; 3]; if aim { n } else { 0 }],
            commands: vec![0.; drives.len() / stride],
            drives,
            stride,
            scale,
        })
    }

    /// A live rig owns its plan. A single IK query can borrow the input buffer.
    pub fn into_owned(self) -> Forward {
        Forward {
            links: self.links,
            targets: self.targets,
            commands: self.commands,
            drives: self.drives.to_vec(),
            stride: self.stride,
            scale: self.scale,
        }
    }
}

impl<D: AsRef<[f64]>> Forward<D> {
    pub(super) fn solve(&mut self, seed: usize, values: &[f64], poses: &mut [Pose]) {
        self.apply(seed, values);
        rig::solve(&self.links, poses, &mut self.targets, self.scale, 0., None);
    }

    pub fn place(&mut self, values: &[f64], poses: &mut [Pose], incline: f64, root: Pose) {
        self.apply(0, values);
        rig::solve(
            &self.links,
            poses,
            &mut self.targets,
            self.scale,
            incline,
            Some(root),
        );
    }

    fn apply(&mut self, seed: usize, values: &[f64]) {
        for (i, row) in self.drives.as_ref().chunks_exact(self.stride).enumerate() {
            let source = row[1];
            let raw = if source.is_nan() {
                row[7 + seed]
            } else if source < 0. {
                self.commands[(-1. - source) as usize] * row[2] + row[3]
            } else {
                values[source as usize]
            };
            let (lo, hi) = (row[4], row[5]);
            let held = match row[6] as u8 {
                1 => raw,
                2 if hi > lo => {
                    let r = (raw - lo) % (hi - lo);
                    lo + if r < 0. { r + (hi - lo) } else { r }
                }
                2 => lo,
                _ if raw < lo => lo,
                _ if raw > hi => hi,
                _ => raw,
            };
            self.commands[i] = held;
            if row[0] >= 0. {
                self.links[row[0] as usize].value = held;
            }
        }
    }
}

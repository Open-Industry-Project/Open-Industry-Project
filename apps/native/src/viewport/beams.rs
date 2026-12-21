//! Sensor readings and their link poses come from the same solver sample.
use crate::ring::{BEAMS, Data, LINKS, valid_beam};
use oip_motion::rig::{IDENTITY, Pose};
use oip_renderer::Renderer;
use std::array::from_fn;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Reading {
    distance: f64,
    tint: u32,
    pub(super) mount: Option<Pose>,
}

struct Beam {
    row: u32,
    source: usize,
    link: Option<usize>,
    range: f64,
    radius: f64,
    dir: [f64; 3],
    start: [f64; 3],
    clear: [f32; 3],
    blocked: [f32; 3],
    colored: bool,
}

fn cross([a, b, c]: [f64; 3], [x, y, z]: [f64; 3]) -> [f64; 3] {
    [b * z - c * y, c * x - a * z, a * y - b * x]
}

fn unit(v: [f64; 3]) -> [f64; 3] {
    let length = v.iter().map(|x| x * x).sum::<f64>().sqrt();
    v.map(|x| x / length)
}

fn linear(tint: u32) -> [f32; 3] {
    [16, 8, 0].map(|shift| {
        let c = f64::from((tint >> shift) as u8) / 255.;
        (if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }) as f32
    })
}

impl Beam {
    fn parse(v: &[f64; 18]) -> Result<Self, String> {
        let &[row, source, link, range, radius, ..] = v;
        let dir = [v[8], v[9], v[10]];
        if row != row as u32 as f64
            || source != source as usize as f64
            || source >= BEAMS as f64
            || (link != -1. && (link != link as usize as f64 || link >= LINKS as f64))
            || range <= 0.
            || radius <= 0.
            || !v.iter().all(|&x| (x as f32).is_finite())
            || (dir.iter().map(|x| x * x).sum::<f64>() - 1.).abs() > 1e-5
            || !matches!(v[17], 0. | 1.)
        {
            return Err("Invalid native beam mapping".into());
        }
        Ok(Self {
            row: row as u32,
            source: source as usize,
            link: (link >= 0.).then_some(link as usize),
            range,
            radius,
            dir,
            start: [v[5], v[6], v[7]],
            clear: from_fn(|i| v[11 + i] as f32),
            blocked: from_fn(|i| v[14 + i] as f32),
            colored: v[17] == 1.,
        })
    }

    fn pose(
        &self,
        Reading {
            distance,
            tint,
            mount,
        }: Reading,
    ) -> [f32; 20] {
        // Only the lens offset scales with the part. Range and radius are in metres.
        let (start, dir) = if let Some(link) = mount {
            let start = link
                .compose(Pose {
                    p: self.start,
                    ..IDENTITY
                })
                .p;
            let rotation = Pose { p: [0.; 3], ..link };
            (
                start,
                unit(
                    rotation
                        .compose(Pose {
                            p: self.dir,
                            ..IDENTITY
                        })
                        .p,
                ),
            )
        } else {
            (self.start, self.dir)
        };
        let axis = if dir[0].abs() < 0.9 {
            [1., 0., 0.]
        } else {
            [0., 1., 0.]
        };
        let side = unit(cross(dir, axis));
        let up = cross(side, dir);
        let (length, color) = if distance == 0. {
            // Keep the hidden model invertible when the lens is inside a body.
            (1., [0.; 3])
        } else if distance < 0. || distance > self.range {
            (self.range, self.clear)
        } else if self.colored {
            (distance, linear(tint))
        } else {
            (distance, self.blocked)
        };
        let mut pose = [0.; 20];
        for i in 0..3 {
            pose[i] = (side[i] * self.radius) as f32;
            pose[4 + i] = (dir[i] * length) as f32;
            pose[8 + i] = (up[i] * self.radius) as f32;
            pose[12 + i] = (start[i] + dir[i] * (length / 2.)) as f32;
        }
        pose[15] = 1.;
        pose[16..19].copy_from_slice(&color);
        pose[19] = if distance == 0. { 0. } else { 1. };
        pose
    }
}

#[derive(Default)]
pub(super) struct Beams {
    map: Vec<Beam>,
    previous: Vec<Reading>,
    rows: Vec<u32>,
    poses: Vec<f32>,
}

impl Beams {
    pub fn bind(&mut self, map: &[[f64; 18]]) -> Result<(), String> {
        if map.len() > BEAMS || map.windows(2).any(|pair| pair[0][0] >= pair[1][0]) {
            return Err("Invalid native beam rows".into());
        }
        self.map = map.iter().map(Beam::parse).collect::<Result<_, _>>()?;
        self.invalidate();
        Ok(())
    }

    /// Editor edits can overwrite rows without changing the sensor layout.
    pub fn invalidate(&mut self) {
        self.previous.clear();
    }

    pub fn read(&self, data: &Data, out: &mut Vec<Reading>) -> bool {
        let Some(values) = data.beams.get(..data.beam_count as usize) else {
            return false;
        };
        let Some(links) = data.links.get(..data.link_count as usize) else {
            return false;
        };
        if self.map.iter().any(|b| {
            b.source >= values.len()
                || !valid_beam(values[b.source])
                || b.link.is_some_and(|i| {
                    i >= links.len()
                        || !links[i].iter().all(|&x| (x as f32).is_finite())
                        || (links[i][3..].iter().map(|x| x * x).sum::<f64>() - 1.).abs() > 1e-5
                })
        }) {
            return false;
        }
        out.clear();
        out.extend(self.map.iter().map(|b| Reading {
            distance: values[b.source],
            tint: if b.colored {
                data.beam_tints[b.source]
            } else {
                0
            },
            mount: b.link.map(|i| bytemuck::cast(links[i])),
        }));
        true
    }

    pub fn apply(&mut self, renderer: &mut Renderer, readings: &[Reading]) -> Result<(), String> {
        self.update(readings, |rows, poses| renderer.update(rows, poses))
    }

    fn update(
        &mut self,
        readings: &[Reading],
        send: impl FnOnce(&[u32], &[f32]) -> Result<(), String>,
    ) -> Result<(), String> {
        if readings.len() != self.map.len() || !readings.iter().all(|r| valid_beam(r.distance)) {
            return Err("Invalid native beam sample".into());
        }
        self.rows.clear();
        self.poses.clear();
        for (i, (beam, &reading)) in self.map.iter().zip(readings).enumerate() {
            if self.previous.get(i) == Some(&reading) {
                continue;
            }
            self.rows.push(beam.row);
            self.poses.extend_from_slice(&beam.pose(reading));
        }
        if !self.rows.is_empty() {
            send(&self.rows, &self.poses)?;
            self.previous.clear();
            self.previous.extend_from_slice(readings);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ring::Ring;

    fn ray(row: f64, source: f64) -> [f64; 18] {
        [
            row, source, -1., 4., 1., 2., 4., 7., 0., 0., -1., 0., 1., 0., 1., 0.125, 0.25, 0.,
        ]
    }

    fn fixed(distance: f64) -> Reading {
        Reading {
            distance,
            tint: 0,
            mount: None,
        }
    }

    #[test]
    fn ray_length_changes_only_the_axis_center_and_color() {
        let b = Beam::parse(&ray(3., 0.)).unwrap();
        let clear = b.pose(fixed(-1.));
        assert_eq!(clear, b.pose(fixed(4.5)));
        assert_eq!(clear[4..8], [0., 0., -4., 0.]);
        assert_eq!(clear[12..], [2., 4., 5., 1., 0., 1., 0., 1.]);
        let hit = b.pose(fixed(1.5));
        assert_eq!(hit[..4], [0., -1., 0., 0.]);
        assert_eq!(hit[4..8], [0., 0., -1.5, 0.]);
        assert_eq!(hit[8..12], [1., 0., 0., 0.]);
        assert_eq!(hit[12..], [2., 4., 6.25, 1., 1., 0.125, 0.25, 1.]);
        assert_eq!(hit[16..], b.pose(fixed(4.))[16..]);
        let hidden = b.pose(fixed(0.));
        assert_eq!(hidden[..16], b.pose(fixed(1.))[..16]);
        assert_eq!(hidden[16..], [0.; 4]);
    }

    #[test]
    fn read_reorders_valid_rows_and_rejects_incomplete_samples() {
        let mut ring =
            Ring::open(&format!(r"Local\OIP-read-beams-{}", std::process::id())).unwrap();
        let guard = ring.lock(1).unwrap();
        let data = &mut *guard.data;
        data.beam_count = 3;
        data.beams[..3].copy_from_slice(&[-1., 0., 1.25]);
        let mut beams = Beams::default();
        beams.bind(&[ray(3., 2.), ray(6., 0.)]).unwrap();
        let mut out = vec![];
        assert!(beams.read(data, &mut out));
        assert_eq!(out, [fixed(1.25), fixed(-1.)]);
        data.beams[2] = -0.25;
        assert!(!beams.read(data, &mut out));
        data.beams[2] = 0.;
        data.beam_count = 2;
        assert!(!beams.read(data, &mut out));
        data.beam_count = BEAMS as u32 + 1;
        assert!(!beams.read(data, &mut out));
        assert_eq!(out, [fixed(1.25), fixed(-1.)]);
    }

    #[test]
    fn mounted_beams_update_when_only_the_link_or_hit_color_changes() {
        let mut ring =
            Ring::open(&format!(r"Local\OIP-mounted-beams-{}", std::process::id())).unwrap();
        let guard = ring.lock(2).unwrap();
        let data = &mut *guard.data;
        data.beam_count = 1;
        data.beams[0] = 2.;
        data.beam_tints[0] = 0x8040ff;
        let mut row = ray(3., 0.);
        row[2] = 1.;
        row[4] = 0.006;
        row[17] = 1.;
        let mut beams = Beams::default();
        beams.bind(&[row, ray(6., 0.)]).unwrap();
        let mut out = vec![];
        assert!(!beams.read(data, &mut out));
        data.link_count = 2;
        data.links[1] = [1., 2., 3., 0., 0., 0., 1.];
        assert!(beams.read(data, &mut out));
        beams
            .update(&out, |rows, poses| {
                assert_eq!(rows, [3, 6]);
                assert_eq!(&poses[12..16], &[3., 6., 9., 1.]);
                assert!((poses[16] - 0.2158605).abs() < 1e-6);
                assert!((poses[17] - 0.05126946).abs() < 1e-6);
                assert_eq!(poses[18], 1.);
                assert_eq!(poses[36..], [1., 0.125, 0.25, 1.]);
                Ok(())
            })
            .unwrap();
        let h = std::f64::consts::FRAC_1_SQRT_2;
        data.links[1] = [1., 2., 3., 0., h, 0., h];
        assert!(beams.read(data, &mut out));
        beams
            .update(&out, |rows, poses| {
                assert_eq!(rows, [3]);
                assert_eq!(poses[4], -2.);
                assert_eq!(poses[2], -0.006);
                assert_eq!(poses[12..16], [7., 6., 1., 1.]);
                Ok(())
            })
            .unwrap();
        data.beam_tints[0] = 0x0000ff;
        assert!(beams.read(data, &mut out));
        beams
            .update(&out, |rows, poses| {
                assert_eq!(rows, [3]);
                assert_eq!(poses[16..], [0., 0., 1., 1.]);
                Ok(())
            })
            .unwrap();
        data.links[1][4] = f64::NAN;
        assert!(!beams.read(data, &mut out));
        beams
            .update(&out, |_, _| panic!("replaced valid readings"))
            .unwrap();
    }

    #[test]
    fn upload_retries_failed_rows_and_resends_after_handback() {
        let mut beams = Beams::default();
        let map = [ray(3., 2.), ray(6., 0.)];
        beams.bind(&map).unwrap();
        let full = |rows: &[u32], poses: &[f32]| {
            assert_eq!(rows, [3, 6]);
            assert_eq!(poses.len(), 40);
            Ok(())
        };
        let start = [-1., 0.].map(fixed);
        let next = [-1., 1.].map(fixed);
        beams.update(&start, full).unwrap();
        beams.update(&start, |_, _| panic!("unchanged")).unwrap();
        assert!(beams.update(&next, |_, _| Err("failed".into())).is_err());
        beams
            .update(&next, |rows, poses| {
                assert_eq!(rows, [6]);
                assert_eq!(poses.len(), 20);
                Ok(())
            })
            .unwrap();
        beams.invalidate();
        beams.update(&next, full).unwrap();
        beams.bind(&map).unwrap();
        beams.update(&next, full).unwrap();
    }

    #[test]
    fn invalid_bindings_do_not_replace_valid_rows() {
        let mut beams = Beams::default();
        beams.bind(&[ray(1., 2.)]).unwrap();
        assert!(beams.bind(&[ray(2., 0.), ray(2., 1.)]).is_err());
        assert!(beams.bind(&[ray(1., -1.)]).is_err());
        assert!(beams.bind(&[ray(1., BEAMS as f64)]).is_err());
        for (i, value) in [
            (2, f64::NAN),
            (2, -2.),
            (2, LINKS as f64),
            (2, 0.5),
            (4, 0.),
            (10, 0.),
            (17, 2.),
        ] {
            let mut bad = ray(1., 0.);
            bad[i] = value;
            assert!(beams.bind(&[bad]).is_err());
        }
        assert!(beams.update(&[], |_, _| panic!("wrong count")).is_err());
        assert!(
            beams
                .update(&[fixed(f64::NAN)], |_, _| panic!("invalid hit"))
                .is_err()
        );
        assert_eq!(beams.map[0].source, 2);
    }
}

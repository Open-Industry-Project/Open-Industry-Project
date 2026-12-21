//! The splayed deck is one conveying prism. A snap may extend its two
//! rails to a host's wall plane without changing the deck itself.
use super::*;
use oip_part_geometry::{deck_colliders::CONVEYOR_BODY_THICKNESS, guard_junction::kept_segments};

#[derive(Clone, Copy)]
pub(super) struct Spur {
    pub(super) faces: [f64; 4],
    angles: [f64; 2],
    extents: [Option<[f64; 2]>; 2],
}

impl Spur {
    pub(super) fn new(
        length: f64,
        width: f64,
        front: f64,
        back: f64,
        rows: &Value,
    ) -> Option<Self> {
        if front.abs() >= 90. || back.abs() >= 90. {
            return None;
        }
        let angles = [front, back].map(|a| a * (PI / 180.));
        let [tf, tb] = angles.map(libm::tan);
        let x = length / 2.;
        let z = width / 2.;
        let faces = [-x - tb * z, x - tf * z, -x + tb * z, x + tf * z];
        let mut extents = [None; 2];
        for row in rows.as_array()? {
            let s = row[0].as_f64()?;
            if s.abs() == 1. {
                extents[usize::from(s > 0.)] = Some([row[1].as_f64()?, row[2].as_f64()?]);
            }
        }
        Some(Self {
            faces,
            angles,
            extents,
        })
    }

    pub(super) fn ends(self, length: f64) -> [[f64; 5]; 2] {
        let [a, b] = self.angles;
        [
            [length / 2., 0., 0., libm::cos(a), -libm::sin(a)],
            [-length / 2., 0., 0., -libm::cos(b), libm::sin(b)],
        ]
    }

    pub(super) fn walls(self, bed: &Bed, [x, y, z]: [f64; 3], yaw: f64) -> Vec<GuardWall> {
        let mut walls = Vec::new();
        let (c, s) = (libm::cos(yaw), libm::sin(yaw));
        let quat = [0., libm::sin(yaw / 2.), 0., libm::cos(yaw / 2.)];
        let snapped = bed.bounds.iter().flatten().any(Option::is_some);
        let opened = bed.trims.iter().any(|v| !v.is_empty());
        for (i, side) in [-1, 1].into_iter().enumerate() {
            if !bed.guards[i] {
                continue;
            }
            let [back, front] = bed.bounds[i];
            let defaults = [self.faces[i * 2], self.faces[i * 2 + 1]];
            let [a, b] = if snapped {
                [back.unwrap_or(defaults[0]), front.unwrap_or(defaults[1])]
            } else {
                self.extents[i].unwrap_or(defaults)
            };
            // Match the side sheet in drawing/belt/junction.rs, including
            // its minimum length when the splayed faces meet.
            let center = (a + b) / 2.;
            let half = (b - a).max(0.01) / 2.;
            let gaps = if opened {
                &bed.trims[i]
            } else {
                &bed.openings[i]
            };
            for [lo, hi] in kept_segments(center - half, center + half, gaps) {
                let dx = (lo + hi) / 2.;
                let dz = side as f64 * (bed.width / 2. + 0.01 + 0.025);
                walls.push(GuardWall {
                    side,
                    index: walls.len(),
                    pos: [
                        x + (dx * c + dz * s),
                        y + (bed.guard_height - 0.005) / 2.,
                        z + (dz * c - dx * s),
                    ],
                    quat,
                    half_len: (hi - lo) / 2.,
                    hy: (bed.guard_height + 0.005) / 2.,
                    hz: 0.025,
                });
            }
        }
        walls
    }

    pub(super) fn contact(self, bed: &Bed, row: &mut Value) -> Option<()> {
        if row["parts"][0]["drive"]["surface"] != "linear" {
            return None;
        }
        let body = &mut row["layout"]["bodies"][1];
        words(body, 9, &[bed.friction])?;
        let z = bed.width / 2.;
        let [bl, fl, br, fr] = self.faces;
        for (i, [x, z]) in [[fl, -z], [fr, z], [br, z], [bl, -z]]
            .into_iter()
            .enumerate()
        {
            words(
                body,
                25 + 6 * i,
                &[x, 0., z, x, -CONVEYOR_BODY_THICKNESS, z],
            )?;
        }
        bed.drawn_guards(row)
    }
}

//! Collision facet generation for curved and swept conveying decks.

use crate::math::{atan2, cos, sin};
use crate::sweep_path::{
    SweepRowFrame, sweep_flow, sweep_normal, sweep_pose_at, sweep_row_drive, sweep_stations,
};
use std::f64::consts::PI;

pub const CONVEYOR_BODY_THICKNESS: f64 = 0.15;
pub const MAX_SEGMENT_DEG: f64 = 10.0;
const DEG: f64 = PI / 180.0;

#[derive(Clone, Copy, Debug)]
pub struct CurvedWedge {
    pub points: [[f64; 3]; 8],
    pub flow: [f64; 3],
}

#[derive(Clone, Copy, Debug)]
pub struct CurvedStub {
    pub hx: f64,
    pub hy: f64,
    pub hz: f64,
    pub lx: f64,
    pub ly: f64,
    pub lz: f64,
    pub qy: f64,
    pub qw: f64,
    pub vx: f64,
    pub vy: f64,
    pub vz: f64,
}

#[derive(Clone, Debug)]
pub struct CurvedDeckResult {
    pub omega: f64,
    pub wedges: Vec<CurvedWedge>,
    pub stubs: Vec<CurvedStub>,
}

#[inline]
fn rotate_xz(x: f64, z: f64, rot_y: f64) -> (f64, f64) {
    let c = cos(rot_y);
    let s = sin(rot_y);
    (x * c + z * s, -x * s + z * c)
}

#[inline]
fn yaw_for(dx: f64, dz: f64) -> (f64, f64) {
    let th = atan2(-dz, dx);
    (sin(th / 2.0), cos(th / 2.0))
}

/// Curved-conveyor deck facets in the SDK arc convention (entry at +X, sweeping toward -Z).
pub fn sdk_curved_deck_subs(
    inner_radius: f64,
    width: f64,
    sweep_deg: f64,
    speed: f64,
    rotation_y: f64,
    stub: f64,
) -> CurvedDeckResult {
    let r = inner_radius + width / 2.0;
    let sweep = sweep_deg * DEG;
    let segs = ((sweep_deg / MAX_SEGMENT_DEG).ceil() as usize).max(1);
    let dt = sweep / segs as f64;
    let ri = r - width / 2.0;
    let ro = r + width / 2.0;

    let mut wedges = Vec::with_capacity(segs);
    for i in 0..segs {
        let mut points = [[0.0; 3]; 8];
        let mut idx = 0;
        for t in [i as f64 * dt, (i + 1) as f64 * dt] {
            let c = cos(t);
            let sn = sin(t);
            for rad in [ri, ro] {
                points[idx] = [rad * c, 0.0, -rad * sn];
                points[idx + 1] = [rad * c, -CONVEYOR_BODY_THICKNESS, -rad * sn];
                idx += 2;
            }
        }
        let tm = (i as f64 + 0.5) * dt;
        wedges.push(CurvedWedge {
            points,
            flow: [-sin(tm), 0.0, -cos(tm)],
        });
    }

    let mut stubs = Vec::new();
    if stub > 0.0 {
        let (bqy, bqw) = yaw_for(0.0, -1.0);
        let (bvx, bvz) = rotate_xz(0.0, -1.0, rotation_y);
        stubs.push(CurvedStub {
            hx: stub / 2.0,
            hy: CONVEYOR_BODY_THICKNESS / 2.0,
            hz: width / 2.0,
            lx: r,
            ly: -CONVEYOR_BODY_THICKNESS / 2.0,
            lz: stub / 2.0,
            qy: bqy,
            qw: bqw,
            vx: bvx * speed,
            vy: 0.0,
            vz: bvz * speed,
        });

        let exit_x = r * cos(sweep);
        let exit_z = -r * sin(sweep);
        let tlx = -sin(sweep);
        let tlz = -cos(sweep);
        let (fqy, fqw) = yaw_for(tlx, tlz);
        let (fvx, fvz) = rotate_xz(tlx, tlz, rotation_y);
        stubs.push(CurvedStub {
            hx: stub / 2.0,
            hy: CONVEYOR_BODY_THICKNESS / 2.0,
            hz: width / 2.0,
            lx: exit_x + tlx * (stub / 2.0),
            ly: -CONVEYOR_BODY_THICKNESS / 2.0,
            lz: exit_z + tlz * (stub / 2.0),
            qy: fqy,
            qw: fqw,
            vx: fvx * speed,
            vy: 0.0,
            vz: fvz * speed,
        });
    }

    CurvedDeckResult {
        omega: speed / r,
        wedges,
        stubs,
    }
}

#[derive(Clone, Copy, Debug)]
pub enum SweepEntrySpec {
    Linear {
        vx: f64,
        vy: f64,
        vz: f64,
        dir: [f64; 3],
    },
    Arc {
        cx: f64,
        cz: f64,
        omega: f64,
        rise: f64,
        omega_per_speed: f64,
    },
}

#[derive(Clone, Copy, Debug)]
pub struct SweepWedge {
    pub row: usize,
    pub points: [[f64; 3]; 8],
    pub flow: [f64; 3],
    pub normal: [f64; 3],
}

#[derive(Clone, Debug)]
pub struct SweepDeckResult {
    pub entries: Vec<SweepEntrySpec>,
    pub wedges: Vec<SweepWedge>,
}

/// Collision facets of a swept conveying deck, part-local.
pub fn sweep_deck_subs(
    frames: &[SweepRowFrame],
    width: f64,
    speed: f64,
    world_x: f64,
    world_z: f64,
    rotation_y: f64,
    thickness: f64,
    max_segment_deg: f64,
) -> SweepDeckResult {
    if frames.is_empty() || width <= 0.0 {
        return SweepDeckResult {
            entries: Vec::new(),
            wedges: Vec::new(),
        };
    }
    let seg_rad = max_segment_deg.max(1.0) * DEG;
    let hw = width / 2.0;
    let cos_y = cos(rotation_y);
    let sin_y = sin(rotation_y);

    let stations = sweep_stations(frames, seg_rad);
    struct Section {
        s: f64,
        y: f64,
        ix: f64,
        iz: f64,
        ox: f64,
        oz: f64,
    }
    let mut sections = Vec::with_capacity(stations.len());
    for st in &stations {
        let pose = sweep_pose_at(frames, st.s).unwrap();
        let mx = -sin(pose.heading);
        let mz = -cos(pose.heading);
        sections.push(Section {
            s: st.s,
            y: pose.y,
            ix: pose.x + mx * hw,
            iz: pose.z + mz * hw,
            ox: pose.x - mx * hw,
            oz: pose.z - mz * hw,
        });
    }

    let mut entries = Vec::with_capacity(frames.len());
    for &f in frames {
        let unit = sweep_row_drive(f, 1.0);
        if f.turn == 0.0 {
            let dir = [
                unit.vx * cos_y + unit.vz * sin_y,
                unit.vy,
                -unit.vx * sin_y + unit.vz * cos_y,
            ];
            entries.push(SweepEntrySpec::Linear {
                vx: dir[0] * speed,
                vy: dir[1] * speed,
                vz: dir[2] * speed,
                dir,
            });
        } else {
            let cx = world_x + f.cx * cos_y + f.cz * sin_y;
            let cz = world_z - f.cx * sin_y + f.cz * cos_y;
            entries.push(SweepEntrySpec::Arc {
                cx,
                cz,
                omega: unit.omega * speed,
                rise: f.rise_per_rad,
                omega_per_speed: unit.omega,
            });
        }
    }

    let mut wedges = Vec::with_capacity(sections.len().saturating_sub(1));
    for i in 1..sections.len() {
        let a = &sections[i - 1];
        let b = &sections[i];
        let points = [
            [a.ix, a.y, a.iz],
            [a.ix, a.y - thickness, a.iz],
            [a.ox, a.y, a.oz],
            [a.ox, a.y - thickness, a.oz],
            [b.ix, b.y, b.iz],
            [b.ix, b.y - thickness, b.iz],
            [b.ox, b.y, b.oz],
            [b.ox, b.y - thickness, b.oz],
        ];
        let mid = sweep_pose_at(frames, (a.s + b.s) / 2.0).unwrap();
        wedges.push(SweepWedge {
            row: stations[i].row,
            points,
            flow: sweep_flow(mid),
            normal: sweep_normal(mid),
        });
    }

    SweepDeckResult { entries, wedges }
}

use crate::belt_path::{
    BeltCollider, BeltGuardChord, BeltJoint, BeltPath, BeltRun, BeltSegment, belt_colliders,
    belt_guard_chords, belt_segment_angles, belt_segment_frames, belt_x_to_s, belt_x_to_s_ext,
    build_belt_path, fillet_corner, merge_collinear_chords, sample_belt_path, sample_belt_path_ext,
};
use crate::deck_colliders::{SweepEntrySpec, sdk_curved_deck_subs, sweep_deck_subs};
use crate::flex_path::{flex_polyline, flex_stations};
use crate::guard_junction::{Cut, Host, Mover, kept_segments, mitre_coefficient};
use crate::guard_runs::{WallInput, merge_guard_runs};
use crate::guard_walls::{GuardWall, belt_guard_walls, curved_guard_walls, swept_guard_walls};
use crate::sweep_path::{
    SweepPose, SweepRow, SweepRowFrame, sweep_candidates_at, sweep_frames, sweep_pose_at,
    sweep_stations,
};
use std::cell::RefCell;

thread_local! {
    static INPUT: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_input(n: usize) -> *mut f64 {
    INPUT.with_borrow_mut(|v| {
        v.resize(n, 0.0);
        v.as_mut_ptr()
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_output() -> *const f64 {
    OUTPUT.with_borrow(|v| v.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_building_half(
    x: f64,
    z: f64,
    yaw: f64,
    length: f64,
    width: f64,
    base: f64,
) -> f64 {
    crate::building::Footprint::new([x, 0., z], yaw, length, width)
        .map_or(f64::NAN, |b| b.ground(base))
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_column_lines(sections: f64, spacing: f64) -> usize {
    OUTPUT.with_borrow_mut(|out| {
        out.clear();
        out.extend(crate::building::column_lines(sections, spacing));
        out.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_wall_rule(
    start: f64,
    run: f64,
    gap: f64,
    count: f64,
    cell: f64,
    perimeter: f64,
) -> bool {
    crate::building::Rule {
        start,
        run,
        gap,
        count,
        leaves: 0,
    }
    .matches(cell, perimeter)
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_building_boxes(count: usize) -> usize {
    use crate::building::{Footprint, Rule};
    INPUT.with_borrow(|data| {
        let Some(building) = Footprint::new([data[0], data[1], data[2]], data[3], data[4], data[5])
        else {
            return 0;
        };
        let (rules, open) = data[8..].split_at(count * 5);
        let rules: Vec<_> = rules
            .as_chunks::<5>()
            .0
            .iter()
            .map(|&[start, run, gap, count, leaves]| Rule {
                start,
                run,
                gap,
                count,
                leaves: leaves as u8,
            })
            .collect();
        let Some(solids) = building.solids(data[6], data[7], &rules, open.as_chunks().0) else {
            return 0;
        };
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for b in solids {
                out.extend(b.half);
                out.extend(b.center);
            }
            out.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_lane_hits(n: usize, xz: f64, y: f64, stands: f64) -> usize {
    use crate::lanes::{Host, Obstacle, Surface};
    INPUT.with_borrow(|data| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            let mut rest = data.as_slice();
            let mut hosts = Vec::with_capacity(n);
            for _ in 0..n {
                let (row, tail) = rest.split_at(20);
                rest = tail;
                let (width, length, incline) = (row[17], row[18], row[19]);
                let surface = match row[16] as usize {
                    0 => {
                        let (decks, tail) = rest.split_at(length as usize * 5);
                        rest = tail;
                        Surface::Decks(decks.as_chunks().0.to_vec())
                    }
                    1 => Surface::Straight {
                        width,
                        length,
                        incline,
                    },
                    2 => {
                        let (path, used) = read_path(rest);
                        rest = &rest[used..];
                        Surface::Belt {
                            width,
                            extent: length,
                            path,
                        }
                    }
                    3 => Surface::Ring {
                        inner: length,
                        outer: length + width,
                    },
                    _ => {
                        let frames = read_sweep_frames(rest, length as usize);
                        rest = &rest[frames.len() * 21..];
                        Surface::Sweep { width, frames }
                    }
                };
                hosts.push(Host {
                    id: row[0] as usize,
                    pose: row[1..5].try_into().unwrap(),
                    bounds: row[5..11].try_into().unwrap(),
                    height: row[11],
                    footprint: row[12..16].try_into().unwrap(),
                    surface,
                });
            }
            let mut obstacles = Vec::new();
            while !rest.is_empty() {
                let (row, tail) = rest.split_at(6);
                let (boxes, tail) = tail.split_at(row[5] as usize * 10);
                obstacles.push(Obstacle::new(
                    row[0] as usize,
                    row[1..5].try_into().unwrap(),
                    boxes.as_chunks().0,
                ));
                rest = tail;
            }
            crate::lanes::hits(&hosts, &obstacles, xz, y, stands, |i, j, hit| {
                out.extend([
                    i as f64,
                    j as f64,
                    hit.solid as f64,
                    hit.deck.map_or(-1., |d| d as f64),
                    hit.inset,
                    hit.rise,
                    hit.gap,
                    f64::from(hit.uses_height),
                ]);
            });
            out.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_sink_links(n: usize) -> usize {
    INPUT.with_borrow(|data| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            let (parts, mut rest) = data.split_at(n * 12);
            let mut links = Vec::new();
            while let Some((&count, tail)) = rest.split_first() {
                let (zones, tail) = tail.split_at(count as usize * 6);
                links.clear();
                crate::spatial::sink_links(zones.as_chunks().0, parts.as_chunks().0, &mut links);
                out.push(links.len() as f64);
                out.extend_from_slice(&links);
                rest = tail;
            }
            out.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_column_hits(n: usize, yaw: f64, half: f64) -> usize {
    INPUT.with_borrow(|data| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            let (columns, parts) = data.split_at(n * 2);
            crate::spatial::column_hits(columns.as_chunks().0, parts.as_chunks().0, yaw, half, out);
            out.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_spur_hits(n: usize, xz: f64, y: f64) -> usize {
    INPUT.with_borrow(|data| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            let (hosts, ends) = data.split_at(n * 11);
            crate::spatial::spur_hits(hosts.as_chunks().0, ends.as_chunks().0, xz, y, out);
            out.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_neighbors(n: usize, discs: bool, xz: f64, y: f64) -> usize {
    INPUT.with_borrow(|data| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if discs {
                let (a, b) = data.as_chunks::<3>().0.split_at(n);
                crate::spatial::discs(a, b, xz, out);
            } else {
                let (a, b) = data.as_chunks::<6>().0.split_at(n);
                crate::spatial::contacts(a, b, xz, y, out);
            }
            out.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pg_snap(n: usize, mode: u32) -> usize {
    INPUT.with_borrow(|data| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            crate::snap::solve(data, n, mode, out);
            out.len()
        })
    })
}

fn read_segments(data: &[f64], count: usize) -> Vec<BeltSegment> {
    let mut segs = Vec::with_capacity(count);
    for i in 0..count {
        segs.push(BeltSegment {
            length: data[i * 2],
            tilt_deg: data[i * 2 + 1],
        });
    }
    segs
}

fn read_path(data: &[f64]) -> (BeltPath, usize) {
    let height = data[0];
    let top_length = data[1];
    let loop_length = data[2];
    let bounds = crate::belt_path::BeltBounds {
        min_x: data[3],
        max_x: data[4],
        min_y: data[5],
        max_y: data[6],
    };
    let run_count = data[7] as usize;
    let joint_count = data[8] as usize;
    let mut off = 9;
    let mut runs = Vec::with_capacity(run_count);
    for _ in 0..run_count {
        runs.push(BeltRun {
            x: data[off],
            y: data[off + 1],
            angle: data[off + 2],
            eff_length: data[off + 3],
            s_start: data[off + 4],
        });
        off += 5;
    }
    let mut joints = Vec::with_capacity(joint_count);
    for _ in 0..joint_count {
        joints.push(BeltJoint {
            cx: data[off],
            cy: data[off + 1],
            tpx: data[off + 2],
            tpy: data[off + 3],
            turning: data[off + 4],
            radius: data[off + 5],
            inset: data[off + 6],
            arc_length: data[off + 7],
            s_start: data[off + 8],
            angle_in: data[off + 9],
        });
        off += 10;
    }
    (
        BeltPath {
            height,
            runs,
            joints,
            top_length,
            loop_length,
            bounds,
        },
        off,
    )
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_fillet_corner(radius: f64, turn: f64, in_len: f64, out_len: f64) -> usize {
    let (inset, out_r) = fillet_corner(radius, turn, in_len, out_len);
    OUTPUT.with_borrow_mut(|out| {
        out.clear();
        out.push(inset);
        out.push(out_r);
        out.len()
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_belt_segment_angles(seg_count: usize) -> usize {
    INPUT.with_borrow(|inp| {
        let segs = read_segments(inp, seg_count);
        let (angles, turns) = belt_segment_angles(&segs);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.extend_from_slice(&angles);
            out.extend_from_slice(&turns);
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_belt_segment_frames(seg_count: usize) -> usize {
    INPUT.with_borrow(|inp| {
        let segs = read_segments(inp, seg_count);
        let (corners, tangents) = belt_segment_frames(&segs);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for c in corners {
                out.push(c[0]);
                out.push(c[1]);
            }
            for t in tangents {
                out.push(t[0]);
                out.push(t[1]);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_build_belt_path(seg_count: usize, height: f64) -> usize {
    INPUT.with_borrow(|inp| {
        let segs = read_segments(inp, seg_count);
        let p = build_belt_path(&segs, height);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.push(p.height);
            out.push(p.top_length);
            out.push(p.loop_length);
            out.push(p.bounds.min_x);
            out.push(p.bounds.max_x);
            out.push(p.bounds.min_y);
            out.push(p.bounds.max_y);
            out.push(p.runs.len() as f64);
            out.push(p.joints.len() as f64);
            for r in &p.runs {
                out.extend_from_slice(&[r.x, r.y, r.angle, r.eff_length, r.s_start]);
            }
            for j in &p.joints {
                out.extend_from_slice(&[
                    j.cx,
                    j.cy,
                    j.tpx,
                    j.tpy,
                    j.turning,
                    j.radius,
                    j.inset,
                    j.arc_length,
                    j.s_start,
                    j.angle_in,
                ]);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_sample_belt_path(s_in: f64, ext: u32) -> usize {
    INPUT.with_borrow(|inp| {
        let (path, _) = read_path(inp);
        let pose = if ext != 0 {
            sample_belt_path_ext(&path, s_in)
        } else {
            sample_belt_path(&path, s_in)
        };
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.extend_from_slice(&[pose.x, pose.y, pose.angle]);
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_belt_x_to_s(x_local: f64, ext: u32) -> f64 {
    INPUT.with_borrow(|inp| {
        let (path, _) = read_path(inp);
        if ext != 0 {
            belt_x_to_s_ext(&path, x_local)
        } else {
            belt_x_to_s(&path, x_local)
        }
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_belt_colliders(min_length: f64) -> usize {
    INPUT.with_borrow(|inp| {
        let (path, _) = read_path(inp);
        let colliders = belt_colliders(&path, min_length);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for c in colliders {
                match c {
                    BeltCollider::Box {
                        cx,
                        cy,
                        angle,
                        length,
                        height,
                        tan_x,
                        tan_y,
                    } => {
                        out.extend_from_slice(&[0.0, cx, cy, angle, length, height, tan_x, tan_y]);
                    }
                    BeltCollider::Hull {
                        points,
                        tan_x,
                        tan_y,
                    } => {
                        out.push(1.0);
                        for p in points {
                            out.push(p[0]);
                            out.push(p[1]);
                        }
                        out.push(tan_x);
                        out.push(tan_y);
                    }
                }
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_belt_guard_chords(
    openings_x_count: usize,
    openings_s_count: usize,
    extend_ends: u32,
    bend_subdiv: usize,
) -> usize {
    INPUT.with_borrow(|inp| {
        let (path, mut off) = read_path(inp);
        let mut ox = Vec::with_capacity(openings_x_count);
        for _ in 0..openings_x_count {
            ox.push([inp[off], inp[off + 1]]);
            off += 2;
        }
        let mut os = Vec::with_capacity(openings_s_count);
        for _ in 0..openings_s_count {
            os.push([inp[off], inp[off + 1]]);
            off += 2;
        }
        let chords = belt_guard_chords(&path, &ox, &os, extend_ends != 0, bend_subdiv);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for ch in chords {
                out.extend_from_slice(&[ch.mid_x, ch.mid_y, ch.len, ch.angle]);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_merge_collinear_chords(chord_count: usize) -> usize {
    INPUT.with_borrow(|inp| {
        let mut chords = Vec::with_capacity(chord_count);
        for i in 0..chord_count {
            let o = i * 4;
            chords.push(BeltGuardChord {
                mid_x: inp[o],
                mid_y: inp[o + 1],
                len: inp[o + 2],
                angle: inp[o + 3],
            });
        }
        let merged = merge_collinear_chords(&chords);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for ch in merged {
                out.extend_from_slice(&[ch.mid_x, ch.mid_y, ch.len, ch.angle]);
            }
            out.len()
        })
    })
}

// --- sweep path FFI ---

const SWEEP_FRAME_WORDS: usize = 21;

fn read_sweep_frames(data: &[f64], count: usize) -> Vec<SweepRowFrame> {
    let mut frames = Vec::with_capacity(count);
    for i in 0..count {
        let o = i * SWEEP_FRAME_WORDS;
        frames.push(SweepRowFrame {
            row: SweepRow {
                length: data[o],
                radius: data[o + 1],
                rise: data[o + 2],
            },
            s0: data[o + 3],
            start: SweepPose {
                x: data[o + 4],
                z: data[o + 5],
                y: data[o + 6],
                heading: data[o + 7],
                radius: data[o + 8],
                grade: data[o + 9],
            },
            end: SweepPose {
                x: data[o + 10],
                z: data[o + 11],
                y: data[o + 12],
                heading: data[o + 13],
                radius: data[o + 14],
                grade: data[o + 15],
            },
            cx: data[o + 16],
            cz: data[o + 17],
            turn: data[o + 18],
            rise_per_rad: data[o + 19],
            grade: data[o + 20],
        });
    }
    frames
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_sweep_frames(row_count: usize) -> usize {
    INPUT.with_borrow(|inp| {
        let mut rows = Vec::with_capacity(row_count);
        for i in 0..row_count {
            let o = i * 3;
            rows.push(SweepRow {
                length: inp[o],
                radius: inp[o + 1],
                rise: inp[o + 2],
            });
        }
        let frames = sweep_frames(&rows);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for f in frames {
                out.extend_from_slice(&[
                    f.row.length,
                    f.row.radius,
                    f.row.rise,
                    f.s0,
                    f.start.x,
                    f.start.z,
                    f.start.y,
                    f.start.heading,
                    f.start.radius,
                    f.start.grade,
                    f.end.x,
                    f.end.z,
                    f.end.y,
                    f.end.heading,
                    f.end.radius,
                    f.end.grade,
                    f.cx,
                    f.cz,
                    f.turn,
                    f.rise_per_rad,
                    f.grade,
                ]);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_sweep_pose_at(frame_count: usize, s: f64) -> usize {
    INPUT.with_borrow(|inp| {
        let frames = read_sweep_frames(inp, frame_count);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if let Some(p) = sweep_pose_at(&frames, s) {
                out.extend_from_slice(&[p.x, p.z, p.y, p.heading, p.radius, p.grade]);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_sweep_candidates_at(
    frame_count: usize,
    width: f64,
    lx: f64,
    lz: f64,
) -> usize {
    INPUT.with_borrow(|inp| {
        let frames = read_sweep_frames(inp, frame_count);
        let cands = sweep_candidates_at(&frames, width, lx, lz);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for c in cands {
                out.extend_from_slice(&[
                    c.row as f64,
                    c.s,
                    c.pose.x,
                    c.pose.z,
                    c.pose.y,
                    c.pose.heading,
                    c.pose.radius,
                    c.pose.grade,
                    c.lateral,
                ]);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_sweep_stations(frame_count: usize, seg_rad: f64) -> usize {
    INPUT.with_borrow(|inp| {
        let frames = read_sweep_frames(inp, frame_count);
        let stations = sweep_stations(&frames, seg_rad);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for st in stations {
                out.push(st.s);
                out.push(st.row as f64);
            }
            out.len()
        })
    })
}

// --- guard runs FFI ---

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_merge_guard_runs(wall_count: usize) -> usize {
    INPUT.with_borrow(|inp| {
        let mut walls = Vec::with_capacity(wall_count);
        let mut off = 0;
        for _ in 0..wall_count {
            let part_rank = inp[off] as u32;
            let origin = [inp[off + 1], inp[off + 2], inp[off + 3]];
            let axis = [inp[off + 4], inp[off + 5], inp[off + 6]];
            let hy = inp[off + 7];
            let hz = inp[off + 8];
            let span_count = inp[off + 9] as usize;
            off += 10;
            let mut spans = Vec::with_capacity(span_count);
            for _ in 0..span_count {
                spans.push([inp[off], inp[off + 1]]);
                off += 2;
            }
            walls.push(WallInput {
                part_rank,
                origin,
                axis,
                hy,
                hz,
                spans,
            });
        }
        let patches = merge_guard_runs(&walls);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for p in patches {
                out.push(p.wall_index as f64);
                out.push(p.spans.len() as f64);
                for [lo, hi] in p.spans {
                    out.push(lo);
                    out.push(hi);
                }
            }
            out.len()
        })
    })
}

// --- deck colliders FFI ---

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_sdk_curved_deck_subs(
    inner_radius: f64,
    width: f64,
    sweep_deg: f64,
    speed: f64,
    rotation_y: f64,
    stub: f64,
) -> usize {
    let res = sdk_curved_deck_subs(inner_radius, width, sweep_deg, speed, rotation_y, stub);
    OUTPUT.with_borrow_mut(|out| {
        out.clear();
        out.push(res.omega);
        out.push(res.wedges.len() as f64);
        out.push(res.stubs.len() as f64);
        for w in &res.wedges {
            for p in w.points {
                out.extend_from_slice(&p);
            }
            out.extend_from_slice(&w.flow);
        }
        for s in &res.stubs {
            out.extend_from_slice(&[
                s.hx, s.hy, s.hz, s.lx, s.ly, s.lz, s.qy, s.qw, s.vx, s.vy, s.vz,
            ]);
        }
        out.len()
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_sweep_deck_subs(
    frame_count: usize,
    width: f64,
    speed: f64,
    world_x: f64,
    world_z: f64,
    rotation_y: f64,
    thickness: f64,
    max_segment_deg: f64,
) -> usize {
    INPUT.with_borrow(|inp| {
        let frames = read_sweep_frames(inp, frame_count);
        let res = sweep_deck_subs(
            &frames,
            width,
            speed,
            world_x,
            world_z,
            rotation_y,
            thickness,
            max_segment_deg,
        );
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.push(res.entries.len() as f64);
            out.push(res.wedges.len() as f64);
            for e in &res.entries {
                match *e {
                    SweepEntrySpec::Linear { vx, vy, vz, dir } => {
                        out.extend_from_slice(&[0.0, vx, vy, vz, dir[0], dir[1], dir[2]]);
                    }
                    SweepEntrySpec::Arc {
                        cx,
                        cz,
                        omega,
                        rise,
                        omega_per_speed,
                    } => {
                        out.extend_from_slice(&[1.0, cx, cz, omega, rise, omega_per_speed, 0.0]);
                    }
                }
            }
            for w in &res.wedges {
                out.push(w.row as f64);
                for p in w.points {
                    out.extend_from_slice(&p);
                }
                out.extend_from_slice(&w.flow);
                out.extend_from_slice(&w.normal);
            }
            out.len()
        })
    })
}

// --- guard junction & kept segments FFI ---

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_kept_segments(x0: f64, x1: f64, opening_count: usize) -> usize {
    INPUT.with_borrow(|inp| {
        let mut openings = Vec::with_capacity(opening_count);
        for i in 0..opening_count {
            openings.push([inp[i * 2], inp[i * 2 + 1]]);
        }
        let segs = kept_segments(x0, x1, &openings);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for [lo, hi] in segs {
                out.push(lo);
                out.push(hi);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_mitre_coefficient(ax: f64, az: f64, bx: f64, bz: f64) -> f64 {
    mitre_coefficient(ax, az, bx, bz)
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_guard_junctions(tolerance: f64, contact_height: f64) -> usize {
    INPUT.with_borrow(|d| {
        // One shared host and optional belt profile precede all nearby openers.
        let mut cursor = 10;
        let path = (d[9] != 0.0).then(|| {
            let (path, n) = read_path(&d[cursor..]);
            cursor += n;
            path
        });
        let host = Host {
            position: [d[0], d[1], d[2]],
            cos: crate::math::cos(d[3]),
            sin: crate::math::sin(d[3]),
            lo: d[4],
            hi: d[5],
            half_width: d[6],
            slope: d[7],
            rise: d[8],
            path: path.as_ref(),
            tolerance,
            contact_height,
        };
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            let mut index = 0;
            while cursor < d.len() {
                let n = d[cursor] as usize;
                let has_faces = d[cursor + 1] != 0.0;
                cursor += 2;
                let mover = has_faces.then(|| {
                    let row = &d[cursor..cursor + 10];
                    cursor += 10;
                    Mover {
                        x: row[0],
                        z: row[1],
                        yaw: row[2],
                        width: row[3],
                        slope: row[4],
                        spur: row[5] != 0.0,
                        faces: [row[6], row[7], row[8], row[9]],
                    }
                });
                let (ends, _) = d[cursor..cursor + 6 * n].as_chunks::<6>();
                cursor += 6 * n;
                host.cuts(mover.as_ref(), ends, |cut| {
                    out.push(index as f64);
                    match cut {
                        Cut::Opening { side, lo, hi } => {
                            out.extend_from_slice(&[0.0, side, lo, hi])
                        }
                        Cut::Mitre { side, x, c } => out.extend_from_slice(&[1.0, side, x, c]),
                        Cut::Rail {
                            side,
                            dir,
                            x,
                            mitre,
                            cope,
                        } => out.extend_from_slice(&[2.0, side, x, mitre, cope, dir as f64]),
                    }
                });
                index += 1;
            }
            out.len()
        })
    })
}

// --- guard walls FFI ---

fn write_guard_walls(out: &mut Vec<f64>, walls: &[GuardWall]) -> usize {
    out.clear();
    for w in walls {
        out.extend_from_slice(&[
            w.side as f64,
            w.index as f64,
            w.pos[0],
            w.pos[1],
            w.pos[2],
            w.quat[0],
            w.quat[1],
            w.quat[2],
            w.quat[3],
            w.half_len,
            w.hy,
            w.hz,
        ]);
    }
    out.len()
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_belt_guard_walls() -> usize {
    INPUT.with_borrow(|d| {
        let height = d[0];
        let width = d[1];
        let guard_height = d[2];
        let left_guard = d[3] != 0.0;
        let right_guard = d[4] != 0.0;
        let px = d[5];
        let py = d[6];
        let pz = d[7];
        let rotation_y = d[8];
        let seg_count = d[9] as usize;
        let lt_count = d[10] as usize;
        let rt_count = d[11] as usize;
        let lo_count = d[12] as usize;
        let ro_count = d[13] as usize;
        let mut off = 14;
        let segs = read_segments(&d[off..], seg_count);
        off += seg_count * 2;
        let mut read_pairs = |n: usize| {
            let mut v = Vec::with_capacity(n);
            for _ in 0..n {
                v.push([d[off], d[off + 1]]);
                off += 2;
            }
            v
        };
        let lt = read_pairs(lt_count);
        let rt = read_pairs(rt_count);
        let lo = read_pairs(lo_count);
        let ro = read_pairs(ro_count);
        let walls = belt_guard_walls(
            &segs,
            height,
            width,
            guard_height,
            left_guard,
            right_guard,
            px,
            py,
            pz,
            rotation_y,
            &lt,
            &rt,
            &lo,
            &ro,
        );
        OUTPUT.with_borrow_mut(|out| write_guard_walls(out, &walls))
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_curved_guard_walls() -> usize {
    INPUT.with_borrow(|d| {
        let walls = curved_guard_walls(
            d[0],
            d[1],
            d[2],
            d[3],
            d[4] != 0.0,
            d[5] != 0.0,
            d[6],
            d[7],
            d[8],
            d[9],
            d[10],
        );
        OUTPUT.with_borrow_mut(|out| write_guard_walls(out, &walls))
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_swept_guard_walls() -> usize {
    INPUT.with_borrow(|d| {
        let frame_count = d[8] as usize;
        let frames = read_sweep_frames(&d[9..], frame_count);
        let walls = swept_guard_walls(
            &frames,
            d[0],
            d[1],
            d[2] != 0.0,
            d[3] != 0.0,
            d[4],
            d[5],
            d[6],
            d[7],
        );
        OUTPUT.with_borrow_mut(|out| write_guard_walls(out, &walls))
    })
}

// --- flex path FFI ---

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_flex_polyline(point_count: usize) -> usize {
    INPUT.with_borrow(|d| {
        let mut pts = Vec::with_capacity(point_count);
        for i in 0..point_count {
            pts.push([d[i * 2], d[i * 2 + 1]]);
        }
        let poly = flex_polyline(&pts);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for [x, z] in poly {
                out.push(x);
                out.push(z);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_flex_stations(point_count: usize, n: usize) -> usize {
    INPUT.with_borrow(|d| {
        let mut pts = Vec::with_capacity(point_count);
        for i in 0..point_count {
            pts.push([d[i * 2], d[i * 2 + 1]]);
        }
        let res = flex_stations(&pts, n);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.push(res.pitch);
            out.push(res.max_hinge);
            for [x, z] in res.stations {
                out.push(x);
                out.push(z);
            }
            out.extend_from_slice(&res.headings);
            out.extend_from_slice(&res.turns);
            out.len()
        })
    })
}

// --- guard holes & non-conveyor snap FFI ---

fn write_holes(left: &[[f64; 2]], right: &[[f64; 2]], out: &mut Vec<f64>) -> usize {
    out.clear();
    out.push(left.len() as f64);
    for h in left.iter().chain(right.iter()) {
        out.push(h[0]);
        out.push(h[1]);
    }
    out.len()
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_straight_guard_holes() -> usize {
    INPUT.with_borrow(|d| {
        // [pos3, yaw, hw, slope, rise, l0, l1, r0, r1, left_up, right_up,
        //  gh, guard_plane, hole_radius, hole_panel, reach, has_path, ...path, ...beams(7)]
        let mut cursor = 19;
        let path = (d[18] != 0.0).then(|| {
            let (p, n) = read_path(&d[cursor..]);
            cursor += n;
            p
        });
        let (left, right) = crate::guard_holes::straight_holes_rows(
            [d[0], d[1], d[2]],
            d[3],
            d[4],
            d[5],
            d[6],
            [d[7], d[8]],
            [d[9], d[10]],
            d[11] != 0.0,
            d[12] != 0.0,
            d[13],
            d[14],
            d[15],
            d[16],
            d[17],
            path.as_ref(),
            d[cursor..].as_chunks::<7>().0,
        );
        OUTPUT.with_borrow_mut(|out| write_holes(&left, &right, out))
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_curved_guard_holes() -> usize {
    INPUT.with_borrow(|d| {
        // [pos3, yaw, inner_radius, width, sweep, inner_up, outer_up,
        //  gh, guard_plane, hole_radius, hole_panel, reach, ...beams(7)]
        let (left, right) = crate::guard_holes::curved_holes_rows(
            [d[0], d[1], d[2]],
            d[3],
            d[4],
            d[5],
            d[6],
            d[7] != 0.0,
            d[8] != 0.0,
            d[9],
            d[10],
            d[11],
            d[12],
            d[13],
            d[14..].as_chunks::<7>().0,
        );
        OUTPUT.with_borrow_mut(|out| write_holes(&left, &right, out))
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_flush_on_edges(n_edges: usize, n_faces: usize) -> usize {
    INPUT.with_borrow(|d| {
        // [px, pz, proposed_yaw, target_yaw, threshold, rot_weight, corners, ...edges(6), ...faces(5)]
        let edges_end = 7 + n_edges * 6;
        let edges = d[7..edges_end].as_chunks::<6>().0;
        let faces = d[edges_end..edges_end + n_faces * 5].as_chunks::<5>().0;
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if let Some(res) = crate::snap_features::flush_on_edges(
                d[0],
                d[1],
                d[2],
                d[3],
                d[4],
                d[5],
                d[6] != 0.0,
                edges,
                faces,
            ) {
                out.extend_from_slice(&res);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_surface_rest_pose() -> usize {
    INPUT.with_borrow(|d| {
        let res = crate::snap_features::surface_rest_pose(
            [d[0], d[1], d[2], d[3], d[4], d[5]],
            [d[6], d[7], d[8]],
            [d[9], d[10], d[11]],
            [d[12], d[13], d[14]],
        );
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.extend_from_slice(&res);
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_surface_align_pose(align_axis: i32) -> usize {
    INPUT.with_borrow(|d| {
        let res = crate::snap_features::surface_align_pose(
            [d[0], d[1], d[2], d[3], d[4], d[5]],
            [d[6], d[7], d[8]],
            [d[9], d[10], d[11]],
            align_axis,
            d[12],
        );
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.extend_from_slice(&res);
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_body_overlaps_xz() -> u32 {
    INPUT.with_borrow(|d| {
        u32::from(crate::snap_features::body_overlaps_xz(
            d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9], d[10], d[11], d[12], d[13],
        ))
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_snap_chain() -> usize {
    INPUT.with_borrow(|d| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if let Some(res) = crate::snap_features::snap_chain(
                d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9], d[10], d[11], d[12],
            ) {
                out.extend_from_slice(&res);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_snap_edge_mount() -> usize {
    INPUT.with_borrow(|d| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if let Some(res) = crate::snap_features::snap_edge_mount(
                d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9], d[10], d[11], d[12],
                d[13],
            ) {
                out.extend_from_slice(&res);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_snap_edge_mount_into() -> usize {
    INPUT.with_borrow(|d| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if let Some(res) = crate::snap_features::snap_edge_mount_into(
                d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9], d[10], d[11], d[12],
                d[13], d[14], d[15],
            ) {
                out.extend_from_slice(&res);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_snap_face_mount() -> usize {
    INPUT.with_borrow(|d| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if let Some(res) = crate::snap_features::snap_face_mount(
                d[0],
                d[1],
                d[2],
                d[3],
                d[4],
                d[5],
                [d[6], d[7], d[8], d[9]],
                [d[10], d[11], d[12], d[13], d[14]],
                d[15] != 0.0,
                d[16],
                d[17],
                d[18],
                d[19],
                [d[20], d[21], d[22], d[23], d[24], d[25]],
                d[26] != 0.0,
                d[27],
                d[28],
                d[29],
                d[30],
            ) {
                out.extend_from_slice(&res);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_rail_pick_contact() -> usize {
    INPUT.with_borrow(|d| {
        let res = crate::snap_features::rail_pick_contact(
            d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7],
        );
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.extend_from_slice(&res);
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_seat_on_rail() -> usize {
    INPUT.with_borrow(|d| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if let Some(res) = crate::snap_features::seat_on_rail(
                d[0],
                d[1],
                d[2],
                d[3],
                [d[4], d[5], d[6], d[7]],
                [d[8], d[9], d[10], d[11], d[12]],
                d[13] != 0.0,
                [d[14], d[15], d[16]],
                [d[17], d[18]],
                d[19],
                d[20],
                d[21],
                [d[22], d[23], d[24], d[25]],
                d[26],
                d[27],
            ) {
                out.extend_from_slice(&res);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_snap_track() -> usize {
    INPUT.with_borrow(|d| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if let Some(res) = crate::snap_features::snap_track(
                d[0],
                d[1],
                d[2],
                d[3],
                d[4],
                d[5],
                d[6],
                d[7],
                d[8],
                d[9],
                d[10],
                d[11],
                d[12] != 0.0,
                d[13],
                d[14],
                d[15],
                d[16],
                d[17],
                d[18],
                d[19],
                d[20],
                &d[21..],
            ) {
                out.extend_from_slice(&res);
            }
            out.len()
        })
    })
}

// --- roller grid & structure cuts FFI ---

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_roller_stations() -> usize {
    INPUT.with_borrow(|d| {
        let anchor = (d[7] != 0.0).then_some([d[8], d[9]]);
        let stations = crate::roller_grid::roller_stations(
            d[0],
            d[1],
            d[2],
            d[3],
            d[4],
            d[5],
            d[6],
            anchor,
            d[10] != 0.0,
            d[11] != 0.0,
        );
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.extend_from_slice(&stations);
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_resolve_roller_grids(node_count: usize) -> usize {
    INPUT.with_borrow(|d| {
        let mut cursor = 0usize;
        let mut nodes = Vec::with_capacity(node_count);
        for _ in 0..node_count {
            let is_straight = d[cursor] != 0.0;
            let is_curve = d[cursor + 1] != 0.0;
            let axle_back = d[cursor + 2];
            let axis = [d[cursor + 3], d[cursor + 4]];
            let rise = d[cursor + 5];
            let center = [d[cursor + 6], d[cursor + 7]];
            let end_count = d[cursor + 8] as usize;
            cursor += 9;
            let mut ends = Vec::with_capacity(end_count);
            for _ in 0..end_count {
                ends.push((d[cursor] != 0.0, d[cursor + 1], d[cursor + 2], d[cursor + 3]));
                cursor += 4;
            }
            nodes.push(crate::roller_grid::GridNodeInput {
                is_straight,
                is_curve,
                axle_back,
                axis,
                rise,
                center,
                ends,
            });
        }
        let resolved = crate::roller_grid::resolve_roller_grids(&nodes);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for r in resolved {
                out.push(r.node_index as f64);
                match r.anchor {
                    Some([ax, ay, az]) => {
                        out.push(1.0);
                        out.push(ax);
                        out.push(ay);
                        out.push(az);
                    }
                    None => {
                        out.push(0.0);
                        out.push(0.0);
                        out.push(0.0);
                        out.push(0.0);
                    }
                }
                out.push(if r.nudge_lo { 1.0 } else { 0.0 });
                out.push(if r.nudge_hi { 1.0 } else { 0.0 });
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_structure_connections(platform_count: usize, guest_count: usize) -> usize {
    INPUT.with_borrow(|d| {
        let mut cursor = 0usize;
        let mut platforms = Vec::with_capacity(platform_count);
        for _ in 0..platform_count {
            platforms.push(crate::structure_cuts::PlatformInput {
                px: d[cursor],
                py: d[cursor + 1],
                pz: d[cursor + 2],
                yaw: d[cursor + 3],
                hl: d[cursor + 4],
                hw: d[cursor + 5],
            });
            cursor += 6;
        }
        let mut guests = Vec::with_capacity(guest_count);
        for _ in 0..guest_count {
            let flags = d[cursor + 8] as u32;
            guests.push(crate::structure_cuts::GuestInput {
                px: d[cursor],
                py: d[cursor + 1],
                pz: d[cursor + 2],
                yaw: d[cursor + 3],
                width: d[cursor + 4],
                at: [d[cursor + 5], d[cursor + 6], d[cursor + 7]],
                facing_into: (flags & 1) != 0,
                opens: (flags & 2) != 0,
                notch: (flags & 4) != 0,
                lift: (flags & 8) != 0,
            });
            cursor += 9;
        }
        let (results, lifts) = crate::structure_cuts::compute_structure_connections(&platforms, &guests);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.push(results.len() as f64);
            for r in results {
                out.push(r.host_index as f64);
                for edge in &r.openings {
                    out.push(edge.len() as f64);
                    for &[lo, hi] in edge {
                        out.push(lo);
                        out.push(hi);
                    }
                }
                out.push(r.notches.len() as f64);
                for &[x0, x1, z0, z1] in &r.notches {
                    out.push(x0);
                    out.push(x1);
                    out.push(z0);
                    out.push(z1);
                }
            }
            out.push(lifts.len() as f64);
            for (gi, lift) in lifts {
                out.push(gi as f64);
                out.push(lift);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_cut_post_deltas(delta_count: usize, axis: usize) -> usize {
    INPUT.with_borrow(|d| {
        let delta_end = delta_count * 3;
        let deltas = d[..delta_end].as_chunks::<3>().0;
        let openings = d[delta_end..].as_chunks::<2>().0;
        let (kept, framing) = crate::structure_cuts::cut_post_deltas(deltas, axis, openings);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.push(kept.len() as f64);
            for v in kept {
                out.extend_from_slice(&v);
            }
            out.push(framing.len() as f64);
            for v in framing {
                out.extend_from_slice(&v);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_deck_strip_rects(hl: f64, hw: f64) -> usize {
    INPUT.with_borrow(|d| {
        let notches = d.as_chunks::<4>().0;
        let rects = crate::structure_cuts::deck_strip_rects(hl, hw, notches);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for r in rects {
                out.extend_from_slice(&r);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_straight_guard_openings(length: f64) -> usize {
    INPUT.with_borrow(|d| {
        let rows = d.as_chunks::<3>().0;
        let (left, right) = crate::structure_cuts::straight_guard_openings(rows, length);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.push(left.len() as f64);
            for [a, b] in left {
                out.push(a);
                out.push(b);
            }
            for [a, b] in right {
                out.push(a);
                out.push(b);
            }
            out.len()
        })
    })
}

// --- pallet & rig deck checks FFI ---

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_pallet_pieces(length: f64, width: f64, height: f64) -> usize {
    let pieces = crate::pallet::pallet_pieces(length, width, height);
    OUTPUT.with_borrow_mut(|out| {
        out.clear();
        for p in pieces {
            out.push(f64::from(p.kind));
            out.extend_from_slice(&p.center);
            out.extend_from_slice(&p.half);
        }
        out.len()
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_pallet_collider(length: f64, width: f64, height: f64) -> usize {
    let c = crate::pallet::pallet_collider(length, width, height);
    OUTPUT.with_borrow_mut(|out| {
        out.clear();
        out.push(c.deck_thickness);
        out.push(c.blocks.len() as f64);
        for b in c.blocks {
            out.extend_from_slice(&[b.x, b.z, b.hx, b.hz]);
        }
        out.push(c.runners.len() as f64);
        for r in c.runners {
            out.extend_from_slice(&[
                if r.along_x { 1.0 } else { 0.0 },
                r.at,
                r.half_width,
                r.thickness,
            ]);
        }
        out.len()
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_pallet_fork_entry(
    length: f64,
    width: f64,
    height: f64,
    spread: f64,
    blade_width: f64,
    blade_thickness: f64,
) -> usize {
    let (long_f, short_f) =
        crate::pallet::pallet_fork_entry(length, width, height, spread, blade_width, blade_thickness);
    OUTPUT.with_borrow_mut(|out| {
        out.clear();
        out.extend_from_slice(&[
            if long_f.fits { 1.0 } else { 0.0 },
            long_f.from,
            long_f.to,
            if short_f.fits { 1.0 } else { 0.0 },
            short_f.from,
            short_f.to,
        ]);
        out.len()
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_fitting_spreads(
    length: f64,
    width: f64,
    short_face: u32,
    blade_width: f64,
    blade_thickness: f64,
) -> usize {
    OUTPUT.with_borrow_mut(|out| {
        out.clear();
        if let Some([lo, hi]) = crate::pallet::fitting_spreads(
            length,
            width,
            short_face != 0,
            blade_width,
            blade_thickness,
        ) {
            out.push(lo);
            out.push(hi);
        }
        out.len()
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_clip_box() -> usize {
    INPUT.with_borrow(|d| {
        let res = crate::rig_decks::clip_box(
            [d[0], d[1], d[2]],
            crate::rig_decks::Pose {
                pos: [d[3], d[4], d[5]],
                quat: [d[6], d[7], d[8], d[9]],
            },
            crate::rig_decks::Box3 {
                min: [d[10], d[11], d[12]],
                max: [d[13], d[14], d[15]],
            },
        );
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            if let Some(b) = res {
                out.extend_from_slice(&b.min);
                out.extend_from_slice(&b.max);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_lane_solids(
    deck_count: usize,
    solid_count: usize,
    port_count: usize,
    has_load: u32,
    load_width: f64,
    load_height: f64,
) -> usize {
    use crate::rig_decks::{LaneDeckInput, LanePortInput, LaneSolidInput, Pose};
    INPUT.with_borrow(|d| {
        let mut cursor = 0;
        let mut decks = Vec::with_capacity(deck_count);
        for _ in 0..deck_count {
            decks.push(LaneDeckInput {
                id: d[cursor] as u32,
                pose: Pose {
                    pos: [d[cursor + 1], d[cursor + 2], d[cursor + 3]],
                    quat: [d[cursor + 4], d[cursor + 5], d[cursor + 6], d[cursor + 7]],
                },
                half: [d[cursor + 8], d[cursor + 9], d[cursor + 10]],
                level: d[cursor + 11] != 0.0,
                carrier_id: d[cursor + 12] as u32,
            });
            cursor += 13;
        }
        let mut solids = Vec::with_capacity(solid_count);
        for _ in 0..solid_count {
            solids.push(LaneSolidInput {
                id: d[cursor] as u32,
                pose: Pose {
                    pos: [d[cursor + 1], d[cursor + 2], d[cursor + 3]],
                    quat: [d[cursor + 4], d[cursor + 5], d[cursor + 6], d[cursor + 7]],
                },
                half: [d[cursor + 8], d[cursor + 9], d[cursor + 10]],
                carrier_id: d[cursor + 11] as u32,
            });
            cursor += 12;
        }
        let mut ports = Vec::with_capacity(port_count);
        for _ in 0..port_count {
            ports.push(LanePortInput {
                at: [d[cursor], d[cursor + 1], d[cursor + 2]],
                out: [d[cursor + 3], d[cursor + 4]],
                width: d[cursor + 5],
            });
            cursor += 6;
        }
        let load = (has_load != 0).then_some((load_width, load_height));
        let results = crate::rig_decks::lane_solids(&decks, &solids, &ports, load);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            for r in results {
                let mut flags = 0u32;
                if r.past.is_some() {
                    flags |= 1;
                }
                if r.hang.is_some() {
                    flags |= 2;
                }
                if r.free.is_some() {
                    flags |= 4;
                }
                if r.wall {
                    flags |= 8;
                }
                out.extend_from_slice(&[
                    f64::from(r.solid_id),
                    f64::from(r.deck_id),
                    r.surface_y,
                    r.top_y,
                    r.inset,
                    r.past.unwrap_or(0.0),
                    r.hang.unwrap_or(0.0),
                    r.free.unwrap_or(0.0),
                    f64::from(flags),
                ]);
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_leg_rests(deck_count: usize, legged_count: usize, floor_y: f64) -> usize {
    use crate::structure_cuts::{LegDeckInput, LeggedInput, compute_leg_rests};
    INPUT.with_borrow(|d| {
        let mut cursor = 0;
        let mut decks = Vec::with_capacity(deck_count);
        for _ in 0..deck_count {
            decks.push(LegDeckInput {
                px: d[cursor],
                pz: d[cursor + 1],
                yaw: d[cursor + 2],
                hl: d[cursor + 3],
                hw: d[cursor + 4],
                top: d[cursor + 5],
            });
            cursor += 6;
        }
        let mut legged = Vec::with_capacity(legged_count);
        for _ in 0..legged_count {
            legged.push(LeggedInput {
                px: d[cursor],
                py: d[cursor + 1],
                pz: d[cursor + 2],
                yaw: d[cursor + 3],
                stand: d[cursor + 4],
                cx: d[cursor + 5],
                cz: d[cursor + 6],
                hx: d[cursor + 7],
            });
            cursor += 8;
        }
        let results = compute_leg_rests(&decks, &legged, floor_y);
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.push(results.len() as f64);
            for (idx, rows) in results {
                out.push(idx as f64);
                out.push(rows.len() as f64);
                for r in rows {
                    out.extend_from_slice(&r);
                }
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pg_hull_hits_box(hx: f64, hz: f64) -> u32 {
    INPUT.with_borrow(|d| {
        let pts = d.as_chunks::<2>().0;
        u32::from(crate::building::points_hull_hits_box(pts, hx, hz))
    })
}

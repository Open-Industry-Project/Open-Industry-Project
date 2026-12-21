//! The host supplies a compiled rig once per solve. Every inverse kinematics
//! iteration uses the same forward kinematics as the rest of the simulation.
pub mod clearance;
pub mod ik;
mod jobs;
mod math;
pub mod path;
mod profile;
mod rig;
pub use profile::landing;
pub use rig::{Forward, valid_links};

pub use jobs::JobController;

#[cfg(test)]
mod tests;

#[cfg(target_arch = "wasm32")]
use std::cell::RefCell;
use {ik::*, path::Failure};

#[cfg(target_arch = "wasm32")]
#[derive(Default)]
struct Buffers {
    input: Vec<f64>,
    output: Vec<f64>,
}
#[cfg(target_arch = "wasm32")]
thread_local! {
    static BUFFERS: RefCell<Buffers> = RefCell::default();
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn buffer(n: usize) -> *mut f64 {
    BUFFERS.with_borrow_mut(|b| {
        b.input.resize(n, 0.);
        b.input.as_mut_ptr()
    })
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn result_len() -> usize {
    BUFFERS.with_borrow(|b| b.output.len())
}

#[cfg(target_arch = "wasm32")]
fn run(f: impl FnOnce(&[f64], &mut Vec<f64>)) -> *const f64 {
    BUFFERS.with_borrow_mut(|b| {
        b.output.clear();
        f(&b.input, &mut b.output);
        b.output.as_ptr()
    })
}

fn axis(row: &[f64]) -> Option<Axis> {
    if row[0].is_nan() {
        return None;
    }
    Some(Axis::new(
        index(row[0]),
        row[1..4].try_into().unwrap(),
        row[4..7].try_into().unwrap(),
    ))
}

fn index(number: f64) -> usize {
    if number < 0. {
        usize::MAX
    } else {
        number as usize
    }
}

/// One goal with two optional axes, joint descriptors, input rows and a rig.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn plan(mode: u32, n: usize, links: usize, count: usize) -> *const f64 {
    run(|data, out| {
        assert!(plan_into(data, out, mode, n, links, count));
    })
}

pub fn plan_into(
    data: &[f64],
    out: &mut Vec<f64>,
    mode: u32,
    n: usize,
    links: usize,
    count: usize,
) -> bool {
    let row_count = match mode {
        0 | 1 | 4 => 1,
        2 => count,
        3 => 0,
        5 => 2,
        _ => return false,
    };
    let Some(start) = row_count
        .checked_add(7)
        .and_then(|cols| n.checked_mul(cols))
        .and_then(|len| len.checked_add(21))
    else {
        return false;
    };
    let Some((data, rig)) = data.split_at_checked(start) else {
        return false;
    };
    let Some(mut rig) = rig::Forward::new(rig, links, count, n, data[1]) else {
        return false;
    };
    let goal = Goal {
        target: data[2..5].try_into().unwrap(),
        tolerance: [data[5], data[6]],
        approach: axis(&data[7..14]),
        face: axis(&data[14..21]),
    };
    let (spec, rows) = data[21..].split_at(7 * n);
    let joints = spec
        .as_chunks::<7>()
        .0
        .iter()
        .map(|r| Joint {
            link: index(r[0]),
            turn: r[1] != 0.,
            min: r[2],
            max: r[3],
            axis: [r[4], r[5], r[6]],
        })
        .collect();
    let mut arm = Arm {
        joints,
        end: index(data[0]),
        scale: data[1],
        poses: vec![Pose::default(); links],
        forward: |seed: usize, values: &[f64], poses: &mut [Pose]| {
            rig.solve(seed, values, bytemuck::cast_slice_mut(poses));
        },
    };
    let solved = match mode {
        0 => Some(arm.solve(goal, rows.to_vec(), 0)),
        1 => Some(arm.keeping(goal, rows, 0.)),
        2 => Some(arm.search(goal, rows, count)),
        3 => arm.ready(goal),
        4 => arm.slot(goal, rows),
        5 => {
            match arm.line(goal, &rows[..n], &rows[n..]) {
                Ok(line) => {
                    out.push(line.length);
                    out.extend(line.rate);
                    out.extend(line.rows)
                }
                Err(Failure::Missing) => out.push(-1.),
                Err(Failure::Reach {
                    along,
                    stuck,
                    miss,
                    turn,
                }) => out.extend([-2., along, stuck.map_or(-1., |i| i as f64), miss, turn]),
                Err(Failure::Singular {
                    along,
                    joint,
                    step,
                    spacing,
                }) => out.extend([-3., along, joint as f64, step, spacing]),
                Err(Failure::Configuration { joint, at, want }) => {
                    out.extend([-4., joint as f64, at, want])
                }
            }
            None
        }
        _ => None,
    };
    if let Some(s) = solved {
        out.extend([s.miss, s.turn, s.seed as f64]);
        out.extend(s.values);
    }
    true
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn offset(index: f64) -> *const f64 {
    run(|data, out| out.extend(path::offset(index, data.try_into().unwrap())))
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn path_row(n: usize, t: f64) -> *const f64 {
    run(|data, out| {
        out.resize(n, 0.);
        path::row_at(data, t, out)
    })
}

//! OIP1. Input signals and compiled columns share a little-endian arena.
//! No allocation or host calls are needed during a tick.
#![cfg_attr(all(target_arch = "wasm32", not(feature = "embedded")), no_std)]

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;

#[cfg(target_endian = "big")]
compile_error!("The OIP1 column format requires little endian storage");

type Fault = &'static str;

// The arena starts on an eight-byte boundary. Each section stores the widest
// columns first. Only primitive numeric types with no invalid bit patterns
// are used here.
trait Number: Copy {}
impl Number for f64 {}
impl Number for u32 {}
impl Number for i32 {}
impl Number for u8 {}

struct Columns<'a>(&'a mut [u8]);
impl<'a> Columns<'a> {
    fn take<T: Number>(&mut self, n: usize) -> Result<&'a mut [T], Fault> {
        let bytes = size_of::<T>()
            .checked_mul(n)
            .ok_or("column size overflow")?;
        let (col, tail) = core::mem::take(&mut self.0)
            .split_at_mut_checked(bytes)
            .ok_or("incomplete column")?;
        self.0 = tail;
        // SAFETY: the input is initialized, uniquely borrowed, and checked
        // for size and alignment. No reference to an earlier column overlaps.
        if !col.as_ptr().cast::<T>().is_aligned() {
            return Err("unaligned column");
        }
        Ok(unsafe { core::slice::from_raw_parts_mut(col.as_mut_ptr().cast::<T>(), n) })
    }
}

#[inline]
pub fn approach(start: f64, target: f64, step: f64) -> f64 {
    if !step.is_finite() || !start.is_finite() || !target.is_finite() {
        return start;
    }
    let diff = target - start;
    if diff > step {
        start + step
    } else if diff < -step {
        start - step
    } else {
        target
    }
}

#[inline]
fn signal(values: &[f64], slot: i32) -> Result<f64, Fault> {
    match slot {
        -2 | -1 => Ok(0.0),
        s => values.get(s as usize).copied().ok_or("invalid signal slot"),
    }
}

const TIMED: u8 = 1;
const CYLINDER: u8 = 2;
const GATE: u8 = 4;
const INVERT: u8 = 8;

/// A timed actuator travels in fractions of its stroke. Gates and
/// transfers use joint units per second instead.
#[derive(Clone, Copy, Default)]
pub struct Stroke {
    pub timed: bool,
    pub cylinder: bool,
    pub gate: bool,
    pub stroke: f64,
    pub travel: f64,
    pub retract: f64,
}

pub struct Step {
    pub position: f64,
    pub moving: bool,
    pub crossed: bool,
}

impl Stroke {
    #[inline]
    pub fn advance(&self, position: f64, on: bool, dt: f64) -> Step {
        let target = if !on {
            0.
        } else if self.timed {
            1.
        } else {
            self.stroke
        };
        let start = if !position.is_nan() {
            position
        } else if self.cylinder || self.gate {
            0.
        } else {
            target
        };
        let rate = if self.cylinder && !on {
            self.retract
        } else {
            self.travel
        };
        let delta = if self.timed { dt / rate } else { rate * dt };
        let next = approach(start, target, delta.abs());
        Step {
            position: next,
            moving: next != target && next != start,
            crossed: self.cylinder && (start == 1.) != (next == 1.),
        }
    }
}

fn strokes(
    c: &mut Columns,
    signals: &[f64],
    n: usize,
    rows: usize,
    count: usize,
    dt: f64,
) -> Result<u32, Fault> {
    let position = c.take::<f64>(n)?;
    let stroke = c.take::<f64>(n)?;
    let travel = c.take::<f64>(n)?;
    let retract = c.take::<f64>(n)?;
    let queue = c.take::<u32>(n)?;
    let owner = c.take::<u32>(n)?;
    let slot = c.take::<i32>(n)?;
    let edges = c.take::<u32>(n + 1)?;
    let flags = c.take::<u8>(n)?;
    let moving = c.take::<u8>(n)?;
    let command = c.take::<u8>(n)?;
    let latch = c.take::<u8>(n)?;
    let dirty = c.take::<u8>(rows)?;
    let mut crossed = 0;
    let mut keep = 0;
    for j in 0..count {
        let i = queue[j] as usize;
        if i >= n {
            return Err("invalid actuator row");
        }
        let row = owner[i] as usize;
        if row >= rows {
            return Err("invalid instruction row");
        }
        let mode = flags[i];
        if dirty[row] != 0 {
            command[i] = if slot[i] == -2 {
                latch[i]
            } else {
                let input = signal(signals, slot[i])? != 0.0;
                (input != (mode & INVERT != 0)) as u8
            };
            if mode & GATE == 0 {
                latch[i] = command[i];
            }
        }
        dirty[row] = 1;
        let stroke = Stroke {
            timed: mode & TIMED != 0,
            cylinder: mode & CYLINDER != 0,
            gate: mode & GATE != 0,
            stroke: stroke[i],
            travel: travel[i],
            retract: retract[i],
        };
        let step = stroke.advance(position[i], command[i] != 0, dt);
        position[i] = step.position;
        if step.crossed {
            crossed += 1;
            edges[crossed] = row as u32;
        }
        if step.moving {
            queue[keep] = i as u32;
            keep += 1;
        } else {
            moving[i] = 0;
        }
    }
    edges[0] = crossed as u32;
    Ok(keep as u32)
}

pub fn ramp(mut speed: f64, mut target: f64, rated: f64, accel: f64, decel: f64, dt: f64) -> f64 {
    if speed * target < 0.0 {
        if decel > 0.0 {
            target = 0.0;
        } else {
            speed = 0.0;
        }
    }
    let time = if target.abs() > speed.abs() {
        accel
    } else {
        decel
    };
    if time > 0.0 && rated > 0.0 {
        approach(speed, target, ((rated / time) * dt).abs())
    } else {
        target
    }
}

fn drives(c: &mut Columns, signals: &[f64], n: usize, count: usize, dt: f64) -> Result<u32, Fault> {
    let authored = c.take::<f64>(n)?;
    let rated = c.take::<f64>(n)?;
    let accel = c.take::<f64>(n)?;
    let decel = c.take::<f64>(n)?;
    let unit = c.take::<f64>(n)?;
    let speed = c.take::<f64>(n)?;
    let setpoint = c.take::<i32>(n)?;
    let gate = c.take::<i32>(n)?;
    let queue = c.take::<u32>(n)?;
    let sampled = c.take::<u32>(n)?;
    let active = c.take::<u8>(n)?;
    let mut keep = 0;
    for j in 0..count {
        let i = queue[j] as usize;
        if i >= n {
            return Err("invalid drive row");
        }
        let mut target = if setpoint[i] == -2 {
            authored[i]
        } else {
            signal(signals, setpoint[i])? * unit[i]
        };
        if gate[i] != -2 && signal(signals, gate[i])? == 0.0 {
            target = 0.0;
        }
        let mut start = speed[i];
        if start.is_nan() {
            start = if setpoint[i] == -2 && gate[i] == -2 {
                target
            } else {
                0.0
            };
        }
        speed[i] = if target.is_finite() {
            ramp(start, target, rated[i], accel[i], decel[i], dt)
        } else {
            start
        };
        sampled[j] = i as u32;
        active[i] = (target.is_finite() && speed[i] != target) as u8;
        if active[i] != 0 {
            queue[keep] = i as u32;
            keep += 1;
        }
    }
    Ok(keep as u32)
}

/// Advance one command image. Return the number of unfinished strokes and ramps.
pub fn advance(data: &mut [u64], config: [u32; 6], dt: f64) -> Result<(u32, u32), Fault> {
    let [inputs, motion, rows, drive, strokes_due, drives_due] = config.map(|v| v as usize);
    if !(dt.is_finite() && dt > 0.0) {
        return Err("invalid timestep");
    }
    if strokes_due > motion || drives_due > drive {
        return Err("invalid work count");
    }
    // SAFETY: all bits of the incoming words are initialized. The byte slice
    // owns the exclusive borrow until both disjoint sections finish.
    let len = size_of_val(data);
    let bytes = unsafe { core::slice::from_raw_parts_mut(data.as_mut_ptr().cast::<u8>(), len) };
    let mut c = Columns(bytes);
    let values = c.take::<f64>(inputs)?;
    let a = strokes(&mut c, values, motion, rows, strokes_due, dt)?;
    c.take::<u8>(c.0.len() % 8)?;
    let b = drives(&mut c, values, drive, drives_due, dt)?;
    if c.0.len() >= 8 {
        return Err("unexpected columns");
    }
    Ok((a, b))
}

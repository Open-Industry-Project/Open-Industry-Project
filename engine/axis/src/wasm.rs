//! A program owns one instance. Reuse the output record across every block call.
use super::{Channels, Input, Limits};
use std::cell::RefCell;

#[derive(Default)]
struct Host {
    channels: Channels,
    output: [f64; 11],
    snapshot: Vec<u8>,
}

thread_local! {
    static HOST: RefCell<Host> = RefCell::default();
}

#[unsafe(no_mangle)]
pub extern "C" fn axis_call(
    base: u32,
    cmd: i32,
    position: f64,
    velocity: f64,
    acc: f64,
    dec: f64,
    buffer: i32,
    on: i32,
    high: f64,
    low: f64,
    limit_dec: f64,
    now: f64,
) -> *const f64 {
    HOST.with_borrow_mut(|host| {
        let input = Input {
            cmd,
            position,
            velocity,
            acc,
            dec,
            buffered: buffer != 0,
        };
        let limits = Limits::new(on != 0, high, low, limit_dec);
        let Ok(out) = host.channels.call(base, now, input, limits) else {
            return std::ptr::null();
        };
        let [id, current, done, lo, hi] = out.ids.map(f64::from);
        host.output = [
            id,
            current,
            done,
            lo,
            hi,
            out.state.into(),
            out.x,
            out.v,
            out.error.into(),
            out.powered.into(),
            out.homed.into(),
        ];
        host.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn axis_capture() -> usize {
    HOST.with_borrow_mut(|host| {
        host.snapshot = host.channels.capture();
        host.snapshot.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn axis_buffer(size: usize) -> *mut u8 {
    HOST.with_borrow_mut(|host| {
        host.snapshot.resize(size, 0);
        host.snapshot.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn axis_restore() -> bool {
    HOST.with_borrow_mut(|host| host.channels.restore(&host.snapshot).is_ok())
}

thread_local! {
    static MOTION_BUF: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_buf(len: usize) -> *mut f64 {
    MOTION_BUF.with_borrow_mut(|b| {
        b.resize(len, 0.0);
        b.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_ptr() -> *const f64 {
    MOTION_BUF.with_borrow(|b| b.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_len() -> usize {
    MOTION_BUF.with_borrow(|b| b.len())
}

fn with_axis(f: impl FnOnce(&mut super::motion_axis::MotionAxis) -> i32) -> i32 {
    MOTION_BUF.with_borrow_mut(|buf| {
        let Some(mut ax) = super::motion_axis::MotionAxis::from_flat(buf) else {
            return -super::motion_axis::ERR_BAD_DYNAMICS;
        };
        let res = f(&mut ax);
        ax.write_flat(buf);
        res
    })
}

fn dyn_from(vel: f64, acc: f64, dec: f64, flags: u32) -> super::motion_axis::MoveDynamics {
    use super::motion_axis::{FLAG_BUFFERED, FLAG_HAS_ACCEL, FLAG_HAS_DECEL, MoveDynamics};
    MoveDynamics {
        velocity: vel,
        accel: (flags & FLAG_HAS_ACCEL != 0).then_some(acc),
        decel: (flags & FLAG_HAS_DECEL != 0).then_some(dec),
        buffered: flags & FLAG_BUFFERED != 0,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_power(on: u32) {
    with_axis(|ax| {
        ax.power(on != 0);
        0
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_reset() -> i32 {
    with_axis(|ax| ax.reset())
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_move_absolute(pos: f64, vel: f64, acc: f64, dec: f64, flags: u32, dir: u32) -> i32 {
    let d = dyn_from(vel, acc, dec, flags);
    let direction = super::motion_axis::ModuloDirection::from_u8(dir as u8);
    with_axis(|ax| ax.move_absolute(pos, d, direction))
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_move_relative(dist: f64, vel: f64, acc: f64, dec: f64, flags: u32) -> i32 {
    let d = dyn_from(vel, acc, dec, flags);
    with_axis(|ax| ax.move_relative(dist, d))
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_move_velocity(vel: f64, acc: f64, dec: f64, flags: u32) -> i32 {
    let d = dyn_from(1.0, acc, dec, flags);
    with_axis(|ax| ax.move_velocity(vel, d))
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_follow(setpoint: f64) -> i32 {
    with_axis(|ax| ax.follow(setpoint))
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_halt(decel: f64, has_decel: u32) -> i32 {
    with_axis(|ax| ax.halt((has_decel != 0).then_some(decel)))
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_stop(decel: f64, has_decel: u32) -> i32 {
    with_axis(|ax| ax.stop((has_decel != 0).then_some(decel)))
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_release_stop() {
    with_axis(|ax| {
        ax.release_stop();
        0
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_home(position: f64) -> i32 {
    with_axis(|ax| ax.home(position))
}

#[unsafe(no_mangle)]
pub extern "C" fn ma_step(dt: f64) {
    with_axis(|ax| {
        ax.step(dt);
        0
    });
}

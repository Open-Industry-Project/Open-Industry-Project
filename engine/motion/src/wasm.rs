//! The first link-sized slot is scratch space for the machine root or a
//! single local query. Parent-ordered links, world poses and optional aim
//! targets follow. The host grows the memory between calls.
use super::rig::{self, Link, Pose};
use core::arch::wasm32;

const _: () = {
    assert!(size_of::<Link>() == 17 * 8);
    assert!(size_of::<Pose>() == 7 * 8);
};

unsafe extern "C" {
    static __heap_base: u8;
}

#[unsafe(no_mangle)]
pub extern "C" fn rig_base() -> usize {
    core::ptr::addr_of!(__heap_base) as usize
}

fn start(rows: usize, targets: usize) -> Option<*mut Link> {
    let base = rig_base();
    let available = wasm32::memory_size(0)
        .saturating_mul(65536)
        .saturating_sub(base);
    if rows > isize::MAX as usize / (28 * 8) || 8 * (17 + 24 * rows + 3 * targets) > available {
        return None;
    }
    Some(base as *mut Link)
}

#[unsafe(no_mangle)]
pub extern "C" fn rig_local(incline: f64) -> bool {
    let Some(slot) = start(0, 0) else {
        return false;
    };
    // SAFETY: the initialized header holds one Link. Read it before replacing its pose.
    unsafe {
        let link = slot.read();
        slot.cast::<Pose>().write(link.local_on_incline(incline));
    }
    true
}

#[unsafe(no_mangle)]
pub extern "C" fn rig_aim() -> bool {
    let Some(slot) = start(0, 0) else {
        return false;
    };
    // SAFETY: these thirteen input words and four output words fit the checked header.
    unsafe {
        let p = slot.cast::<[f64; 3]>();
        let q = rig::aim(
            p.read(),
            p.add(1).read(),
            p.add(2).read(),
            p.add(3).cast::<[f64; 4]>().read(),
        );
        p.cast::<[f64; 4]>().write(q);
    }
    true
}

#[unsafe(no_mangle)]
pub extern "C" fn rig_solve(n: usize, scale: f64, incline: f64, flags: u32) -> bool {
    let aim = if flags & 1 != 0 { n } else { 0 };
    let Some(slot) = start(n, aim) else {
        return false;
    };
    // SAFETY: no allocator, imports, threads or re-entry. The aligned spans
    // above the stack are initialized, disjoint and contain only numbers.
    let (root, plan, out, targets) = unsafe {
        let spec = slot.add(1);
        let poses = spec.add(n).cast::<Pose>();
        let aim_at = poses.add(n).cast::<rig::Vector>();
        (
            (flags & 2 != 0).then(|| slot.cast::<Pose>().read()),
            core::slice::from_raw_parts(spec, n),
            core::slice::from_raw_parts_mut(poses, n),
            core::slice::from_raw_parts_mut(aim_at, aim),
        )
    };
    rig::solve(plan, out, targets, scale, incline, root);
    true
}

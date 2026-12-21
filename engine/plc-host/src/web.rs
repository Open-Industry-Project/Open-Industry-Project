//! A browser executes compiler-produced modules in isolated WebAssembly memories.
//! Only the controller's arena crosses the boundary at each task release.
use crate::{Modules, desktop::ControllerMemory};
use std::io::{Error, Result};

#[link(wasm_import_module = "controller")]
unsafe extern "C" {
    fn create(bytes: usize, slots: usize, used: usize) -> u32;
    fn install(id: u32, slot: i32, bytes: *const u8, len: usize) -> i32;
    fn release(id: u32, arena: *mut u8, base: u32, clock: f64, task: i32) -> bool;
    fn trap(id: u32, bytes: *mut u8, capacity: usize) -> usize;
    fn forces(id: u32, slot: u32, bytes: *const u8, len: usize) -> bool;
    fn motion(id: u32, source: u32);
    fn reset_motion(id: u32);
    fn capture_motion(id: u32, dst: *mut u8, cap: usize) -> i32;
    fn restore_motion(id: u32, src: *const u8, len: usize) -> bool;
    fn dispose(id: u32);
}

#[cfg(not(feature = "embedded"))]
pub(crate) mod direct {
    #[link(wasm_import_module = "controller")]
    unsafe extern "C" {
        fn install_held(id: u32, slot: i32, bytes: *const u8, len: usize) -> i32;
        fn set_holding(id: u32, on: i32);
        fn apply_forces(id: u32);
        fn read_mem(id: u32, offset: u32, dst: *mut u8, len: usize);
        fn write_mem(id: u32, offset: u32, src: *const u8, len: usize);
        fn motion_active(id: u32) -> i32;
    }

    pub fn create_ctrl(bytes: usize, slots: usize, used: usize) -> u32 {
        unsafe { super::create(bytes, slots, used) }
    }
    pub fn install_plain(id: u32, slot: i32, bytes: &[u8]) -> i32 {
        unsafe { super::install(id, slot, bytes.as_ptr(), bytes.len()) }
    }
    pub fn install_held_body(id: u32, slot: i32, bytes: &[u8]) -> i32 {
        unsafe { install_held(id, slot, bytes.as_ptr(), bytes.len()) }
    }
    pub fn set_held(id: u32, on: bool) {
        unsafe { set_holding(id, i32::from(on)) }
    }
    pub fn install_force_module(id: u32, slot: u32, bytes: &[u8]) -> bool {
        unsafe { super::forces(id, slot, bytes.as_ptr(), bytes.len()) }
    }
    pub fn apply_held_forces(id: u32) {
        unsafe { apply_forces(id) }
    }
    pub fn release_in_place(id: u32, base: u32, clock: f64, task: i32) -> bool {
        unsafe { super::release(id, std::ptr::null_mut(), base, clock, task) }
    }
    pub fn read_trap(id: u32) -> String {
        let mut bytes = [0u8; 1024];
        let size = unsafe { super::trap(id, bytes.as_mut_ptr(), bytes.len()) };
        bytes
            .get(..size)
            .and_then(|s| std::str::from_utf8(s).ok())
            .filter(|s| !s.is_empty())
            .unwrap_or("PLC task trapped")
            .to_owned()
    }
    pub fn read_arena(id: u32, offset: u32, dst: &mut [u8]) {
        if !dst.is_empty() {
            unsafe { read_mem(id, offset, dst.as_mut_ptr(), dst.len()) }
        }
    }
    pub fn write_arena(id: u32, offset: u32, src: &[u8]) {
        if !src.is_empty() {
            unsafe { write_mem(id, offset, src.as_ptr(), src.len()) }
        }
    }
    pub fn is_motion_active(id: u32) -> bool {
        unsafe { motion_active(id) != 0 }
    }
    pub fn clear_motion(id: u32) {
        unsafe { super::reset_motion(id) }
    }
    pub fn capture_motion_bytes(id: u32) -> Option<Vec<u8>> {
        let len = unsafe { super::capture_motion(id, std::ptr::null_mut(), 0) };
        if len < 0 {
            return None;
        }
        let mut buf = vec![0u8; len as usize];
        if !buf.is_empty() {
            unsafe { super::capture_motion(id, buf.as_mut_ptr(), buf.len()) };
        }
        Some(buf)
    }
    pub fn restore_motion_bytes(id: u32, data: &[u8]) -> bool {
        unsafe { super::restore_motion(id, data.as_ptr(), data.len()) }
    }
    pub fn dispose_ctrl(id: u32) {
        unsafe { super::dispose(id) }
    }
}

pub struct Program {
    id: u32,
    arena: Vec<u8>,
    uses_motion: bool,
}

impl Program {
    pub fn live(modules: Modules<'_>) -> Result<Self> {
        let len = modules.memory_bytes;
        let last = modules
            .blocks
            .iter()
            .map(|(slot, _)| *slot)
            .max()
            .unwrap_or(0);
        if !(1..=len).contains(&modules.image_bytes) || !len.is_multiple_of(65536) || last >= 65536
        {
            return Err(Error::other("Invalid PLC memory or block count"));
        }
        let id = unsafe { create(len, (last as usize + 4).max(16), modules.image_bytes) };
        if id == 0 {
            return Err(Error::other("Cannot allocate PLC memory"));
        }
        let mut program = Self {
            id,
            arena: vec![0; len],
            uses_motion: false,
        };
        let blocks = modules
            .blocks
            .into_iter()
            .map(|(slot, bytes)| (slot as i32, bytes));
        for (slot, bytes) in blocks.chain([(-1, modules.main)]) {
            match unsafe { install(id, slot, bytes.as_ptr(), bytes.len()) } {
                0 => (),
                1 => program.uses_motion = true,
                _ => return Err(Error::other("Cannot instantiate PLC module")),
            }
        }
        Ok(program)
    }

    pub fn arena(&self) -> &[u8] {
        &self.arena
    }
    pub fn arena_mut(&mut self) -> &mut [u8] {
        &mut self.arena
    }
    pub fn uses_motion(&self) -> bool {
        self.uses_motion
    }

    pub fn share_motion(&mut self, source: &Self) {
        unsafe { motion(self.id, source.id) }
    }

    pub fn reset_motion(&mut self) {
        unsafe { reset_motion(self.id) }
    }

    pub fn capture_motion(&self) -> Vec<u8> {
        let len = unsafe { capture_motion(self.id, std::ptr::null_mut(), 0) };
        if len <= 0 {
            return Vec::new();
        }
        let mut buf = vec![0u8; len as usize];
        unsafe { capture_motion(self.id, buf.as_mut_ptr(), buf.len()) };
        buf
    }

    pub fn restore_motion(&mut self, data: &[u8]) -> Result<()> {
        if data.is_empty() {
            self.reset_motion();
            return Ok(());
        }
        if unsafe { restore_motion(self.id, data.as_ptr(), data.len()) } {
            Ok(())
        } else {
            Err(Error::other("Cannot restore PLC motion state"))
        }
    }

    pub fn bind_forces(&mut self, state: &ControllerMemory, slot: u32) -> Result<()> {
        state.binding.set(Some((self.id, slot)));
        Ok(())
    }

    pub fn release_resident(&mut self, base: u32, clock: f64, task: i32) -> Result<()> {
        if unsafe { release(self.id, self.arena.as_mut_ptr(), base, clock, task) } {
            Ok(())
        } else {
            let cause = || {
                let mut bytes = [0u8; 1024];
                let size = unsafe { trap(self.id, bytes.as_mut_ptr(), bytes.len()) };
                bytes
                    .get(..size)
                    .and_then(|s| std::str::from_utf8(s).ok())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("PLC task trapped")
                    .to_owned()
            };
            let description = match crate::ScanFault::from_trap(&mut self.arena) {
                Some(fault) => fault.describe(cause),
                None => cause(),
            };
            Err(Error::other(description))
        }
    }
}

impl Drop for Program {
    fn drop(&mut self) {
        unsafe { dispose(self.id) }
    }
}

pub(super) fn install_forces(id: u32, slot: u32, words: &[u32]) -> Result<()> {
    let mut bytes = Vec::new();
    oip_runtime::plc::forces::emit(words.as_chunks().0, &mut bytes);
    if unsafe { forces(id, slot, bytes.as_ptr(), bytes.len()) } {
        Ok(())
    } else {
        Err(Error::other("Cannot install PLC force bindings"))
    }
}

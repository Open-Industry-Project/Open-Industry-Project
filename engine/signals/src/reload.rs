//! Plan edits from the host's resolved package, placement and component data.
//! All names and row indexes are local to one comparison.
mod components;
mod logic;
mod package;
pub use package::retains_placement;

pub fn plan(mode: u32, data: &mut [f64]) -> i32 {
    match mode {
        1..=3 => components::plan(mode, data),
        4 => logic::migrate(data),
        5 => package::package(data),
        6 => package::links(data),
        7 => package::placement(data),
        _ => -1,
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use std::cell::RefCell;

    thread_local! {
        static DATA: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn reload_buffer(words: usize) -> *mut f64 {
        DATA.with_borrow_mut(|data| {
            data.resize(words, 0.);
            data.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn reload_plan(mode: u32) -> i32 {
        DATA.with_borrow_mut(|data| super::plan(mode, data))
    }
}

//! One fixed layout per signal image. Keep subscription lists in separate
//! instances so their growth cannot detach the columns borrowed by readers.

// Wasm has a single table per module instance. The native host keeps one
// table per owner. Export the same scalar methods on both targets.
macro_rules! signal_methods {
    ($ty:ident, $cell:ident, $(
        fn $name:ident(&mut $this:ident $(, $arg:ident: $kind:ty)* $(,)?) $(-> $result:ty)? $body:block
    )*) => {
        #[allow(clippy::too_many_arguments, reason = "Mirrors the scalar Wasm exports")]
        impl $ty {
            $(pub fn $name(&mut $this $(, $arg: $kind)*) $(-> $result)? $body)*
        }
        #[cfg(any(target_arch = "wasm32", test))]
        thread_local! { static $cell: std::cell::RefCell<$ty> = Default::default(); }
        $(
            #[cfg(any(target_arch = "wasm32", test))]
            #[unsafe(no_mangle)]
            pub extern "C" fn $name($($arg: $kind),*) $(-> $result)? {
                $cell.with_borrow_mut(|state| state.$name($($arg),*))
            }
        )*
    };
}

pub mod builtin;
mod builtin_agv;
mod builtin_dispenser;
mod builtin_feed;
mod builtin_gantry;
mod builtin_wrapper;
pub mod devices;
mod magazine;
mod math;
mod network;
mod reactions;
pub mod reload;
pub mod schedule;
mod subscriptions;
mod travel;
pub use magazine::Magazine;
pub use network::Network;
pub use reactions::Reactions;
use std::cell::RefCell;
pub use subscriptions::Subscriptions;
pub use travel::Travel;

// The host retains the string values and sets this flag on a text change.
const TEXT_CHANGED: u8 = 4;

/// Fixed columns live in the host's numeric buffers on desktop and in Wasm
/// memory in the browser. The same edge comparison updates both in place.
#[derive(Default)]
pub struct SignalColumns {
    revision: u64,
}

impl SignalColumns {
    pub fn revision(&self) -> f64 {
        self.revision as f64
    }

    // Readers and snapshots use Object.is semantics. A sign change in a
    // zero sample can reach retained state even if both values compare equal.
    pub fn write(
        &mut self,
        kinds: &mut [u8],
        numbers: &mut [f64],
        slot: usize,
        kind: u8,
        value: f64,
    ) -> bool {
        let old = numbers[slot];
        let different = kinds[slot] != kind
            || (old.to_bits() != value.to_bits() && !(old.is_nan() && value.is_nan()));
        if different {
            kinds[slot] = kind & !TEXT_CHANGED;
            numbers[slot] = value;
            self.revision += 1;
        }
        different
    }

    /// A part can skip a step. Only visit slots that a writer changed.
    pub fn scatter(
        &mut self,
        kinds: &mut [u8],
        numbers: &mut [f64],
        pending_kinds: &[u8],
        pending_numbers: &[f64],
        slots: &[u32],
        count: usize,
    ) -> bool {
        let Some(writes) = slots.get(..count) else {
            return false;
        };
        let size = kinds
            .len()
            .min(numbers.len())
            .min(pending_kinds.len())
            .min(pending_numbers.len());
        for &slot in writes {
            let i = slot as usize;
            if i >= size {
                return false;
            }
            self.write(kinds, numbers, i, pending_kinds[i], pending_numbers[i]);
        }
        true
    }

    pub fn latch(
        &mut self,
        kinds: &mut [u8],
        numbers: &mut [f64],
        pending_kinds: &[u8],
        pending_numbers: &[f64],
        changed: &mut [u32],
        initial: bool,
    ) -> usize {
        let mut count = 0;
        for i in 0..kinds.len() {
            if self.write(kinds, numbers, i, pending_kinds[i], pending_numbers[i]) || initial {
                changed[count] = i as u32;
                count += 1;
            }
        }
        count
    }
}

#[derive(Default)]
struct Image {
    kinds: Vec<u8>,
    numbers: Vec<f64>,
    pending_kinds: Vec<u8>,
    pending_numbers: Vec<f64>,
    changed: Vec<u32>,
    columns: SignalColumns,
}

impl Image {
    fn new(n: usize) -> Self {
        Self {
            kinds: vec![0; n],
            numbers: vec![0.; n],
            pending_kinds: vec![0; n],
            pending_numbers: vec![0.; n],
            changed: vec![0; n],
            columns: SignalColumns::default(),
        }
    }

    fn latch(&mut self, initial: bool) {
        self.changed.resize(self.kinds.len(), 0);
        let count = self.columns.latch(
            &mut self.kinds,
            &mut self.numbers,
            &self.pending_kinds,
            &self.pending_numbers,
            &mut self.changed,
            initial,
        );
        self.changed.truncate(count);
    }
}

thread_local! {
    static IMAGE: RefCell<Image> = RefCell::new(Image::default());
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn init(n: usize) {
    IMAGE.with_borrow_mut(|image| *image = Image::new(n));
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn kinds() -> *mut u8 {
    IMAGE.with_borrow_mut(|image| image.kinds.as_mut_ptr())
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn numbers() -> *mut f64 {
    IMAGE.with_borrow_mut(|image| image.numbers.as_mut_ptr())
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pending_kinds() -> *mut u8 {
    IMAGE.with_borrow_mut(|image| image.pending_kinds.as_mut_ptr())
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pending_numbers() -> *mut f64 {
    IMAGE.with_borrow_mut(|image| image.pending_numbers.as_mut_ptr())
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn changed() -> *const u32 {
    IMAGE.with_borrow(|image| image.changed.as_ptr())
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn revision() -> f64 {
    IMAGE.with_borrow(|image| image.columns.revision())
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn write(slot: usize, kind: u8, value: f64) {
    IMAGE.with_borrow_mut(|image| {
        image
            .columns
            .write(&mut image.kinds, &mut image.numbers, slot, kind, value);
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn scatter(count: usize) -> bool {
    IMAGE.with_borrow_mut(|image| {
        image.columns.scatter(
            &mut image.kinds,
            &mut image.numbers,
            &image.pending_kinds,
            &image.pending_numbers,
            &image.changed,
            count,
        )
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn latch(initial: bool) -> usize {
    IMAGE.with_borrow_mut(|image| {
        image.latch(initial);
        let count = image.changed.len();
        // The host reuses this fixed column as the next sparse write list.
        image.changed.resize(image.kinds.len(), 0);
        count
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_tables_are_private_to_each_owner() {
        let mut first = Reactions::default();
        let mut second = Reactions::default();
        let a = first.reaction_create();
        let b = second.reaction_create();
        assert_eq!(a, b);
        first.reaction_note(a, true, true, false, false);
        second.reaction_note(b, true, false, false, false);
        assert!(!first.reaction_stable(a, true, true, false, true));
        assert!(second.reaction_stable(b, true, true, false, true));
        first.reaction_release(a);
        assert_eq!(first.reaction_create(), a);
        assert_eq!(second.reaction_park(b, false, false, true), 1);

        let mut travel = Travel::default();
        let mut other = Travel::default();
        let a = travel.travel_create(2., 0., 1., 1., false);
        let b = other.travel_create(5., 0., -1., 1., false);
        assert_eq!(a, b);
        assert!(travel.travel_advance(a, 1.));
        assert_eq!(travel.travel_odo(a), 3.);
        assert_eq!(other.travel_odo(b), 5.);

        let mut readers = Subscriptions::default();
        readers.watch(2, 19);
        readers.watch(2, 6);
        assert_eq!(readers.matching(2, &mut []), 2);
        let mut out = [0; 2];
        assert_eq!(readers.matching(2, &mut out), 2);
        readers.forget(19);
        assert_eq!(out, [19, 6]);
    }

    #[test]
    fn native_network_replays_utf16_channels_into_an_independent_branch() {
        let mut live = Network::default();
        let mut copy = Network::default();
        for net in [&mut live, &mut copy] {
            net.net_init(2);
            net.net_link(0, 1, 30., 3);
        }
        let text = [0xd83d, 0xde80, 0, 0xd800];
        live.set_text(&text);
        live.net_sample(0, 3, 0.);
        let saved = live.snapshot();
        assert!(copy.restore_bytes(&saved));
        assert_eq!(copy.snapshot(), saved);
        copy.net_advance(0.03);
        copy.net_sample(0, 0, 0.);
        let mut chars = [0; 4];
        copy.get_text(0, &mut chars);
        assert_eq!(chars, text);
        assert_eq!(live.net_value(0), 0.);
    }

    #[test]
    fn native_magazine_writes_the_commands_for_the_supplied_grips() {
        let mut magazine = Magazine::from_places(&[1., 2., 3., 1., 3., 3.]);
        magazine.magazine_configure(false, 2., 1., 1., 0.25, 1., 0., 0.);
        let mut closed = [0; 2];
        let mut points = [0.; 6];
        assert_eq!(
            magazine.step_columns(0.25, 0., false, false, &[1, 0], &mut closed, &mut points),
            -1
        );
        assert_eq!(&points[..3], &[1., 2., 3.]);
        let mut state = [0.; 8];
        magazine.state(&mut state);
        assert_eq!(state[0], 1.);
        assert_eq!(state[6], 0.);
    }

    #[test]
    fn edge_changes_match_snapshot_revisions() {
        let mut image = Image::new(5);
        image.pending_kinds.copy_from_slice(&[2, 2, 1, 3, 0]);
        image
            .pending_numbers
            .copy_from_slice(&[0., f64::NAN, 1., 0., 0.]);
        image.latch(true);
        assert_eq!(image.changed, [0, 1, 2, 3, 4]);
        let revision = image.columns.revision;
        image.pending_numbers[0] = -0.;
        image.pending_kinds[2] = 2;
        image.pending_kinds[3] |= TEXT_CHANGED;
        image.latch(false);
        assert_eq!(image.changed, [0, 2, 3]);
        assert_eq!(image.kinds, [2, 2, 2, 3, 0]);
        assert_eq!(image.numbers[0].to_bits(), (-0_f64).to_bits());
        assert_eq!(image.columns.revision, revision + 3);
        image.pending_kinds[3] = 3;
        image.latch(false);
        assert!(image.changed.is_empty());
        assert_eq!(image.columns.revision, revision + 3);
    }
}

//! Compile placement instructions into meshes and build shared SDK shapes.

// The compiler and executor use the same tables of words.
macro_rules! words {
    ($name:ident: $($word:ident),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        #[repr(u32)]
        pub enum $name { $($word),+ }

        impl $name {
            pub fn decode(word: u32) -> Option<Self> {
                const TABLE: &[$name] = &[$($name::$word),+];
                TABLE.get(word as usize).copied()
            }
        }
    };
}
// The scalar prefix has the numbering of the scan instructions in
// engine/signals/src/devices/logic.rs.
words! { Op:
    Input, Driven, Copy, Not, Add, Sub, Mul, Div, Lt, Le, Gt, Ge, Eq, Ne, And, Or, Select,
    Rising, Falling, Timer, Set, Output, DeltaTime, Abs, Min, Max, Clamp, Approach, Sqrt, Sin, Cos,
    Neg, Floor, Ceil, Tan, Atan2, Hypot, Mod,
    GridCount, GridPitch, GridPoint, ButtHead, ButtTail, Emit, Jump, Unless,
    Element, Load, Store,
}
// What an Emit instruction adds to a mesh. Place and End move what is drawn between them.
words! { Command:
    Box, Lathe, Vertex, Triangle, Quad, Instance, Sweep, Loft, Extrude, Transform,
    BevelBox, Place, End,
}

// A skewed bed covering all 8192 stations takes about 2.5 million instructions.
pub const MAX_STEPS: u32 = 4_000_000;
pub const MAX_COMMAND_ARGS: usize = 1024;
pub const MAX_MESHES: usize = 64;
pub const MAX_VERTICES: usize = 200_000;
/// The largest rack draws 438,000 vertices in four meshes.
pub const MAX_TOTAL_VERTICES: usize = 4 * MAX_VERTICES;

mod scalar;
pub use scalar::{exact, stored};

#[cfg(feature = "runtime")]
mod executor;
#[cfg(feature = "runtime")]
mod math;
#[cfg(all(test, feature = "runtime"))]
mod tests;
#[cfg(feature = "runtime")]
pub(crate) use executor::run;
#[cfg(feature = "runtime")]
mod belt;
#[cfg(feature = "runtime")]
mod builder;
#[cfg(feature = "runtime")]
mod csg;
#[cfg(feature = "runtime")]
mod extrude;
#[cfg(feature = "runtime")]
mod loft;
#[cfg(feature = "runtime")]
mod mesh;
#[cfg(feature = "runtime")]
mod path;
#[cfg(feature = "runtime")]
mod primitives;
#[cfg(feature = "runtime")]
pub use builder::{build, positions};
#[cfg(feature = "runtime")]
pub use mesh::{normals, shape};

#[cfg(all(feature = "runtime", target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;

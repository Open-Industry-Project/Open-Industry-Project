//! CAD and robot model import kernels: vertex welding with crease-angle normals,
//! indexed mesh baking, STL/OBJ/COLLADA/primitive readers, XML/URDF/SRDF/xacro
//! parsers, STEP/USD mesh merging, and GLB binary packing.
pub mod bake;
pub mod cad_merge;
pub mod collada;
pub mod glb_pack;
pub mod json;
pub mod meshes;
pub mod urdf;
#[cfg(target_arch = "wasm32")]
mod wasm;
pub mod weld;
pub mod xacro;
pub mod xacro_expr;
pub mod xml;

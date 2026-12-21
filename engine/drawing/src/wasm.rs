//! Each instance lends the host its input buffers until the next kernel call.
use std::cell::RefCell;

#[derive(Default)]
struct Workspace {
    values: Vec<f64>,
    words: Vec<u32>,
    vertices: Vec<f32>,
    shape: crate::mesh::Mesh,
    result: Vec<f64>,
}

thread_local! {
    static WORK: RefCell<Workspace> = RefCell::default();
}

fn buffer<T: Default + Clone>(values: &mut Vec<T>, len: usize) -> *mut T {
    values.resize(len, T::default());
    values.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn mesh_values(n: usize) -> *mut f64 {
    WORK.with_borrow_mut(|s| buffer(&mut s.values, n))
}

#[unsafe(no_mangle)]
pub extern "C" fn mesh_words(n: usize) -> *mut u32 {
    WORK.with_borrow_mut(|s| buffer(&mut s.words, n))
}

#[unsafe(no_mangle)]
pub extern "C" fn mesh_vertices(n: usize) -> *mut f32 {
    WORK.with_borrow_mut(|s| buffer(&mut s.vertices, n))
}

#[unsafe(no_mangle)]
pub extern "C" fn mesh_result() -> *const f64 {
    WORK.with_borrow(|s| s.result.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn mesh_shape(mode: u32) -> usize {
    WORK.with_borrow_mut(|s| {
        crate::mesh::shape_into(mode, &s.values, &mut s.shape, &mut s.result);
        s.result.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn draw_build(state_len: usize, code_len: usize, command_len: usize) -> usize {
    WORK.with_borrow_mut(|s| {
        // Release the last packet before allocating a new placement's banks.
        s.result = Vec::new();
        s.result = match (
            s.values.split_at_mut_checked(state_len),
            s.words.split_at_checked(code_len),
        ) {
            (Some((state, grid)), Some((code, rest))) if command_len <= rest.len() => {
                let (commands, meshes) = rest.split_at(command_len);
                crate::build(state, code, commands, grid, meshes)
            }
            _ => vec![-1.],
        };
        s.result.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mesh_normals() -> bool {
    WORK.with_borrow_mut(|s| crate::normals(&mut s.vertices, &s.words))
}

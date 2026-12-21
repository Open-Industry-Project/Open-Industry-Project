//! C-ABI Wasm interface for `oip-model-import`. Zero host imports.
use std::cell::RefCell;

#[derive(Default)]
struct Workspace {
    u8_a: Vec<u8>,
    u8_b: Vec<u8>,
    f32_a: Vec<f32>,
    f32_b: Vec<f32>,
    f32_c: Vec<f32>,
    f64_a: Vec<f64>,
    u32_a: Vec<u32>,
    u32_b: Vec<u32>,
    out_u8: Vec<u8>,
    out_f32_a: Vec<f32>,
    out_f32_b: Vec<f32>,
    out_f32_c: Vec<f32>,
    out_f64: Vec<f64>,
    out_u32: Vec<u32>,
    meta_f64: [f64; 10],
}

thread_local! {
    static WORK: RefCell<Workspace> = RefCell::default();
}

fn grow<T: Default + Clone>(v: &mut Vec<T>, n: usize) -> *mut T {
    v.resize(n, T::default());
    v.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn mi_u8_a(n: usize) -> *mut u8 { WORK.with_borrow_mut(|w| grow(&mut w.u8_a, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_u8_b(n: usize) -> *mut u8 { WORK.with_borrow_mut(|w| grow(&mut w.u8_b, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_f32_a(n: usize) -> *mut f32 { WORK.with_borrow_mut(|w| grow(&mut w.f32_a, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_f32_b(n: usize) -> *mut f32 { WORK.with_borrow_mut(|w| grow(&mut w.f32_b, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_f32_c(n: usize) -> *mut f32 { WORK.with_borrow_mut(|w| grow(&mut w.f32_c, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_f64_a(n: usize) -> *mut f64 { WORK.with_borrow_mut(|w| grow(&mut w.f64_a, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_u32_a(n: usize) -> *mut u32 { WORK.with_borrow_mut(|w| grow(&mut w.u32_a, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_u32_b(n: usize) -> *mut u32 { WORK.with_borrow_mut(|w| grow(&mut w.u32_b, n)) }

#[unsafe(no_mangle)]
pub extern "C" fn mi_out_u8() -> *const u8 { WORK.with_borrow(|w| w.out_u8.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_u8_len() -> usize { WORK.with_borrow(|w| w.out_u8.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_f32_a() -> *const f32 { WORK.with_borrow(|w| w.out_f32_a.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_f32_a_len() -> usize { WORK.with_borrow(|w| w.out_f32_a.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_f32_b() -> *const f32 { WORK.with_borrow(|w| w.out_f32_b.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_f32_b_len() -> usize { WORK.with_borrow(|w| w.out_f32_b.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_f32_c() -> *const f32 { WORK.with_borrow(|w| w.out_f32_c.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_f32_c_len() -> usize { WORK.with_borrow(|w| w.out_f32_c.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_f64() -> *const f64 { WORK.with_borrow(|w| w.out_f64.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_f64_len() -> usize { WORK.with_borrow(|w| w.out_f64.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_u32() -> *const u32 { WORK.with_borrow(|w| w.out_u32.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_out_u32_len() -> usize { WORK.with_borrow(|w| w.out_u32.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn mi_meta_f64() -> *const f64 { WORK.with_borrow(|w| w.meta_f64.as_ptr()) }

/// Weld `f32_a` (pos), `f32_b` (nrm), `f32_c` (uv), `u32_a` (idx).
/// Outputs: `out_f32_a` (pos), `out_f32_b` (nrm), `out_f32_c` (uv), `out_u32` (idx).
#[unsafe(no_mangle)]
pub extern "C" fn mi_weld() {
    WORK.with_borrow_mut(|w| {
        let res = crate::weld::weld(&w.f32_a, &w.f32_b, &w.f32_c, &w.u32_a);
        w.out_f32_a = res.pos;
        w.out_f32_b = res.nrm;
        w.out_f32_c = res.uv;
        w.out_u32 = res.idx;
    })
}

/// Bake `f32_a` (pos), `f32_b` (nrm), `f32_c` (uv), `u32_a` (idx), `f64_a` (world[16]).
/// Returns 0 on success, 1 on out-of-range index.
#[unsafe(no_mangle)]
pub extern "C" fn mi_bake(start: u32, count: u32, flip_v: u32) -> u32 {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 16 {
            return 1;
        }
        let world: [f64; 16] = w.f64_a[0..16].try_into().unwrap();
        match crate::bake::bake_mesh(
            &w.f32_a,
            &w.f32_b,
            &w.f32_c,
            &w.u32_a,
            &world,
            start as usize,
            count as usize,
            flip_v != 0,
        ) {
            Ok(res) => {
                w.out_f32_a = res.pos;
                w.out_f32_b = res.nrm;
                w.out_f32_c = res.uv;
                w.out_u32 = res.idx;
                0
            }
            Err(code) => code,
        }
    })
}

/// URDF primitive geometry: kind=0 box, 1 cylinder, 2 sphere. Returns 1 on success, 0 on invalid.
#[unsafe(no_mangle)]
pub extern "C" fn mi_primitive(kind: u32, a: f64, b: f64, c: f64) -> u32 {
    WORK.with_borrow_mut(|w| match crate::meshes::primitive_geometry(kind, a, b, c) {
        Some(res) => {
            w.out_f32_a = res.pos;
            w.out_f32_b = res.nrm;
            w.out_u32 = res.idx;
            1
        }
        None => 0,
    })
}

/// Parse STL bytes in `u8_a`. Outputs `out_f32_a` (pos), `out_f32_b` (nrm, empty if invalid).
/// Returns 0 on success, 1 invalid binary position, 2 invalid STL triangles.
#[unsafe(no_mangle)]
pub extern "C" fn mi_read_stl() -> u32 {
    WORK.with_borrow_mut(|w| match crate::meshes::read_stl(&w.u8_a) {
        Ok(res) => {
            w.out_f32_a = res.pos;
            w.out_f32_b = res.nrm;
            0
        }
        Err(code) => code,
    })
}

/// Parse UTF-8 OBJ bytes in `u8_a`.
/// Outputs:
/// - `out_u8`: concatenated UTF-8 material names
/// - `out_f32_a`: concatenated positions
/// - `out_f32_b`: concatenated normals
/// - `out_f32_c`: concatenated uvs
/// - `out_u32`: `[mat_byte_len, pos_len, nrm_len, uv_len]` per group.
#[unsafe(no_mangle)]
pub extern "C" fn mi_read_obj() -> u32 {
    WORK.with_borrow_mut(|w| {
        let Ok(text) = std::str::from_utf8(&w.u8_a) else {
            return 1;
        };
        let groups = match crate::meshes::read_obj(text) {
            Ok(g) => g,
            Err(code) => return code,
        };
        w.out_u8.clear();
        w.out_f32_a.clear();
        w.out_f32_b.clear();
        w.out_f32_c.clear();
        w.out_u32.clear();
        for g in groups {
            w.out_u32.push(g.material.len() as u32);
            w.out_u32.push(g.pos.len() as u32);
            w.out_u32.push(g.nrm.len() as u32);
            w.out_u32.push(g.uv.len() as u32);
            w.out_u8.extend_from_slice(g.material.as_bytes());
            w.out_f32_a.extend_from_slice(&g.pos);
            w.out_f32_b.extend_from_slice(&g.nrm);
            w.out_f32_c.extend_from_slice(&g.uv);
        }
        0
    })
}

/// Process STEP solids.
/// Inputs:
/// - `f32_a`: concatenated positions, `f32_b`: concatenated normals, `u32_a`: concatenated indices
/// - `u32_b`: `[pos_len, nrm_len, idx_len]` per solid
/// - `f64_a`: `[min_part_mm, r0, g0, b0, r1, g1, b1, ...]`
/// Outputs:
/// - `meta_f64`: `[skipped, size_x, size_y, size_z, num_groups]`
/// - `out_f32_a`: concatenated group positions, `out_f32_b`: concatenated group normals
/// - `out_f32_c`: per-group `[r, g, b, min_x, min_y, min_z, max_x, max_y, max_z]` (9 floats)
/// - `out_u32`: `[source_index, pos_len, nrm_len, idx_len]` per group, followed by all group indices.
#[unsafe(no_mangle)]
pub extern "C" fn mi_step_process(merge_by_colour: u32, z_up: u32) -> u32 {
    WORK.with_borrow_mut(|w| {
        let count = w.u32_b.len() / 3;
        if w.f64_a.len() < 1 + count * 3 {
            return 1;
        }
        let min_part_mm = w.f64_a[0];
        let mut solids = Vec::with_capacity(count);
        let mut po = 0usize;
        let mut no = 0usize;
        let mut io = 0usize;
        for i in 0..count {
            let pl = w.u32_b[3 * i] as usize;
            let nl = w.u32_b[3 * i + 1] as usize;
            let il = w.u32_b[3 * i + 2] as usize;
            if po + pl > w.f32_a.len() || no + nl > w.f32_b.len() || io + il > w.u32_a.len() {
                return 1;
            }
            let c = 1 + 3 * i;
            solids.push(crate::cad_merge::StepInput {
                index: i,
                colour: [w.f64_a[c] as f32, w.f64_a[c + 1] as f32, w.f64_a[c + 2] as f32],
                pos: &w.f32_a[po..po + pl],
                nrm: &w.f32_b[no..no + nl],
                idx: &w.u32_a[io..io + il],
            });
            po += pl;
            no += nl;
            io += il;
        }
        let out = crate::cad_merge::process_step(&solids, min_part_mm, merge_by_colour != 0, z_up != 0);
        w.meta_f64[0] = f64::from(out.skipped);
        w.meta_f64[1] = out.size[0];
        w.meta_f64[2] = out.size[1];
        w.meta_f64[3] = out.size[2];
        w.meta_f64[4] = out.groups.len() as f64;
        w.out_f32_a.clear();
        w.out_f32_b.clear();
        w.out_f32_c.clear();
        w.out_u32.clear();
        let mut all_indices = Vec::new();
        for g in out.groups {
            w.out_u32.push(g.source_index as u32);
            w.out_u32.push(g.pos.len() as u32);
            w.out_u32.push(g.nrm.len() as u32);
            w.out_u32.push(g.idx.len() as u32);
            w.out_f32_a.extend_from_slice(&g.pos);
            w.out_f32_b.extend_from_slice(&g.nrm);
            w.out_f32_c.extend_from_slice(&g.colour);
            w.out_f32_c.extend_from_slice(&g.min);
            w.out_f32_c.extend_from_slice(&g.max);
            all_indices.extend_from_slice(&g.idx);
        }
        w.out_u32.extend_from_slice(&all_indices);
        0
    })
}

/// Shift & merge a group of USD pieces.
/// Inputs: `f32_a` (pos), `f32_b` (nrm), `f32_c` (uv), `u32_a` (idx),
/// `u32_b` (`[pos_len, nrm_len, uv_len, idx_len]` per piece), `f64_a` (`[sx, sy, sz]`).
/// Outputs: `out_f32_a` (pos), `out_f32_b` (nrm), `out_f32_c` (uv), `out_u32` (idx), `meta_f64[0..6]` (min/max).
#[unsafe(no_mangle)]
pub extern "C" fn mi_usd_merge() -> u32 {
    WORK.with_borrow_mut(|w| {
        let count = w.u32_b.len() / 4;
        if w.f64_a.len() < 3 {
            return 1;
        }
        let shift = [w.f64_a[0], w.f64_a[1], w.f64_a[2]];
        let mut pieces = Vec::with_capacity(count);
        let (mut po, mut no, mut uo, mut io) = (0, 0, 0, 0);
        for i in 0..count {
            let pl = w.u32_b[4 * i] as usize;
            let nl = w.u32_b[4 * i + 1] as usize;
            let ul = w.u32_b[4 * i + 2] as usize;
            let il = w.u32_b[4 * i + 3] as usize;
            if po + pl > w.f32_a.len()
                || no + nl > w.f32_b.len()
                || uo + ul > w.f32_c.len()
                || io + il > w.u32_a.len()
            {
                return 1;
            }
            pieces.push((
                &w.f32_a[po..po + pl],
                &w.f32_b[no..no + nl],
                &w.f32_c[uo..uo + ul],
                &w.u32_a[io..io + il],
            ));
            po += pl;
            no += nl;
            uo += ul;
            io += il;
        }
        let out = crate::cad_merge::merge_usd_group(&pieces, shift);
        for k in 0..3 {
            w.meta_f64[k] = f64::from(out.min[k]);
            w.meta_f64[3 + k] = f64::from(out.max[k]);
        }
        w.out_f32_a = out.pos;
        w.out_f32_b = out.nrm;
        w.out_f32_c = out.uv;
        w.out_u32 = out.idx;
        0
    })
}

/// Parse XML UTF-8 in `u8_a` with label in `u8_b`.
/// Returns 0 with JSON XmlNode in `out_u8`, or 1 with error message in `out_u8`.
#[unsafe(no_mangle)]
pub extern "C" fn mi_parse_xml() -> u32 {
    WORK.with_borrow_mut(|w| {
        let Ok(src) = std::str::from_utf8(&w.u8_a) else {
            w.out_u8 = b"Invalid UTF-8".to_vec();
            return 1;
        };
        let what = std::str::from_utf8(&w.u8_b).unwrap_or("XML");
        match crate::xml::parse_xml(src, what) {
            Ok(node) => {
                w.out_u8 = crate::json::to_json_string(&crate::xml::xml_to_json(&node)).into_bytes();
                0
            }
            Err(err) => {
                w.out_u8 = err.into_bytes();
                1
            }
        }
    })
}

/// Read COLLADA UTF-8 in `u8_a`.
/// On 0: `meta_f64[0..2]` = `[geom_count, inst_count]`, `out_f32_a/b/c` deduplicated pos/nrm/uv,
/// `out_u32` = `geom_count * 3` (`[pos_len, nrm_len, uv_len]`) then `inst_count * 3` (`[geom_idx, has_map, map_len]`),
/// `out_f64` = `inst_count * 20` (`[matrix16, rgba4]`), `out_u8` = concatenated UTF-8 map strings.
/// On 1: error message UTF-8 in `out_u8`.
#[unsafe(no_mangle)]
pub extern "C" fn mi_read_collada() -> u32 {
    WORK.with_borrow_mut(|w| {
        let Ok(text) = std::str::from_utf8(&w.u8_a) else {
            w.out_u8 = b"Invalid UTF-8".to_vec();
            return 1;
        };
        let scene = match crate::collada::read_collada(text) {
            Ok(s) => s,
            Err(err) => {
                w.out_u8 = err.into_bytes();
                return 1;
            }
        };
        w.meta_f64[0] = scene.geometries.len() as f64;
        w.meta_f64[1] = scene.instances.len() as f64;
        w.out_f32_a.clear();
        w.out_f32_b.clear();
        w.out_f32_c.clear();
        w.out_f64.clear();
        w.out_u8.clear();
        w.out_u32.clear();
        for g in scene.geometries {
            w.out_u32.push(g.pos.len() as u32);
            w.out_u32.push(g.nrm.len() as u32);
            w.out_u32.push(g.uv.len() as u32);
            w.out_f32_a.extend_from_slice(&g.pos);
            w.out_f32_b.extend_from_slice(&g.nrm);
            w.out_f32_c.extend_from_slice(&g.uv);
        }
        for inst in scene.instances {
            w.out_u32.push(inst.geom_idx as u32);
            match inst.map {
                Some(ref s) => {
                    w.out_u32.push(1);
                    w.out_u32.push(s.len() as u32);
                    w.out_u8.extend_from_slice(s.as_bytes());
                }
                None => {
                    w.out_u32.push(0);
                    w.out_u32.push(0);
                }
            }
            w.out_f64.extend_from_slice(&inst.matrix);
            w.out_f64.extend_from_slice(&inst.color);
        }
        0
    })
}

fn write_urdf_result(w: &mut Workspace, res: Result<crate::json::JsonVal, (&'static str, String)>) -> u32 {
    use crate::json::{JsonVal, to_json_string};
    match res {
        Ok(robot) => {
            w.out_u8 = to_json_string(&robot).into_bytes();
            0
        }
        Err((code, message)) => {
            w.out_u8 = to_json_string(&JsonVal::obj(vec![
                ("code", JsonVal::Str(code.into())),
                ("message", JsonVal::Str(message)),
            ]))
            .into_bytes();
            1
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn mi_parse_urdf() -> u32 {
    WORK.with_borrow_mut(|w| {
        let Ok(text) = std::str::from_utf8(&w.u8_a) else {
            return write_urdf_result(w, Err(("not-urdf", "Invalid UTF-8".into())));
        };
        let res = crate::urdf::parse_urdf(text);
        write_urdf_result(w, res)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mi_parse_urdf_root() -> u32 {
    WORK.with_borrow_mut(|w| {
        let Ok(text) = std::str::from_utf8(&w.u8_a) else {
            return write_urdf_result(w, Err(("not-urdf", "Invalid UTF-8".into())));
        };
        let res = crate::json::parse_json(text)
            .ok()
            .and_then(|v| crate::xml::xml_from_json(&v))
            .ok_or(("not-urdf", "Invalid XML node".to_string()))
            .and_then(|root| crate::urdf::parse_urdf_root(&root));
        write_urdf_result(w, res)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mi_parse_srdf() -> u32 {
    WORK.with_borrow_mut(|w| {
        w.out_u8.clear();
        let Ok(text) = std::str::from_utf8(&w.u8_a) else {
            return 0;
        };
        match crate::urdf::parse_srdf(text) {
            Some(v) => {
                w.out_u8 = crate::json::to_json_string(&v).into_bytes();
                1
            }
            None => 0,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mi_rpy_to_quat(r: f64, p: f64, y: f64) {
    WORK.with_borrow_mut(|w| {
        let q = crate::urdf::rpy_to_quat(r, p, y);
        w.meta_f64[0] = q[0];
        w.meta_f64[1] = q[1];
        w.meta_f64[2] = q[2];
        w.meta_f64[3] = q[3];
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mi_resolve_mesh_path() -> u32 {
    WORK.with_borrow_mut(|w| {
        w.out_u8.clear();
        let Ok(text) = std::str::from_utf8(&w.u8_a) else { return 0 };
        let Ok(v) = crate::json::parse_json(text) else { return 0 };
        let Some(filename) = v.get("filename").and_then(|x| x.as_str()) else { return 0 };
        let Some(urdf_path) = v.get("urdfPath").and_then(|x| x.as_str()) else { return 0 };
        let paths: Vec<String> = v
            .get("paths")
            .and_then(|x| x.as_arr())
            .map(|a| a.iter().filter_map(|p| p.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        match crate::urdf::resolve_mesh_path(filename, urdf_path, &paths) {
            Some(found) => {
                w.out_u8 = found.into_bytes();
                1
            }
            None => 0,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mi_is_xacro_text() -> u32 {
    WORK.with_borrow(|w| {
        std::str::from_utf8(&w.u8_a).map_or(0, |s| u32::from(crate::urdf::is_xacro_text(s)))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mi_is_xacro_entry() -> u32 {
    WORK.with_borrow(|w| {
        std::str::from_utf8(&w.u8_a).map_or(0, |s| u32::from(crate::xacro::is_xacro_entry(s)))
    })
}

/// Evaluate a standalone xacro expression from JSON `{ src, env }` in `u8_a`.
/// Returns 0 with JSON result in `out_u8`, or 1 with error message in `out_u8`.
#[unsafe(no_mangle)]
pub extern "C" fn mi_eval_xacro_expr() -> u32 {
    WORK.with_borrow_mut(|w| {
        let Ok(text) = std::str::from_utf8(&w.u8_a) else {
            w.out_u8 = b"Invalid UTF-8".to_vec();
            return 1;
        };
        let Ok(req) = crate::json::parse_json(text) else {
            w.out_u8 = b"Invalid JSON".to_vec();
            return 1;
        };
        let src = req.get("src").and_then(|x| x.as_str()).unwrap_or("");
        let mut env = crate::xacro_expr::python_builtins();
        if let Some(entries) = req.get("env").and_then(|x| x.as_obj()) {
            for (k, v) in entries {
                env.insert(k.clone(), crate::xacro_expr::XVal::from_json(v));
            }
        }
        let mut no_host = |_: crate::xacro_expr::HostCall| {
            Err(crate::xacro_expr::ExprErr::Expr("host call unavailable".into()))
        };
        match crate::xacro_expr::eval_xacro_expr(src, &|n| env.get(n).cloned(), &mut no_host) {
            Ok(v) => {
                w.out_u8 = crate::json::to_json_string(&v.to_json()).into_bytes();
                0
            }
            Err(crate::xacro_expr::ExprErr::Expr(msg)) => {
                w.out_u8 = msg.into_bytes();
                1
            }
            Err(crate::xacro_expr::ExprErr::Host(_)) => {
                w.out_u8 = b"host call unavailable".to_vec();
                1
            }
        }
    })
}

/// Run one expansion step from JSON `{ root, paths, packages, args, files, yamls }` in `u8_a`.
/// Writes JSON `ExpandStep` into `out_u8`.
#[unsafe(no_mangle)]
pub extern "C" fn mi_expand_xacro_step() -> u32 {
    use crate::xacro::{CachedFile, CachedYaml, expand_step_to_json, expand_xacro_step};
    use crate::xacro_expr::XVal;
    use std::collections::HashMap;
    WORK.with_borrow_mut(|w| {
        let Ok(text) = std::str::from_utf8(&w.u8_a) else { return 1 };
        let Ok(req) = crate::json::parse_json(text) else { return 1 };
        let root = req.get("root").and_then(|x| x.as_str()).unwrap_or("");
        let paths: Vec<String> = req
            .get("paths")
            .and_then(|x| x.as_arr())
            .map(|a| a.iter().filter_map(|p| p.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let mut packages = HashMap::new();
        if let Some(entries) = req.get("packages").and_then(|x| x.as_obj()) {
            for (k, v) in entries {
                if let Some(s) = v.as_str() {
                    packages.insert(k.clone(), s.to_string());
                }
            }
        }
        let mut args = Vec::new();
        if let Some(entries) = req.get("args").and_then(|x| x.as_obj()) {
            for (k, v) in entries {
                if let Some(s) = v.as_str() {
                    args.push((k.clone(), s.to_string()));
                }
            }
        }
        let mut files = HashMap::new();
        if let Some(entries) = req.get("files").and_then(|x| x.as_obj()) {
            for (k, v) in entries {
                match v.as_str() {
                    Some(s) => { files.insert(k.clone(), CachedFile::Present(s.to_string())); }
                    None => { files.insert(k.clone(), CachedFile::Missing); }
                }
            }
        }
        let mut yamls = HashMap::new();
        if let Some(entries) = req.get("yamls").and_then(|x| x.as_obj()) {
            for (k, v) in entries {
                match v.get("kind").and_then(|x| x.as_str()) {
                    Some("ok") => {
                        let val = v.get("value").map(XVal::from_json).unwrap_or(XVal::Null);
                        yamls.insert(k.clone(), CachedYaml::Value(val));
                    }
                    Some("error") => {
                        let msg = v.get("message").and_then(|x| x.as_str()).unwrap_or("").to_string();
                        yamls.insert(k.clone(), CachedYaml::Error(msg));
                    }
                    _ => {
                        yamls.insert(k.clone(), CachedYaml::Missing);
                    }
                }
            }
        }
        let step = expand_xacro_step(root, &paths, packages, args, &files, &yamls);
        w.out_u8 = crate::json::to_json_string(&expand_step_to_json(step)).into_bytes();
        0
    })
}

/// Assemble raw glTF JSON bytes (`u8_a`) and BIN bytes (`u8_b`) into a GLB 2.0 container (`out_u8`).
#[unsafe(no_mangle)]
pub extern "C" fn mi_pack_glb() {
    WORK.with_borrow_mut(|w| {
        w.out_u8 = crate::glb_pack::pack_glb_raw(&w.u8_a, &w.u8_b);
    })
}

/// Pack URDF link meshes and images into a GLB (`core/urdfGlb.ts::linkMeshesToGlb`).
/// `u8_a`: JSON `{ links: [{ name, pieces: [{ color, posLen, nrmLen, uvLen, idxLen, image }] }], images: [{ mimeType, byteLen }] }`.
/// `u8_b`: concatenated image bytes; `f32_a`: pos; `f32_b`: nrm; `f32_c`: uv; `u32_a`: idx.
/// Output: `out_u8` GLB bytes, `meta_f64[0]` triangles.
#[unsafe(no_mangle)]
pub extern "C" fn mi_link_meshes_to_glb() -> u32 {
    use crate::glb_pack::{LinkImageInput, LinkMeshesInput, LinkPieceInput, link_meshes_to_glb};
    WORK.with_borrow_mut(|w| {
        let Ok(text) = std::str::from_utf8(&w.u8_a) else { return 1 };
        let Ok(req) = crate::json::parse_json(text) else { return 1 };

        let mut img_specs: Vec<(String, usize, usize)> = Vec::new();
        let mut bo = 0usize;
        if let Some(arr) = req.get("images").and_then(|x| x.as_arr()) {
            for item in arr {
                let mime = item.get("mimeType").and_then(|x| x.as_str()).unwrap_or("").to_string();
                let len = item.get("byteLen").and_then(|x| match x { crate::json::JsonVal::Num(n) => Some(*n as usize), _ => None }).unwrap_or(0);
                if bo + len > w.u8_b.len() { return 1; }
                img_specs.push((mime, bo, len));
                bo += len;
            }
        }
        let images: Vec<LinkImageInput<'_>> = img_specs
            .iter()
            .map(|(mime, off, len)| LinkImageInput {
                bytes: &w.u8_b[*off..*off + *len],
                mime_type: mime.as_str(),
            })
            .collect();

        let (mut po, mut no, mut uo, mut io) = (0usize, 0usize, 0usize, 0usize);
        let mut link_specs: Vec<(String, Vec<([f64; 4], usize, usize, usize, usize, usize, usize, usize, usize, Option<usize>)>)> = Vec::new();
        if let Some(arr) = req.get("links").and_then(|x| x.as_arr()) {
            for link in arr {
                let name = link.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
                let mut pieces = Vec::new();
                if let Some(parr) = link.get("pieces").and_then(|x| x.as_arr()) {
                    for p in parr {
                        let num_u = |k: &str| p.get(k).and_then(|x| match x { crate::json::JsonVal::Num(n) => Some(*n as usize), _ => None }).unwrap_or(0);
                        let pl = num_u("posLen");
                        let nl = num_u("nrmLen");
                        let ul = num_u("uvLen");
                        let il = num_u("idxLen");
                        if po + pl > w.f32_a.len() || no + nl > w.f32_b.len() || uo + ul > w.f32_c.len() || io + il > w.u32_a.len() {
                            return 1;
                        }
                        let mut color = [1.0, 1.0, 1.0, 1.0];
                        if let Some(ca) = p.get("color").and_then(|x| x.as_arr()) {
                            for (k, c) in ca.iter().take(4).enumerate() {
                                if let crate::json::JsonVal::Num(v) = c { color[k] = *v; }
                            }
                        }
                        let image = p.get("image").and_then(|x| match x { crate::json::JsonVal::Num(n) if *n >= 0.0 => Some(*n as usize), _ => None });
                        pieces.push((color, po, pl, no, nl, uo, ul, io, il, image));
                        po += pl; no += nl; uo += ul; io += il;
                    }
                }
                link_specs.push((name, pieces));
            }
        }
        let links: Vec<LinkMeshesInput<'_>> = link_specs
            .iter()
            .map(|(name, pieces)| LinkMeshesInput {
                name: name.as_str(),
                pieces: pieces
                    .iter()
                    .map(|&(color, p0, pl, n0, nl, u0, ul, i0, il, image)| LinkPieceInput {
                        color,
                        pos: &w.f32_a[p0..p0 + pl],
                        nrm: (nl > 0).then(|| &w.f32_b[n0..n0 + nl]),
                        uv: (ul > 0).then(|| &w.f32_c[u0..u0 + ul]),
                        idx: &w.u32_a[i0..i0 + il],
                        image,
                    })
                    .collect(),
            })
            .collect();
        let (glb, tris) = link_meshes_to_glb(&links, &images);
        w.out_u8 = glb;
        w.meta_f64[0] = f64::from(tris);
        0
    })
}

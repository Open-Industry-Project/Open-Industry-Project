//! C-ABI Wasm workspace for `oip-scene-mesh`. Zero host imports.
use std::cell::RefCell;

#[derive(Default)]
struct Workspace {
    u8_a: Vec<u8>,
    u8_b: Vec<u8>,
    u8_c: Vec<u8>,
    f32_a: Vec<f32>,
    f32_b: Vec<f32>,
    f32_c: Vec<f32>,
    f32_d: Vec<f32>,
    f32_e: Vec<f32>,
    f64_a: Vec<f64>,
    f64_b: Vec<f64>,
    u32_a: Vec<u32>,
    u32_b: Vec<u32>,
    u32_c: Vec<u32>,
    out_u8: Vec<u8>,
    out_f32: Vec<f32>,
    out_f64: Vec<f64>,
    out_u32: Vec<u32>,
    meta_f64: [f64; 10], // min[3], max[3], sphere[4]
    ink: crate::ink::InkBuf,
    oir2: crate::scene_table::Oir2Builder,
    rollers: crate::scene_table::RollerStore,
}

thread_local! {
    static WORK: RefCell<Workspace> = RefCell::default();
}

fn grow<T: Default + Clone>(v: &mut Vec<T>, n: usize) -> *mut T {
    v.resize(n, T::default());
    v.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_u8_a(n: usize) -> *mut u8 { WORK.with_borrow_mut(|w| grow(&mut w.u8_a, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_u8_b(n: usize) -> *mut u8 { WORK.with_borrow_mut(|w| grow(&mut w.u8_b, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_u8_c(n: usize) -> *mut u8 { WORK.with_borrow_mut(|w| grow(&mut w.u8_c, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_f32_a(n: usize) -> *mut f32 { WORK.with_borrow_mut(|w| grow(&mut w.f32_a, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_f32_b(n: usize) -> *mut f32 { WORK.with_borrow_mut(|w| grow(&mut w.f32_b, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_f32_c(n: usize) -> *mut f32 { WORK.with_borrow_mut(|w| grow(&mut w.f32_c, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_f32_d(n: usize) -> *mut f32 { WORK.with_borrow_mut(|w| grow(&mut w.f32_d, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_f32_e(n: usize) -> *mut f32 { WORK.with_borrow_mut(|w| grow(&mut w.f32_e, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_f64_a(n: usize) -> *mut f64 { WORK.with_borrow_mut(|w| grow(&mut w.f64_a, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_f64_b(n: usize) -> *mut f64 { WORK.with_borrow_mut(|w| grow(&mut w.f64_b, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_u32_a(n: usize) -> *mut u32 { WORK.with_borrow_mut(|w| grow(&mut w.u32_a, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_u32_b(n: usize) -> *mut u32 { WORK.with_borrow_mut(|w| grow(&mut w.u32_b, n)) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_u32_c(n: usize) -> *mut u32 { WORK.with_borrow_mut(|w| grow(&mut w.u32_c, n)) }

#[unsafe(no_mangle)]
pub extern "C" fn sm_out_u8() -> *const u8 { WORK.with_borrow(|w| w.out_u8.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_out_u8_len() -> usize { WORK.with_borrow(|w| w.out_u8.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_out_f32() -> *const f32 { WORK.with_borrow(|w| w.out_f32.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_out_f32_len() -> usize { WORK.with_borrow(|w| w.out_f32.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_out_f64() -> *const f64 { WORK.with_borrow(|w| w.out_f64.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_out_f64_len() -> usize { WORK.with_borrow(|w| w.out_f64.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_out_u32() -> *const u32 { WORK.with_borrow(|w| w.out_u32.as_ptr()) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_out_u32_len() -> usize { WORK.with_borrow(|w| w.out_u32.len()) }
#[unsafe(no_mangle)]
pub extern "C" fn sm_meta_f64() -> *const f64 { WORK.with_borrow(|w| w.meta_f64.as_ptr()) }

/// Inputs: f32_a=positions, u32_a=indices, f32_b=normals, f32_c=uvs, f32_d=light_uvs, f32_e=colors.
/// Returns 0 on success (writes out_f32=vertices, meta_f64[0..6]=min/max), else error code.
#[unsafe(no_mangle)]
pub extern "C" fn sm_pack_mesh(color_channels: u32) -> u32 {
    WORK.with_borrow_mut(|w| {
        match crate::pack_mesh(
            &w.f32_a,
            &w.u32_a,
            &w.f32_b,
            &w.f32_c,
            &w.f32_d,
            &w.f32_e,
            color_channels as usize,
            &mut w.out_f32,
        ) {
            Ok((min, max)) => {
                for i in 0..3 {
                    w.meta_f64[i] = f64::from(min[i]);
                    w.meta_f64[3 + i] = f64::from(max[i]);
                }
                0
            }
            Err(code) => code,
        }
    })
}

/// Inputs: f32_a=vertices (in/out), u32_a=indices, f32_b=new positions.
/// Returns: 0=unchanged, 1=moved (meta_f64[0..10]=min,max,sphere), >=2 error code.
#[unsafe(no_mangle)]
pub extern "C" fn sm_deform_mesh() -> u32 {
    WORK.with_borrow_mut(|w| {
        let Workspace {
            f32_a,
            u32_a,
            f32_b,
            meta_f64,
            ..
        } = &mut *w;
        match crate::deform_positions(f32_a, u32_a, f32_b) {
            Ok(None) => 0,
            Ok(Some((min, max, sphere))) => {
                for i in 0..3 {
                    meta_f64[i] = f64::from(min[i]);
                    meta_f64[3 + i] = f64::from(max[i]);
                }
                meta_f64[6..10].copy_from_slice(&sphere);
                1
            }
            Err(code) => code + 1,
        }
    })
}

/// Inputs: u8_a=base, u8_b=sparse_indices, u8_c=sparse_values,
/// u32_a=[base_off, base_stride, has_base, count, channels, comp_type, normalized,
///        sp_idx_off, sp_idx_type, sp_val_off, sp_val_stride, sp_count, has_uv_tr],
/// f64_a=[sx, sy, rot, ox, oy] (if has_uv_tr != 0).
#[unsafe(no_mangle)]
pub extern "C" fn sm_glb_accessor_f32() -> u32 {
    WORK.with_borrow_mut(|w| {
        if w.u32_a.len() < 13 {
            return 1;
        }
        let p = &w.u32_a;
        let res = crate::decode_accessor_f32(
            &w.u8_a,
            p[0] as usize,
            p[1] as usize,
            p[2] != 0,
            p[3] as usize,
            p[4] as usize,
            p[5],
            p[6] != 0,
            &w.u8_b,
            p[7] as usize,
            p[8],
            &w.u8_c,
            p[9] as usize,
            p[10] as usize,
            p[11] as usize,
            &mut w.out_f32,
        );
        if let Err(code) = res {
            return code;
        }
        if p[12] != 0 && w.f64_a.len() >= 5 {
            crate::uv_transform_inplace(
                &mut w.out_f32,
                w.f64_a[0],
                w.f64_a[1],
                w.f64_a[2],
                w.f64_a[3],
                w.f64_a[4],
            );
        }
        0
    })
}

/// Inputs: u8_a=base, u8_b=sparse_indices, u8_c=sparse_values,
/// u32_a=[base_off, base_stride, has_base, count, comp_type,
///        sp_idx_off, sp_idx_type, sp_val_off, sp_val_stride, sp_count, mode].
#[unsafe(no_mangle)]
pub extern "C" fn sm_glb_accessor_u32() -> u32 {
    WORK.with_borrow_mut(|w| {
        if w.u32_a.len() < 11 {
            return 1;
        }
        let p = &w.u32_a;
        match crate::decode_accessor_u32(
            &w.u8_a,
            p[0] as usize,
            p[1] as usize,
            p[2] != 0,
            p[3] as usize,
            p[4],
            &w.u8_b,
            p[5] as usize,
            p[6],
            &w.u8_c,
            p[7] as usize,
            p[8] as usize,
            p[9] as usize,
            p[10],
            &mut w.out_u32,
        ) {
            Ok(()) => 0,
            Err(code) => code,
        }
    })
}

/// Expand strip/fan u32_a -> out_u32.
#[unsafe(no_mangle)]
pub extern "C" fn sm_expand_topology(mode: u32) -> u32 {
    WORK.with_borrow_mut(|w| match crate::expand_topology(&w.u32_a, mode, &mut w.out_u32) {
        Ok(()) => 0,
        Err(c) => c,
    })
}

/// Inputs: f32_a=vertices, u32_a=indices, f64_a=[local[16], x0, x1].
/// Outputs: out_u32=[len1, ...idx1, len2, ...idx2, len3, ...idx3] or empty if none.
#[unsafe(no_mangle)]
pub extern "C" fn sm_trimmed_ends() -> u32 {
    WORK.with_borrow_mut(|w| {
        w.out_u32.clear();
        if w.f64_a.len() < 18 {
            return 0;
        }
        let local: [f64; 16] = w.f64_a[0..16].try_into().unwrap();
        let Some(variants) =
            crate::trimmed_ends(&w.f32_a, &w.u32_a, &local, w.f64_a[16], w.f64_a[17])
        else {
            return 0;
        };
        for v in variants {
            w.out_u32.push(v.len() as u32);
            w.out_u32.extend_from_slice(&v);
        }
        1
    })
}

/// Inputs: f32_a=vertices (mutated in-place), f64_a=[local[16], trim].
#[unsafe(no_mangle)]
pub extern "C" fn sm_panel_coordinates() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 17 {
            return;
        }
        let local: [f64; 16] = w.f64_a[0..16].try_into().unwrap();
        crate::panel_coordinates(&mut w.f32_a, &local, w.f64_a[16]);
    })
}

/// Inputs: f32_a=vertices (mutated in-place). Returns 1 if bearing roller modified, else 0.
#[unsafe(no_mangle)]
pub extern "C" fn sm_roller_finish(min_z: f64, max_z: f64) -> u32 {
    WORK.with_borrow_mut(|w| u32::from(crate::roller_finish(&mut w.f32_a, min_z, max_z)))
}

/// Inputs: f32_a=concatenated piece vertices, u32_a=concatenated piece indices,
/// u32_b=[vlen0, ilen0, vlen1, ilen1, ...], f64_a=concatenated local[16] per piece.
/// Outputs: out_f32=vertices, out_u32=indices, meta_f32[0..6]=min/max.
#[unsafe(no_mangle)]
pub extern "C" fn sm_combine_meshes() -> u32 {
    WORK.with_borrow_mut(|w| {
        let count = w.u32_b.len() / 2;
        if count == 0 || w.f64_a.len() < count * 16 {
            return 1;
        }
        let mut pieces = Vec::with_capacity(count);
        let mut vo = 0usize;
        let mut io = 0usize;
        for i in 0..count {
            let vl = w.u32_b[2 * i] as usize;
            let il = w.u32_b[2 * i + 1] as usize;
            if vo + vl > w.f32_a.len() || io + il > w.u32_a.len() {
                return 1;
            }
            let local: [f64; 16] = w.f64_a[16 * i..16 * (i + 1)].try_into().unwrap();
            pieces.push((&w.f32_a[vo..vo + vl], &w.u32_a[io..io + il], local));
            vo += vl;
            io += il;
        }
        match crate::combine_meshes(&pieces, &mut w.out_f32, &mut w.out_u32) {
            Ok((min, max)) => {
                for i in 0..3 {
                    w.meta_f64[i] = f64::from(min[i]);
                    w.meta_f64[3 + i] = f64::from(max[i]);
                }
                0
            }
            Err(code) => code,
        }
    })
}

/// Inputs: f64_a=[ratio, c0_r, c0_g, c0_b, c1_r, c1_g, c1_b]. Outputs: out_u8.
#[unsafe(no_mangle)]
pub extern "C" fn sm_pattern_pixels(kind: u32, angle: u32, size: u32) {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 7 {
            w.out_u8.clear();
            return;
        }
        crate::pattern_pixels(
            kind,
            angle,
            w.f64_a[0],
            [w.f64_a[1], w.f64_a[2], w.f64_a[3]],
            [w.f64_a[4], w.f64_a[5], w.f64_a[6]],
            size,
            &mut w.out_u8,
        );
    })
}

fn write_raw_mesh(w: &mut Workspace, m: crate::cargo::RawMesh) {
    w.meta_f64[0] = m.positions.len() as f64;
    w.meta_f64[1] = m.normals.len() as f64;
    w.meta_f64[2] = m.uvs.len() as f64;
    w.out_f32.clear();
    w.out_f32.reserve(m.positions.len() + m.normals.len() + m.uvs.len());
    w.out_f32.extend_from_slice(&m.positions);
    w.out_f32.extend_from_slice(&m.normals);
    w.out_f32.extend_from_slice(&m.uvs);
    w.out_u32 = m.indices;
    w.out_u8 = m.pieces;
}

fn write_bounds_meta(w: &mut Workspace, min: [f32; 3], max: [f32; 3]) {
    for i in 0..3 {
        w.meta_f64[i] = f64::from(min[i]);
        w.meta_f64[3 + i] = f64::from(max[i]);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_cargo_box_mesh() {
    WORK.with_borrow_mut(|w| write_raw_mesh(w, crate::cargo::cargo_box_mesh()));
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_pallet_mesh(length: f64, width: f64, height: f64) {
    WORK.with_borrow_mut(|w| write_raw_mesh(w, crate::cargo::pallet_mesh(length, width, height)));
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_tote_pieces(length: f64, height: f64, width: f64) {
    WORK.with_borrow_mut(|w| {
        let pieces = crate::cargo::tote_pieces(length, height, width);
        w.out_f64.clear();
        w.out_f64.reserve(pieces.len() * 6);
        for p in pieces {
            w.out_f64.extend_from_slice(&p.center);
            w.out_f64.extend_from_slice(&p.half);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_tote_mesh(length: f64, height: f64, width: f64) {
    WORK.with_borrow_mut(|w| write_raw_mesh(w, crate::cargo::tote_mesh(length, height, width)));
}

/// Inputs: f64_a=[cx,cy,cz, hx,hy,hz, radius, steps, 6 * (u0,v0,w,h,rot)].
#[unsafe(no_mangle)]
pub extern "C" fn sm_rounded_box() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 8 + 30 {
            w.out_f32.clear();
            w.out_u32.clear();
            return;
        }
        let f = &w.f64_a;
        let center = [f[0], f[1], f[2]];
        let half = [f[3], f[4], f[5]];
        let radius = f[6];
        let steps = (f[7] as usize).max(1);
        let mut rects = [crate::cargo::FaceRect {
            u0: 0.0,
            v0: 0.0,
            w: 1.0,
            h: 1.0,
            rotated: false,
        }; 6];
        for (i, r) in rects.iter_mut().enumerate() {
            let o = 8 + i * 5;
            r.u0 = f[o];
            r.v0 = f[o + 1];
            r.w = f[o + 2];
            r.h = f[o + 3];
            r.rotated = f[o + 4] != 0.0;
        }
        let mut out = crate::cargo::RawMesh::default();
        crate::cargo::append_rounded_box(&mut out, center, half, radius, steps, &rects);
        write_raw_mesh(w, out);
    });
}

/// Inputs: f64_a=[width, height, dir, has_frame, frame_depth, room, slope].
/// Outputs: out_f64=boxes then bolts (stride 10), meta_f64[0]=boxes_count, meta_f64[1]=bolts_count.
#[unsafe(no_mangle)]
pub extern "C" fn sm_leg_pieces() {
    WORK.with_borrow_mut(|w| {
        w.out_f64.clear();
        if w.f64_a.len() < 7 {
            w.meta_f64[0] = 0.0;
            w.meta_f64[1] = 0.0;
            return;
        }
        let f = &w.f64_a;
        let frame_depth = (f[3] != 0.0).then_some(f[4]);
        let (boxes, bolts) = crate::hardware::leg_pieces(f[0], f[1], f[2], frame_depth, f[5], f[6]);
        w.meta_f64[0] = boxes.len() as f64;
        w.meta_f64[1] = bolts.len() as f64;
        w.out_f64
            .reserve((boxes.len() + bolts.len()) * crate::hardware::LEG_PIECE_STRIDE);
        for row in boxes {
            w.out_f64.extend_from_slice(&row);
        }
        for row in bolts {
            w.out_f64.extend_from_slice(&row);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_leg_stations(span: f64, center: f64) {
    WORK.with_borrow_mut(|w| {
        w.out_f64 = crate::hardware::leg_stations(span, center);
    });
}

/// Built-in packed 11-word meshes:
/// kind 0=cube, 1=box_edges, 2=sleeve, 3=bolt_head, 4=cylinder (f64_a=[segs, top, bot]).
#[unsafe(no_mangle)]
pub extern "C" fn sm_primitive(kind: u32) {
    WORK.with_borrow_mut(|w| {
        let Workspace {
            f64_a,
            out_f32,
            out_u32,
            meta_f64,
            ..
        } = &mut *w;
        let (min, max) = match kind {
            0 => crate::primitives::cube_mesh(out_f32, out_u32),
            1 => crate::primitives::box_edges_mesh(out_f32, out_u32),
            2 => crate::primitives::sleeve_mesh(out_f32, out_u32),
            3 => crate::hardware::bolt_head_mesh(out_f32, out_u32),
            4 => {
                let segs = f64_a.first().copied().unwrap_or(32.0) as u32;
                let top = f64_a.get(1).copied().unwrap_or(1.0);
                let bot = f64_a.get(2).copied().unwrap_or(1.0);
                crate::primitives::cylinder_mesh(segs, top, bot, out_f32, out_u32)
            }
            _ => return,
        };
        for i in 0..3 {
            meta_f64[i] = f64::from(min[i]);
            meta_f64[3 + i] = f64::from(max[i]);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_profile_cube_uvs(axis: u32) {
    WORK.with_borrow_mut(|w| {
        crate::hardware::profile_cube_uvs(&mut w.f32_a, (axis as usize).min(2));
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_project_bank_uvs(min_x: f32, min_y: f32, span_x: f32, span_y: f32) {
    WORK.with_borrow_mut(|w| {
        crate::hardware::project_bank_uvs(&mut w.f32_a, min_x, min_y, span_x, span_y);
    });
}

/// Inputs: f32_a=vertices, f64_a=[min0,min1,min2, max0,max1,max2]. Outputs: meta_f64[0..4]=sphere.
#[unsafe(no_mangle)]
pub extern "C" fn sm_fit_sphere() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 6 {
            return;
        }
        let min = [w.f64_a[0] as f32, w.f64_a[1] as f32, w.f64_a[2] as f32];
        let max = [w.f64_a[3] as f32, w.f64_a[4] as f32, w.f64_a[5] as f32];
        let s = crate::fit_sphere(&w.f32_a, min, max);
        w.meta_f64[0..4].copy_from_slice(&s);
    });
}

/// Inputs: f64_a=flat xyz points (len = 3*n).
/// Returns: 0=empty, 1=box (out_f64=16 matrix), 2=mesh (out_f32=vertices, out_u32=indices, meta_f64[0..6]=min/max).
#[unsafe(no_mangle)]
pub extern "C" fn sm_convex_volume() -> u32 {
    WORK.with_borrow_mut(|w| {
        let pts: Vec<[f64; 3]> = w
            .f64_a
            .chunks_exact(3)
            .map(|c| [c[0], c[1], c[2]])
            .collect();
        let Workspace {
            out_f32,
            out_f64,
            out_u32,
            ..
        } = &mut *w;
        match crate::hull::convex_volume(&pts, out_f32, out_u32) {
            crate::hull::VolumeKind::Empty => 0,
            crate::hull::VolumeKind::Box(m) => {
                out_f64.clear();
                out_f64.extend_from_slice(&m);
                1
            }
            crate::hull::VolumeKind::Mesh { min, max } => {
                write_bounds_meta(w, min, max);
                2
            }
        }
    })
}

// ---- Camera, framing, wall auto-hide, kinematics, beams, arrows ----

/// Inputs: f64_a=[eye3, target3, vertical3]. Outputs: out_f64=[fwd3, right3, up3, view16] (25 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_look() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 9 {
            return;
        }
        let f = &w.f64_a;
        let (fwd, right, up, view) =
            crate::camera::look([f[0], f[1], f[2]], [f[3], f[4], f[5]], [f[6], f[7], f[8]]);
        w.out_f64.clear();
        w.out_f64.extend_from_slice(&fwd);
        w.out_f64.extend_from_slice(&right);
        w.out_f64.extend_from_slice(&up);
        w.out_f64.extend_from_slice(&view);
    });
}

/// Inputs: f64_a=[eye3, target3, vertical3, ortho, width, height, fov, has_near, near, far] (16 f64s).
/// Outputs: out_f64 (28 f64s: right3, up3, forward3, distance, near, tan, matrix16).
#[unsafe(no_mangle)]
pub extern "C" fn sm_projection() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 16 {
            return;
        }
        let f = &w.f64_a;
        let out = crate::camera::build_projection(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            [f[6], f[7], f[8]],
            f[9] != 0.0,
            f[10],
            f[11],
            f[12],
            (f[13] != 0.0).then_some(f[14]),
            f[15],
        );
        w.out_f64.clear();
        w.out_f64.extend_from_slice(&out);
    });
}

/// Inputs: f64_a=[cx, cy, cz, radius]. Outputs: out_f64 (16 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_sunlight() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 4 {
            return;
        }
        let m = crate::camera::sunlight_matrix([w.f64_a[0], w.f64_a[1], w.f64_a[2]], w.f64_a[3]);
        w.out_f64.clear();
        w.out_f64.extend_from_slice(&m);
    });
}

/// Inputs: f64_a=[orig3, dir3, pt3, norm3, allow_behind]. Returns 1 if hit (meta_f64[0..3]=hit), else 0.
#[unsafe(no_mangle)]
pub extern "C" fn sm_ray_plane() -> u32 {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 13 {
            return 0;
        }
        let f = &w.f64_a;
        match crate::camera::ray_plane(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            [f[6], f[7], f[8]],
            [f[9], f[10], f[11]],
            f[12] != 0.0,
        ) {
            Some(hit) => {
                w.meta_f64[0..3].copy_from_slice(&hit);
                1
            }
            None => 0,
        }
    })
}

/// Inputs: f64_a=[eye3, target3, pivot3, log_scale, ortho, max_dist, has_floor, floor_y] (14 f64s).
/// Outputs: meta_f64[0..7]=[eye3, target3, applied].
#[unsafe(no_mangle)]
pub extern "C" fn sm_zoom_at() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 14 {
            return;
        }
        let f = &w.f64_a;
        let (eye, target, applied) = crate::camera::zoom_at(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            [f[6], f[7], f[8]],
            f[9],
            f[10] != 0.0,
            f[11],
            (f[12] != 0.0).then_some(f[13]),
        );
        w.meta_f64[0..3].copy_from_slice(&eye);
        w.meta_f64[3..6].copy_from_slice(&target);
        w.meta_f64[6] = applied;
    });
}

/// Inputs: f64_a=[from_fwd3, from_tgt3, from_dist, to_fwd3, to_tgt3, to_dist, t] (15 f64s).
/// Outputs: meta_f64[0..6]=[eye3, target3].
#[unsafe(no_mangle)]
pub extern "C" fn sm_ease_pose() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 15 {
            return;
        }
        let f = &w.f64_a;
        let (eye, target) = crate::camera::ease_pose(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            f[6],
            [f[7], f[8], f[9]],
            [f[10], f[11], f[12]],
            f[13],
            f[14],
        );
        w.meta_f64[0..3].copy_from_slice(&eye);
        w.meta_f64[3..6].copy_from_slice(&target);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_wall_auto_hide(
    lx: f64,
    lz: f64,
    hx: f64,
    hz: f64,
    was_hidden: u32,
    ortho: u32,
) -> u32 {
    crate::camera::wall_auto_hide(lx, lz, hx, hz, was_hidden != 0, ortho != 0)
}

/// Inputs: f64_a=[angles6, pos3, rot_y, scale] (11 f64s). Outputs: out_f64 (36 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_robot_fk() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 11 {
            return;
        }
        let f = &w.f64_a;
        let out = crate::kinematics::robot_forward_kinematics(
            [f[0], f[1], f[2], f[3], f[4], f[5]],
            [f[6], f[7], f[8]],
            f[9],
            f[10],
        );
        w.out_f64.clear();
        w.out_f64.extend_from_slice(&out);
    });
}

/// Inputs: f64_a=[a3, b3, min3, max3, samples] (13 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_segment_box_distance() -> f64 {
    WORK.with_borrow(|w| {
        if w.f64_a.len() < 13 {
            return f64::INFINITY;
        }
        let f = &w.f64_a;
        crate::kinematics::segment_box_distance(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            [f[6], f[7], f[8]],
            [f[9], f[10], f[11]],
            f[12] as u32,
        )
    })
}

/// Inputs: f64_a=[world16, axis3, offset3] (22 f64s). Outputs: meta_f64[0..6]=[start3, dir3].
#[unsafe(no_mangle)]
pub extern "C" fn sm_beam_aim() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 22 {
            return;
        }
        let world: [f64; 16] = w.f64_a[0..16].try_into().unwrap();
        let (start, dir) = crate::kinematics::beam_aim(
            &world,
            [w.f64_a[16], w.f64_a[17], w.f64_a[18]],
            [w.f64_a[19], w.f64_a[20], w.f64_a[21]],
        );
        w.meta_f64[0..3].copy_from_slice(&start);
        w.meta_f64[3..6].copy_from_slice(&dir);
    });
}

/// Inputs: f64_a=[start3, dir3, length, radius] (8 f64s). Outputs: out_f64 (16 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_beam_transform() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 8 {
            return;
        }
        let f = &w.f64_a;
        let m = crate::kinematics::beam_transform(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            f[6],
            f[7],
        );
        w.out_f64.clear();
        w.out_f64.extend_from_slice(&m);
    });
}

/// Inputs: f64_a=[a3, b3, cone, shaft_r, head_r, head_h] (10 f64s). Outputs: out_f64 (16 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_arrow_along() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 10 {
            return;
        }
        let f = &w.f64_a;
        let m = crate::kinematics::arrow_along_matrix(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            f[6] != 0.0,
            f[7],
            f[8],
            f[9],
        );
        w.out_f64.clear();
        w.out_f64.extend_from_slice(&m);
    });
}

/// Inputs: f64_a=flat xz stations. Outputs: out_f64=flat xyz arrow points.
#[unsafe(no_mangle)]
pub extern "C" fn sm_flow_flex_points(lift: f64, sample_step: f64) {
    WORK.with_borrow_mut(|w| {
        w.out_f64 = crate::kinematics::flow_flex_points(&w.f64_a, lift, sample_step);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_flow_arc_points(inner_radius: f64, width: f64, sweep_deg: f64, lift: f64) {
    WORK.with_borrow_mut(|w| {
        w.out_f64 = crate::kinematics::flow_arc_points(inner_radius, width, sweep_deg, lift);
    });
}

// ---- Ink 2D/3D overlay tessellator & gizmo math ----

#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_begin(left: f64, top: f64, width: f64, height: f64) {
    WORK.with_borrow_mut(|w| w.ink.begin(left, top, width, height));
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_ptr() -> *const u32 {
    WORK.with_borrow(|w| w.ink.words.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_len() -> usize {
    WORK.with_borrow(|w| w.ink.words.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_triangle(
    ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64, color: u32,
) {
    WORK.with_borrow_mut(|w| w.ink.triangle(ax, ay, bx, by, cx, cy, color));
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_quad(color: u32, far_color: u32) {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 8 {
            return;
        }
        let f = &w.f64_a;
        w.ink.quad(f[0], f[1], f[2], f[3], f[4], f[5], f[6], f[7], color, far_color);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_line(
    ax: f64, ay: f64, bx: f64, by: f64, width: f64, color: u32,
) {
    WORK.with_borrow_mut(|w| w.ink.line(ax, ay, bx, by, width, color));
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_arrow(color: u32) {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 9 {
            return;
        }
        let f = &w.f64_a;
        w.ink.arrow(f[0], f[1], f[2], f[3], f[4], f[5], f[6], f[7], f[8], color);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_disc(
    cx: f64, cy: f64, radius: f64, color: u32, style_kind: u32, rim_color: u32, stroke: f64,
) {
    WORK.with_borrow_mut(|w| w.ink.disc(cx, cy, radius, color, style_kind, rim_color, stroke));
}

/// Inputs: f64_a=[cam20, a3, b3, width] (27 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_segment(color: u32) {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 27 {
            return;
        }
        let Some(cam) = crate::ink::CamParams::from_slice(&w.f64_a[0..20]) else {
            return;
        };
        let f = &w.f64_a;
        w.ink.segment(&cam, [f[20], f[21], f[22]], [f[23], f[24], f[25]], f[26], color);
    });
}

/// Inputs: f64_a=[cam20, center3, axis3, radius, width] (28 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_circle(near_only: u32, color: u32) {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 28 {
            return;
        }
        let Some(cam) = crate::ink::CamParams::from_slice(&w.f64_a[0..20]) else {
            return;
        };
        let f = &w.f64_a;
        w.ink.circle_lines(
            &cam,
            [f[20], f[21], f[22]],
            [f[23], f[24], f[25]],
            f[26],
            near_only != 0,
            f[27],
            color,
        );
    });
}

/// Inputs: f64_a=[cam20, center3, axis3, radius] (27 f64s). Outputs: out_f64=[ax,ay,bx,by,...].
#[unsafe(no_mangle)]
pub extern "C" fn sm_circle_segments(near_only: u32) {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 27 {
            w.out_f64.clear();
            return;
        }
        let Some(cam) = crate::ink::CamParams::from_slice(&w.f64_a[0..20]) else {
            w.out_f64.clear();
            return;
        };
        let f = &w.f64_a;
        let center = [f[20], f[21], f[22]];
        let axis = [f[23], f[24], f[25]];
        let radius = f[26];
        crate::ink::circle_segments(&cam, center, axis, radius, near_only != 0, &mut w.out_f64);
    });
}

/// Inputs: f64_a=[cam20, center3, axis3, start3, scale, displayed, has_cursor, cursor3] (35 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_ink_ring_wedge() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 35 {
            return;
        }
        let Some(cam) = crate::ink::CamParams::from_slice(&w.f64_a[0..20]) else {
            return;
        };
        let f = &w.f64_a;
        let cursor = (f[31] != 0.0).then_some([f[32], f[33], f[34]]);
        crate::gizmos::draw_ring_wedge(
            &mut w.ink,
            &cam,
            [f[20], f[21], f[22]],
            [f[23], f[24], f[25]],
            [f[26], f[27], f[28]],
            f[29],
            f[30],
            cursor,
        );
    });
}

/// Inputs: f64_a=[origin3, axis3, ray_origin3, ray_dir3] (12 f64s). Returns 1 if valid (meta_f64[0]=t), else 0.
#[unsafe(no_mangle)]
pub extern "C" fn sm_line_parameter() -> u32 {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 12 {
            return 0;
        }
        let f = &w.f64_a;
        match crate::gizmos::line_parameter(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            [f[6], f[7], f[8]],
            [f[9], f[10], f[11]],
        ) {
            Some(t) => {
                w.meta_f64[0] = t;
                1
            }
            None => 0,
        }
    })
}

/// Inputs: f64_a=[cam20, x, y, wall_s(n), wall_p(3n)]. u32_a=[n].
/// Returns 1 if hit (meta_f64[0]=px, meta_f64[1]=s), else 0.
#[unsafe(no_mangle)]
pub extern "C" fn sm_nearest_wall_point() -> u32 {
    WORK.with_borrow_mut(|w| {
        let Some(&n_u32) = w.u32_a.first() else {
            return 0;
        };
        let n = n_u32 as usize;
        if w.f64_a.len() < 22 + 4 * n {
            return 0;
        }
        let Some(cam) = crate::ink::CamParams::from_slice(&w.f64_a[0..20]) else {
            return 0;
        };
        let x = w.f64_a[20];
        let y = w.f64_a[21];
        let wall_s = &w.f64_a[22..22 + n];
        let wall_p = &w.f64_a[22 + n..22 + 4 * n];
        match crate::gizmos::nearest_wall_point(&cam, wall_s, wall_p, x, y) {
            Some((px, s)) => {
                w.meta_f64[0] = px;
                w.meta_f64[1] = s;
                1
            }
            None => 0,
        }
    })
}

/// Inputs: f64_a=[press_orig3, press_dir3, cur_orig3, cur_dir3, center3, frame9, sight3, fwd3, snap_t] (31 f64s).
/// u32_a=[ortho, handle, lock_mask]. Returns 1 if hit (meta_f64[0..3]=delta), else 0.
#[unsafe(no_mangle)]
pub extern "C" fn sm_translate_delta() -> u32 {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 31 || w.u32_a.len() < 3 {
            return 0;
        }
        let f = &w.f64_a;
        let frame = [
            [f[15], f[16], f[17]],
            [f[18], f[19], f[20]],
            [f[21], f[22], f[23]],
        ];
        match crate::gizmos::translate_delta(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            [f[6], f[7], f[8]],
            [f[9], f[10], f[11]],
            [f[12], f[13], f[14]],
            &frame,
            [f[24], f[25], f[26]],
            [f[27], f[28], f[29]],
            w.u32_a[0] != 0,
            w.u32_a[1],
            w.u32_a[2],
            f[30],
        ) {
            Some(delta) => {
                w.meta_f64[0..3].copy_from_slice(&delta);
                1
            }
            None => 0,
        }
    })
}

/// Inputs: f64_a=[cam20, center3, frame9, quadrant3, pointer_x, pointer_y] (37 f64s).
/// u32_a=[mode, lock_move_mask, flags(bit0=lock_rot,bit1=yaw_only,bit2=trackball,bit3=dragging,bit4=draw_ink,bit5=has_pointer), active].
/// Returns hit handle (u32) and writes updated quadrant to meta_f64[0..3].
#[unsafe(no_mangle)]
pub extern "C" fn sm_transform_layout() -> u32 {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 37 || w.u32_a.len() < 4 {
            return 0;
        }
        let Some(cam) = crate::ink::CamParams::from_slice(&w.f64_a[0..20]) else {
            return 0;
        };
        let f = &w.f64_a;
        let center = [f[20], f[21], f[22]];
        let frame = [
            [f[23], f[24], f[25]],
            [f[26], f[27], f[28]],
            [f[29], f[30], f[31]],
        ];
        let mut quadrant = [f[32], f[33], f[34]];
        let mode = w.u32_a[0];
        let lock_move = w.u32_a[1];
        let flags = w.u32_a[2];
        let active = w.u32_a[3];
        let pointer = (flags & 32 != 0).then_some((f[35], f[36]));
        let ink = if flags & 16 != 0 {
            Some(&mut w.ink)
        } else {
            None
        };
        let hit = crate::gizmos::transform_layout(
            &cam,
            ink,
            center,
            &frame,
            mode,
            lock_move,
            flags & 1 != 0,
            flags & 2 != 0,
            flags & 4 != 0,
            flags & 8 != 0,
            &mut quadrant,
            active,
            pointer,
        );
        w.meta_f64[0..3].copy_from_slice(&quadrant);
        hit
    })
}

// ---- Surface, OIR2 packet, RollerPhases, DragPoses, BodyPoses, NodeMotion, Fabric ----

#[unsafe(no_mangle)]
pub extern "C" fn sm_pair(x: f64, y: f64) -> u32 {
    crate::scene_table::pair(x, y)
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_oir2_begin(samples: u32, shadow: u32, resident: u32) {
    WORK.with_borrow_mut(|w| w.oir2.begin(samples, shadow != 0, resident != 0));
}

/// Inputs: f32_a=vertices, u32_a=indices. Returns local mesh id.
#[unsafe(no_mangle)]
pub extern "C" fn sm_oir2_add_mesh() -> u32 {
    WORK.with_borrow_mut(|w| w.oir2.add_mesh(&w.f32_a, &w.u32_a))
}

/// Inputs: u32_a=[mesh_id, index_count, vertex_count, capacity, def_surf0..4, def_flags] (9 u32s),
/// u32_b=slot_flags(n), f32_a=slot_models(16n), f32_b=slot_colors(4n), u32_c=slot_surfaces(4n).
#[unsafe(no_mangle)]
pub extern "C" fn sm_oir2_add_draw() {
    WORK.with_borrow_mut(|w| {
        if w.u32_a.len() < 9 {
            return;
        }
        let h = &w.u32_a;
        let def_surf = [h[4], h[5], h[6], h[7]];
        w.oir2.add_draw(
            h[0],
            h[1],
            h[2],
            h[3],
            def_surf,
            h[8],
            &w.u32_b,
            &w.f32_a,
            &w.f32_b,
            &w.u32_c,
        );
    });
}

/// Writes OIR2 words to out_u32. Returns 0 on success, else error code.
#[unsafe(no_mangle)]
pub extern "C" fn sm_oir2_finish() -> u32 {
    WORK.with_borrow_mut(|w| {
        let Workspace { oir2, out_u32, .. } = &mut *w;
        match oir2.finish(out_u32) {
            Ok(()) => 0,
            Err(code) => code,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_new() -> u32 {
    WORK.with_borrow_mut(|w| w.rollers.create())
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_drop(id: u32) {
    WORK.with_borrow_mut(|w| w.rollers.drop_bank(id));
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_revision(id: u32) -> u32 {
    WORK.with_borrow(|w| w.rollers.get(id).map_or(0, |b| b.revision()))
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_allocate(id: u32) -> u32 {
    WORK.with_borrow_mut(|w| w.rollers.get_mut(id).map_or(0, |b| b.allocate()))
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_release(id: u32, row: u32) {
    WORK.with_borrow_mut(|w| {
        if let Some(b) = w.rollers.get_mut(id) {
            b.release(row as usize);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_drive(id: u32, row: u32, speed: f64, has_offset: u32, offset: f64) {
    WORK.with_borrow_mut(|w| {
        if let Some(b) = w.rollers.get_mut(id) {
            b.drive(row as usize, speed, (has_offset != 0).then_some(offset));
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_reset(id: u32, row: u32) {
    WORK.with_borrow_mut(|w| {
        if let Some(b) = w.rollers.get_mut(id) {
            b.reset(row as usize);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_set_time(id: u32, seconds: f64) {
    WORK.with_borrow_mut(|w| {
        if let Some(b) = w.rollers.get_mut(id) {
            b.set_time(seconds);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_angle(id: u32, row: u32) -> f64 {
    WORK.with_borrow(|w| w.rollers.get(id).map_or(0.0, |b| b.angle(row as usize)))
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_get(id: u32, row: u32) -> u32 {
    WORK.with_borrow(|w| w.rollers.get(id).map_or(0, |b| b.get(row as usize)))
}

#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_snapshot(id: u32) {
    WORK.with_borrow_mut(|w| {
        let Workspace { rollers, out_f64, .. } = &mut *w;
        out_f64.clear();
        if let Some(b) = rollers.get(id) {
            b.snapshot(out_f64);
        }
    });
}

/// Returns 1 if words were written to out_u32 (dirty or rebuild), else 0.
#[unsafe(no_mangle)]
pub extern "C" fn sm_rollers_flush(id: u32, rebuild: u32) -> u32 {
    WORK.with_borrow_mut(|w| {
        let Workspace { rollers, out_u32, .. } = &mut *w;
        rollers
            .get_mut(id)
            .is_some_and(|b| b.flush(rebuild != 0, out_u32)) as u32
    })
}

/// Inputs: f64_a=base_roots(16n), f64_b=cur_roots(16n). Returns 1 if pure translation (meta_f64[0..3]=delta).
#[unsafe(no_mangle)]
pub extern "C" fn sm_drag_translation() -> u32 {
    WORK.with_borrow_mut(|w| match crate::scene_table::drag_translation(&w.f64_a, &w.f64_b) {
        Some(delta) => {
            w.meta_f64[0..3].copy_from_slice(&delta);
            1
        }
        None => 0,
    })
}

/// Inputs: u32_a=rows, f32_a=positions, f32_b=quats. Outputs: out_f32=[pos(3n), quats(4n if rotate)].
#[unsafe(no_mangle)]
pub extern "C" fn sm_gather_body_poses(rotate: u32) {
    WORK.with_borrow_mut(|w| {
        let Workspace { u32_a, f32_a, f32_b, out_f32, .. } = &mut *w;
        crate::scene_table::gather_body_poses(u32_a, f32_a, f32_b, rotate != 0, out_f32);
    });
}

/// Inputs: f64_a=[base16, back16, axis3, travel] (36 f64s). Outputs: out_f64 (16 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_node_motion_offset(is_slide: u32) {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 36 {
            w.out_f64.clear();
            return;
        }
        let base: [f64; 16] = w.f64_a[0..16].try_into().unwrap();
        let back: [f64; 16] = w.f64_a[16..32].try_into().unwrap();
        let axis = [w.f64_a[32], w.f64_a[33], w.f64_a[34]];
        let m = crate::scene_table::node_motion_offset(&base, &back, axis, is_slide != 0, w.f64_a[35]);
        w.out_f64.clear();
        w.out_f64.extend_from_slice(&m);
    });
}

/// Inputs: f64_a=[uv4, sign, distance, rate, time] (8 f64s). Outputs: out_u32=[scale_word, offset_word].
#[unsafe(no_mangle)]
pub extern "C" fn sm_fabric_strip() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 8 {
            return;
        }
        let f = &w.f64_a;
        let (sc, off) = crate::scene_table::fabric_strip_words(
            [f[0], f[1], f[2], f[3]],
            f[4],
            f[5],
            f[6],
            f[7],
        );
        w.out_u32.clear();
        w.out_u32.push(sc);
        w.out_u32.push(off);
    });
}

// ---- Scene compilation passes ----

/// Inputs: f64_a=[min3, max3, section_size, half_wall_height] (8 f64s).
/// Returns 1 if valid (meta_f64[0]=width, meta_f64[1..4]=anchor3, out_f64=fit16), else 0.
#[unsafe(no_mangle)]
pub extern "C" fn sm_warehouse_tile_fit() -> u32 {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 8 {
            return 0;
        }
        let f = &w.f64_a;
        match crate::passes::warehouse_tile_fit(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            f[6],
            f[7],
        ) {
            Some((width, anchor, fit)) => {
                w.meta_f64[0] = width;
                w.meta_f64[1..4].copy_from_slice(&anchor);
                w.out_f64.clear();
                w.out_f64.extend_from_slice(&fit);
                1
            }
            None => 0,
        }
    })
}

/// Inputs: f64_a=[base16, mesh16, amount, dock_opening_height] (34 f64s). Outputs: out_f64 (16 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_warehouse_dock_leaf(kind: u32) {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 34 {
            return;
        }
        let base: [f64; 16] = w.f64_a[0..16].try_into().unwrap();
        let mesh: [f64; 16] = w.f64_a[16..32].try_into().unwrap();
        let m = crate::passes::warehouse_dock_leaf(&base, &mesh, w.f64_a[32], w.f64_a[33], kind);
        w.out_f64.clear();
        w.out_f64.extend_from_slice(&m);
    });
}

/// Inputs: f64_a=xz_pairs. Outputs: out_f64 (4*16 per column).
#[unsafe(no_mangle)]
pub extern "C" fn sm_warehouse_columns(height: f64, size: f64) {
    WORK.with_borrow_mut(|w| {
        let Workspace { f64_a, out_f64, .. } = &mut *w;
        crate::passes::warehouse_columns(f64_a, height, size, out_f64);
    });
}

/// Inputs: f64_a=[base16, width, height, dir, has_frame, frame_depth, room, slope] (23 f64s).
/// Outputs: out_f64=box matrices then bolt matrices (16 each), meta_f64[0]=boxes, meta_f64[1]=bolts.
#[unsafe(no_mangle)]
pub extern "C" fn sm_leg_station_matrices() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 23 {
            w.meta_f64[0] = 0.0;
            w.meta_f64[1] = 0.0;
            w.out_f64.clear();
            return;
        }
        let base: [f64; 16] = w.f64_a[0..16].try_into().unwrap();
        let f = &w.f64_a;
        let frame_depth = (f[19] != 0.0).then_some(f[20]);
        let (nb, nl) = crate::passes::leg_station_matrices(
            &base,
            f[16],
            f[17],
            f[18],
            frame_depth,
            f[21],
            f[22],
            &mut w.out_f64,
        );
        w.meta_f64[0] = nb as f64;
        w.meta_f64[1] = nl as f64;
    });
}

/// Inputs: f64_a=[center3, dir3, dist, min_dist, roof_hide_sin, clearance, shells(7*n)] (10 + 7n f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_distance_under_roof() -> f64 {
    WORK.with_borrow(|w| {
        if w.f64_a.len() < 10 {
            return 0.0;
        }
        let f = &w.f64_a;
        crate::passes::distance_under_roof(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            f[6],
            &f[10..],
            f[7],
            f[8],
            f[9],
        )
    })
}

/// Returns 1 if snapped (meta_f64[0..3]=[theta, phi, axis_bool]), else 0.
#[unsafe(no_mangle)]
pub extern "C" fn sm_snap_orbit_angles(theta: f64, phi: f64, min_phi: f64, max_phi: f64) -> u32 {
    WORK.with_borrow_mut(|w| {
        match crate::passes::snap_orbit_angles(theta, phi, min_phi, max_phi) {
            Some((t, p, axis)) => {
                w.meta_f64[0] = t;
                w.meta_f64[1] = p;
                w.meta_f64[2] = if axis { 1.0 } else { 0.0 };
                1
            }
            None => 0,
        }
    })
}

/// Inputs: f64_a=[cam20, frame16, offset3, half3, width] (43 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_grip_draw_box(color: u32) {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 43 {
            return;
        }
        let Some(cam) = crate::ink::CamParams::from_slice(&w.f64_a[0..20]) else {
            return;
        };
        let frame: [f64; 16] = w.f64_a[20..36].try_into().unwrap();
        let f = &w.f64_a;
        crate::passes::grip_draw_box(
            &mut w.ink,
            &cam,
            &frame,
            [f[36], f[37], f[38]],
            [f[39], f[40], f[41]],
            f[42],
            color,
        );
    });
}

/// Inputs: f64_a=[center3, axis3, arm3, lo, hi, angle] (12 f64s). Outputs: out_f64 (65*3 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_robot_arc_points() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 12 {
            w.out_f64.clear();
            return;
        }
        let f = &w.f64_a;
        crate::passes::robot_arc_points(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            [f[6], f[7], f[8]],
            f[9],
            f[10],
            f[11],
            &mut w.out_f64,
        );
    });
}

/// Inputs: f64_a=[part_pos3, rot_y, lift, half_w, z_sign, samples_xya(3n)] (7 + 3n f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_guard_wall_world_points() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 7 {
            w.out_f64.clear();
            return;
        }
        let Workspace { f64_a, out_f64, .. } = &mut *w;
        crate::passes::guard_wall_world_points(
            [f64_a[0], f64_a[1], f64_a[2]],
            f64_a[3],
            &f64_a[7..],
            f64_a[4],
            f64_a[5],
            f64_a[6],
            out_f64,
        );
    });
}

/// Inputs: u32_a=rows, u32_b=colors. Outputs: out_u32=[row0, col0, ...].
#[unsafe(no_mangle)]
pub extern "C" fn sm_pack_highlights() {
    WORK.with_borrow_mut(|w| {
        let Workspace { u32_a, u32_b, out_u32, .. } = &mut *w;
        crate::passes::pack_highlights(u32_a, u32_b, out_u32);
    });
}

/// Inputs: f64_a=[from3, target3, dt, remaining, has_remaining, yaw] (10 f64s). Outputs: out_f64 (16 f64s).
#[unsafe(no_mangle)]
pub extern "C" fn sm_cargo_carry_matrix() {
    WORK.with_borrow_mut(|w| {
        if w.f64_a.len() < 10 {
            return;
        }
        let f = &w.f64_a;
        let m = crate::passes::cargo_carry_matrix(
            [f[0], f[1], f[2]],
            [f[3], f[4], f[5]],
            f[6],
            f[7],
            f[8] != 0.0,
            f[9],
        );
        w.out_f64.clear();
        w.out_f64.extend_from_slice(&m);
    });
}

//! Rounded box, cardboard box, pallet (with packed UV atlas), and tote cargo mesh builders.
//! Matches `src/render/parts/{roundedBoxMesh,cargoBoxMesh,palletMesh,toteMesh}.ts` and `src/core/{pallet,tote}.ts`.

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PalletKind {
    Deck = 0,
    Stringer = 1,
    Block = 2,
    Runner = 3,
}

#[derive(Clone, Copy)]
pub struct PalletPiece {
    pub kind: PalletKind,
    pub center: [f64; 3],
    pub half: [f64; 3],
}

#[derive(Clone, Copy)]
pub struct TotePiece {
    pub center: [f64; 3],
    pub half: [f64; 3],
}

#[derive(Clone, Copy)]
pub struct FaceRect {
    pub u0: f64,
    pub v0: f64,
    pub w: f64,
    pub h: f64,
    pub rotated: bool,
}

#[derive(Default)]
pub struct RawMesh {
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
    pub uvs: Vec<f32>,
    pub indices: Vec<u32>,
    pub pieces: Vec<u8>,
}

#[inline]
fn face_point(face: usize, s: f64, t: f64) -> [f64; 3] {
    match face {
        0 => [s, t, 1.0],
        1 => [-s, t, -1.0],
        2 => [s, 1.0, -t],
        3 => [s, -1.0, t],
        4 => [1.0, t, -s],
        _ => [-1.0, t, s],
    }
}

#[inline]
fn face_axes(face: usize) -> (usize, usize) {
    match face {
        0 | 1 => (0, 1),
        2 | 3 => (0, 2),
        _ => (2, 1),
    }
}

#[inline]
fn face_normal(face: usize) -> (usize, i32) {
    match face {
        0 => (2, 1),
        1 => (2, -1),
        2 => (1, 1),
        3 => (1, -1),
        4 => (0, 1),
        _ => (0, -1),
    }
}

pub fn append_rounded_box(
    out: &mut RawMesh,
    center: [f64; 3],
    half: [f64; 3],
    radius: f64,
    steps: usize,
    rects: &[FaceRect; 6],
) {
    let inner = [half[0] - radius, half[1] - radius, half[2] - radius];
    let mut grids: [Vec<f64>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    for axis in 0..3 {
        let g = &mut grids[axis];
        g.reserve(2 * (steps + 1));
        let r = radius / half[axis];
        let sf = steps as f64;
        for i in 0..=steps {
            g.push(-1.0 + (r * i as f64) / sf);
        }
        for i in 0..=steps {
            g.push(1.0 - r + (r * i as f64) / sf);
        }
    }
    for (f, rect) in rects.iter().enumerate() {
        let (s_axis, t_axis) = face_axes(f);
        let gs = &grids[s_axis];
        let gt = &grids[t_axis];
        let base = (out.positions.len() / 3) as u32;
        for &t in gt {
            for &s in gs {
                let p = face_point(f, s, t);
                let mut offset = [0.0f64; 3];
                for k in 0..3 {
                    let c = p[k] * half[k];
                    offset[k] = c - c.clamp(-inner[k], inner[k]);
                }
                let len = (offset[0] * offset[0] + offset[1] * offset[1] + offset[2] * offset[2]).sqrt();
                for k in 0..3 {
                    let dir = offset[k] / len;
                    out.normals.push(dir as f32);
                    out.positions
                        .push((center[k] + p[k] * half[k] - offset[k] + dir * radius) as f32);
                }
                let s01 = (s + 1.0) * 0.5;
                let t01 = (1.0 - t) * 0.5;
                if rect.rotated {
                    out.uvs.push((rect.u0 + t01 * rect.w) as f32);
                    out.uvs.push((rect.v0 + (1.0 - s01) * rect.h) as f32);
                } else {
                    out.uvs.push((rect.u0 + s01 * rect.w) as f32);
                    out.uvs.push((rect.v0 + t01 * rect.h) as f32);
                }
            }
        }
        let n = gs.len() as u32;
        let m = gt.len() as u32;
        for j in 0..m - 1 {
            for i in 0..n - 1 {
                let a = base + j * n + i;
                let b = a + 1;
                let c = a + n;
                let d = c + 1;
                out.indices.extend_from_slice(&[a, b, d, a, d, c]);
            }
        }
    }
}

pub fn cargo_box_mesh() -> RawMesh {
    const BEVEL: f64 = 0.03;
    const GUTTER: f64 = 6.0 / 1024.0;
    let cell = |col: f64, row: f64, w: f64| FaceRect {
        u0: col / 3.0 + GUTTER,
        v0: row / 3.0 + GUTTER,
        w: w / 3.0 - 2.0 * GUTTER,
        h: 1.0 / 3.0 - 2.0 * GUTTER,
        rotated: false,
    };
    let cells = [
        cell(0.0, 0.0, 1.5),
        cell(1.5, 0.0, 1.5),
        cell(0.0, 1.0, 1.5),
        cell(1.5, 1.0, 1.5),
        cell(0.0, 2.0, 1.0),
        cell(1.5, 2.0, 1.0),
    ];
    let mut out = RawMesh::default();
    append_rounded_box(&mut out, [0.0, 0.0, 0.0], [1.0, 1.0, 1.0], BEVEL, 1, &cells);
    out
}

// ---- Pallet geometry & UV atlas packer ----

const PALLET_DEF_L: f64 = 1.22;
const PALLET_DEF_H: f64 = 0.135;
const PALLET_DEF_W: f64 = 1.02;

fn is_eur_design(length: f64, width: f64) -> bool {
    ((length - 1.2).abs() < 0.001 && (width - 0.8).abs() < 0.001)
        || ((length - 1.2).abs() < 0.001 && (width - 1.0).abs() < 0.001)
}

pub fn pallet_pieces(length: f64, width: f64, height: f64) -> Vec<PalletPiece> {
    if is_eur_design(length, width) {
        const EUR_T: f64 = 0.022;
        const EUR_WIDE: f64 = 0.145;
        const EUR_NARROW: f64 = 0.1;
        let top = height / 2.0;
        let bottom = -height / 2.0;
        let stringer_under = top - 2.0 * EUR_T;
        let runner_top = bottom + EUR_T;
        let xs = [-(length / 2.0 - EUR_WIDE / 2.0), 0.0, length / 2.0 - EUR_WIDE / 2.0];
        let zs = [
            (-(width / 2.0 - EUR_NARROW / 2.0), EUR_NARROW / 2.0),
            (0.0, EUR_WIDE / 2.0),
            (width / 2.0 - EUR_NARROW / 2.0, EUR_NARROW / 2.0),
        ];
        let boards: &[f64] = if width > 0.9 {
            &[EUR_WIDE, EUR_NARROW, EUR_NARROW, EUR_WIDE, EUR_NARROW, EUR_NARROW, EUR_WIDE]
        } else {
            &[EUR_WIDE, EUR_NARROW, EUR_WIDE, EUR_NARROW, EUR_WIDE]
        };
        let sum: f64 = boards.iter().sum();
        let gap = (width - sum) / (boards.len() - 1) as f64;
        let mut out = Vec::with_capacity(3 + 9 + 3 + boards.len());
        for &(z, hz) in &zs {
            out.push(PalletPiece {
                kind: PalletKind::Runner,
                center: [0.0, bottom + EUR_T / 2.0, z],
                half: [length / 2.0, EUR_T / 2.0, hz],
            });
        }
        for &x in &xs {
            for &(z, hz) in &zs {
                out.push(PalletPiece {
                    kind: PalletKind::Block,
                    center: [x, (runner_top + stringer_under) / 2.0, z],
                    half: [EUR_WIDE / 2.0, (stringer_under - runner_top) / 2.0, hz],
                });
            }
        }
        for &x in &xs {
            out.push(PalletPiece {
                kind: PalletKind::Stringer,
                center: [x, stringer_under + EUR_T / 2.0, 0.0],
                half: [EUR_WIDE / 2.0, EUR_T / 2.0, width / 2.0],
            });
        }
        let mut at = -width / 2.0;
        for &w in boards {
            out.push(PalletPiece {
                kind: PalletKind::Deck,
                center: [0.0, top - EUR_T / 2.0, at + w / 2.0],
                half: [length / 2.0, EUR_T / 2.0, w / 2.0],
            });
            at += w + gap;
        }
        out
    } else {
        const DECK_T: f64 = 0.0245;
        const STRINGER_T: f64 = 0.016;
        const BOARD_W: f64 = 0.095;
        const BLOCK_HALF: [f64; 2] = [0.04, 0.0455];
        const BLOCK_INSET: [f64; 2] = [0.054, 0.05];
        const BOARD_INSET: f64 = BOARD_W / 2.0;
        const TOP_BOARD_W: [f64; 8] = [0.107, 0.087, 0.095, 0.105, 0.098, 0.095, 0.095, 0.095];
        const TOP_BOARD_AT: [f64; 8] = [0.0, 0.1474, 0.2897, 0.4293, 0.5716, 0.7157, 0.8580, 1.0];
        const FIRST_BOARD_INSET: f64 = 0.0555;
        let top = height / 2.0;
        let bottom = -height / 2.0;
        let stringer_under = top - DECK_T - STRINGER_T;
        let runner_top = bottom + DECK_T;
        let bx = length / 2.0 - BLOCK_INSET[0];
        let bz = width / 2.0 - BLOCK_INSET[1];
        let rx = length / 2.0 - BOARD_INSET;
        let sz = width / 2.0 - BOARD_INSET;
        let first = -length / 2.0 + FIRST_BOARD_INSET;
        let last = length / 2.0 - TOP_BOARD_W[7] / 2.0;
        let mut out = Vec::with_capacity(23);
        for x in [-rx, 0.0, rx] {
            out.push(PalletPiece {
                kind: PalletKind::Runner,
                center: [x, bottom + DECK_T / 2.0, 0.0],
                half: [BOARD_W / 2.0, DECK_T / 2.0, width / 2.0],
            });
        }
        for x in [-bx, 0.0, bx] {
            for z in [-bz, 0.0, bz] {
                out.push(PalletPiece {
                    kind: PalletKind::Block,
                    center: [x, (runner_top + stringer_under) / 2.0, z],
                    half: [BLOCK_HALF[0], (stringer_under - runner_top) / 2.0, BLOCK_HALF[1]],
                });
            }
        }
        for z in [-sz, 0.0, sz] {
            out.push(PalletPiece {
                kind: PalletKind::Stringer,
                center: [0.0, stringer_under + STRINGER_T / 2.0, z],
                half: [length / 2.0, STRINGER_T / 2.0, BOARD_W / 2.0],
            });
        }
        for i in 0..8 {
            let w = TOP_BOARD_W[i];
            out.push(PalletPiece {
                kind: PalletKind::Deck,
                center: [first + (last - first) * TOP_BOARD_AT[i], top - DECK_T / 2.0, 0.0],
                half: [w / 2.0, DECK_T / 2.0, width / 2.0],
            });
        }
        out
    }
}

#[derive(Clone, Copy)]
struct AtlasItem {
    piece: usize,
    face: usize,
    w: f64,
    h: f64,
    rotated: bool,
}

fn column_pack(rects: &[AtlasItem], scale: f64) -> Option<Vec<FaceRect>> {
    const GUTTER: f64 = 4.0 / 1024.0;
    struct Row {
        y: f64,
        h: f64,
        used: f64,
    }
    struct Column {
        x: f64,
        w: f64,
        rows: Vec<Row>,
        bottom: f64,
    }
    let mut columns: Vec<Column> = Vec::new();
    let mut out = Vec::with_capacity(rects.len());
    for r in rects {
        let w = r.w * scale + 2.0 * GUTTER;
        let h = r.h * scale + 2.0 * GUTTER;
        let mut placed = None;
        for c in &mut columns {
            if w > c.w {
                continue;
            }
            if let Some(row) = c.rows.iter_mut().find(|row| h <= row.h && row.used + w <= c.w) {
                placed = Some((c.x + row.used, row.y));
                row.used += w;
                break;
            }
            if c.bottom + h <= 1.0 {
                let y = c.bottom;
                c.rows.push(Row { y, h, used: w });
                c.bottom += h;
                placed = Some((c.x, y));
                break;
            }
        }
        let (x, y) = match placed {
            Some(pos) => pos,
            None => {
                let x = columns.iter().fold(0.0f64, |end, c| end.max(c.x + c.w));
                if x + w > 1.0 || h > 1.0 {
                    return None;
                }
                columns.push(Column {
                    x,
                    w,
                    rows: vec![Row { y: 0.0, h, used: w }],
                    bottom: h,
                });
                (x, 0.0)
            }
        };
        out.push(FaceRect {
            u0: x + GUTTER,
            v0: y + GUTTER,
            w: w - 2.0 * GUTTER,
            h: h - 2.0 * GUTTER,
            rotated: r.rotated,
        });
    }
    Some(out)
}

fn pack_default_pallet_atlas(default_pieces: &[PalletPiece]) -> Vec<[FaceRect; 6]> {
    let mut rects = Vec::with_capacity(default_pieces.len() * 6);
    for (piece, p) in default_pieces.iter().enumerate() {
        for face in 0..6 {
            let (sa, ta) = face_axes(face);
            let s_len = p.half[sa] * 2.0;
            let t_len = p.half[ta] * 2.0;
            let rotated = t_len > s_len;
            rects.push(AtlasItem {
                piece,
                face,
                w: if rotated { t_len } else { s_len },
                h: if rotated { s_len } else { t_len },
                rotated,
            });
        }
    }
    rects.sort_by(|a, b| {
        b.w.total_cmp(&a.w).then_with(|| b.h.total_cmp(&a.h))
    });
    let mut lo = 0.1f64;
    let mut hi = 2.0f64;
    for _ in 0..30 {
        let mid = (lo + hi) * 0.5;
        if column_pack(&rects, mid).is_some() {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let packed = column_pack(&rects, lo).expect("default pallet atlas must pack");
    let empty = FaceRect {
        u0: 0.0,
        v0: 0.0,
        w: 0.0,
        h: 0.0,
        rotated: false,
    };
    let mut table = vec![[empty; 6]; default_pieces.len()];
    for (r, fr) in rects.iter().zip(packed) {
        table[r.piece][r.face] = fr;
    }
    table
}

fn axis_rank(half: [f64; 3], axis: usize) -> usize {
    let mut order = [0usize, 1, 2];
    order.sort_by(|&a, &b| half[a].total_cmp(&half[b]).then_with(|| a.cmp(&b)));
    order.iter().position(|&x| x == axis).unwrap_or(0)
}

fn kind_rect(
    default_pieces: &[PalletPiece],
    atlas: &[[FaceRect; 6]],
    p: PalletPiece,
    nth: usize,
    face: usize,
) -> FaceRect {
    let of_kind: Vec<(PalletPiece, usize)> = default_pieces
        .iter()
        .copied()
        .enumerate()
        .filter(|(_, q)| q.kind == p.kind)
        .map(|(i, q)| (q, i))
        .collect();
    let (tpl, ti) = of_kind[nth % of_kind.len()];
    let (axis, sign) = face_normal(face);
    let want = axis_rank(p.half, axis);
    let tpl_axis = (0..3).find(|&a| axis_rank(tpl.half, a) == want).unwrap_or(0);
    let tpl_face = (0..6)
        .find(|&f| {
            let (a, s) = face_normal(f);
            a == tpl_axis && s == sign
        })
        .unwrap_or(0);
    let r = atlas[ti][tpl_face];
    let (sa, ta) = face_axes(face);
    FaceRect {
        u0: r.u0,
        v0: r.v0,
        w: r.w,
        h: r.h,
        rotated: p.half[ta] > p.half[sa],
    }
}

pub fn pallet_mesh(length: f64, width: f64, height: f64) -> RawMesh {
    const EDGE_RADIUS: f64 = 0.003;
    let default_pieces = pallet_pieces(PALLET_DEF_L, PALLET_DEF_W, PALLET_DEF_H);
    let atlas = pack_default_pallet_atlas(&default_pieces);
    let pieces = pallet_pieces(length, width, height);
    let same_design = !is_eur_design(length, width);
    let mut out = RawMesh::default();
    let mut seen = [0usize; 4];
    for (i, &p) in pieces.iter().enumerate() {
        let before = out.positions.len() / 3;
        let k = p.kind as usize;
        let nth = seen[k];
        seen[k] += 1;
        let rects = if same_design {
            atlas[i]
        } else {
            let mut arr = [atlas[0][0]; 6];
            for f in 0..6 {
                arr[f] = kind_rect(&default_pieces, &atlas, p, nth, f);
            }
            arr
        };
        append_rounded_box(&mut out, p.center, p.half, EDGE_RADIUS, 1, &rects);
        let after = out.positions.len() / 3;
        out.pieces.resize(out.pieces.len() + (after - before), i as u8);
    }
    out
}

// ---- Tote geometry ----

fn tote_span(x0: f64, x1: f64, y0: f64, y1: f64, z0: f64, z1: f64) -> TotePiece {
    TotePiece {
        center: [(x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5],
        half: [(x1 - x0) * 0.5, (y1 - y0) * 0.5, (z1 - z0) * 0.5],
    }
}

pub fn tote_pieces(length: f64, height: f64, width: f64) -> Vec<TotePiece> {
    const TOTE_RIM_H: f64 = 0.025;
    const TOTE_RIM_OUT: f64 = 0.012;
    const TOTE_WALL_T: f64 = 0.005;
    const TOTE_RIM_IN: f64 = 0.004;
    const TOTE_RIM_DEPTH: f64 = TOTE_RIM_OUT + TOTE_WALL_T + TOTE_RIM_IN;
    const TOTE_FOOT_H: f64 = 0.015;
    const TOTE_FOOT_CLEARANCE: f64 = 0.003;
    const TOTE_FLOOR_T: f64 = 0.008;
    const RIB_HALF: f64 = 0.004;
    const RIB_PITCH: f64 = 0.1;
    const HOLE_W: f64 = 0.12;
    const HOLE_H: f64 = 0.035;
    const GRIP_H: f64 = 0.02;

    let hx = length / 2.0;
    let hy = height / 2.0;
    let hz = width / 2.0;
    let wx = hx - TOTE_RIM_OUT;
    let wz = hz - TOTE_RIM_OUT;
    let ledge = -hy + TOTE_FOOT_H;
    let floor_top = ledge + TOTE_FLOOR_T;
    let rim_bottom = hy - TOTE_RIM_H;
    let wall_top = rim_bottom + 0.002;
    let foot = TOTE_RIM_DEPTH + TOTE_FOOT_CLEARANCE;

    let mut out = Vec::with_capacity(48);
    out.push(tote_span(-hx + foot, hx - foot, -hy, ledge + 0.001, -hz + foot, hz - foot));
    out.push(tote_span(
        -wx + TOTE_WALL_T / 2.0,
        wx - TOTE_WALL_T / 2.0,
        ledge,
        floor_top,
        -wz + TOTE_WALL_T / 2.0,
        wz - TOTE_WALL_T / 2.0,
    ));
    for s in [1.0f64, -1.0] {
        out.push(tote_span(
            -wx,
            wx,
            ledge,
            wall_top,
            if s > 0.0 { wz - TOTE_WALL_T } else { -wz },
            if s > 0.0 { wz } else { -wz + TOTE_WALL_T },
        ));
    }
    let hole_w = HOLE_W.min(width * 0.4);
    let hole_top = rim_bottom - GRIP_H;
    let hole_bottom = (floor_top + 0.01).max(hole_top - HOLE_H);
    let ez = wz - TOTE_WALL_T / 2.0;
    for s in [1.0f64, -1.0] {
        let x0 = if s > 0.0 { wx - TOTE_WALL_T } else { -wx };
        let x1 = if s > 0.0 { wx } else { -wx + TOTE_WALL_T };
        out.push(tote_span(x0, x1, ledge, hole_bottom, -ez, ez));
        out.push(tote_span(x0, x1, ledge, wall_top, hole_w / 2.0, ez));
        out.push(tote_span(x0, x1, ledge, wall_top, -ez, -hole_w / 2.0));
        out.push(tote_span(x0, x1, hole_top, wall_top, -hole_w / 2.0, hole_w / 2.0));
    }
    for s in [1.0f64, -1.0] {
        out.push(tote_span(
            -hx,
            hx,
            rim_bottom,
            hy,
            if s > 0.0 { hz - TOTE_RIM_DEPTH } else { -hz },
            if s > 0.0 { hz } else { -hz + TOTE_RIM_DEPTH },
        ));
    }
    for s in [1.0f64, -1.0] {
        out.push(tote_span(
            if s > 0.0 { hx - TOTE_RIM_DEPTH } else { -hx },
            if s > 0.0 { hx } else { -hx + TOTE_RIM_DEPTH },
            rim_bottom,
            hy,
            -hz + TOTE_RIM_DEPTH,
            hz - TOTE_RIM_DEPTH,
        ));
    }
    let rib_bottom = ledge + 0.003;
    let rib_top = rim_bottom + 0.001;
    let end = wx - 0.015;
    // Match JS Math.round(x) = floor(x + 0.5)
    let n = (((2.0 * end) / RIB_PITCH + 0.5).floor() as isize + 1).max(2) as usize;
    for i in 0..n {
        let x = -end + (2.0 * end * i as f64) / (n - 1) as f64;
        for s in [1.0f64, -1.0] {
            out.push(tote_span(
                x - RIB_HALF,
                x + RIB_HALF,
                rib_bottom,
                rib_top,
                if s > 0.0 { wz } else { -hz + 0.002 },
                if s > 0.0 { hz - 0.002 } else { -wz },
            ));
        }
    }
    let z0 = hole_w / 2.0 + 0.012;
    let z1 = wz - 0.015;
    let end_ribs: &[f64] = if z1 - z0 > 2.0 * RIB_HALF {
        &[z0, z1]
    } else {
        &[z0]
    };
    for &z in end_ribs {
        for zs in [z, -z] {
            for s in [1.0f64, -1.0] {
                out.push(tote_span(
                    if s > 0.0 { wx } else { -hx + 0.002 },
                    if s > 0.0 { hx - 0.002 } else { -wx },
                    rib_bottom,
                    rib_top,
                    zs - RIB_HALF,
                    zs + RIB_HALF,
                ));
            }
        }
    }
    out
}

pub fn tote_mesh(length: f64, height: f64, width: f64) -> RawMesh {
    const EDGE_RADIUS: f64 = 0.0015;
    let full = [FaceRect {
        u0: 0.0,
        v0: 0.0,
        w: 1.0,
        h: 1.0,
        rotated: false,
    }; 6];
    let mut out = RawMesh::default();
    for p in tote_pieces(length, height, width) {
        append_rounded_box(&mut out, p.center, p.half, EDGE_RADIUS, 1, &full);
    }
    out
}

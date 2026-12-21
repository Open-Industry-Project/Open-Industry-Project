//! Pallet board/block/runner layout, physics collider decomposition, and fork channel entry (`core/pallet.ts`).

pub const PALLET_SIZE: [f64; 3] = [1.22, 0.135, 1.02];

const HEIGHT: f64 = PALLET_SIZE[1];
const DECK_T: f64 = 0.0245;
const STRINGER_T: f64 = 0.016;
const BOARD_W: f64 = 0.095;
const BLOCK_HALF: [f64; 2] = [0.04, 0.0455];
const BLOCK_INSET: [f64; 2] = [0.054, 0.05];
const BOARD_INSET: f64 = BOARD_W / 2.0;
const TOP_BOARD_W: [f64; 8] = [0.107, 0.087, 0.095, 0.105, 0.098, 0.095, 0.095, 0.095];
const TOP_BOARD_AT: [f64; 8] = [0.0, 0.1474, 0.2897, 0.4293, 0.5716, 0.7157, 0.8580, 1.0];
const FIRST_BOARD_INSET: f64 = 0.0555;

const EUR_T: f64 = 0.022;
const EUR_WIDE: f64 = 0.145;
const EUR_NARROW: f64 = 0.1;

/// 0 = deck, 1 = stringer, 2 = block, 3 = runner.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PalletPiece {
    pub kind: u8,
    pub center: [f64; 3],
    pub half: [f64; 3],
}

#[derive(Clone, Debug, PartialEq)]
pub struct PalletBlock {
    pub x: f64,
    pub z: f64,
    pub hx: f64,
    pub hz: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PalletRunner {
    /// true = along X, false = along Z
    pub along_x: bool,
    pub at: f64,
    pub half_width: f64,
    pub thickness: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PalletCollider {
    pub deck_thickness: f64,
    pub blocks: Vec<PalletBlock>,
    pub runners: Vec<PalletRunner>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FaceEntry {
    pub fits: bool,
    pub from: f64,
    pub to: f64,
}

pub fn is_eur_design(length: f64, width: f64) -> bool {
    const EUR: [(f64, f64); 2] = [(1.2, 0.8), (1.2, 1.0)];
    EUR.iter()
        .any(|&(l, w)| (l - length).abs() < 0.001 && (w - width).abs() < 0.001)
}

pub fn pallet_pieces(length: f64, width: f64, height: f64) -> Vec<PalletPiece> {
    if is_eur_design(length, width) {
        eur_pieces(length, width, height)
    } else {
        block_pieces(length, width, height)
    }
}

fn block_pieces(length: f64, width: f64, height: f64) -> Vec<PalletPiece> {
    let top = height / 2.0;
    let bottom = -height / 2.0;
    let stringer_under = top - DECK_T - STRINGER_T;
    let runner_top = bottom + DECK_T;
    let bx = length / 2.0 - BLOCK_INSET[0];
    let bz = width / 2.0 - BLOCK_INSET[1];
    let rx = length / 2.0 - BOARD_INSET;
    let sz = width / 2.0 - BOARD_INSET;
    let first = -length / 2.0 + FIRST_BOARD_INSET;
    let last = length / 2.0 - TOP_BOARD_W[TOP_BOARD_W.len() - 1] / 2.0;

    let mut out = Vec::with_capacity(23);
    for x in [-rx, 0.0, rx] {
        out.push(PalletPiece {
            kind: 3,
            center: [x, bottom + DECK_T / 2.0, 0.0],
            half: [BOARD_W / 2.0, DECK_T / 2.0, width / 2.0],
        });
    }
    for x in [-bx, 0.0, bx] {
        for z in [-bz, 0.0, bz] {
            out.push(PalletPiece {
                kind: 2,
                center: [x, (runner_top + stringer_under) / 2.0, z],
                half: [BLOCK_HALF[0], (stringer_under - runner_top) / 2.0, BLOCK_HALF[1]],
            });
        }
    }
    for z in [-sz, 0.0, sz] {
        out.push(PalletPiece {
            kind: 1,
            center: [0.0, stringer_under + STRINGER_T / 2.0, z],
            half: [length / 2.0, STRINGER_T / 2.0, BOARD_W / 2.0],
        });
    }
    for i in 0..TOP_BOARD_W.len() {
        out.push(PalletPiece {
            kind: 0,
            center: [first + (last - first) * TOP_BOARD_AT[i], top - DECK_T / 2.0, 0.0],
            half: [TOP_BOARD_W[i] / 2.0, DECK_T / 2.0, width / 2.0],
        });
    }
    out
}

fn eur_pieces(length: f64, width: f64, height: f64) -> Vec<PalletPiece> {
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
    let sum_w: f64 = boards.iter().sum();
    let gap = (width - sum_w) / (boards.len() - 1) as f64;

    let mut out = Vec::with_capacity(15 + boards.len());
    for &(z, hz) in &zs {
        out.push(PalletPiece {
            kind: 3,
            center: [0.0, bottom + EUR_T / 2.0, z],
            half: [length / 2.0, EUR_T / 2.0, hz],
        });
    }
    for &x in &xs {
        for &(z, hz) in &zs {
            out.push(PalletPiece {
                kind: 2,
                center: [x, (runner_top + stringer_under) / 2.0, z],
                half: [EUR_WIDE / 2.0, (stringer_under - runner_top) / 2.0, hz],
            });
        }
    }
    for &x in &xs {
        out.push(PalletPiece {
            kind: 1,
            center: [x, stringer_under + EUR_T / 2.0, 0.0],
            half: [EUR_WIDE / 2.0, EUR_T / 2.0, width / 2.0],
        });
    }
    let mut at = -width / 2.0;
    for &w in boards {
        out.push(PalletPiece {
            kind: 0,
            center: [0.0, top - EUR_T / 2.0, at + w / 2.0],
            half: [length / 2.0, EUR_T / 2.0, w / 2.0],
        });
        at += w + gap;
    }
    out
}

pub fn pallet_collider(length: f64, width: f64, height: f64) -> PalletCollider {
    let pieces = pallet_pieces(length, width, height);
    let mut blocks = Vec::new();
    let mut runners = Vec::new();
    let mut max_block_top = f64::NEG_INFINITY;
    for p in pieces {
        if p.kind == 2 {
            let top = p.center[1] + p.half[1];
            if top > max_block_top {
                max_block_top = top;
            }
            blocks.push(PalletBlock {
                x: p.center[0],
                z: p.center[2],
                hx: p.half[0],
                hz: p.half[2],
            });
        } else if p.kind == 3 {
            if p.half[0] > p.half[2] {
                runners.push(PalletRunner {
                    along_x: true,
                    at: p.center[2],
                    half_width: p.half[2],
                    thickness: p.half[1] * 2.0,
                });
            } else {
                runners.push(PalletRunner {
                    along_x: false,
                    at: p.center[0],
                    half_width: p.half[0],
                    thickness: p.half[1] * 2.0,
                });
            }
        }
    }
    PalletCollider {
        deck_thickness: height / 2.0 - max_block_top,
        blocks,
        runners,
    }
}

pub fn pallet_fork_entry(
    length: f64,
    width: f64,
    height: f64,
    spread: f64,
    blade_width: f64,
    blade_thickness: f64,
) -> (FaceEntry, FaceEntry) {
    let c = pallet_collider(length, width, height);
    let ceiling = height - c.deck_thickness;
    const CLEAR: f64 = 0.004;
    let blades = [
        (-spread / 2.0 - blade_width / 2.0, -spread / 2.0 + blade_width / 2.0),
        (spread / 2.0 - blade_width / 2.0, spread / 2.0 + blade_width / 2.0),
    ];

    let in_channels = |rows: &[(f64, f64)]| -> bool {
        let mut uniq: Vec<(f64, f64)> = Vec::new();
        for &(a, b) in rows {
            if !uniq.iter().any(|&(ua, ub)| ua == a && ub == b) {
                uniq.push((a, b));
            }
        }
        uniq.sort_by(|a, b| a.0.total_cmp(&b.0));
        blades.iter().all(|&(lo, hi)| {
            uniq.windows(2)
                .any(|w| lo - CLEAR >= w[0].1 && hi + CLEAR <= w[1].0)
        })
    };

    let clear_of = |spans: &[(f64, f64)]| -> bool {
        blades
            .iter()
            .all(|&(lo, hi)| spans.iter().all(|&(a, b)| hi + CLEAR <= a || lo - CLEAR >= b))
    };

    let tall = |from: f64| -> bool { ceiling - from >= blade_thickness + 2.0 * CLEAR };

    let from_for = |along_x: bool| -> f64 {
        let mut across_max = 0.0_f64;
        let mut has_across = false;
        let mut along_spans = Vec::new();
        let mut along_max = 0.0_f64;
        for r in &c.runners {
            if r.along_x == along_x {
                along_spans.push((r.at - r.half_width, r.at + r.half_width));
                along_max = along_max.max(r.thickness);
            } else {
                has_across = true;
                across_max = across_max.max(r.thickness);
            }
        }
        if has_across {
            return across_max;
        }
        if clear_of(&along_spans) { 0.0 } else { along_max }
    };

    let long_from = from_for(false);
    let short_from = from_for(true);
    let x_rows: Vec<(f64, f64)> = c.blocks.iter().map(|b| (b.x - b.hx, b.x + b.hx)).collect();
    let z_rows: Vec<(f64, f64)> = c.blocks.iter().map(|b| (b.z - b.hz, b.z + b.hz)).collect();

    let long = FaceEntry {
        fits: in_channels(&x_rows) && tall(long_from),
        from: long_from,
        to: ceiling,
    };
    let short = FaceEntry {
        fits: in_channels(&z_rows) && tall(short_from),
        from: short_from,
        to: ceiling,
    };
    (long, short)
}

pub fn fitting_spreads(
    length: f64,
    width: f64,
    short_face: bool,
    blade_width: f64,
    blade_thickness: f64,
) -> Option<[f64; 2]> {
    let mut lo: Option<f64> = None;
    let mut hi: Option<f64> = None;
    let mut mm = 200;
    while mm <= 1000 {
        let spread = mm as f64 / 1000.0;
        let (long_f, short_f) = pallet_fork_entry(length, width, HEIGHT, spread, blade_width, blade_thickness);
        let fits = if short_face { short_f.fits } else { long_f.fits };
        if fits {
            if lo.is_none() {
                lo = Some(spread);
            }
            hi = Some(spread);
        } else if lo.is_some() {
            break;
        }
        mm += 5;
    }
    match (lo, hi) {
        (Some(a), Some(b)) => Some([a, b]),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_block_and_eur_pallets_match_expected_piece_counts() {
        let blk = pallet_pieces(PALLET_SIZE[0], PALLET_SIZE[2], PALLET_SIZE[1]);
        assert_eq!(blk.len(), 23);
        let eur = pallet_pieces(1.2, 0.8, 0.144);
        assert_eq!(eur.len(), 20);
        let (long_f, short_f) = pallet_fork_entry(1.2, 0.8, 0.144, 0.38, 0.1, 0.04);
        assert!(short_f.fits);
        assert!(short_f.from == 0.0);
        assert!(long_f.from > 0.0);
    }
}

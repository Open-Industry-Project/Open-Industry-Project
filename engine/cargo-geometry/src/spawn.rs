//! Cargo creation, authored stock and unit assembly.
use super::{
    geometry::{apply, mul, quat, vec},
    run, wrap,
};

// A product overrides a requested kind. A unit supplies its own cargo pieces.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn spawn_batch(fx: f64, fz: f64) {
    run(|d| {
        let (at, rows) = d.split_at_mut(3);
        let yaw = (-fz).atan2(fx);
        for row in rows.as_chunks_mut::<8>().0 {
            let [x, y, z, turn, product, found, unit, cargo] = *row;
            row[0] = at[0] + x * fx - z * fz;
            row[1] = at[1] + y;
            row[2] = at[2] + x * fz + z * fx;
            row[3] = yaw + turn;
            row[4] = match (product != 0., found != 0., unit != 0., cargo != 0.) {
                (false, ..) => 0.,
                (_, false, ..) => -1.,
                (_, _, true, _) => 2.,
                (_, _, _, true) => 1.,
                _ => -2.,
            };
        }
    });
}

/// The rotation of a tumbled item, and the height of its lowest corner from its
/// origin. Reads the Y and W of the heading's quaternion, the drawn quaternion and the item's own bounds.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn spawn_tumble() {
    run(|d| {
        let q = mul([0., d[0], 0., d[1]], quat(&d[2..]));
        let (lo, hi) = (vec(&d[6..]), vec(&d[9..]));
        let mut floor = f64::INFINITY;
        for x in [lo[0], hi[0]] {
            for y in [lo[1], hi[1]] {
                for z in [lo[2], hi[2]] {
                    floor = floor.min(apply(q, [x, y, z])[1]);
                }
            }
        }
        d[..4].copy_from_slice(&q);
        d[4] = floor;
    });
}

// World pose, dimensions, requested mass and RGB, then the product's mass,
// RGB and bottom. A missing number is NaN. Catalogue extents are already half sizes.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn spawn_body(kind: u32, product: bool, base: bool, box_mass: f64, tote_mass: f64) {
    run(|d| {
        if !product {
            for (size, fallback) in d[4..7].iter_mut().zip([0.6, 0.4, 0.4]) {
                *size = if size.is_nan() { fallback } else { *size } * 0.5;
            }
            d[11] = match kind {
                1 => 25.,
                2 => tote_mass,
                _ => box_mass,
            };
            // White leaves the authored material untinted.
            d[12..15].fill(1.);
        }
        if base {
            d[1] -= if product && !d[15].is_nan() {
                d[15]
            } else {
                -d[5]
            };
        }
        for i in 7..11 {
            if d[i].is_nan() {
                d[i] = d[i + 4];
            }
        }
    })
}

// Joined pieces share their marks. Loose pieces each receive a copy, even if
// the run reached its body limit halfway through a load.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn spawn_marks(count: usize, joined: bool) -> usize {
    if joined { count.min(1) } else { count }
}

const DRESS_AND_MARK: f64 = 0.;
const DRESS: f64 = 1.;
const JOIN: f64 = 2.;

// Each load has a join flag and two counts, then the filed and stacked bodies
// as [row, height, load base, already joined]. All fits read loose poses before
// the first join replaces any body.
fn plan(mut input: &[f64]) -> Vec<f64> {
    let mut commands = Vec::new();
    let mut joins = Vec::new();
    let mut load = 0.;
    while let [join, filed, stacked, rest @ ..] = input {
        let (rows, tail) = rest.split_at((*filed as usize + *stacked as usize) * 4);
        input = tail;
        let rows = rows.as_chunks::<4>().0;
        let members = if *filed > 0. {
            &rows[..*filed as usize]
        } else {
            rows
        };
        let id = load;
        load += 1.;
        let Some(anchor) = wrap::anchor(members) else {
            continue;
        };
        if members.iter().any(|r| r[3] != 0.) {
            continue;
        }
        let combine = *join != 0. && members.len() > 1;
        let start = commands.len();
        commands.extend([
            if combine { DRESS } else { DRESS_AND_MARK },
            id,
            members.len() as f64,
            anchor[0],
        ]);
        commands.extend(members.iter().filter(|r| r[0] != anchor[0]).map(|r| r[0]));
        if combine {
            joins.push(JOIN);
            joins.extend_from_slice(&commands[start + 1..]);
        }
    }
    commands.extend(joins);
    commands
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn unit_plan() -> usize {
    run(|d| {
        let commands = plan(d);
        d[..commands.len()].copy_from_slice(&commands);
        commands.len()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filed_members_win_and_joins_wait_until_all_fits_finish() {
        let commands = plan(&[
            1., 2., 1., 8., 0., 0., 0., 9., 1., 1., 0., 11., 0., 1., 0., 0., 0., 1., 7., 0., 0.,
            0., 1., 1., 0., 1., 0., 0., 1.,
        ]);
        assert_eq!(
            commands,
            [
                DRESS,
                0.,
                2.,
                9.,
                8.,
                DRESS_AND_MARK,
                1.,
                1.,
                7.,
                JOIN,
                0.,
                2.,
                9.,
                8.,
            ]
        );
    }

    #[test]
    fn a_tumbled_item_stands_on_its_lowest_corner() {
        let floor = |heading: f64, q: [f64; 4]| {
            super::super::cargo_data(12);
            run(|d| {
                (d[0], d[1]) = (heading / 2.).sin_cos();
                d[2..6].copy_from_slice(&q);
                d[6..].copy_from_slice(&[-0.3, -0.2, -0.1, 0.3, 0.2, 0.1]);
            });
            spawn_tumble();
            run(|d| d[4])
        };
        let s = std::f64::consts::FRAC_1_SQRT_2;
        // Upright, on its end and on its side, and at 45 degrees about Z.
        assert!((floor(1., [0., 0., 0., 1.]) + 0.2).abs() < 1e-12);
        assert!((floor(1., [0., 0., s, s]) + 0.3).abs() < 1e-12);
        assert!((floor(1., [s, 0., 0., s]) + 0.1).abs() < 1e-12);
        let (sin, cos) = (std::f64::consts::PI / 8.).sin_cos();
        assert!((floor(1., [0., 0., sin, cos]) + 0.5 * s).abs() < 1e-12);
    }

    #[test]
    fn base_uses_the_product_floor_and_keeps_request_overrides() {
        super::super::cargo_data(16);
        run(|d| {
            d.fill(f64::NAN);
            d[1] = 3.;
            d[5] = 0.2;
            d[7] = 12.;
            d[11..].copy_from_slice(&[5., 1., 0., 0., -0.1]);
        });
        spawn_body(3, true, true, 5., 2.);
        run(|d| {
            assert_eq!(d[1], 3.1);
            assert_eq!(&d[7..11], &[12., 1., 0., 0.]);
        });
    }
}

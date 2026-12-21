//! Spur frames, side guards and supports follow the two splayed end faces.
use super::{Belt, Error, Mesh, Pair, Part, extrude, rollers, spur, steel, supports, sweep};
use crate::math::{max, min, tan};
use crate::primitives::add_box;
use std::f64::consts::PI;

fn rail(b: &Belt, side: f64, ends: Pair, frame: &mut Part, fills: &mut Mesh) -> Result<(), Error> {
    let mut square = ends;
    for (i, x) in ends.into_iter().enumerate() {
        if let Some(c) = steel::cut(b, b.cuts, side, x)? {
            square[i] = steel::rail_end(
                [x, if i == 0 { 1. } else { -1. }],
                c,
                b.fb,
                |outline, lo, hi| {
                    for p in outline.iter_mut() {
                        p[1] = side * (b.hw + 0.01 + p[1]);
                    }
                    steel::append(fills, extrude(outline, &[], lo, hi, 1)?)
                },
            )?;
        }
    }
    let [a, c] = square;
    let len = max(c - a, 0.01);
    let x = (a + c) / 2. - side * len / 2.;
    // The opposite rail is yawed so its outer faces keep their winding.
    frame.instance(
        [x, 0., side * b.hw],
        (side < 0.).then_some([0., 1., 0., 0.]),
        Some([len, 1., 1.]),
    )
}

fn band(b: &Belt, mesh: &mut Mesh, side: f64, [lo, hi]: Pair, lip: bool) -> Result<(), Error> {
    let a = steel::cut(b, b.mitres, side, lo)?.unwrap_or(0.);
    let c = steel::cut(b, b.mitres, side, hi)?.unwrap_or(0.);
    let z = b.hw + 0.01;
    if lip && a == 0. && c == 0. {
        let profile = steel::on_side(steel::guard_return(b.gh), side * z, side);
        return steel::append(mesh, sweep(&profile, &[[lo, 0., 0.], [hi, 0., 0.]])?);
    }
    let (d0, d1, y0) = if lip {
        (0.005, 0.025, b.gh - 0.005)
    } else {
        (0., 0.005, -0.005)
    };
    if (a == 0. && c == 0.) || hi - lo <= (a + c) * d1 {
        return add_box(
            mesh,
            [hi - lo, b.gh - y0, d1 - d0],
            [
                (lo + hi) / 2.,
                (y0 + b.gh) / 2.,
                side * (z + (d0 + d1) / 2.),
            ],
        );
    }
    let outline = [
        [lo + a * d0, side * (z + d0)],
        [hi - c * d0, side * (z + d0)],
        [hi - c * d1, side * (z + d1)],
        [lo + a * d1, side * (z + d1)],
    ];
    steel::append(mesh, extrude(&outline, &[], y0, b.gh, 1)?)
}

// Each diverter gap splits the collider. A sensor hole only splits the sheet.
fn guards(
    b: &Belt,
    side: f64,
    [cx, len]: Pair,
    panels: &mut steel::Panels,
    parts: &mut Vec<Part>,
) -> Result<(), Error> {
    let span = [cx - len / 2., cx + len / 2.];
    let mut gaps = Vec::new();
    for &[from, to, s] in b.openings {
        let (lo, hi) = (max(from, span[0]), min(to, span[1]));
        if s == side && hi - lo > 1e-4 {
            gaps.push([lo, hi]);
        }
    }
    let mut vertices = 0;
    for run in steel::runs(span, &mut gaps, 1e-4) {
        let mut cuts = Vec::new();
        b.charge(b.holes.len() + 1)?;
        for &[x, y, s] in b.holes {
            if s != side || x - 0.05 < run[0] || x + 0.05 > run[1] {
                continue;
            }
            cuts.push([x - 0.05, x + 0.05]);
            panels.at_height(b, y, false)?.instance(
                [x, 0., side * (b.hw + 0.01)],
                (side < 0.).then_some([0., 1., 0., 0.]),
                None,
            )?;
        }
        let pieces = steel::runs(run, &mut cuts, 1e-4);
        for lip in [false, true] {
            let spans = if lip && b.gh >= 0.145 {
                std::slice::from_ref(&run)
            } else {
                pieces.as_slice()
            };
            if spans.is_empty() {
                continue;
            }
            let mut mesh = Mesh::default();
            for &p in spans {
                band(b, &mut mesh, side, p, lip)?;
            }
            vertices += mesh.count();
            if vertices > super::MAX_VERTICES {
                return Err(Error::Vertices(vertices));
            }
            parts.push(Part::new(
                if lip {
                    4
                } else if side < 0. {
                    11
                } else {
                    12
                },
                mesh,
            ));
        }
    }
    Ok(())
}

pub(super) fn build(
    b: &Belt,
    length: f64,
    front: f64,
    back: f64,
    option: f64,
    roller: bool,
) -> Result<Vec<Part>, Error> {
    let (tf, tb) = (tan(front * (PI / 180.)), tan(back * (PI / 180.)));
    if length <= 0. || !tf.is_finite() || !tb.is_finite() {
        return Err(Error::Dimensions);
    }
    let mut parts = if roller {
        rollers::spur(b.hw, length, tf, tb, crate::mesh::count(option)?)?
    } else {
        spur::bed(b, length, tf, tb, option.round().max(1.) as usize)?
    };
    let mut frame = Part::new(
        2,
        sweep(
            &steel::frame_section(b.fb, 0., 1.),
            &[[0.; 3], [1., 0., 0.]],
        )?,
    );
    let mut fills = Mesh::default();
    let mut rails = [[0.; 2]; 2];
    for (run, side) in rails.iter_mut().zip([-1., 1.]) {
        let z = side * b.hw;
        let mut ends = [-length / 2. + tb * z, length / 2. + tf * z];
        for &[s, a, c] in b.extents {
            if s == side {
                ends = [a, c];
            }
        }
        *run = [(ends[0] + ends[1]) / 2., max(ends[1] - ends[0], 0.01)];
        rail(b, side, ends, &mut frame, &mut fills)?;
    }
    parts.push(frame);
    let mut panels = steel::Panels::default();
    if b.left {
        guards(b, -1., rails[0], &mut panels, &mut parts)?;
    }
    if b.right {
        guards(b, 1., rails[1], &mut panels, &mut parts)?;
    }
    let full = [
        -length / 2. + tb.abs() * b.hw,
        length / 2. - tf.abs() * b.hw,
    ];
    parts.extend(supports::spur(
        b,
        full,
        rails,
        if roller { -b.fb } else { b.h + 0.005 },
    )?);
    panels.bake(&mut parts)?;
    if fills.count() > 0 {
        parts.push(Part::new(2, fills));
    }
    Ok(parts)
}

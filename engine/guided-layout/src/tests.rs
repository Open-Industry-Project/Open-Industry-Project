use super::*;
use std::f64::consts::{FRAC_1_SQRT_2, FRAC_PI_2};

fn line() -> Project {
    let deck = Body {
        x: 5.,
        y: 0.9,
        z: 0.,
        hx: 5.,
        hy: 0.1,
        hz: 0.6,
        yaw: 0.,
        friction: 0.5,
    };
    Project {
        belts: vec![Belt {
            b: deck,
            sign: 1.,
            panels: vec![],
        }],
        feeds: vec![Feed {
            b: Body {
                x: 0.5,
                y: 1.25,
                hx: 0.25,
                hy: 0.25,
                hz: 0.2,
                ..deck
            },
            mass: 4.,
        }],
        spawners: 1,
        stops: vec![],
        sinks: vec![],
        eyes: vec![],
        walls: vec![],
        floor: 100.,
        ground_mu: 0.5,
    }
}

#[test]
fn adjoining_belts_share_transfer_and_ray_rows() {
    let mut p = line();
    p.belts.push(Belt {
        b: Body {
            x: 15.,
            ..p.belts[0].b
        },
        sign: 1.,
        panels: vec![],
    });
    p.eyes.push([10., 1.25, -0.6, 0., 0., 1., 1.2]);
    let mut out = vec![];
    image::compile(&p, &mut out).unwrap();
    let start = out[11] as usize;
    let image = &out[start..];
    assert_eq!(out[1], 1.);
    assert_eq!(out[4], 1.);
    assert_eq!(out[9], 1.);
    assert_eq!(image[7], 19.5);
    assert_eq!(image[14], 20.);
    assert_eq!(image[23], 9.5);
    let junction = out[3] as usize;
    assert_eq!(&image[junction..], &[9.5, 0.5, 0.]);
    p.belts[1].b.x += 0.01;
    assert!(matches!(lanes::plan(&p), Err((Failure::Adjoining, 1))));
}

#[test]
fn crossing_a_cell_boundary_requires_full_contact() {
    let mut p = line();
    p.belts.push(Belt {
        b: Body {
            x: 15.,
            z: -5.,
            yaw: FRAC_PI_2,
            ..p.belts[0].b
        },
        sign: 1.,
        panels: vec![],
    });
    p.feeds.push(Feed {
        b: Body {
            x: 15.,
            z: -0.5,
            yaw: FRAC_PI_2,
            ..p.feeds[0].b
        },
        mass: 4.,
    });
    p.spawners = 2;
    let plan = lanes::plan(&p).unwrap();
    assert_eq!(plan.spans.len(), 2);
    assert!((plan.placements[0].travel.hi - 11.7).abs() < EPS);
    p.walls.push(Wall {
        b: Body {
            x: 8.,
            hx: 0.1,
            ..p.belts[0].b
        },
        belt: 2,
        pitch: 0.,
    });
    assert!(matches!(lanes::plan(&p), Err((Failure::Edge, 0))));
}

#[test]
fn placed_cases_keep_public_rows_and_travel_order() {
    let mut p = line();
    p.spawners = 0;
    for x in [3.5, 1.5] {
        p.feeds.push(Feed {
            b: Body { x, ..p.feeds[0].b },
            mass: 4.,
        });
    }
    let plan = lanes::plan(&p).unwrap();
    assert_eq!(plan.slots, [1, 2, 0]);
    assert_eq!(plan.placements[1].s, 3.);
    assert_eq!(plan.placements[2].s, 1.);
    p.feeds[2].b.x = 0.95;
    assert!(matches!(lanes::plan(&p), Err((Failure::Cases, 0))));
}

#[test]
fn deck_continuity_and_level_blade_support() {
    DATA.with_borrow_mut(|d| {
        *d = vec![
            0., 1., 0.9, 1., 0.1, 0., 0., 1., 0., 0., 3., 0.9, 1., 0.1, 0., 0., 1., 0.,
        ];
    });
    assert!(profile::level_deck());
    DATA.with_borrow(|d| assert_eq!(&d[..4], &[2., 0.1, 2., 0.9]));
    DATA.with_borrow_mut(|d| {
        *d = vec![
            0., 1., 0.9, 1., 0.1, 0., 0., 1., 0., 0., 3.1, 0.9, 1., 0.1, 0., 0., 1., 0.,
        ];
    });
    assert!(!profile::level_deck());
    assert!(!profile::pitched_deck(0.));
    let up = Panel {
        x: 0.,
        y: 1.,
        hx: 1.,
        hy: 0.1,
        c: 0.8,
        s: 0.6,
    };
    assert!(matches!(
        profile::support(&[up], 0., 0.1, true),
        Err((Failure::Slope, _))
    ));
    assert!((profile::support(&[up], 0., 1., false).unwrap() - 1.68).abs() < EPS);
}

#[test]
fn seams_cross_grid_boundaries_once_and_ignore_vertical_steps() {
    DATA.with_borrow_mut(|d| {
        *d = vec![];
        for (id, x, y, dir) in [
            (0., -0.01, 0., 1.),
            (0., -0.02, 0., 1.),
            (1., 0.01, 0., -1.),
            (2., 0., 0.06, -1.),
        ] {
            d.extend([id, x, y, 0., dir, 0.]);
        }
    });
    assert_eq!(geometry::seams(), 2);
    DATA.with_borrow(|d| assert_eq!(&d[..], &[0., 1.]));
}

#[test]
fn obstacle_bounds_include_tilt_and_offset() {
    DATA.with_borrow_mut(|d| *d = vec![1., 2., 3., FRAC_1_SQRT_2, 0., 0., FRAC_1_SQRT_2]);
    assert!(geometry::oriented());
    DATA.with_borrow(|d| {
        for (got, want) in d.iter().zip([1., 3., 2., 0.]) {
            assert!((got - want).abs() < EPS);
        }
    });
    DATA.with_borrow_mut(|d| *d = vec![-1., 0., 0., 3., 4., 2.]);
    geometry::hull(5., 1., 2., 0.);
    DATA.with_borrow(|d| assert_eq!(&d[..], &[2., 2., 1., 6., 3., 3.]));
}

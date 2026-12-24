use super::super::super::*;
use super::{Bag, mesh};

const HALF: [f32; 3] = [0.2, 0.04, 0.15];
const RATES: [f32; 2] = [60., 120.];

fn bag(f: &mut Factory, at: Vector, mass: f32) -> u32 {
    sized(f, at, mass, HALF)
}

fn sized(f: &mut Factory, at: Vector, mass: f32, half: [f32; 3]) -> u32 {
    f.insert_bag(Bag {
        body: Parcel {
            pose: Pose::from_parts(at, Rotation::IDENTITY),
            velocity: Vector::ZERO,
            spin: Vector::ZERO,
            mass,
            friction: 0.4,
            layer: 1,
            radius: 0.003,
            vertices: vec![],
            triangles: vec![],
        },
        half,
        fill: 0.4,
    })
    .unwrap()
}

fn solid(f: &mut Factory, kind: Motion, pose: Pose, shape: Geometry, mass: f32) -> u32 {
    f.insert(Body {
        kind,
        pose,
        layer: if kind == Motion::Fixed { 0 } else { 1 },
        friction: 0.4,
        restitution: 0.,
        mass,
        pieces: vec![Piece {
            local: Pose::IDENTITY,
            shape,
            facet: 0,
        }],
    })
    .unwrap()
}

/// A fixed table with its top at zero.
fn table(f: &mut Factory, from: f32, to: f32) -> u32 {
    let at = Pose::translation((from + to) / 2., -0.05, 0.);
    let half = [(to - from) / 2., 0.05, 1.];
    solid(f, Motion::Fixed, at, Geometry::Box(half), 0.)
}

fn points(f: &Factory, id: u32) -> Vec<Vector> {
    let mut out = vec![0.; 390];
    assert!(f.parcel_vertices(id, false, &mut out));
    out.as_chunks::<3>()
        .0
        .iter()
        .map(|&p| Vector::from_array(p))
        .collect()
}

fn run(f: &mut Factory, hz: f32, seconds: f32) {
    for _ in 0..(hz * seconds) as usize {
        f.step(1. / hz);
        assert_eq!(f.fault, 0);
    }
}

fn range(p: &[Vector], axis: usize) -> (f32, f32) {
    p.iter().fold((f32::MAX, f32::MIN), |(a, b), p| {
        (a.min(p[axis]), b.max(p[axis]))
    })
}

/// The largest stretch of any film edge.
fn stretch(p: &[Vector]) -> f32 {
    let m = mesh(HALF, 1.);
    m.faces
        .iter()
        .flat_map(|&[a, b, c]| [(a, b), (b, c), (c, a)])
        .map(|(a, b)| (a as usize, b as usize))
        .map(|(a, b)| p[a].distance(p[b]) / m.points[a].distance(m.points[b]) - 1.)
        .fold(0., f32::max)
}

fn unrest(f: &Factory, id: u32) -> f32 {
    let i = f.parcel_index(BodyKey(id)).unwrap();
    f.parcels.shells[i]
        .velocities
        .iter()
        .map(|v| v.length())
        .fold(0., f32::max)
}

fn belt(f: &mut Factory, id: u32, slot: usize, slots: usize, speed: f64) {
    f.register_deck(id, slot as u32, 1);
    let drive = &mut f.reserve_drives(slots)[slot];
    drive[1] = speed;
    drive[8] = 1.;
}

fn speed(f: &Factory, id: u32) -> f32 {
    Vector::from_array(f.state(id).unwrap().linear).length()
}

/// The box shell with the bag's size and mass and the app's grid.
fn carton(f: &mut Factory, at: Vector) -> u32 {
    const GRID: [i32; 3] = [6, 4, 4];
    let mut points: Vec<Vector> = Vec::new();
    let mut triangles = Vec::new();
    for axis in 0..3 {
        for side in [-1., 1.] {
            let mut corner = |u: i32, v: i32| {
                let mut p = Vector::ZERO;
                p[axis] = side * HALF[axis];
                p[(axis + 1) % 3] =
                    (2. * u as f32 / GRID[(axis + 1) % 3] as f32 - 1.) * HALF[(axis + 1) % 3];
                p[(axis + 2) % 3] =
                    (2. * v as f32 / GRID[(axis + 2) % 3] as f32 - 1.) * HALF[(axis + 2) % 3];
                points.iter().position(|q| *q == p).unwrap_or_else(|| {
                    points.push(p);
                    points.len() - 1
                }) as u32
            };
            for u in 0..GRID[(axis + 1) % 3] {
                for v in 0..GRID[(axis + 2) % 3] {
                    let [a, b, c, d] = [
                        corner(u, v),
                        corner(u + 1, v),
                        corner(u + 1, v + 1),
                        corner(u, v + 1),
                    ];
                    triangles.extend(if side < 0. {
                        [[a, d, c], [a, c, b]]
                    } else {
                        [[a, b, c], [a, c, d]]
                    });
                }
            }
        }
    }
    f.insert_parcel(Parcel {
        pose: Pose::from_parts(at, Rotation::IDENTITY),
        velocity: Vector::ZERO,
        spin: Vector::ZERO,
        mass: 0.5,
        friction: 0.4,
        layer: 1,
        radius: 0.003,
        vertices: points,
        triangles,
    })
    .unwrap()
}

#[test]
fn the_mesh_is_closed_and_has_the_size_of_the_box_shell() {
    let m = mesh(HALF, 0.4);
    assert_eq!((m.points.len(), m.faces.len()), (130, 256));
    let edges: std::collections::BTreeSet<_> = m
        .faces
        .iter()
        .flat_map(|&[a, b, c]| [(a, b), (b, c), (c, a)])
        .collect();
    assert_eq!(edges.len(), 3 * m.faces.len());
    assert!(edges.iter().all(|&(a, b)| edges.contains(&(b, a))));
    assert!(super::super::shell::volume(&m.points, &m.faces) > 0.);
}

#[test]
fn a_bag_falls_freely_and_comes_to_rest() {
    for hz in RATES {
        let mut f = Factory::new(false);
        table(&mut f, -4., 4.);
        let id = bag(&mut f, Vector::Y * 2., 0.5);
        run(&mut f, hz, 0.5);
        let fall = 2. - f.state(id).unwrap().position[1];
        assert!((fall - 9.81 * 0.125).abs() < 0.01, "{fall}");
        run(&mut f, hz, 2.5);
        let p = points(&f, id);
        let (low, high) = range(&p, 1);
        assert!(low > 0.002, "{low}");
        // The contents are 32 mm thick at the middle.
        assert!((0.025..0.045).contains(&high), "{high}");
        assert!(stretch(&p) < 0.03);
        assert!(unrest(&f, id) < 0.05);
        let [x, _, z] = f.state(id).unwrap().position;
        assert!(x.hypot(z) < 0.002);
    }
}

#[test]
fn an_overhanging_bag_droops_where_the_box_shell_stays_flat() {
    for hz in RATES {
        let droop = |film: bool, over: f32| {
            let mut f = Factory::new(false);
            table(&mut f, -4., 0.);
            let at = Vector::new(over - 0.2, 0.05, 0.);
            let id = if film {
                bag(&mut f, at, 0.5)
            } else {
                carton(&mut f, at)
            };
            run(&mut f, hz, 3.);
            if film {
                assert!(stretch(&points(&f, id)) < 0.03);
            }
            -range(&points(&f, id), 1).0
        };
        let short = droop(true, 0.05);
        let long = droop(true, 0.15);
        assert!(short < 0.02, "{short}");
        assert!((0.04..0.15).contains(&long), "{long}");
        let stiff = droop(false, 0.1);
        assert!(stiff < 0.01, "{stiff}");
    }
}

/// A filled poly mailer weighted down at a table edge hangs about 85 degrees
/// below level in the photographs of doi 10.2195/lj_rev_schadler_en_202201_01,
/// table 7. The study gives no bag size, so only the angle is compared.
#[test]
fn a_mailer_held_at_a_table_edge_hangs_like_a_real_one() {
    const HALF: [f32; 3] = [0.15, 0.01, 0.11];
    const OVER: f32 = 0.24;
    for hz in RATES {
        for fill in [0.3, 0.5, 1.] {
            let mut f = Factory::new(false);
            table(&mut f, -4., 0.);
            let body = Parcel {
                pose: Pose::translation(OVER - HALF[0], 0.013, 0.),
                velocity: Vector::ZERO,
                spin: Vector::ZERO,
                mass: 0.06,
                friction: 0.4,
                layer: 1,
                radius: 0.003,
                vertices: vec![],
                triangles: vec![],
            };
            let id = f.insert_bag(Bag::lying(body, HALF, fill)).unwrap();
            let book = Geometry::Box([0.08, 0.03, HALF[2]]);
            let at = Pose::translation(-0.08, 0.055, 0.);
            solid(&mut f, Motion::Dynamic, at, book, 3.);
            run(&mut f, hz, 4.);
            let rest = mesh(HALF, 1.).points;
            let p = points(&f, id);
            let end = || (0..p.len()).filter(|&i| rest[i].x > HALF[0] * 0.99);
            let tip = end().map(|i| p[i]).sum::<Vector>() / end().count() as f32;
            assert!(tip.length() < 0.35, "the bag slid out, {tip}");
            let angle = (HALF[1] - tip.y).atan2(tip.x).to_degrees();
            assert!(
                (75.0..95.).contains(&angle),
                "{hz} Hz, fill {fill}: {angle}"
            );
        }
    }
}

#[test]
fn a_gripped_bag_hangs_from_the_tool_and_falls_when_let_go() {
    for hz in RATES {
        let mut f = Factory::new(false);
        table(&mut f, -4., 4.);
        let id = bag(&mut f, Vector::Y * 0.02, 0.5);
        run(&mut f, hz, 1.);
        let start = f.state(id).unwrap();
        let from = Pose::from_parts(
            Vector::from_array(start.position),
            Rotation::from_array(start.rotation),
        );
        let before = points(&f, id);
        // A head of 160 mm above the middle of a 400 mm bag.
        let head = Vector::new(0.08, 0.35, 0.08);
        let tool = Pose::from_parts(from.translation + Vector::Y * 0.03, Rotation::IDENTITY);
        assert!(f.hold_bag(id, tool, head, Vector::ZERO));
        assert!(f.set_motion(id, Motion::Kinematic));
        let rest = mesh(HALF, 1.).points;
        let top = (0..rest.len())
            .max_by(|&a, &b| rest[a].y.total_cmp(&rest[b].y))
            .unwrap();
        let ticks = (hz * 2.) as usize;
        for i in 1..=ticks + (hz * 2.) as usize {
            let t = (i as f32 / ticks as f32).min(1.);
            // Ease the lift so that the load does not swing.
            let s = t * t * (3. - 2. * t);
            let q = Rotation::from_rotation_y(s);
            let lift = Vector::new(s, 0.6 * s, 0.);
            f.set_pose(
                id,
                Pose::from_parts(from.translation + lift, q * from.rotation),
            );
            f.step(1. / hz);
            assert_eq!(f.fault, 0);
            // The held film stays with the tool on every tick.
            let want = from.translation + lift + q * (before[top] - from.translation);
            assert!(points(&f, id)[top].distance(want) < 1e-5);
        }
        let p = points(&f, id);
        assert!(stretch(&p) < 0.05, "{}", stretch(&p));
        let ends = |p: &[Vector]| {
            let end = || (0..p.len()).filter(|&i| rest[i].x.abs() > HALF[0] * 0.99);
            p[top].y - end().map(|i| p[i].y).sum::<f32>() / end().count() as f32
        };
        let sag = ends(&p) - ends(&before);
        assert!((0.02..0.2).contains(&sag), "{sag}");
        assert!(unrest(&f, id) < 0.3, "{}", unrest(&f, id));

        assert!(f.set_motion(id, Motion::Dynamic));
        run(&mut f, hz, 3.);
        let p = points(&f, id);
        assert!(range(&p, 1).0 > -0.001 && range(&p, 1).1 < 0.08);
        // Position shows rest. The reported speed keeps part of a substep of gravity.
        let at = |f: &Factory| Vector::from_array(f.state(id).unwrap().position);
        let landed = at(&f);
        run(&mut f, hz, 1.);
        assert!(at(&f).distance(landed) < 0.0005);
    }
}

#[test]
fn a_plate_wider_than_the_bag_keeps_it_flat() {
    let mut f = Factory::new(false);
    table(&mut f, -4., 4.);
    let id = bag(&mut f, Vector::Y * 0.02, 0.5);
    run(&mut f, 60., 1.);
    let start = f.state(id).unwrap();
    let from = Pose::from_parts(
        Vector::from_array(start.position),
        Rotation::from_array(start.rotation),
    );
    let height = |p: &[Vector]| range(p, 1).1 - range(p, 1).0;
    let before = height(&points(&f, id));
    assert!(f.hold_bag(id, from, Vector::splat(0.35), Vector::ZERO));
    for i in 1..=120 {
        let lift = Vector::Y * (0.005 * i as f32);
        f.set_pose(id, Pose::from_parts(from.translation + lift, from.rotation));
        f.step(1. / 60.);
    }
    assert!((height(&points(&f, id)) - before).abs() < 0.015);
    // Only a bag can be held soft.
    let id = carton(&mut f, Vector::new(2., 0.05, 0.));
    assert!(!f.hold_bag(id, from, Vector::ONE, Vector::ZERO));
    assert!(!f.set_motion(id, Motion::Kinematic));
}

#[test]
fn a_bag_slides_only_above_its_friction_angle() {
    let slide = |hz: f32, degrees: f32| {
        let mut f = Factory::new(false);
        let q = Rotation::from_rotation_z(-degrees.to_radians());
        let half = Geometry::Box([8., 0.05, 1.]);
        let ramp = Pose::from_parts(q * Vector::Y * -0.05, q);
        solid(&mut f, Motion::Fixed, ramp, half, 0.);
        let id = bag(&mut f, Vector::ZERO, 0.5);
        f.set_pose(id, Pose::from_parts(q * Vector::Y * 0.03, q));
        run(&mut f, hz, 1.);
        let before = speed(&f, id);
        run(&mut f, hz, 1.);
        speed(&f, id) - before
    };
    for hz in RATES {
        // Friction of 0.4 on both faces holds up to 21.8 degrees.
        assert!(slide(hz, 18.).abs() < 0.005);
        for degrees in [25_f32, 30.] {
            let a = degrees.to_radians();
            let expected = 9.81 * (a.sin() - 0.4 * a.cos());
            assert!((slide(hz, degrees) - expected).abs() < 0.02);
        }
    }
}

/// A chute is drawn from plates whose corners are already tilted, so a plate
/// fills little of its own box.
#[test]
fn a_bag_rests_on_a_slanted_plate_and_slides_off_a_steep_one() {
    for hz in RATES {
        for (degrees, slides) in [(12f32, false), (40., true)] {
            let tilt = Rotation::from_rotation_z(-degrees.to_radians());
            let corners = (0..8).map(|i| {
                let sign = |bit: i32| if i & bit == 0 { -1. } else { 1. };
                let p = Vector::new(0.6 * sign(1), 0.025 * sign(2) - 0.025, 0.4 * sign(4));
                (tilt * p).to_array()
            });
            let mut f = Factory::new(false);
            let hull = Geometry::Hull(corners.collect());
            solid(&mut f, Motion::Fixed, Pose::IDENTITY, hull, 0.);
            let up = tilt * Vector::Y;
            let along = tilt * Vector::X;
            let id = bag(&mut f, up * 0.12, 0.5);
            let mut touched = false;
            for _ in 0..(1.5 * hz) as usize {
                run(&mut f, hz, 1. / hz);
                for p in points(&f, id) {
                    if p.dot(along).abs() < 0.59 && p.z.abs() < 0.39 && p.dot(up) > -0.05 {
                        let gap = p.dot(up);
                        assert!(gap > -0.002, "sank {gap} at {degrees} degrees");
                        touched |= gap < 0.006;
                    }
                }
            }
            assert!(touched);
            let state = Vector::from_array(f.state(id).unwrap().position);
            if slides {
                assert!(state.y < -0.6, "stayed at {state}");
            } else {
                assert!(state.dot(up) > 0. && state.dot(along).abs() < 0.1, "left to {state}");
                assert!(speed(&f, id) < 0.02);
            }
        }
    }
}

#[test]
fn a_beam_is_blocked_for_the_length_of_the_bag_after_a_belt_gap() {
    for hz in RATES {
        let mut f = Factory::new(false);
        let first = table(&mut f, -4., -0.025);
        let second = table(&mut f, 0.025, 4.);
        belt(&mut f, first, 0, 2, 1.);
        belt(&mut f, second, 1, 2, 1.);
        let id = bag(&mut f, Vector::new(-1.5, 0.03, 0.), 0.5);
        let mut blocked = 0;
        let mut centre = None;
        for _ in 0..(3. * hz) as usize {
            f.step(1. / hz);
            assert_eq!(f.fault, 0);
            let eye = Vector::new(1., 0.012, -0.5);
            if f.ray(eye, Vector::Z, 1., &[]).is_some() {
                blocked += 1;
                centre.get_or_insert(f.state(id).unwrap().position[0]);
            }
        }
        // The film adds 3 mm on each side, so the seam rests 3 mm up. The bag
        // is 22 mm thick 50 mm from its end. An eye 12 mm up first sees it
        // 23 mm from the end, and loses it at the same place on the other.
        let tick = 1. / hz;
        let length = blocked as f32 / hz;
        assert!((length - 0.354).abs() < tick + 0.005, "{length}");
        let lead = 1. - centre.unwrap();
        assert!((lead - 0.177).abs() < tick + 0.005, "{lead}");
        assert!((speed(&f, id) - 1.).abs() < 0.03);
    }
}

#[test]
fn film_does_not_sink_into_rollers_between_its_points() {
    const PITCH: f32 = 0.075;
    const RADIUS: f32 = 0.025;
    for hz in RATES {
        let mut f = Factory::new(false);
        let q = Rotation::from_rotation_x(std::f32::consts::FRAC_PI_2);
        let centres: Vec<f32> = (0..12).map(|i| i as f32 * PITCH - 0.4).collect();
        for &x in &centres {
            let pose = Pose::from_parts(Vector::new(x, -RADIUS, 0.), q);
            let shape = Geometry::Cylinder {
                radius: RADIUS,
                half_height: 0.4,
            };
            solid(&mut f, Motion::Fixed, pose, shape, 0.);
        }
        let id = bag(&mut f, Vector::new(0.01, 0.05, 0.), 0.5);
        run(&mut f, hz, 3.);
        let p = points(&f, id);
        for face in mesh(HALF, 1.).faces {
            let [a, b, c] = face.map(|i| p[i as usize]);
            for i in 0..=8 {
                for j in 0..=8 - i {
                    let q = (a * i as f32 + b * j as f32 + c * (8 - i - j) as f32) / 8.;
                    for x in &centres {
                        let gap = (q.x - x).hypot(q.y + RADIUS) - RADIUS;
                        assert!(gap > -0.001, "{gap}");
                    }
                }
            }
        }
    }
}

#[test]
fn contents_carry_a_load_and_bags_stay_piled() {
    for hz in RATES {
        let mut f = Factory::new(false);
        table(&mut f, -4., 4.);
        bag(&mut f, Vector::new(0., 0.05, 0.), 0.5);
        let half = Geometry::Box([0.1, 0.05, 0.1]);
        let load = solid(
            &mut f,
            Motion::Dynamic,
            Pose::translation(0., 0.15, 0.),
            half,
            2.,
        );
        let pile: Vec<_> = (0..4)
            .map(|i| {
                bag(
                    &mut f,
                    Vector::new(1. + 0.02 * i as f32, 0.05 + 0.1 * i as f32, 0.),
                    0.5,
                )
            })
            .collect();
        run(&mut f, hz, 4.);
        // Its base stays on contents that are 32 mm thick at the middle.
        let height = f.state(load).unwrap().position[1] - 0.05;
        assert!((0.025..0.045).contains(&height), "{height}");
        assert!(speed(&f, load) < 0.03);
        for (i, &id) in pile.iter().enumerate() {
            let y = f.state(id).unwrap().position[1];
            let floor = 0.03 * i as f32;
            assert!((floor..floor + 0.05).contains(&y), "{i} {y}");
            assert!(speed(&f, id) < 0.05);
        }
    }
}

#[test]
fn a_bag_leaves_box_shells_unchanged_and_replays_from_a_fork() {
    let mut alone = Factory::new(false);
    let mut mixed = Factory::new(false);
    table(&mut alone, -4., 4.);
    table(&mut mixed, -4., 4.);
    let a = carton(&mut alone, Vector::Y * 0.2);
    let first = bag(&mut mixed, Vector::new(-2., 0.2, 0.), 0.5);
    let b = carton(&mut mixed, Vector::Y * 0.2);
    bag(&mut mixed, Vector::new(2., 0.2, 0.), 0.5);
    run(&mut mixed, 60., 0.2);
    run(&mut alone, 60., 0.2);
    let mut branch = mixed.fork();
    run(&mut mixed, 60., 1.);
    run(&mut alone, 60., 1.);
    run(&mut branch, 60., 1.);
    let read = |f: &Factory, id| {
        let mut p = [0.; 390];
        assert!(f.parcel_vertices(id, false, &mut p));
        p.map(f32::to_bits)
    };
    assert_eq!(read(&alone, a), read(&mixed, b));
    assert_eq!(points(&branch, first), points(&mixed, first));
}

#[test]
fn bags_that_tumble_off_a_belt_pile_up_without_knotting() {
    std::thread::scope(|scope| {
        for seed in 0..8 {
            scope.spawn(move || {
                let mut f = Factory::new(false);
                table(&mut f, -4., 4.);
                let deck = Pose::translation(-1.5, 0.45, 0.);
                let shape = Geometry::Box([1.5, 0.05, 0.3]);
                let deck = solid(&mut f, Motion::Fixed, deck, shape, 0.);
                belt(&mut f, deck, 0, 1, 0.8);
                let ids: Vec<_> = (0..5)
                    .map(|i| {
                        let z = ((seed * 5 + i) * 7 % 11) as f32 * 0.02 - 0.1;
                        bag(&mut f, Vector::new(-0.3 - 0.5 * i as f32, 0.55, z), 0.5)
                    })
                    .collect();
                for _ in 0..20 {
                    run(&mut f, 60., 0.3);
                    for &id in &ids {
                        let p = points(&f, id);
                        // A folded bag still spans one of its 0.3 m sides.
                        let span = (0..3)
                            .map(|a| range(&p, a))
                            .map(|(low, high)| high - low)
                            .fold(0., f32::max);
                        assert!(span > 0.25, "{seed} {span}");
                        assert!(range(&p, 1).0 > 0., "{seed}");
                    }
                }
                for &id in &ids {
                    assert!(f.state(id).unwrap().position[1] < 0.25);
                    assert!(speed(&f, id) < 0.1, "{seed} {}", speed(&f, id));
                }
            });
        }
    });
}

#[test]
fn bags_solved_together_match_each_bag_alone() {
    let mut together = Factory::new(false);
    table(&mut together, -50., 50.);
    let mut singles = Vec::new();
    for i in 0..7 {
        let at = Vector::new(i as f32 * 2. - 6., 0.1, 0.);
        // The fourth bag starts a run of other sizes.
        let half = HALF.map(|h| h * (1. + (i / 3) as f32 * 0.2));
        let mass = 0.3 + 0.2 * i as f32;
        let mut alone = Factory::new(false);
        table(&mut alone, -50., 50.);
        let key = sized(&mut alone, at, mass, half);
        singles.push((sized(&mut together, at, mass, half), key, alone));
    }
    for step in 0..60 {
        // A bag that is out of play must not shift the others.
        if step == 20 || step == 30 {
            let (id, key, alone) = &mut singles[2];
            together.set_enabled(*id, step == 30);
            alone.set_enabled(*key, step == 30);
        }
        together.step(1. / 60.);
        for (id, key, alone) in &mut singles {
            alone.step(1. / 60.);
            assert_eq!(points(&together, *id), points(alone, *key));
        }
    }
}

/// Print the step time of a heap of products dropped in a bin.
#[test]
#[ignore]
fn pile_cost() {
    for count in [10, 30] {
        for film in [false, true] {
            let mut f = Factory::new(false);
            table(&mut f, -4., 4.);
            for (x, z, half) in [
                (-0.65, 0., [0.05, 1., 0.6]),
                (0.65, 0., [0.05, 1., 0.6]),
                (0., -0.65, [0.6, 1., 0.05]),
                (0., 0.65, [0.6, 1., 0.05]),
            ] {
                let at = Pose::translation(x, 1., z);
                solid(&mut f, Motion::Fixed, at, Geometry::Box(half), 0.);
            }
            let mut ids = Vec::new();
            for i in 0..count {
                let at = Vector::new(
                    (i % 2) as f32 * 0.5 - 0.25,
                    0.1 + (i / 4) as f32 * 0.15,
                    (i / 2 % 2) as f32 * 0.5 - 0.25,
                );
                ids.push(if film {
                    bag(&mut f, at, 0.5)
                } else {
                    carton(&mut f, at)
                });
            }
            run(&mut f, 60., 3.);
            let mut steps: Vec<_> = (0..60)
                .map(|_| {
                    let start = std::time::Instant::now();
                    f.step(1. / 60.);
                    start.elapsed().as_secs_f64() * 1e3
                })
                .collect();
            steps.sort_by(f64::total_cmp);
            let fastest = ids.iter().map(|&id| speed(&f, id)).fold(0., f32::max);
            println!(
                "{count} film {film} median {:.2} ms p99 {:.2} ms, fastest {fastest:.3} m/s",
                steps[30], steps[59]
            );
        }
    }
}

/// Print the step time of loose products on a belt.
#[test]
#[ignore]
fn cost() {
    for count in [10, 30, 60] {
        for film in [false, true] {
            let mut f = Factory::new(false);
            let at = Pose::translation(0., -0.05, 0.);
            let id = solid(
                &mut f,
                Motion::Fixed,
                at,
                Geometry::Box([50., 0.05, 2.]),
                0.,
            );
            belt(&mut f, id, 0, 1, 1.);
            for i in 0..count {
                let at = Vector::new(i as f32 * 0.6 - 40., 0.05, 0.);
                if film {
                    bag(&mut f, at, 0.5);
                } else {
                    carton(&mut f, at);
                }
            }
            run(&mut f, 60., 1.);
            let mut steps: Vec<_> = (0..240)
                .map(|_| {
                    let start = std::time::Instant::now();
                    f.step(1. / 60.);
                    start.elapsed().as_secs_f64() * 1e3
                })
                .collect();
            steps.sort_by(f64::total_cmp);
            println!(
                "{count} film {film} median {:.2} ms p99 {:.2} ms",
                steps[120], steps[237]
            );
        }
    }
}

/// The editor accepts any size, so tall, tiny and thin bags must lie still.
#[test]
fn bags_of_unusual_sizes_settle_within_their_film() {
    std::thread::scope(|scope| {
        for hz in RATES {
            for fill in [0.3, 0.5, 1.] {
                scope.spawn(move || {
                    for (half, mass) in [
                        ([0.3_f32, 0.2, 0.2], 10.),
                        ([0.05, 0.05, 0.05], 0.1),
                        ([0.15, 0.01, 0.1], 0.2),
                        ([0.6, 0.05, 0.1], 5.),
                        ([0.5, 0.4, 0.5], 40.),
                        ([0.3, 0.1, 0.2], 4.),
                        ([0.3, 0.13, 0.2], 1.),
                        ([0.2, 0.025, 0.15], 0.5),
                    ] {
                        let mut f = Factory::new(false);
                        table(&mut f, -3., 3.);
                        let body = Parcel {
                            pose: Pose::translation(0., half[1] + 0.1, 0.),
                            velocity: Vector::ZERO,
                            spin: Vector::ZERO,
                            mass,
                            friction: 0.5,
                            layer: 1,
                            radius: 0.003,
                            vertices: vec![],
                            triangles: vec![],
                        };
                        let id = f.insert_bag(Bag::lying(body, half, fill)).unwrap();
                        run(&mut f, hz, 4.);
                        let p = points(&f, id);
                        let case = format!("{half:?} fill {fill} at {hz} Hz");
                        assert!(range(&p, 1).0 > -0.001, "{case} sank {:?}", range(&p, 1));
                        for (axis, h) in half.into_iter().enumerate() {
                            let (a, b) = range(&p, axis);
                            let size = (b - a) / (2. * h);
                            assert!((0.6..1.35).contains(&size), "{case} axis {axis}: {size}");
                        }
                        assert!(speed(&f, id) < 0.02, "{case} moves {}", speed(&f, id));
                        // Loose film on a thick bag can shimmer. The bag stays put.
                        let center =
                            |p: &[Vector]| p.iter().fold(Vector::ZERO, |s, p| s + *p) / 130.;
                        let (mut travel, mut creep) = (0_f32, 0_f32);
                        for _ in 0..hz as usize {
                            run(&mut f, hz, 1.01 / hz);
                            let now = points(&f, id);
                            creep = creep.max(center(&p).distance(center(&now)));
                            for (a, b) in p.iter().zip(&now) {
                                travel = travel.max(a.distance(*b));
                            }
                        }
                        assert!(travel < 0.005, "{case} shimmers by {travel} m");
                        assert!(creep < 0.0005, "{case} creeps {creep} m");
                    }
                });
            }
        }
    });
}

/// core/parcelMesh.ts draws and senses the bag with these triangles.
#[test]
fn the_triangles_match_the_editor() {
    let hash = mesh(HALF, 1.)
        .faces
        .iter()
        .flatten()
        .fold(0x811c_9dc5_u32, |h, v| (h ^ v).wrapping_mul(0x0100_0193));
    assert_eq!(hash, 773_624_971);
}

fn asleep(f: &Factory, id: u32) -> bool {
    let i = f.parcel_index(BodyKey(id)).unwrap();
    f.parcels.shells[i].rest.asleep()
}

#[test]
fn a_settled_bag_keeps_its_place_and_its_weight() {
    for hz in RATES {
        for over in [0., 0.1, 0.13] {
            let mut f = Factory::new(false);
            let shelf = table(&mut f, -4., 0.);
            let id = bag(&mut f, Vector::new(over - 0.2, 0.05, 0.), 0.5);
            run(&mut f, hz, 2.);
            let mut awake = Vector::ZERO;
            for _ in 0..hz as usize {
                f.parcel_mut(BodyKey(id));
                f.step(1. / hz);
                awake += f.parcels.forces(BodyKey(id)).map(|x| x.1).sum::<Vector>();
            }
            let awake = awake.length();
            run(&mut f, hz, 1.);
            assert!(asleep(&f, id));
            let before = points(&f, id);
            let mut push = Vector::ZERO;
            for _ in 0..(hz * 20.) as usize {
                run(&mut f, hz, 1.01 / hz);
                for (other, impulse) in f.parcels.forces(BodyKey(id)) {
                    assert_eq!(other.0, shelf);
                    push += impulse;
                }
            }
            assert_eq!(points(&f, id), before);
            let weight = push.length() / 20.;
            // Friction carries a part of the weight at the edge, and the
            // reported force leaves friction out.
            let expected = if over == 0. { 0.5 * 9.81 } else { awake };
            assert!((weight / expected - 1.).abs() < 0.02, "{weight} {expected}");
            assert!(f.touching(id, shelf));
        }
    }
}

#[test]
fn a_resting_bag_wakes_when_its_surroundings_change() {
    let scene = |hz: f32| {
        let mut f = Factory::new(false);
        table(&mut f, -4., 4.);
        let half = Geometry::Box([0.3, 0.05, 0.3]);
        let at = Pose::translation(0., 0.45, 0.);
        let shelf = solid(&mut f, Motion::Fixed, at, half, 0.);
        let low = bag(&mut f, Vector::new(0., 0.55, 0.), 0.5);
        let top = bag(&mut f, Vector::new(0., 0.62, 0.), 0.5);
        run(&mut f, hz, 5.);
        assert!(asleep(&f, low) && asleep(&f, top));
        (f, shelf, low, top)
    };
    let height = |f: &Factory, id: u32| f.state(id).unwrap().position[1];
    for hz in RATES {
        // The shelf goes away, and both bags fall to the floor.
        let (mut f, shelf, low, top) = scene(hz);
        f.remove(shelf);
        run(&mut f, hz, 1.5);
        assert!(height(&f, low) < 0.2 && height(&f, top) < 0.2);

        // The lower bag goes away, and the one it carried drops into its place.
        let (mut f, _, low, top) = scene(hz);
        let before = height(&f, top);
        f.remove(low);
        run(&mut f, hz, 1.);
        assert!(before - height(&f, top) > 0.015);

        // A carton lands on the pile and is carried.
        let (mut f, _, _, top) = scene(hz);
        let at = Pose::translation(0., 1., 0.);
        let carton = Geometry::Box([0.1, 0.05, 0.1]);
        let carton = solid(&mut f, Motion::Dynamic, at, carton, 2.);
        run(&mut f, hz, 2.);
        assert!(!asleep(&f, top));
        assert!(height(&f, carton) > 0.55, "{}", height(&f, carton));

        // A pusher clears the shelf.
        let (mut f, _, low, top) = scene(hz);
        let pusher = Geometry::Box([0.05, 0.1, 0.3]);
        let at = |x: f32| Pose::translation(x, 0.62, 0.);
        let pusher = solid(&mut f, Motion::Kinematic, at(-0.6), pusher, 1.);
        run(&mut f, hz, 0.1);
        for i in 1..=(hz * 2.) as usize {
            f.move_link(pusher, at(-0.6 + 0.5 * i as f32 / hz));
            run(&mut f, hz, 1.01 / hz);
        }
        run(&mut f, hz, 1.);
        assert!(height(&f, low) < 0.3 && height(&f, top) < 0.3);

        // The shelf becomes a running belt.
        let (mut f, shelf, low, _) = scene(hz);
        belt(&mut f, shelf, 0, 1, 0.5);
        run(&mut f, hz, 0.3);
        assert!(speed(&f, low) > 0.3);

        // A bag lands and joins the pile, and all three come to rest.
        let (mut f, _, low, top) = scene(hz);
        let third = bag(&mut f, Vector::new(0.05, 0.9, 0.), 0.5);
        run(&mut f, hz, 5.);
        assert!([low, top, third].iter().all(|&id| asleep(&f, id)));
        assert!(height(&f, third) > height(&f, top) + 0.01);
    }
}

#[test]
fn a_resting_heap_replays_from_a_fork() {
    let mut f = Factory::new(false);
    table(&mut f, -4., 4.);
    let ids: Vec<_> = (0..4)
        .map(|i| {
            bag(
                &mut f,
                Vector::new(0.03 * i as f32, 0.05 + 0.1 * i as f32, 0.),
                0.5,
            )
        })
        .collect();
    run(&mut f, 60., 4.);
    assert!(ids.iter().all(|&id| asleep(&f, id)));
    let mut fork = f.clone();
    for f in [&mut f, &mut fork] {
        bag(f, Vector::new(0.05, 0.8, 0.02), 0.5);
        run(f, 60., 2.);
    }
    for id in ids {
        assert_eq!(points(&f, id), points(&fork, id));
    }
}

/// Print the step time of a heap in a bin while more bags land on it.
#[test]
#[ignore]
fn feed_cost() {
    let mut f = Factory::new(false);
    table(&mut f, -4., 4.);
    for (x, z, half) in [
        (-0.65, 0., [0.05, 1., 0.6]),
        (0.65, 0., [0.05, 1., 0.6]),
        (0., -0.65, [0.6, 1., 0.05]),
        (0., 0.65, [0.6, 1., 0.05]),
    ] {
        let at = Pose::translation(x, 1., z);
        solid(&mut f, Motion::Fixed, at, Geometry::Box(half), 0.);
    }
    let mut ids = Vec::new();
    for i in 0..40 {
        let at = Vector::new(
            (i % 2) as f32 * 0.5 - 0.25,
            1.2,
            (i / 2 % 2) as f32 * 0.5 - 0.25,
        );
        ids.push(bag(&mut f, at, 0.5));
        let mut awake = 0;
        let mut steps: Vec<_> = (0..60)
            .map(|_| {
                let start = std::time::Instant::now();
                f.step(1. / 60.);
                awake += ids.iter().filter(|&&id| !asleep(&f, id)).count();
                start.elapsed().as_secs_f64() * 1e3
            })
            .collect();
        steps.sort_by(f64::total_cmp);
        if i % 10 == 9 {
            println!(
                "{} bags, one a second: median {:.2} ms p99 {:.2} ms, {:.1} awake",
                i + 1,
                steps[30],
                steps[59],
                awake as f32 / 60.
            );
        }
    }
}

/// Where the weight sits along a bag lying straight, and its mass in points.
fn balance(f: &Factory, id: u32) -> (f32, f32) {
    let s = &f.parcels.shells[f.parcel_index(BodyKey(id)).unwrap()];
    let rest = mesh(HALF, 0.4).points;
    let masses = || (0..rest.len()).map(|i| 1. / s.light(i));
    let mass = masses().sum::<f32>();
    let moment = masses().zip(&rest).map(|(m, p)| m * p.x).sum::<f32>();
    (moment / mass, mass)
}

/// A bag against a stop on a slope that falls toward positive x.
fn leaning(hz: f32, degrees: f32) -> (Factory, u32) {
    let mut f = Factory::new(false);
    let q = Rotation::from_rotation_z(-degrees.to_radians());
    let at = |p: Vector| Pose::from_parts(q * p, q);
    let ramp = Geometry::Box([8., 0.05, 1.]);
    solid(&mut f, Motion::Fixed, at(Vector::Y * -0.05), ramp, 0.);
    let stop = Geometry::Box([0.02, 0.1, 1.]);
    let foot = at(Vector::new(0.23, 0.1, 0.));
    solid(&mut f, Motion::Fixed, foot, stop, 0.);
    let id = bag(&mut f, Vector::ZERO, 0.5);
    f.set_pose(id, at(Vector::Y * 0.02));
    run(&mut f, hz, 4.);
    (f, id)
}

#[test]
fn contents_slide_to_the_low_end_of_a_steep_bag() {
    let thickness = |f: &Factory, id: u32, low: bool| {
        let (m, p) = (mesh(HALF, 0.4), points(f, id));
        let end = m.facing.iter().filter(|(a, _)| {
            let x = m.points[*a].x;
            if low { x > 0.12 } else { x < -0.12 }
        });
        end.map(|&(a, b)| p[a].distance(p[b])).fold(0., f32::max)
    };
    for hz in RATES {
        // Friction of 0.6 holds the contents up to 31 degrees.
        for degrees in [0., 20.] {
            let (f, id) = leaning(hz, degrees);
            let (shift, mass) = balance(&f, id);
            assert!(shift.abs() < 0.001 && (mass - 130.).abs() < 0.01);
        }
        let (f, id) = leaning(hz, 50.);
        let (shift, mass) = balance(&f, id);
        assert!((0.02..0.08).contains(&shift), "{shift}");
        assert!((mass - 130.).abs() < 0.01, "{mass}");
        assert!(thickness(&f, id, true) > 1.4 * thickness(&f, id, false));
        assert!(stretch(&points(&f, id)) < 0.05);
    }
}

/// The middle of the weight falls straight at the rate of gravity, although
/// the weight is not at the middle of the bag.
#[test]
fn a_lopsided_bag_falls_freely() {
    let (mut f, id) = leaning(60., 50.);
    let at = Vector::Y * 50.;
    f.set_pose(id, Pose::from_parts(at, Rotation::IDENTITY));
    let centre = |f: &Factory| {
        let s = &f.parcels.shells[f.parcel_index(BodyKey(id)).unwrap()];
        let p = points(f, id);
        (0..130).map(|i| p[i] / s.light(i)).sum::<Vector>() / 130.
    };
    let from = centre(&f);
    assert!((from - at).length() > 0.02);
    run(&mut f, 60., 1.);
    let fall = centre(&f) - from;
    assert!((fall.y + 9.81 / 2.).abs() < 0.02, "{fall}");
    assert!(fall.x.abs() < 0.01 && fall.z.abs() < 0.01, "{fall}");
}

/// Thirty bags dropped into a loose heap on the floor.
fn heap(f: &mut Factory) -> Vec<u32> {
    table(f, -9., 9.);
    let drop = |i: usize| {
        let row = i as f32;
        let x = if i % 2 == 0 { -0.22 } else { 0.22 } + 0.04 * (row * 2.1).sin();
        let z = if i / 2 % 2 == 0 { -0.2 } else { 0.2 } + 0.04 * (row * 1.7).cos();
        let at = Vector::new(x, 0.1 + (i / 4) as f32 * 0.17, z);
        (at, Rotation::from_rotation_y(row * 0.7))
    };
    (0..30)
        .map(|i| {
            let (at, turn) = drop(i);
            let id = bag(f, at, 0.5);
            f.set_pose(id, Pose::from_parts(at, turn));
            id
        })
        .collect()
}

/// A loose carton or a moving tool needs short collision passes. A heap out of
/// its reach moves as if it were not there.
#[test]
fn a_distant_loose_carton_does_not_touch_a_heap() {
    let run_heap = |loose: bool| {
        let mut f = Factory::new(false);
        let ids = heap(&mut f);
        if loose {
            let at = Pose::translation(3., 0.1, 0.);
            solid(
                &mut f,
                Motion::Dynamic,
                at,
                Geometry::Box([0.2, 0.1, 0.2]),
                5.,
            );
            bag(&mut f, Vector::new(3.1, 0.3, 0.), 0.5);
        }
        run(&mut f, 60., 1.5);
        assert_eq!(f.parcels.passes, if loose { 6 } else { 1 });
        ids.iter().map(|&id| points(&f, id)).collect::<Vec<_>>()
    };
    assert!(run_heap(false) == run_heap(true));
}

#[test]
fn a_heap_comes_to_rest() {
    let mut f = Factory::new(false);
    let ids = heap(&mut f);
    run(&mut f, 60., 20.);
    let awake = ids.iter().filter(|&&id| !asleep(&f, id)).count();
    assert!(awake <= 6, "{awake} still move");
}

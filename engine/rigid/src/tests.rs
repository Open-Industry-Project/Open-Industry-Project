use super::*;

const DT: f32 = 1. / 120.;
const G: f32 = 9.81;

fn solid(center: Vec3, mass: f32) -> Mass {
    Mass {
        center,
        inverse: 1. / mass,
        inertia_inverse: Mat3::IDENTITY * (6. / mass),
    }
}

fn speed(linear: Vec3) -> Velocity {
    Velocity {
        linear,
        ..Default::default()
    }
}

fn face(x: f32, w: f32) -> [Contact; 4] {
    [(-w, -0.5), (w, -0.5), (w, 0.5), (-w, 0.5)].map(|(dx, z)| Contact {
        position: Vec3::new(x + dx, 0., z),
        gap: 0.,
    })
}

fn rest(friction: f32) -> Material {
    Material {
        friction,
        restitution: 0.,
        rolling: 0.,
    }
}

fn ground(m: Mass, v: Velocity, contacts: &[Contact], mu: f32) -> Patch {
    Patch::new(
        [Mass::fixed(Vec3::ZERO), m],
        [Velocity::default(), v],
        Vec3::Y,
        contacts,
        rest(mu),
        Drive::default(),
        DT,
    )
}

fn close(actual: f32, expected: f32, tolerance: f32) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{actual} vs {expected} ({tolerance})"
    )
}

#[test]
fn center_of_pressure_moves_to_a_support_edge() {
    for x in [0., 0.1, 0.3, 0.499, 0.5, 0.501, 0.7] {
        let m = solid(Vec3::new(x, 0.5, 0.), 10.);
        let mut v = speed(-Vec3::Y * (G * DT));
        let mut patch = ground(m, v, &face(0., 0.5), 0.);
        patch.solve(&mut Velocity::default(), &mut v);
        let arm = x.min(0.5);
        let r = patch.reaction();
        close(r.moment.z, arm * r.impulse.y, 2e-6);
        if x <= 0.5 {
            close(v.linear.length() + v.angular.length(), 0., 2e-6);
            close(patch.normal_impulse(), G * DT * 10., 2e-6);
        } else {
            assert!(v.angular.z < 0. && v.linear.y < 0.);
            close(v.at(Vec3::new(0.5 - x, -0.5, 0.)).y, 0., 1e-6);
        }
    }
}

#[test]
fn sliding_uses_the_traction_budget_without_lateral_drift() {
    let m = solid(Vec3::Y * 0.5, 10.);
    let mut v = speed(Vec3::X);
    for tick in 1..=90 {
        v.linear.y -= G * DT;
        let mut p = ground(m, v, &face(0., 0.5), 0.4);
        for _ in 0..10 {
            p.solve(&mut Velocity::default(), &mut v);
        }
        close(v.linear.x, (1. - tick as f32 * 0.4 * G * DT).max(0.), 1e-5);
        close(
            v.linear.z.abs() + v.linear.y.abs() + v.angular.length(),
            0.,
            1e-5,
        );
        assert!(p.reaction().impulse.x.abs() <= p.normal_impulse() * 0.4 + 1e-6);
    }
}

#[test]
fn restitution_and_momentum_hold_for_unequal_masses() {
    for ratio in [1e-5, 0.001, 0.1, 1., 10., 1000., 1e5] {
        for e in [0., 0.3, 1.] {
            let masses = [solid(-0.5 * Vec3::Y, 1.), solid(0.5 * Vec3::Y, ratio)];
            let (mut a, mut b) = (speed(2. * Vec3::Y), speed(-3. * Vec3::Y));
            let mat = Material {
                restitution: e,
                ..Default::default()
            };
            let patch = Patch::new(
                masses,
                [a, b],
                Vec3::Y,
                &face(0., 0.5),
                mat,
                Drive::default(),
                DT,
            );
            let mut s = Step::default();
            s.bodies = vec![step_body(masses[0], a), step_body(masses[1], b)];
            s.push([0, 1], patch, Reaction::default());
            s.solve(12);
            [a, b] = [s.bodies[0].velocity, s.bodies[1].velocity];
            close(b.linear.y - a.linear.y, e * 5., 2e-6);
            close(
                (a.linear.y + ratio * b.linear.y) / (1. + ratio),
                (2. - 3. * ratio) / (1. + ratio),
                1e-6,
            );
            close(a.angular.length() + b.angular.length(), 0., 1e-6);
        }
    }
}

#[test]
fn overlap_recovery_cannot_launch_a_resting_body() {
    let mut contacts = face(0., 0.5);
    for c in &mut contacts {
        c.gap = -0.01;
    }
    let mut v = Velocity::default();
    let mut p = ground(solid(Vec3::Y * 0.49, 1.), v, &contacts, 0.8);
    let mut correction = Velocity::default();
    p.solve(&mut Velocity::default(), &mut v);
    p.recover(&mut Velocity::default(), &mut correction);
    assert_eq!(v, Velocity::default());
    assert!(correction.linear.y > 0. && correction.linear.y * DT < 0.01);
    assert_eq!(p.reaction(), Reaction::default());
}

#[test]
fn speculative_contact_allows_the_free_portion_of_a_fast_sweep() {
    let mut contacts = face(0., 0.5);
    for c in &mut contacts {
        c.gap = 0.3;
    }
    let m = solid(Vec3::Y * 0.8, 1.);
    for approach in [0., 1., 100., 1000.] {
        let mut v = speed(Vec3::NEG_Y * approach);
        let mut p = ground(m, v, &contacts, 0.);
        p.solve(&mut Velocity::default(), &mut v);
        close(v.linear.y * DT, -0.3_f32.min(approach * DT), 1e-5);
    }
}

#[test]
fn passive_impacts_do_not_create_energy_or_angular_momentum() {
    let mut rand = 123456789u32;
    let mut f = || {
        rand = rand.wrapping_mul(1664525).wrapping_add(1013904223);
        (rand as f32 / u32::MAX as f32) * 2. - 1.
    };
    for i in 0..4000 {
        let a = solid(Vec3::new(f(), -0.5, f()), 1.);
        let b = solid(Vec3::new(f(), 0.5, f()), 10f32.powf(4. * f()));
        let mut va = Velocity {
            linear: Vec3::new(f(), 3., f()),
            angular: Vec3::new(f(), f(), f()),
        };
        let mut vb = Velocity {
            linear: Vec3::new(f(), -3., f()),
            angular: Vec3::new(f(), f(), f()),
        };
        let e = |v: Velocity, m: Mass| {
            (v.linear.length_squared() + v.angular.length_squared() / 6.) / m.inverse
        };
        let h = |v: Velocity, m: Mass| (m.center.cross(v.linear) + v.angular / 6.) / m.inverse;
        let energy = e(va, a) + e(vb, b);
        let angular = h(va, a) + h(vb, b);
        let linear = va.linear / a.inverse + vb.linear / b.inverse;
        let width = if i % 7 == 0 { 1e-6 } else { 0.5 * f().abs() };
        let mut patch = Patch::new(
            [a, b],
            [va, vb],
            Vec3::Y,
            &face(f(), width)[..1 + i % 4],
            rest(2. * f().abs()),
            Drive::default(),
            DT,
        );
        for _ in 0..8 {
            patch.solve(&mut va, &mut vb);
        }
        assert!(e(va, a) + e(vb, b) <= energy * 1.00002, "energy at {i}");
        let tol = 2e-5 * (1. / a.inverse + 1. / b.inverse);
        close((h(va, a) + h(vb, b) - angular).length(), 0., tol);
        close(
            (va.linear / a.inverse + vb.linear / b.inverse - linear).length(),
            0.,
            tol,
        );
    }
}

fn step_body(mass: Mass, velocity: Velocity) -> Body {
    Body {
        mass,
        velocity,
        start: velocity,
        correction: Velocity::default(),
    }
}

fn stack(upper: f32, reverse: bool, coupled: bool) -> (Step, Work) {
    let mut s = Step::default();
    let dt = 1. / 60.;
    s.bodies
        .push(step_body(Mass::fixed(Vec3::ZERO), Velocity::default()));
    for (level, mass) in [(0.5, 20.), (1.5, upper)] {
        s.bodies.push(step_body(
            solid(Vec3::Y * level, mass),
            speed(-Vec3::Y * (G * dt)),
        ));
    }
    let mut join = |rows: [usize; 2], y: f32| {
        let mut sites = face(0., 0.5);
        for c in &mut sites {
            c.position.y = y;
        }
        let patch = Patch::new(
            rows.map(|i| s.bodies[i].mass),
            rows.map(|i| s.bodies[i].velocity),
            Vec3::Y,
            &sites,
            rest(0.5),
            Drive::default(),
            dt,
        );
        s.push(rows, patch, Reaction::default());
    };
    if reverse {
        join([1, 2], 1.);
        join([0, 1], 0.);
    } else {
        join([0, 1], 0.);
        join([1, 2], 1.);
    }
    if coupled {
        let i = s.bodies.len();
        s.bodies.push(step_body(
            solid(Vec3::new(5., 0.5, 0.), 10.),
            speed(-Vec3::Y * 0.05),
        ));
        let patch = ground(s.bodies[i].mass, s.bodies[i].velocity, &face(5., 0.5), 0.5);
        s.push([0, i], patch, Reaction::default());
    }
    let report = s.solve(12);
    (s, report)
}

#[test]
fn a_light_support_transmits_the_whole_load_in_either_order() {
    for upper in [2., 20., 200., 2000., 8000.] {
        for reverse in [false, true] {
            let (s, w) = stack(upper, reverse, false);
            let (other, t) = stack(upper, reverse, true);
            assert_eq!(t.groups, 2);
            assert_eq!(t.solved, w.solved + 2);
            for i in [1, 2] {
                let v = s.bodies[i].velocity;
                assert_eq!(v, other.bodies[i].velocity);
                assert!(v.linear.length() < 0.0001, "{upper} {reverse} {v:?} {w:?}");
                assert_eq!(v.angular, Vec3::ZERO);
            }
            let base = reverse as usize;
            for (id, mass) in [(base, 20. + upper), (1 - base, upper)] {
                close(s.reaction(id).impulse.y, mass * (G / 60.), 0.0001 * mass);
                assert_eq!(s.reaction(id), other.reaction(id));
            }
        }
    }
}

#[test]
fn duplicate_samples_cannot_hold_an_overhanging_load_flat() {
    let edge = [
        Contact {
            position: Vec3::new(0.25, 0., 0.2),
            gap: 0.,
        },
        Contact {
            position: Vec3::new(0.25, 0., -0.2),
            gap: 0.,
        },
    ];
    let narrow = [
        edge[0],
        edge[1],
        edge[0],
        edge[1],
        Contact {
            position: Vec3::new(0.25001, 0., 0.),
            gap: 0.,
        },
    ];
    for contacts in [&edge[..], &narrow[..4], &narrow[..]] {
        let m = solid(Vec3::Y * 0.5, 10.);
        let mut v = speed(-Vec3::Y);
        let mut p = ground(m, v, contacts, 0.);
        p.solve(&mut Velocity::default(), &mut v);
        let r = p.reaction();
        assert!(v.angular.z > 0.5, "{v:?}");
        assert!(v.linear.y < -0.1, "{v:?}");
        assert!(r.moment.z.abs() <= 0.000011 * r.impulse.y);
        close(v.at(edge[0].position - m.center).y, 0., 1e-5);
    }
}

#[test]
fn a_centered_roller_transmits_a_heavy_load_without_a_flat_base() {
    // A line of contact has no pitch support. This requires a converged
    // normal solve even when the flat support reduction is unavailable.
    for upper in [200., 2000., 8000.] {
        for reverse in [false, true] {
            let mut s = Step::default();
            let v = speed(-Vec3::Y * (G * DT));
            s.bodies
                .push(step_body(Mass::fixed(Vec3::ZERO), Velocity::default()));
            s.bodies.push(step_body(solid(0.5 * Vec3::Y, 20.), v));
            s.bodies.push(step_body(solid(1.5 * Vec3::Y, upper), v));
            for ix in 0..2 {
                let row = ix ^ usize::from(reverse);
                let mut points = face(0., if row == 0 { 0. } else { 0.5 });
                for c in &mut points {
                    c.position.y = row as f32;
                }
                let rows = [row, row + 1];
                let p = Patch::new(
                    rows.map(|j| s.bodies[j].mass),
                    rows.map(|j| s.bodies[j].velocity),
                    Vec3::Y,
                    &points,
                    rest(0.),
                    Drive::default(),
                    DT,
                );
                s.push(rows, p, Reaction::default());
            }
            let w = s.solve(12);
            assert!(
                w.improved > 0 && w.passes <= 12,
                "{upper}kg {reverse}: {w:?}"
            );
            for i in [1, 2] {
                let v = s.bodies[i].velocity;
                assert!(
                    v.linear.length() + v.angular.length() < 0.0001,
                    "{upper}kg {reverse}: {w:?} {v:?}"
                );
            }
            close(
                s.reaction(usize::from(reverse)).impulse.y,
                (upper + 20.) * G * DT,
                upper * 1e-5,
            );
        }
    }
}

#[test]
fn extra_contact_samples_cannot_steer_a_sliding_carton() {
    let base = face(0., 0.5);
    let m = solid(Vec3::Y * 0.5, 5.);
    let slide = speed(Vec3::new(1., -G * DT, 0.));
    let extra = Contact {
        position: Vec3::new(-0.25, 0., 0.375),
        gap: 0.,
    };
    let mut reference = None;
    for samples in [
        &base[..],
        &[base[1], base[3], base[1], base[2], base[0]][..],
        &[base[0], base[1], extra, base[2], base[3], extra][..],
    ] {
        let mut p = ground(m, slide, samples, 0.6);
        assert!(p.center(Mass::fixed(Vec3::ZERO)).length() < 1e-6);
        let mut v = slide;
        for _ in 0..3 {
            p.solve(&mut Velocity::default(), &mut v);
        }
        assert!(v.angular.length() < 1e-6, "{v:?}");
        let expected = reference.get_or_insert(v.linear);
        assert!(expected.distance(v.linear) < 1e-6);
        close(v.linear.x, 1. - 0.6 * G * DT, 1e-6);
    }
}

#[test]
fn sliding_on_a_partial_footprint_does_not_introduce_yaw() {
    let m = solid(Vec3::Y * 0.5, 10.);
    for x in [-0.19, 0., 0.19] {
        let mut v = speed(Vec3::new(0., -G * DT, 1.));
        let mut p = ground(m, v, &face(x, 0.25), 0.5);
        for _ in 0..6 {
            p.solve(&mut Velocity::default(), &mut v);
        }
        close(v.linear.z, 1. - 0.5 * G * DT, 1e-5);
        assert!(v.angular.length() < 1e-5, "x={x} {v:?}");
        let r = p.reaction();
        let arm = p.center(Mass::fixed(Vec3::ZERO)) - m.center;
        assert!((arm.cross(r.impulse) + r.moment).length() < 1e-5);
    }
}

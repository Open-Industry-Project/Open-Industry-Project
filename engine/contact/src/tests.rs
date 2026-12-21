use super::*;

const DT: f32 = 1. / 120.;

fn block(f: &mut Factory, kind: Motion, center: Vector, half: Vector) -> u32 {
    f.insert(Body {
        kind,
        pose: Pose::from_parts(center, Rotation::IDENTITY),
        layer: if kind == Motion::Fixed { 0 } else { 1 },
        friction: 0.6,
        restitution: 0.,
        mass: 1.,
        pieces: vec![Piece {
            local: Pose::IDENTITY,
            shape: Geometry::Box(half.to_array()),
            facet: 0,
        }],
    })
    .unwrap()
}

fn deck(f: &mut Factory) -> u32 {
    block(
        f,
        Motion::Fixed,
        -Vector::Y * 0.05,
        Vector::new(4., 0.05, 1.),
    )
}

#[test]
fn a_mass_change_wakes_a_sleeping_load_and_scales_its_inertia() {
    let mut f = Factory::new(false);
    let floor = deck(&mut f);
    let id = block(&mut f, Motion::Dynamic, Vector::Y * 0.1, Vector::splat(0.1));
    let h = f.handle(id).unwrap();
    let inertia = f.world.bodies[h].props.principal_inertia();
    for _ in 0..480 {
        f.step(DT);
    }
    assert!(!f.active(id));
    for kg in [f32::NAN, 0., 0.009, 2001.] {
        assert!(!f.set_mass(id, kg));
    }
    assert!(!f.set_mass(floor, 1.));
    assert!(!f.active(id));
    let before = f.state(id).unwrap();
    assert!(f.set_mass(id, 4.));
    assert!(f.active(id));
    let after = f.state(id).unwrap();
    assert_eq!(after.position, before.position);
    assert_eq!(after.linear, before.linear);
    assert_eq!(after.mass, 4.);
    assert!((f.world.bodies[h].props.principal_inertia() - inertia * 4.).length() < 1e-5);
    for _ in 0..30 {
        f.step(DT);
    }
    assert!(f.touching(id, floor));
    f.set_motion(id, Motion::Pinned);
    assert!(!f.set_mass(id, 2.));
    assert_eq!(f.state(id).unwrap().mass, 4.);
}

#[test]
fn passive_compounds_share_geometry_and_keep_their_openings() {
    let mut f = Factory::new(false);
    let load = |f: &mut Factory, x, width: f32| {
        f.insert(Body {
            kind: Motion::Dynamic,
            pose: Pose::translation(x, 0., 0.),
            layer: 1,
            mass: 12.,
            friction: 0.5,
            restitution: 0.,
            pieces: [-width, width]
                .map(|offset| Piece {
                    local: Pose::translation(offset, 0., 0.),
                    shape: Geometry::Box([0.1, 0.1, 0.5]),
                    facet: 0,
                })
                .into_iter()
                .chain([Piece {
                    local: Pose::translation(0., 0.15, 0.),
                    shape: Geometry::Box([0.5, 0.05, 0.5]),
                    facet: 0,
                }])
                .collect(),
        })
        .unwrap()
    };
    let a = load(&mut f, 0., 0.4_f32);
    let b = load(&mut f, 3., 0.4);
    let c = load(&mut f, 6., 0.3);
    let collider = |id| {
        let ids = f.world.bodies[f.handle(id).unwrap()].colliders();
        assert_eq!(ids.len(), 1);
        &f.world.colliders[ids[0]].geometry
    };
    assert!(std::sync::Arc::ptr_eq(&collider(a).0, &collider(b).0));
    assert!(!std::sync::Arc::ptr_eq(&collider(a).0, &collider(c).0));
    assert!((f.state(a).unwrap().mass - 12.).abs() < 0.0001);
    let opening = Vector::new(0., 0., -1.);
    assert!(f.ray(opening, Vector::Z, 2., &[]).is_none());
    assert!(
        f.cast(
            Pose::from_parts(opening, Rotation::IDENTITY),
            &Geometry::Ball(0.05),
            Vector::Z,
            2.,
            b
        )
        .is_none()
    );
    assert_eq!(
        f.ray(opening + Vector::X * 0.4, Vector::Z, 2., &[])
            .unwrap()
            .id,
        a
    );
    let mut ids = Vec::new();
    f.overlaps(
        Aabb::from_half_extents(Vector::ZERO, Vector::splat(0.05)),
        &mut ids,
    );
    assert!(ids.is_empty());
    f.overlaps(
        Aabb::from_half_extents(Vector::ZERO, Vector::splat(0.45)),
        &mut ids,
    );
    assert_eq!(ids, [a]);

    // Only the square corners meet, outside both rounded contact skins.
    let tip = block(
        &mut f,
        Motion::Fixed,
        Vector::new(0.595, -0.195, 0.),
        Vector::splat(0.1),
    );
    let mut hits = Vec::new();
    f.contacts(a, 0., &mut hits);
    assert!(hits.is_empty());
    for (from, to) in [(a, tip), (tip, a)] {
        f.cargo_contacts(from, 0., None, &mut hits);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, to);
    }
}

#[test]
fn stall_candidates_follow_the_tracked_layout_and_specific_support() {
    let mut f = Factory::new(false);
    let support = deck(&mut f);
    let p = Vector::Y * 0.1;
    let half = Vector::splat(0.1);
    let case = block(&mut f, Motion::Dynamic, p, half);
    let next = block(&mut f, Motion::Pinned, p + Vector::X * 0.2, half);
    let stop = block(&mut f, Motion::Kinematic, p - Vector::X * 0.2, half);
    let read = |f: &mut Factory, omit| {
        let mut hits = Vec::new();
        f.cargo_contacts(case, 0.005, omit, &mut hits);
        hits.into_iter().map(|h| h.id).collect::<Vec<_>>()
    };
    f.track([case, next].into_iter());
    assert_eq!(read(&mut f, Some(support)), [stop]);
    assert_eq!(read(&mut f, None), [support, next, stop]);
    f.track([case].into_iter());
    assert_eq!(read(&mut f, Some(support)), [next, stop]);
    assert_eq!(read(&mut f, Some(stop)), [support, next]);
}

#[test]
fn edits_keep_query_identity() {
    let mut f = Factory::new(false);
    let floor = deck(&mut f);
    let cube = block(&mut f, Motion::Dynamic, Vector::Y, Vector::splat(0.25));
    let cast = |f: &mut Factory| f.ray(Vector::Y * 2., -Vector::Y, 5., &[]).unwrap();
    assert_eq!(cast(&mut f).id, cube);
    assert_eq!(
        f.ray(Vector::Y * 2., -Vector::Y, 5., &[cube]).unwrap().id,
        floor
    );
    let hit = f
        .cast(
            Pose::translation(0., 2., 0.),
            &Geometry::Ball(0.1),
            -Vector::Y,
            5.,
            0,
        )
        .unwrap();
    assert_eq!(hit.id, cube);
    assert!((hit.distance - 0.65).abs() < 1e-3);
    assert!(f.remove(cube));
    let other = block(
        &mut f,
        Motion::Kinematic,
        Vector::X * 2.,
        Vector::splat(0.25),
    );
    assert_ne!(cube, other);
    assert!(!f.remove(cube));
    f.move_link(cube, Pose::IDENTITY);
    assert_eq!(cast(&mut f).id, floor);
    f.move_link(other, Pose::translation(0., 1., 0.));
    f.step(DT);
    assert_eq!(cast(&mut f).id, other);
    let mut hits = vec![];
    f.overlaps(
        Aabb::from_half_extents(Vector::Y, Vector::splat(0.1)),
        &mut hits,
    );
    assert_eq!(hits, vec![other]);
}

#[test]
fn moving_surface_and_branch() {
    let mut f = Factory::new(false);
    let belt = deck(&mut f);
    f.reserve_drives(1);
    f.drive_mut(0)[1] = 1.;
    f.drive_mut(0)[8] = 1.;
    f.register_deck(belt, 0, 1);
    let id = block(&mut f, Motion::Dynamic, Vector::Y * 0.4, Vector::splat(0.2));
    for _ in 0..70 {
        f.step(DT);
    }
    let h = f.handle(id).unwrap();
    assert!(f.touching(id, belt));
    assert!(f.world.bodies[h].linear.x > 0.95);
    let mut branch = f.fork();
    for _ in 0..60 {
        f.step(DT);
        branch.step(DT);
        assert_eq!(
            f.world.bodies[h].position(),
            branch.world.bodies[h].position()
        );
    }
    branch.drive_mut(0)[1] = -1.;
    for _ in 0..60 {
        branch.step(DT);
    }
    assert!(branch.world.bodies[h].linear.x < -0.95);
    assert!(f.world.bodies[h].linear.x > 0.95);
}

#[test]
fn querying_a_new_body_preserves_integration() {
    let mut f = Factory::new(false);
    deck(&mut f);
    f.step(DT);
    let id = block(&mut f, Motion::Dynamic, Vector::Y, Vector::splat(0.1));
    let mut control = f.fork();
    f.contacts(id, 0.005, &mut Vec::new());
    let h = f.handle(id).unwrap();
    for _ in 0..60 {
        f.step(DT);
        control.step(DT);
        assert_eq!(
            f.world.bodies[h].pose.translation,
            control.world.bodies[h].pose.translation
        );
    }
    assert!(f.world.bodies[h].pose.translation.y < 0.2);
}

#[test]
fn grabbing_one_body_leaves_the_other_on_its_surface() {
    let mut f = Factory::new(false);
    let floor = deck(&mut f);
    f.register_deck(floor, 0, 1);
    let t = &mut f.reserve_drives(1)[0];
    t[0] = 1.;
    t[1] = 1.;
    t[8] = 1.;
    t[10] = 1.;
    let a = block(
        &mut f,
        Motion::Dynamic,
        Vector::new(0., 0.21, -0.5),
        Vector::splat(0.2),
    );
    let b = block(
        &mut f,
        Motion::Dynamic,
        Vector::new(0., 0.21, 0.5),
        Vector::splat(0.2),
    );
    for _ in 0..100 {
        f.step(DT);
    }
    assert_eq!(f.transported(), 2);
    assert!(f.touching(floor, a));
    let speed = f.state(a).unwrap().linear;
    let x = f.state(b).unwrap().position[0];
    f.set_pose(a, Pose::translation(-1., 1., -0.5));
    assert_eq!(f.transported(), 1);
    assert_eq!(f.state(a).unwrap().linear, speed);
    f.step(DT);
    assert!(f.riding(b));
    assert!(!f.riding(a));
    assert!((f.state(b).unwrap().position[0] - x - DT).abs() < 1e-6);
    assert!(f.state(a).unwrap().linear[1] < 0.);
}

#[test]
fn query_survives_sparse_keys_during_live_edits() {
    let mut f = Factory::new(false);
    let ground = deck(&mut f);
    let middle = block(&mut f, Motion::Fixed, Vector::Y, Vector::splat(0.25));
    let top = block(&mut f, Motion::Dynamic, Vector::Y * 2., Vector::splat(0.1));
    f.step(DT);
    let above = |f: &mut Factory| f.ray(Vector::Y * 3., -Vector::Y, 5., &[]);
    assert!(f.remove(middle));
    assert_eq!(above(&mut f).unwrap().id, top);
    assert!(f.remove(ground));
    f.set_pose(top, Pose::translation(0., 1., 0.));
    assert_eq!(above(&mut f).unwrap().id, top);
    assert!(f.remove(top));
    assert!(above(&mut f).is_none());
    f.step(DT);
    assert!(above(&mut f).is_none());
}

#[test]
fn dispenser_beneath_a_resting_column_does_not_throw_boxes_sideways() {
    let mut f = Factory::new(false);
    let floor = block(
        &mut f,
        Motion::Fixed,
        -Vector::Y * 0.5,
        Vector::new(4., 0.5, 4.),
    );
    f.set_floor(floor);
    let mut boxes = Vec::new();
    for _ in 0..3 {
        let id = block(
            &mut f,
            Motion::Dynamic,
            -Vector::Y * 0.16,
            Vector::new(0.27, 0.19, 0.21),
        );
        boxes.push(id);
        for _ in 0..120 {
            f.step(DT)
        }
        for (layer, &item) in boxes.iter().rev().enumerate() {
            let [x, y, z] = f.state(item).unwrap().position;
            assert!(x.abs() < 0.001 && z.abs() < 0.001);
            assert!((y - 0.19 - layer as f32 * 0.38).abs() < 0.002);
        }
    }
}

#[test]
fn constraint_retains_a_conveyor_product_until_release() {
    let mut f = Factory::new(false);
    let belt = deck(&mut f);
    f.reserve_drives(1);
    f.drive_mut(0)[1] = 1.;
    f.drive_mut(0)[8] = 1.;
    f.register_deck(belt, 0, 1);
    let id = block(&mut f, Motion::Dynamic, Vector::Y * 0.2, Vector::splat(0.2));
    for _ in 0..40 {
        f.step(DT)
    }
    assert!(f.riding(id));
    let p = f.state(id).unwrap().position;
    let anchor = block(
        &mut f,
        Motion::Fixed,
        Vector::from_array(p),
        Vector::splat(0.01),
    );
    let joint = f
        .connect(Joint {
            parent: anchor,
            child: id,
            kind: JointKind::Fixed,
            frames: [Pose::IDENTITY; 2],
            limits: None,
            collide: false,
        })
        .unwrap();
    assert!(!f.riding(id));
    for _ in 0..90 {
        f.step(DT)
    }
    assert!((f.state(id).unwrap().position[0] - p[0]).abs() < 0.001);
    assert!(f.disconnect(joint));
    assert!(!f.disconnect(joint));
    f.remove(anchor);
    for _ in 0..90 {
        f.step(DT)
    }
    assert!(f.state(id).unwrap().position[0] > p[0] + 0.5);
}

#[test]
fn balanced_queue_opens_without_losing_contact_identity() {
    let mut f = Factory::new(false);
    f.reserve_drives(2);
    for (i, sign) in [-1., 1.].into_iter().enumerate() {
        let belt = block(
            &mut f,
            Motion::Fixed,
            Vector::new(2. * sign, -0.05, 0.),
            Vector::new(2., 0.05, 0.5),
        );
        f.drive_mut(i)[1] = -0.6 * sign as f64;
        f.drive_mut(i)[8] = 1.;
        f.register_deck(belt, i as u32, 1);
    }
    let ids = [-2., -1., 0., 1., 2.].map(|i| {
        block(
            &mut f,
            Motion::Dynamic,
            Vector::new(i * 0.405, 0.205, 0.),
            Vector::splat(0.2),
        )
    });
    for i in 0..180 {
        f.step(1. / 60.);
        if i > 20 {
            assert_eq!(
                f.transported(),
                5,
                "step {i}, {:?}",
                ids.map(|id| f.state(id).unwrap())
            );
        }
    }
    for (i, id) in ids.into_iter().enumerate() {
        let s = f.state(id).unwrap();
        assert!(
            (s.position[0] - (i as f32 - 2.) * 0.4).abs() < 0.0001,
            "{s:?}"
        );
        assert!(s.linear[0].abs() < 0.0001);
        assert!(s.mass > 0.);
    }
    assert!(f.touching(ids[0], ids[1]));
    assert!(!f.touching(ids[0], ids[2]));
    let mut branch = f.fork();
    branch.drive_mut(1)[1] = 0.6;
    for _ in 0..120 {
        branch.step(DT);
    }
    for id in ids {
        let s = branch.state(id).unwrap();
        assert!((s.linear[0] - 0.6).abs() < 0.001);
        assert!((s.position[0] - f.state(id).unwrap().position[0] - 0.57).abs() < 0.01);
    }
}

#[test]
fn first_commanded_move_only_interrupts_the_row_it_reaches() {
    let mut f = Factory::new(false);
    let belt = deck(&mut f);
    f.reserve_drives(1);
    f.drive_mut(0)[1] = 0.5;
    f.drive_mut(0)[8] = 1.;
    f.register_deck(belt, 0, 1);
    let [a, b] = [0., 2.].map(|x| {
        block(
            &mut f,
            Motion::Dynamic,
            Vector::new(x, 0.2, 0.),
            Vector::splat(0.2),
        )
    });
    let tool = block(
        &mut f,
        Motion::Kinematic,
        Vector::new(0., 0.25, 0.35),
        Vector::new(0.15, 0.12, 0.05),
    );
    f.step(DT);
    assert!(f.riding(a) && f.riding(b));
    f.move_link(tool, Pose::translation(0., 0.25, 0.23));
    f.step(DT);
    assert!(!f.riding(a) && f.riding(b));
    let handle = f.handle(tool).unwrap();
    assert_eq!(f.world.bodies[handle].pose, f.world.bodies[handle].target);
    assert!(f.transport.commanded.is_empty());
    assert!(f.state(a).unwrap().linear[2] < -0.1, "{:?}", f.state(a));
}

fn powered_test_belt(f: &mut Factory) -> u32 {
    let belt = deck(f);
    let facet = &mut f.reserve_drives(1)[0];
    facet[0] = 1.;
    facet[1] = 0.5;
    facet[8] = 1.;
    facet[10] = 1.;
    f.register_deck(belt, 0, 1);
    belt
}

#[test]
fn a_stationary_carton_keeps_its_pose_until_its_support_changes() {
    for hz in [60., 75., 120., 144., 500.] {
        let dt = 1. / hz;
        let mut f = Factory::new(false);
        let belt = powered_test_belt(&mut f);
        f.reserve_drives(1)[0][1] = 0.;
        let half = Vector::new(0.3, 0.2, 0.2);
        let id = block(
            &mut f,
            Motion::Dynamic,
            Vector::new(-1.25, half.y, 0.05),
            half,
        );
        let initial = f.state(id).unwrap();
        for _ in 0..120 {
            f.step(dt);
            let state = f.state(id).unwrap();
            assert_eq!(state.position, initial.position);
            assert_eq!(state.rotation, initial.rotation);
            assert_eq!(state.linear, [0.; 3]);
            assert_eq!(state.angular, [0.; 3]);
            assert!(f.touching(belt, id));
        }
        assert!(!f.active(id));
        assert_eq!(f.active_count(), 0);
        assert_eq!(f.active_bodies().count(), 0);
        let mut unsupported = f.fork();
        assert!(unsupported.remove(belt));
        unsupported.step(dt);
        assert!(unsupported.state(id).unwrap().linear[1] < 0.);
        f.reserve_drives(1)[0][1] = 0.5;
        f.step(dt);
        let resumed = f.state(id).unwrap();
        assert!(resumed.position[0] > initial.position[0]);
        assert!(resumed.linear[0] > 0. && resumed.linear[0] < 0.5);
        assert!(f.active(id));
    }
}

#[test]
fn a_beam_at_a_deck_joint_sees_both_cartons_in_order() {
    let mut f = Factory::new(false);
    let decks = [-2., 2.].map(|x| {
        block(
            &mut f,
            Motion::Fixed,
            Vector::new(x, -0.05, 0.),
            Vector::new(2., 0.05, 1.),
        )
    });
    for (i, id) in decks.into_iter().enumerate() {
        let drive = &mut f.reserve_drives(2)[i];
        drive[0] = 1.;
        drive[1] = 2.;
        drive[8] = 1.;
        drive[10] = 1.;
        f.register_deck(id, i as u32, 1);
    }
    // Identical faces give the same range. Only the hit ID distinguishes the loads.
    let [first, second] = [-1.6, -1.92].map(|x| {
        block(
            &mut f,
            Motion::Dynamic,
            Vector::new(x, 0.103, 0.),
            Vector::splat(0.1),
        )
    });
    let mut sensors = sensing::Sensors {
        geometry: [0.1, 0.1, 0.1, 0.].repeat(2),
        rays: vec![0., 0.1, -0.5, 0., 0., 1., 1., -1., 0.],
        ..Default::default()
    };
    let mut hits = Vec::new();
    for step in 0..90 {
        f.step(1. / 60.);
        let poses = [first, second].map(|id| {
            let state = f.state(id).unwrap();
            let mut row = [0.; 7];
            row[..3].copy_from_slice(&state.position);
            row[3..].copy_from_slice(&state.rotation);
            row
        });
        sensors.grid.update(&poses, step as f64, None);
        sensors.cast(&poses, 0.1 * 3_f64.sqrt());
        let row = sensors.rays[7];
        let sensed = (row >= 0.).then(|| [first, second][row as usize]);
        let hit = f
            .ray(Vector::new(0., 0.1, -0.5), Vector::Z, 1., &[])
            .map(|h| h.id);
        assert_eq!(sensed, hit, "step {step}");
        if hits.last() != Some(&hit) {
            hits.push(hit);
        }
    }
    assert_eq!(hits, [None, Some(first), None, Some(second), None]);
    for id in [first, second] {
        assert!(f.state(id).unwrap().position[0] > 0.1);
        assert!(f.touching(id, decks[1]));
    }
}

#[test]
fn a_lane_reports_direct_support_only_on_the_bottom_carton() {
    let mut f = Factory::new(false);
    let belt = powered_test_belt(&mut f);
    let [a, b] =
        [0.2, 0.6].map(|y| block(&mut f, Motion::Dynamic, Vector::Y * y, Vector::splat(0.2)));
    f.step(DT);
    assert!(f.riding(a) && f.riding(b));
    assert!(f.touching(belt, a));
    assert!(f.touching(a, b));
    assert!(!f.touching(b, belt));
}

#[test]
fn resolving_a_spawn_overlap_cannot_bypass_an_end_stop() {
    // The second distance puts the blade inside the first swept neighbourhood.
    for offset in [0.09, 0.11, 0.12] {
        let mut f = Factory::new(false);
        powered_test_belt(&mut f);
        let [a, b] = [-offset, offset].map(|x| {
            block(
                &mut f,
                Motion::Dynamic,
                Vector::new(x, 0.2, 0.),
                Vector::splat(0.2),
            )
        });
        block(
            &mut f,
            Motion::Fixed,
            Vector::new(0.34, 0.25, 0.),
            Vector::new(0.01, 0.25, 0.5),
        );
        for _ in 0..90 {
            f.step(DT);
            for id in [a, b] {
                let p = f.state(id).unwrap().position;
                assert!(p[0] < 0.14, "crossed the end stop at {p:?} from {offset}");
            }
        }
    }
}

#[test]
fn a_held_box_can_be_removed_and_replaced_in_a_moving_lane() {
    let mut f = Factory::new(false);
    powered_test_belt(&mut f);
    let half = Vector::splat(0.2);
    let a = block(&mut f, Motion::Dynamic, Vector::Y * 0.2, half);
    let pinned = block(&mut f, Motion::Dynamic, Vector::new(0.4, 0.2, 0.), half);
    assert!(f.set_motion(pinned, Motion::Pinned));
    for _ in 0..60 {
        f.step(DT);
        assert!(f.riding(a) && !f.riding(pinned));
        assert!(f.touching(a, pinned) && f.touching(pinned, a));
        assert!(f.state(a).unwrap().position[0].abs() < 0.001);
    }
    assert!(f.remove(pinned));
    let b = block(&mut f, Motion::Dynamic, Vector::new(0.4, 0.2, 0.), half);
    assert_ne!(b, pinned);
    for _ in 0..120 {
        f.step(DT);
        assert!(f.riding(a) && f.riding(b) && !f.riding(pinned));
        assert!(!f.touching(a, pinned));
    }
    assert!(f.state(a).unwrap().position[0] > 0.45);
    assert!(f.state(b).unwrap().position[0] > 0.85);
}

#[test]
fn a_falling_carton_is_not_touching_the_carton_below_it() {
    let mut f = Factory::new(false);
    let belt = powered_test_belt(&mut f);
    let [a, b] =
        [0.2, 0.6015].map(|y| block(&mut f, Motion::Dynamic, Vector::Y * y, Vector::splat(0.2)));
    f.step(DT);
    assert!(f.riding(a) && f.riding(b));
    assert!(f.state(b).unwrap().linear[1] < 0.);
    assert!(!f.touching(belt, b) && !f.touching(a, b));
    for _ in 0..30 {
        f.step(DT);
    }
    assert!(f.touching(b, a) && !f.touching(belt, b));
}

#[test]
fn balanced_traction_does_not_create_momentum_far_from_the_origin() {
    for center in [0., 18., 148., 256.] {
        let mut f = Factory::new(false);
        f.reserve_drives(2);
        for (i, sign) in [-1., 1.].into_iter().enumerate() {
            let key = block(
                &mut f,
                Motion::Fixed,
                Vector::new(center + 2. * sign, -0.05, 0.),
                Vector::new(2., 0.05, 0.5),
            );
            let drive = f.drive_mut(i);
            drive[0] = 1.;
            drive[1] = -0.6 * sign as f64;
            drive[8] = 1.;
            drive[10] = 1.;
            f.register_deck(key, i as u32, 1);
        }
        let ids = [-2., -1., 0., 1., 2.].map(|i| {
            block(
                &mut f,
                Motion::Dynamic,
                Vector::new(center + i * 0.4, 0.2, 0.),
                Vector::splat(0.2),
            )
        });
        for _ in 0..600 {
            f.step(1. / 60.);
        }
        assert_eq!(f.active_bodies().count(), 0, "at {center}");
        assert_eq!(f.transport.settled_dt, Some(1. / 60.));
        assert_eq!(f.active_count(), ids.len());
        for id in ids {
            let s = f.state(id).unwrap();
            assert!(f.riding(id));
            assert!(s.linear[0].abs() < 1e-7, "at {center}: {s:?}");
        }
        let mut run = f.fork();
        run.drive_mut(1)[1] = 0.6;
        for _ in 0..30 {
            run.step(1. / 60.);
        }
        for id in ids {
            assert!(run.state(id).unwrap().position[0] > f.state(id).unwrap().position[0] + 0.2);
        }

        let tool = block(
            &mut f,
            Motion::Kinematic,
            Vector::new(center, 0.25, 0.4),
            Vector::new(0.1, 0.1, 0.05),
        );
        f.step(1. / 60.);
        f.step(1. / 60.);
        f.move_link(tool, Pose::translation(center, 0.25, 0.23));
        f.step(1. / 60.);
        assert!(!f.riding(ids[2]));
        assert!(f.state(ids[2]).unwrap().linear[2] < -0.1);
    }
}

#[test]
fn cruising_matches_a_live_sweep_after_changes_and_at_the_edge() {
    let mut f = Factory::new(false);
    powered_test_belt(&mut f);
    let id = block(
        &mut f,
        Motion::Dynamic,
        Vector::new(3.45, 0.2, 0.),
        Vector::splat(0.2),
    );
    for _ in 0..45 {
        f.step(DT);
    }
    let h = f.handle(id).unwrap();
    let mut reference = f.fork();
    for i in 0..260 {
        reference.transport.disturb();
        for run in [&mut f, &mut reference] {
            if i == 3 {
                run.drive_mut(0)[1] = -0.5;
            }
            if i == 16 {
                run.drive_mut(0)[1] = 0.5;
            }
            if i == 45 {
                let x = run.state(id).unwrap().position[0] + 0.212;
                let stop = block(
                    run,
                    Motion::Fixed,
                    Vector::new(x, 0.25, 0.),
                    Vector::new(0.01, 0.25, 0.5),
                );
                run.step(DT);
                assert!(run.state(id).unwrap().linear[0] < 0.49);
                assert!(run.remove(stop));
            }
        }
        let dt = if i % 3 == 0 { 2. * DT } else { DT };
        f.step(dt);
        reference.step(dt);
        assert_eq!(
            f.world.bodies[h].position(),
            reference.world.bodies[h].position()
        );
        assert_eq!(
            f.state(id).unwrap().linear,
            reference.state(id).unwrap().linear
        );
        assert_eq!(f.riding(id), reference.riding(id));
    }
    assert!(!f.riding(id));
    assert!(f.state(id).unwrap().position[1] < -0.2);
}

#[test]
fn removing_the_last_surface_releases_its_load() {
    let mut f = Factory::new(false);
    let belt = powered_test_belt(&mut f);
    let id = block(&mut f, Motion::Dynamic, Vector::Y * 0.2, Vector::splat(0.2));
    for _ in 0..45 {
        f.step(DT);
    }
    assert!(f.riding(id));
    assert!(f.remove(belt));
    f.reserve_drives(0);
    f.step(DT);
    assert!(!f.riding(id));
    let v = f.state(id).unwrap().linear;
    assert!(v[0] > 0.49 && v[1] < -0.05);
}

#[test]
fn sensors_and_a_new_obstacle_see_each_translated_position() {
    let mut f = Factory::new(false);
    let belt = powered_test_belt(&mut f);
    let half = Vector::splat(0.2);
    let id = block(&mut f, Motion::Dynamic, Vector::Y * half.y, half);
    let mut reference = f.fork();
    for _ in 0..135 {
        reference.transport.disturb();
        f.step(DT);
        reference.step(DT);
        let p = Vector::from_array(f.state(id).unwrap().position);
        let ray = |x| Vector::new(x, 0.8, 0.);
        assert_eq!(f.ray(ray(p.x + 0.199), -Vector::Y, 1., &[]).unwrap().id, id);
        assert_eq!(
            f.ray(ray(p.x - 0.201), -Vector::Y, 1., &[]).unwrap().id,
            belt
        );
        assert_eq!(p.to_array(), reference.state(id).unwrap().position);
    }
    let p = Vector::from_array(f.state(id).unwrap().position);
    let h = f.handle(id).unwrap();
    for run in [&mut f, &mut reference] {
        let incoming = block(run, Motion::Dynamic, p + Vector::Y * 0.401, half);
        for _ in 0..30 {
            run.step(DT);
        }
        assert!(run.touching(id, incoming));
        assert!(run.set_motion(id, Motion::Pinned));
        run.step(DT);
        assert!(!run.riding(id));
        assert!(run.set_motion(id, Motion::Dynamic));
        run.step(DT);
    }
    assert_eq!(
        f.world.bodies[h].position(),
        reference.world.bodies[h].position()
    );
    assert_eq!(
        f.state(id).unwrap().linear,
        reference.state(id).unwrap().linear
    );
}

#[test]
fn a_full_width_stop_holds_a_queue_and_releases_it_in_the_same_world() {
    let mut f = Factory::new(false);
    powered_test_belt(&mut f);
    let ids = [0., -0.4, -0.8].map(|x| {
        block(
            &mut f,
            Motion::Dynamic,
            Vector::new(x, 0.15, 0.),
            Vector::splat(0.15),
        )
    });
    let blade = block(
        &mut f,
        Motion::Kinematic,
        Vector::new(0.7, -0.24, 0.),
        Vector::new(0.025, 0.18, 0.4),
    );
    for tick in 0..300 {
        if tick < 24 {
            f.move_link(
                blade,
                Pose::translation(0.7, -0.24 + (tick + 1) as f32 * 0.016, 0.),
            );
        }
        f.step(DT);
        for id in ids {
            let [x, _, z] = f.state(id).unwrap().position;
            assert!(x <= 0.531 && z.abs() < 0.0001, "tick {tick} {x} {z}");
        }
    }
    for (i, id) in ids.into_iter().enumerate() {
        let s = f.state(id).unwrap();
        assert!(f.riding(id), "row {i} {s:?}");
        assert!(
            (s.position[0] - (0.525 - i as f32 * 0.3)).abs() < 0.006,
            "{s:?}"
        );
        assert!(s.linear[0].abs() < 0.01, "{s:?}");
    }
    assert!(f.touching(ids[0], blade));
    let mut branch = f.fork();
    for tick in 1..260 {
        for w in [&mut f, &mut branch] {
            if tick <= 24 {
                w.move_link(
                    blade,
                    Pose::translation(0.7, 0.144 - tick as f32 * 0.016, 0.),
                );
            }
            w.step(DT);
            if tick <= 12 {
                assert!(
                    w.riding(ids[0]),
                    "tick {tick} {:?}, {:?}",
                    w.state(ids[0]),
                    w.state(blade)
                );
            }
        }
        for id in ids {
            assert_eq!(f.state(id), branch.state(id));
        }
    }
    assert!(f.state(ids[2]).unwrap().position[0] > 0.8);
}

#[test]
fn off_center_obstacles_and_horizontal_motion_keep_spatial_contacts() {
    let mut f = Factory::new(false);
    powered_test_belt(&mut f);
    let id = block(
        &mut f,
        Motion::Dynamic,
        Vector::new(0., 0.15, 0.),
        Vector::splat(0.15),
    );
    for _ in 0..5 {
        f.step(DT);
    }
    assert!(f.riding(id));
    let front = f.state(id).unwrap().position[0] + 0.175;
    let mut narrow = f.fork();
    block(
        &mut narrow,
        Motion::Fixed,
        Vector::new(front, 0.15, 0.13),
        Vector::new(0.025, 0.18, 0.04),
    );
    narrow.step(DT);
    assert!(!narrow.riding(id));
    let tool = block(
        &mut f,
        Motion::Kinematic,
        Vector::new(front, 0.15, 0.),
        Vector::new(0.025, 0.18, 0.4),
    );
    f.move_link(tool, Pose::translation(front - 0.01, 0.15, 0.));
    f.step(DT);
    assert!(!f.riding(id));
    assert!(f.state(id).unwrap().linear[0] < 0.);
}

#[test]
fn reversing_a_full_queue_moves_every_box_to_the_opposite_stop() {
    let mut f = Factory::new(false);
    powered_test_belt(&mut f);
    let [left, right] = [-1., 1.].map(|x| {
        block(
            &mut f,
            Motion::Fixed,
            Vector::new(x, 0.1, 0.),
            Vector::new(0.025, 0.18, 0.4),
        )
    });
    let ids = [-0.55, -0.2, 0.15, 0.5].map(|x| {
        block(
            &mut f,
            Motion::Dynamic,
            Vector::new(x, 0.15, 0.),
            Vector::splat(0.15),
        )
    });
    for (direction, end, leader) in [
        (1., right, ids[3]),
        (-1., left, ids[0]),
        (1., right, ids[3]),
    ] {
        f.drive_mut(0)[1] = 0.8 * direction;
        for _ in 0..300 {
            f.step(DT);
        }
        for (i, id) in ids.into_iter().enumerate() {
            let state = f.state(id).unwrap();
            let expected = 0.375 * direction as f32 + (i as f32 - 1.5) * 0.3;
            assert!((state.position[0] - expected).abs() < 0.0001, "{state:?}");
            assert!(state.linear[0].abs() < 0.0001 && f.riding(id));
        }
        assert!(f.touching(leader, end));
    }
}

#[test]
fn two_tools_reaching_a_carton_in_one_tick_require_spatial_contacts() {
    let mut f = Factory::new(false);
    powered_test_belt(&mut f);
    let [id, remote] = [0., 2.].map(|x| {
        block(
            &mut f,
            Motion::Dynamic,
            Vector::new(x, 0.15, 0.),
            Vector::splat(0.15),
        )
    });
    f.step(DT);
    assert!(f.riding(id) && f.riding(remote));
    let x = f.state(id).unwrap().position[0];
    for side in [-1., 1.] {
        let center = x + 0.175 * side;
        let tool = block(
            &mut f,
            Motion::Kinematic,
            Vector::new(center, 0.1, 0.),
            Vector::new(0.025, 0.18, 0.4),
        );
        f.move_link(tool, Pose::translation(center, 0.095, 0.));
    }
    f.step(DT);
    assert!(!f.riding(id) && f.riding(remote));
}

#[test]
fn a_fast_small_load_cannot_pass_through_a_thin_stop() {
    let mut f = Factory::new(false);
    powered_test_belt(&mut f);
    let id = block(
        &mut f,
        Motion::Dynamic,
        Vector::new(0., 0.01, 0.),
        Vector::splat(0.01),
    );
    let stop = block(
        &mut f,
        Motion::Fixed,
        Vector::new(0.023, 0.02, 0.),
        Vector::new(0.004, 0.05, 0.3),
    );
    let h = f.handle(id).unwrap();
    f.world.bodies[h].linear = Vector::X * 3.9;
    for _ in 0..15 {
        f.step(DT);
        let s = f.state(id).unwrap();
        assert!(s.position[0] < 0.019, "{s:?}");
    }
    assert!(f.touching(id, stop));
}

#[test]
fn edited_support_wakes_the_stack_and_preserves_a_fork() {
    let mut f = Factory::new(false);
    let base = deck(&mut f);
    let lower = block(&mut f, Motion::Dynamic, Vector::Y * 0.2, Vector::splat(0.2));
    let upper = block(&mut f, Motion::Dynamic, Vector::Y * 0.6, Vector::splat(0.2));
    for _ in 0..600 {
        f.step(DT);
    }
    assert!(!f.active(lower) && !f.active(upper));
    assert!(f.touching(lower, base) && f.touching(lower, upper));
    let mut passive = f.fork();
    for action in 0..4 {
        let mut world = f.fork();
        match action {
            0 => assert!(world.remove(base)),
            1 => world.set_pose(base, Pose::translation(0., -1., 0.)),
            2 => world.set_enabled(base, false),
            _ => world.set_layer(lower, 0),
        }
        assert!(!world.touching(lower, base), "{action}");
        for _ in 0..30 {
            world.step(DT);
        }
        assert!(world.state(lower).unwrap().position[1] < 0.05, "{action}");
        assert!(world.state(upper).unwrap().position[1] < 0.45, "{action}");
        if action == 2 {
            let ray = |w: &mut Factory| w.ray(Vector::Y + Vector::X, -Vector::Y, 3., &[]);
            assert!(ray(&mut world).is_none());
            world.set_enabled(base, true);
            assert_eq!(ray(&mut world).unwrap().id, base);
        }
    }
    passive.step(DT);
    for id in [upper, lower] {
        assert_eq!(f.state(id), passive.state(id));
        assert!(!passive.active(id));
    }
}

#[test]
fn editing_a_fixture_into_a_sleeping_load_is_visible_before_a_read() {
    let mut f = Factory::new(false);
    deck(&mut f);
    let c = block(&mut f, Motion::Dynamic, Vector::Y * 0.2, Vector::splat(0.2));
    let tool = block(&mut f, Motion::Fixed, Vector::X, Vector::splat(0.12));
    for _ in 0..600 {
        f.step(DT);
    }
    assert!(!f.active(c));
    f.set_pose(tool, Pose::translation(0.3, 0.2, 0.));
    let mut observed = f.fork();
    assert_eq!(
        observed
            .ray(Vector::X + Vector::Y * 0.2, -Vector::X, 1., &[])
            .unwrap()
            .id,
        tool
    );
    for _ in 0..30 {
        f.step(DT);
        observed.step(DT);
    }
    assert_eq!(observed.state(c), f.state(c));
    assert!(f.state(c).unwrap().position[0] < -0.015);
}

#[test]
fn falling_pair_transmits_a_stop_in_the_same_step() {
    let dt = 1. / 60.;
    for supported in [false, true] {
        for reverse in [false, true] {
            for lower_speed in [0., 1., 2.5] {
                let mut f = Factory::new(false);
                if supported {
                    deck(&mut f);
                }
                let heights = if reverse {
                    [0.607, 0.205]
                } else {
                    [0.205, 0.607]
                };
                let ids = heights
                    .map(|y| block(&mut f, Motion::Dynamic, Vector::Y * y, Vector::splat(0.2)));
                let [lower, upper] = if reverse { [ids[1], ids[0]] } else { ids };
                for (id, speed) in [(lower, lower_speed), (upper, 1.)] {
                    let h = f.handle(id).unwrap();
                    f.world.bodies[h].linear = -Vector::Y * speed;
                }
                f.step(dt);
                let y = |id| f.state(id).unwrap().position[1];
                if supported {
                    // The pair can close both the 5 mm floor gap and the 2 mm between them.
                    assert!((y(lower) - 0.2).abs() < 0.0002, "lower at {}", y(lower));
                    assert!((y(upper) - 0.6).abs() < 0.0002, "upper at {}", y(upper));
                    assert!(f.touching(lower, upper));
                } else if lower_speed >= 1. {
                    let drop = |speed| speed * dt + 0.5 * 9.81 * dt * dt;
                    assert!((y(lower) - (0.205 - drop(lower_speed))).abs() < 1e-6);
                    assert!((y(upper) - (0.607 - drop(1.))).abs() < 1e-6);
                    assert!(!f.touching(lower, upper));
                } else {
                    assert!((y(upper) - y(lower) - 0.4).abs() < 0.0002);
                    assert!(y(lower) < 0.2);
                }
            }
        }
    }
}

#[test]
fn free_fall_uses_the_same_trajectory_at_every_tick_rate() {
    for hz in [30, 60, 75, 120, 144, 240] {
        let mut f = Factory::new(false);
        let id = block(&mut f, Motion::Dynamic, Vector::Y * 6., Vector::splat(0.1));
        for n in 1..=hz {
            f.step(1. / hz as f32);
            let t = n as f32 / hz as f32;
            let b = f.state(id).unwrap();
            assert!(
                (b.position[1] - (6. - 0.5 * 9.81 * t * t)).abs() < 0.00003,
                "{hz}Hz at {n}"
            );
            assert!((b.linear[1] + 9.81 * t).abs() < 0.00004);
        }
    }
}

#[test]
fn mobile_candidates_follow_arena_order_after_motion_changes_fork_and_slot_reuse() {
    fn check(f: &Factory) {
        let all = f
            .world
            .bodies
            .iter()
            .filter(|(_, b)| !b.is_fixed())
            .map(|(h, _)| h);
        let tracked = f.world.bodies.moving().map(|(h, _)| h);
        assert!(all.eq(tracked));
        assert_eq!(
            f.active_count(),
            f.world.bodies.iter().filter(|(_, b)| f.awake(b)).count()
        );
    }
    let mut f = Factory::new(false);
    let ids: Vec<_> = (0..513)
        .map(|i| {
            let kind = [
                Motion::Fixed,
                Motion::Kinematic,
                Motion::Pinned,
                Motion::Dynamic,
            ][i % 4];
            block(&mut f, kind, Vector::X * i as f32, Vector::splat(0.25))
        })
        .collect();
    check(&f);
    for (i, &id) in ids.iter().enumerate() {
        match i % 7 {
            0 => {
                f.remove(id);
            }
            1 => f.move_link(id, Pose::translation(i as f32, 1., 0.)),
            2 => {
                f.set_motion(id, Motion::Dynamic);
            }
            3 => {
                f.set_motion(id, Motion::Fixed);
            }
            4 => f.set_enabled(id, false),
            _ => {}
        }
    }
    check(&f);
    let mut g = f.fork();
    for i in 0..99 {
        block(
            &mut g,
            if i % 3 == 0 {
                Motion::Fixed
            } else {
                Motion::Dynamic
            },
            Vector::Y * (i + 2) as f32,
            Vector::splat(0.25),
        );
    }
    g.step(DT);
    check(&g);
    check(&f);
}

#[test]
fn moving_only_riders_keep_velocity_and_query_bounds_across_stops_and_edits() {
    let mut f = Factory::new(false);
    let belt = powered_test_belt(&mut f);
    let half = Vector::splat(0.2);
    let id = block(&mut f, Motion::Dynamic, Vector::new(-1., 0.2, 0.), half);
    let dt = 1. / 120.;
    for i in 0..450 {
        let speed = match i {
            0..150 => 0.5,
            150..250 => 0.,
            250..370 => -0.35,
            _ => 0.6,
        };
        f.reserve_drives(1)[0][1] = speed;
        if i == 250 {
            assert!(f.wake(id));
        }
        let before = f.state(id).unwrap().position[0];
        f.step(dt);
        let state = f.state(id).unwrap();
        let x = state.position[0];
        if i > 5 {
            assert!(f.touching(belt, id), "lost contact at step {i}");
            if matches!(i, 149 | 249 | 369 | 449) {
                assert!(
                    (state.linear[0] - speed as f32).abs() < 0.001,
                    "step {i} expected {speed} got {:?} position {:?}, riding {}",
                    state.linear,
                    state.position,
                    f.riding(id)
                );
                if speed != 0. {
                    assert!(f.riding(id));
                }
            }
            let measured = (x - before) / dt;
            assert!(
                (measured - state.linear[0]).abs() < 0.03,
                "step {i}, measured {measured}, v {:?}",
                state.linear
            );

            if f.riding(id) {
                assert!((f.world.bodies[f.handle(id).unwrap()].linear.x - measured).abs() < 0.0001);
            }
        }
        let hit = f.ray(Vector::new(x, 1., 0.), -Vector::Y, 2., &[]).unwrap();
        assert_eq!(hit.id, id);
    }
    let mut branch = f.fork();
    let x = f.state(id).unwrap().position[0];
    let stop = block(
        &mut branch,
        Motion::Fixed,
        Vector::new(x + 0.4, 0.2, 0.),
        Vector::new(0.02, 0.2, 0.3),
    );
    for _ in 0..150 {
        branch.step(dt);
        f.step(dt);
    }
    assert!(branch.state(id).unwrap().position[0] <= x + 0.2);
    assert!(branch.touching(id, stop));
    assert!(f.state(id).unwrap().position[0] > x + 0.65);
}

#[test]
fn a_drive_change_under_a_leading_edge_invalidates_only_safe_travel() {
    let mut f = Factory::new(false);
    let [left, right] = [-1., 1.].map(|x| {
        block(
            &mut f,
            Motion::Fixed,
            Vector::new(x, -0.05, 0.),
            Vector::new(1., 0.05, 1.),
        )
    });
    f.link(left, right);
    for (i, deck) in [left, right].into_iter().enumerate() {
        let facet = &mut f.reserve_drives(3)[i];
        facet[0] = 1.;
        facet[1] = 0.6;
        facet[8] = 1.;
        facet[10] = 1.;
        f.register_deck(deck, i as u32, 1);
    }
    let id = block(
        &mut f,
        Motion::Dynamic,
        Vector::new(-0.45, 0.2, 0.),
        Vector::splat(0.2),
    );
    let mut reference = f.fork();
    let mut changed = false;
    let mut reached = false;
    for i in 0..220 {
        reference.transport.disturb();
        let x = f.state(id).unwrap().position[0];
        let speed = if x > -0.15 && i < 90 {
            changed = true;
            0.15
        } else {
            0.6
        };
        for w in [&mut f, &mut reference] {
            w.drive_mut(1)[1] = speed;
            w.drive_mut(2)[1] = i as f64 * 0.01;
            w.step(1. / 120.);
        }
        let state = f.state(id).unwrap();
        let live = reference.state(id).unwrap();
        assert_eq!(state.position, live.position, "position at tick {i}");
        assert_eq!(state.linear, live.linear);
        assert_eq!(state.rotation, live.rotation);
        assert_eq!(state.angular, live.angular);
        for deck in [left, right] {
            assert_eq!(f.touching(deck, id), reference.touching(deck, id));
        }
        reached |= state.position[0] > 0.2;
    }
    assert!(changed && reached);
}

#[test]
fn motion_follows_edited_rows_forks_and_recycled_slots() {
    let mut f = Factory::new(false);
    let mut ids: Vec<_> = (0..143)
        .map(|x| {
            block(
                &mut f,
                Motion::Kinematic,
                Vector::X * x as f32,
                Vector::splat(0.2),
            )
        })
        .collect();
    ids.reverse();
    f.track(ids.iter().copied());
    assert_eq!(f.sample(), Some(ids.len()));
    let before = f.columns().positions.to_vec();
    for i in [142, 64, 25, 64] {
        f.move_link(ids[i], Pose::translation(i as f32, 1., 0.));
    }
    f.step(DT);
    assert_eq!(f.sample(), Some(3));
    assert_eq!(f.changes(), &[25, 64, 142, 1]);
    let mut fork = f.fork();
    f.set_pose(
        ids[9],
        Pose::from_parts(
            Vector::from_array(before[9]),
            Rotation::from_rotation_x(0.4),
        ),
    );
    assert_eq!(f.sample(), Some(1));
    assert_eq!(f.changes(), &[9, 2]);
    assert_eq!(fork.sample(), Some(0));
    for i in [142, 64, 25] {
        assert_eq!(f.columns().positions[i], [i as f32, 1., 0.]);
        assert_eq!(fork.columns().positions[i], f.columns().positions[i]);
    }
    assert_ne!(fork.columns().rotations[9], f.columns().rotations[9]);
    let id = ids[25];
    let retired = f.world.bodies[f.handle(id).unwrap()].colliders()[0];
    assert!(f.remove(id));
    let fresh = block(&mut f, Motion::Dynamic, Vector::Y, Vector::splat(0.2));
    assert_ne!(fresh, id);
    assert_eq!(registry::slot(fresh), registry::slot(id));
    assert!(f.world.colliders.get(retired).is_none());
    assert!(f.state(id).is_none());
    assert_eq!(f.sample(), None);
    ids[25] = fresh;
    f.track(ids.iter().copied());
    assert_eq!(f.sample(), Some(ids.len()));
    assert_eq!(f.columns().positions[25], Vector::Y.to_array());
    assert!(fork.state(id).is_some());
}

#[test]
fn repeated_rows_and_a_cancelled_edit_preserve_order() {
    let mut f = Factory::new(false);
    let a = block(&mut f, Motion::Dynamic, Vector::Y, Vector::splat(0.1));
    let b = block(&mut f, Motion::Fixed, Vector::X, Vector::splat(0.1));
    f.track([a, b, a].into_iter());
    f.sample().unwrap();
    f.set_pose(a, Pose::translation(0., 2., 0.));
    assert_eq!(f.sample(), Some(2));
    assert_eq!(f.changes(), &[0, 2, 1]);
    f.set_pose(a, Pose::translation(0., 3., 0.));
    f.set_pose(a, Pose::translation(0., 2., 0.));
    assert_eq!(f.sample(), Some(0));
    assert_eq!(
        f.columns().positions,
        &[[0., 2., 0.], [1., 0., 0.], [0., 2., 0.]]
    );
}

#[test]
fn kinematic_velocity_takes_the_short_arc_across_the_yaw_boundary() {
    let mut f = Factory::new(false);
    let link = block(&mut f, Motion::Kinematic, Vector::ZERO, Vector::splat(0.1));
    let pose = |degrees: f32| {
        Pose::from_parts(
            Vector::ZERO,
            Rotation::from_rotation_y(degrees.to_radians()),
        )
    };
    for sign in [-1., 1.] {
        f.set_pose(link, pose(179. * sign));
        f.move_link(link, pose(-179. * sign));
        f.step(DT);
        let turn = f.state(link).unwrap().angular[1] * DT;
        assert!((turn.to_degrees() - 2. * sign).abs() < 0.001);
    }
}

#[test]
fn rejected_poses_leave_motion_and_queries_intact() {
    let mut f = Factory::new(false);
    let key = block(&mut f, Motion::Kinematic, Vector::X, Vector::splat(0.1));
    f.track([key].into_iter());
    assert_eq!(f.sample(), Some(1));
    let before = f.state(key);
    for bad in [
        Pose::from_parts(Vector::splat(f32::NAN), Rotation::IDENTITY),
        Pose::from_parts(Vector::splat(f32::MAX), Rotation::IDENTITY),
        Pose::from_parts(Vector::ZERO, Rotation::from_xyzw(0., 0., 0., 0.)),
    ] {
        f.set_pose(key, bad);
        f.move_link(key, bad);
        f.step(DT);
        assert_eq!(f.fault, 0);
        assert_eq!(f.sample(), Some(0));
        assert_eq!(f.state(key), before);
        assert_eq!(f.ray(Vector::ZERO, Vector::X, 2., &[]).unwrap().id, key);
    }
}

fn tetrahedron() -> Parcel {
    Parcel {
        pose: Pose::IDENTITY,
        velocity: Vector::ZERO,
        spin: Vector::ZERO,
        mass: 1.,
        friction: 0.5,
        layer: 1,
        radius: 0.02,
        vertices: vec![
            Vector::ZERO,
            Vector::X * 0.1,
            Vector::Y * 0.1,
            Vector::Z * 0.1,
        ],
        triangles: vec![[0, 1, 3], [0, 2, 1], [0, 3, 2], [1, 2, 3]],
    }
}

#[test]
fn elastic_lanes_follow_independent_shells_through_regrouping() {
    let mut batch = Factory::new(false);
    let mut singles = Vec::new();
    for i in 0..11 {
        let add = |factory: &mut Factory| {
            let mut p = tetrahedron();
            p.pose = Pose::translation(i as f32, 1., 0.);
            p.mass += i as f32;
            p.spin.y = i as f32 * 0.3;
            if i >= 4 {
                for v in &mut p.vertices {
                    v.y *= 1. + (i % 3) as f32 * 0.125;
                }
            }
            if i == 7 {
                p.triangles.reverse();
            }
            let id = factory.insert_parcel(p).unwrap();
            let shell = factory.parcel_mut(BodyKey(id)).unwrap();
            shell.velocities[2].x = 0.1 * i as f32;
            if i == 2 {
                // A collapsed edge must leave the other lanes unchanged.
                shell.points[1] = shell.points[0];
            }
            id
        };
        let mut single = Factory::new(false);
        singles.push((add(&mut batch), add(&mut single), single));
    }
    for step in 0..25 {
        if step == 6 || step == 10 {
            let (id, key, f) = &mut singles[1];
            batch.set_enabled(*id, step == 10);
            f.set_enabled(*key, step == 10);
        }
        if step == 14 {
            let (id, _, _) = singles.remove(3);
            assert!(batch.remove(id));
        }
        batch.step(DT);
        assert_eq!(batch.fault, 0);
        for (id, key, f) in &mut singles {
            f.step(DT);
            assert_eq!(batch.state(*id), f.state(*key));
            let mut together = [0.; 12];
            let mut alone = [0.; 12];
            assert!(batch.parcel_vertices(*id, false, &mut together));
            assert!(f.parcel_vertices(*key, false, &mut alone));
            assert_eq!(together.map(f32::to_bits), alone.map(f32::to_bits));
        }
    }
}

#[test]
fn published_shells_keep_their_order_after_compaction_and_follow_edits() {
    let mut f = Factory::new(false);
    let [a, b, c] = [0., 1., 2.].map(|x| {
        f.insert_parcel(Parcel {
            pose: Pose::translation(x, 0., 0.),
            ..tetrahedron()
        })
        .unwrap()
    });
    assert_eq!(f.parcel_frame().ids(), &[a, b, c]);
    let mut branch = f.fork();
    assert!(f.remove(a));
    let d = f.insert_parcel(tetrahedron()).unwrap();
    f.set_pose(b, Pose::translation(3., 2., 1.));
    let frame = f.parcel_frame();
    assert_eq!(frame.ids(), &[b, c, d]);
    assert_eq!(frame.vertices().len(), 12);
    assert_eq!(frame.vertices()[0], [3., 2., 1.]);
    assert_eq!(frame.vertices()[4], [2., 0., 0.]);
    let mut edited = [0.; 12];
    assert!(f.parcel_vertices(c, false, &mut edited));
    edited[1] = 0.5;
    assert!(f.set_parcel_vertices(c, &edited));
    assert_eq!(f.parcel_frame().vertices()[4], [2., 0.5, 0.]);
    assert_eq!(branch.parcel_frame().ids(), &[a, b, c]);
    assert_eq!(branch.parcel_frame().vertices()[4], [1., 0., 0.]);
}

#[test]
fn a_failed_parcel_cannot_poison_motion_or_hide_its_neighbours() {
    let mut f = Factory::new(false);
    let fixed = block(&mut f, Motion::Fixed, Vector::X, Vector::splat(0.1));
    let parcel = f.insert_parcel(tetrahedron()).unwrap();
    f.track([fixed, parcel].into_iter());
    f.sample().unwrap();
    f.parcel_mut(BodyKey(parcel)).unwrap().velocities[0] = Vector::splat(f32::NAN);
    f.step(DT);
    assert_eq!(f.fault, 1 << 5);
    assert!(!f.active(parcel));
    assert_eq!(f.sample(), Some(0));
    assert_eq!(f.ray(-Vector::X, Vector::X, 3., &[]).unwrap().id, fixed);
    let mut points = [0.; 12];
    assert!(f.parcel_vertices(parcel, true, &mut points));
    assert!(points.into_iter().all(f32::is_finite));
    f.step(DT);
    assert_eq!(f.fault, 0);
}

#[test]
fn driven_contacts_observe_machine_ownership_and_recycled_slots() {
    let mut f = Factory::new(false);
    let half = Vector::splat(0.2);
    let arm = block(&mut f, Motion::Kinematic, Vector::Y, half);
    let wrist = block(&mut f, Motion::Fixed, Vector::ZERO, half);
    let deck = block(&mut f, Motion::Fixed, Vector::ZERO, half);
    let guard = block(&mut f, Motion::Fixed, Vector::ZERO, half);
    let floor = block(&mut f, Motion::Fixed, Vector::ZERO, half);
    let _cargo = block(&mut f, Motion::Dynamic, Vector::ZERO, half);

    let mut probe = DrivenContacts::default();
    let crossing = 1 << 31;
    probe.bind(&[
        [arm, 1],
        [wrist, 1],
        [deck, 2 | crossing],
        [guard, 2],
        [floor, 0],
    ]);
    let requests = [[arm, 1 | crossing]];
    assert!(probe.check(&mut f, &requests).is_empty());
    f.set_pose(arm, Pose::translation(0., 0.1, 0.));
    let hits = probe.check(&mut f, &requests);
    assert_eq!(
        hits.iter().map(|h| h.solid).collect::<Vec<_>>(),
        [guard, floor]
    );
    assert!(
        hits.iter()
            .all(|h| h.depth > 0.29 && h.position == [0., 0.1, 0.])
    );
    assert!(probe.check(&mut f, &requests).is_empty());

    let mut fork = probe.clone();
    f.set_pose(arm, Pose::translation(0., 0.12, 0.));
    let all = probe.check(&mut f, &[[arm, 1]]);
    assert_eq!(
        all.iter().map(|h| h.solid).collect::<Vec<_>>(),
        [deck, guard, floor]
    );
    assert_eq!(all, fork.check(&mut f, &[[arm, 1]]));

    f.remove(guard);
    let new_cargo = block(&mut f, Motion::Dynamic, Vector::ZERO, half);
    assert_eq!(registry::slot(new_cargo), registry::slot(guard));
    f.set_pose(arm, Pose::translation(0., 0.15, 0.));
    assert_eq!(probe.check(&mut f, &requests).len(), 1);
    assert_eq!(probe.hits()[0].solid, floor);

    f.remove(arm);
    let replacement = block(&mut f, Motion::Kinematic, Vector::ZERO, half);
    assert_eq!(registry::slot(replacement), registry::slot(arm));
    assert!(probe.check(&mut f, &[[replacement, 1]]).is_empty());
    f.set_pose(replacement, Pose::translation(0., 0.1, 0.));
    assert_eq!(probe.check(&mut f, &[[arm, 1], [replacement, 1]]).len(), 2);
    assert!(probe.hits().iter().all(|h| h.request == 1));
}

#[test]
fn driven_depth_matches_each_contact_for_repeated_and_rotated_machinery() {
    let mut f = Factory::new(false);
    let mut probe = DrivenContacts::default();
    let mut solids = vec![];
    let mut movers = vec![];
    for i in 0..96 {
        let base = Vector::new((i % 12) as f32, 0., (i / 12) as f32);
        let a = block(
            &mut f,
            Motion::Kinematic,
            base + Vector::Y,
            Vector::splat(0.2),
        );
        let b = block(&mut f, Motion::Fixed, base, Vector::new(0.2, 0.1, 0.15));
        movers.push([a, 1]);
        solids.push([b, 2]);
    }
    probe.bind(&solids);
    assert!(probe.check(&mut f, &movers).is_empty());
    for i in 0..12 {
        let mut expected = Vec::new();
        let mut all = Vec::new();
        for (row, &[body, _]) in movers.iter().enumerate() {
            let angle = if row % 3 == 0 {
                0.
            } else {
                (row * i) as f32 * 0.132
            };
            let p = Vector::new(
                (row % 12) as f32,
                0.25 + i as f32 * 0.005,
                (row / 12) as f32,
            );
            f.set_pose(body, Pose::from_parts(p, Rotation::from_rotation_z(angle)));
            f.contacts(body, 0., &mut all);
            for hit in &all {
                if f64::from(-hit.distance) > 0.005 {
                    expected.push(Intrusion {
                        request: row as u32,
                        solid: hit.id,
                        depth: -hit.distance,
                        position: p.to_array(),
                    });
                }
            }
        }
        assert_eq!(probe.check(&mut f, &movers), expected);
    }
}

#[test]
fn separated_product_rows_share_one_body_across_updates_and_forks() {
    let mut f = Factory::new(false);
    let mut ids: Vec<_> = (0..133)
        .map(|i| {
            block(
                &mut f,
                Motion::Kinematic,
                Vector::X * i as f32,
                Vector::splat(0.1),
            )
        })
        .collect();
    let root = ids[0];
    ids[64] = root;
    ids[131] = root;
    let track = |f: &mut Factory| {
        f.track(ids.iter().copied());
        let local = f.attachments([0, 64, 131].into_iter());
        local[1].p = [0.5, 0., 0.];
        local[2].p = [0., 2., -1.];
        local[2].q = [0., 0., 1., 0.];
    };
    track(&mut f);
    assert_eq!(f.sample(), Some(ids.len()));
    let mut other = f.fork();
    f.set_pose(root, Pose::translation(3., 0., 0.));
    f.set_pose(root, Pose::translation(1., 0., 0.));
    assert_eq!(f.sample(), Some(3));
    assert_eq!(f.changes(), &[0, 64, 131, 5]);
    assert_eq!(f.columns().positions[64], [1.5, 0., 0.]);
    assert_eq!(f.columns().positions[131], [1., 2., -1.]);
    assert_eq!(f.columns().rotations[131], [0., 0., 1., 0.]);
    f.set_pose(
        root,
        Pose::from_parts(Vector::X, Rotation::from_xyzw(0., 1., 0., 0.)),
    );
    assert_eq!(f.sample(), Some(3));
    assert_eq!(f.changes(), &[0, 64, 131, 3]);
    assert_eq!(f.columns().positions[64], [0.5, 0., 0.]);
    assert_eq!(f.columns().positions[131], [1., 2., 1.]);
    assert_eq!(f.columns().rotations[131], [1., 0., 0., 0.]);
    assert_eq!(other.sample(), Some(0));
    assert_eq!(other.columns().positions[131], [0., 2., -1.]);
    assert!(f.remove(root));
    assert_eq!(f.sample(), None);
    f.track(ids[1..64].iter().copied());
    assert_eq!(f.sample(), Some(63));
    assert_eq!(f.columns().positions[0], [1., 0., 0.]);
}

#[test]
fn prescribed_rows_keep_the_supplied_bits_and_live_body_identity() {
    let mut f = Factory::new(false);
    let ids: Vec<_> = (0..32)
        .map(|i| {
            block(
                &mut f,
                Motion::Kinematic,
                Vector::Y * i as f32,
                Vector::splat(0.1),
            )
        })
        .collect();
    f.track(ids.iter().copied());
    f.attachments([6].into_iter())[0].p[1] = 1.;
    assert_eq!(f.sample(), Some(ids.len()));
    let a = oip_motion::Supplied {
        row: 4,
        position: [-0., 2., 0.],
        rotation: [0., 0., 0., 0.9999],
    };
    let b = oip_motion::Supplied { row: 21, ..a };
    assert_eq!(f.sample_with(&[a, b]), Some(2));
    assert_eq!(f.changes(), &[4, 21, 3]);
    assert_eq!(f.columns().positions[4][0].to_bits(), (-0.0f32).to_bits());
    assert_eq!(f.columns().rotations[4], a.rotation);
    assert_eq!(f.sample_with(&[a, b]), Some(0));
    assert_eq!(f.sample(), Some(2));
    assert_eq!(f.columns().positions[4], [0., 4., 0.]);
    assert_eq!(f.sample_with(&[b, a]), None);
    assert_eq!(f.sample_with(&[a, a]), None);
    assert_eq!(f.sample_with(&[oip_motion::Supplied { row: 6, ..a }]), None);
    assert_eq!(
        f.sample_with(&[oip_motion::Supplied { row: 32, ..a }]),
        None
    );
    assert!(f.remove(ids[4]));
    assert_eq!(f.sample_with(&[a, b]), None);
}

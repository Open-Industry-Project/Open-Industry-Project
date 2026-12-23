use super::*;

fn compile(kind: &str, params: Value) -> Value {
    compile_at(kind, params, 2.)
}

fn compile_at(kind: &str, params: Value, height: f64) -> Value {
    let part = json!({
        "id":"feed","type":"part","packageId":format!("oip.{kind}-spawner"),
        "params":params,"position":[0,height,0],"rotationY":0
    });
    crate::compile_project(
        include_bytes!("../../../web/catalog.json"),
        &json!({"scene":{"version":4,"parts":[part]},"packages":[]}),
        60,
    )
    .unwrap()
}

#[test]
fn typed_labels_keep_leading_zeros_and_single_column_delimiters() {
    assert_eq!(
        labels(
            "lot, value, good",
            "003 | -2.25 | true, +001 | 0x10 | false, -09 | | ignored"
        ),
        vec![
            json!({"lot":"003","value":-2.25,"good":true}),
            json!({"lot":"+001","value":16,"good":false}),
            json!({"lot":"-09","good":"ignored"})
        ]
    );
    assert_eq!(labels("label", "XYZ|123"), vec![json!({"label":"XYZ|123"})]);
}

#[test]
fn seeded_boxes_keep_dimensions_colors_and_marks_through_replay() {
    let plan = compile(
        "box",
        json!({
            "boxesPerMinute":60, "turn":10, "turnSpread":15, "fixedRate":false,
            "randomSize":true, "randomColors":true, "boxColors":"#ff0000,#00ff00",
            "mixAttribute":"lot,label", "mixValues":"003|OK,004|NG", "countTag":"Line::Count[2]"
        }),
    );
    // Match the script host's JSON.stringify order, with the original PLC address.
    assert_eq!(plan["cargo"]["feeds"][0]["variation"]["seed"], 310299351);
    let plan = crate::ProjectPlan::from_plan(plan);
    let mut run = plan.start_recorded().unwrap();
    run.step(1).unwrap();
    let first = &run.world().cargo.boxes[0];
    assert_eq!(
        first.half.map(|h| 2. * h),
        [0.44981246469542385, 0.47785274279303847, 0.4451979641336947]
    );
    assert_eq!(first.color(), [1., 0., 0.]);
    assert_eq!(first.marks.as_deref().unwrap()["lot"], "003");
    let yaw = 7.2852171352133155 * std::f64::consts::PI / 180.;
    assert!((f64::from(first.pose[4]) - libm::sin(yaw / 2.)).abs() < 1e-6);
    run.step(64).unwrap();
    assert_eq!(run.world().cargo.boxes.len(), 1);
    run.step(1).unwrap();
    let rows = &run.world().cargo.boxes;
    assert_eq!(rows.len(), 2);
    assert!(std::sync::Arc::ptr_eq(&rows[0].spec, &rows[1].spec));
    assert_eq!(rows[1].color(), [0., 1., 0.]);
    assert_eq!(rows[1].marks.as_deref().unwrap()["label"], "NG");
    let layout = run.world().motion_layout();
    assert_eq!(layout["shapeRefs"].as_object().unwrap().len(), 2);
    assert_eq!(
        layout["shapes"][0],
        r#"oip.box|[["height",0.47785274279303847],["length",0.44981246469542385],["width",0.4451979641336947]]"#
    );
    let mut replay = plan.replay(run.recording().unwrap()).unwrap();
    assert_eq!(replay.world().motion_layout(), layout);
    run.step(120).unwrap();
    replay.step(120).unwrap();
    assert_eq!(run.frame().unwrap(), replay.frame().unwrap());
}

#[test]
fn parcel_feeds_keep_the_sampled_mesh_across_a_hold() {
    use sha2::{Digest, Sha256};

    // SimWorld's second release has its own size and the same feed settings.
    for (random, second) in [
        (
            false,
            "9ed388159bb33486ad7635d2b8a8de5d2db47ba027aa7ae89a58b73cf52c3338",
        ),
        (
            true,
            "baf122eb106c82e0b26aecdc97587c08890055c3d14c8e3d41af447a83466a38",
        ),
    ] {
        let plan = compile(
            "box",
            json!({
                "productSettings":r#"{"cargoModel":"softParcel","length":2}"#,
                "length":0.5, "width":0.4, "height":0.3, "mass":2, "boxesPerMinute":60,
                "boxColor":"#11ff00", "turn":12, "randomSize":random
            }),
        );
        let mut world = crate::World::from_plan(plan).unwrap();
        assert!(!world.is_guided());
        for _ in 0..61 {
            world.step().unwrap();
        }
        let layout = world.motion_layout();
        let rows = &world.cargo.boxes;
        assert_eq!(rows.len(), 2);
        assert!(std::sync::Arc::ptr_eq(&rows[0].spec, &rows[1].spec));
        assert_eq!(rows[0].half != rows[1].half, random);
        let half = rows[1].half;
        if !random {
            assert_eq!(half, [0.25, 0.15, 0.2]);
        }
        let key = layout["shapes"][1].as_str().unwrap();
        let params = &layout["shapeRefs"][key]["params"];
        assert_eq!(params["cargoModel"], "softParcel");
        assert_eq!(params["length"], half[0] * 2.);
        let mut surfaces = Vec::new();
        world.for_each_parcel(|id, points| {
            let digest = Sha256::digest(bytemuck::cast_slice::<_, u8>(points));
            surfaces.push((id, format!("{digest:x}")));
        });
        assert_eq!(surfaces[1], (2, second.to_owned()));
        assert!(world.cargo.pin_product(2, true).unwrap());
        assert_eq!(world.cargo.parcel_ids().len(), 1);
        assert!(world.cargo.pin_product(2, false).unwrap());
        world.cargo.release_parcels().unwrap();
        assert_eq!(world.cargo.parcel_ids().len(), 2);
        let mut local = [0.; 390];
        let body = world.cargo.boxes[1].body;
        crate::bridge::with_buffers(world.contact_id(), |b| {
            assert!(b.factory.parcel_vertices(body, true, &mut local));
        });
        for (i, h) in half.into_iter().enumerate() {
            let extent = local.iter().skip(i).step_by(3).copied().fold(0., f32::max);
            assert!((f64::from(extent) - h).abs() < 1e-5);
        }
    }
}

#[test]
fn sampled_shape_references_leave_with_the_last_row() {
    let mut world = crate::World::from_plan(compile("box", json!({"randomSize":true}))).unwrap();
    world.step().unwrap();
    let frame = world.motion_layout();
    let key = frame["shapes"][0].as_str().unwrap();
    assert_eq!(frame["shapeRefs"][key]["packageId"], "oip.box");
    assert_eq!(
        frame["shapeRefs"][key]["params"]["height"].as_f64(),
        Some(world.cargo.boxes[0].half[1] * 2.)
    );
    assert!(world.cargo.shape_refs.is_empty());
    world.cargo.remove_rows(&[0]).unwrap();
    assert_eq!(world.motion_layout()["shapeRefs"], json!({}));
}

#[test]
fn zero_rates_hold_both_feeds_without_dropping_the_count_output() {
    for (kind, rate) in [("box", "boxesPerMinute"), ("pallet", "palletsPerMinute")] {
        let plan = compile(kind, json!({(rate):0.0,"countTag":"Total"}));
        let mut run = crate::ProjectPlan::from_plan(plan).start().unwrap();
        run.step(180).unwrap();
        assert!(run.world().cargo.boxes.is_empty());
        assert_eq!(
            run.inspect(&["Total"]).unwrap()["tags"]["Total"].as_f64(),
            Some(0.)
        );
    }
}

#[test]
fn rigid_product_settings_use_the_feed_dimensions() {
    for settings in ["{}", r#"{"cargoModel":"rigid"}"#, "invalid"] {
        let plan = compile("box", json!({"productSettings":settings,"height":0.9}));
        let mut world = crate::World::from_plan(plan).unwrap();
        world.step().unwrap();
        assert_eq!(world.cargo.boxes[0].half[1], 0.45);
    }
}

#[test]
fn randomized_pallet_clock_keeps_the_pallet_geometry() {
    let plan = compile("pallet", json!({"fixedRate":false,"palletsPerMinute":60}));
    assert_eq!(plan["cargo"]["feeds"][0]["variation"]["seed"], 525922045);
    let mut run = crate::ProjectPlan::from_plan(plan).start().unwrap();
    run.step(72).unwrap();
    assert_eq!(run.world().cargo.boxes.len(), 1);
    run.step(1).unwrap();
    let frame = run.world().motion_layout();
    assert_eq!(frame["shapes"][0], r#"oip.pallet|[["size","1219x1016"]]"#);
    assert_eq!(frame["shapes"][0], frame["shapes"][1]);
}

#[test]
fn spawners_release_another_product_without_changing_type() {
    let feed = |kind: &str, params: Value| compile(kind, params)["cargo"]["feeds"][0].clone();

    // A box spawner stands a product on its release point. The settings are the product's own.
    let pallets = feed(
        "box",
        json!({"product":"oip.pallet","productSettings":r#"{"mass":31}"#,"mass":4,"boxColor":"#ff0000"}),
    );
    assert_eq!(pallets["spec"]["product"], "oip.pallet");
    assert_eq!(pallets["spec"]["mass"].as_f64(), Some(31.));
    for channel in 0..3 {
        assert_eq!(pallets["spec"]["color"][channel].as_f64(), Some(1.));
    }
    assert_eq!(pallets["pallet"], false);
    assert_eq!(
        pallets["floor"].as_f64(),
        pallets["spec"]["half"][1].as_f64().map(|half| -half)
    );
    assert_eq!(pallets["variation"]["rate"].as_f64(), Some(45.));

    // A pallet spawner has no settings for other products, so a box keeps its defaults.
    let boxes = feed("pallet", json!({"product":"oip.box","mass":90}));
    assert_eq!(boxes["spec"]["product"], "oip.box");
    assert_eq!(boxes["spec"]["mass"].as_f64(), Some(10.));
    assert_eq!(boxes["pallet"], true);
    assert_eq!(boxes["floor"].as_f64(), Some(0.));
}

#[test]
fn another_product_ignores_the_box_size_and_leaves_at_the_set_rate() {
    let mut world = crate::World::from_plan(compile(
        "box",
        json!({"product":"oip.pallet","randomSize":true,"boxesPerMinute":60}),
    ))
    .unwrap();
    for _ in 0..150 {
        world.step().unwrap();
    }
    // One at the start and one after each full second.
    assert_eq!(world.cargo.boxes.len(), 3);
    for item in &world.cargo.boxes {
        assert_eq!((item.spec.kind, item.half), (1, [0.61, 0.0675, 0.51]));
    }
}

/// Height of a body's lowest corner and the vertical part of each of its axes.
fn stance(pose: &[f32; 7], half: [f64; 3]) -> (f64, [f64; 3]) {
    let [_, py, _, x, y, z, w] = pose.map(f64::from);
    let up = [
        2. * (x * y + w * z),
        1. - 2. * (x * x + z * z),
        2. * (y * z - w * x),
    ];
    let reach: f64 = up.iter().zip(half).map(|(u, h)| u.abs() * h).sum();
    (py - reach, up)
}

#[test]
fn tumbled_items_start_at_the_cone_tip_at_every_angle() {
    // High enough for the pile on the floor to stay clear of the cone tip.
    const HEIGHT: f64 = 20.;
    for params in [
        json!({}),
        json!({"randomSize":true}),
        json!({"product":"oip.pallet"}),
        json!({"productSettings":r#"{"cargoModel":"softParcel"}"#}),
    ] {
        let mut settings = params.clone();
        settings["tumble"] = true.into();
        // Slow enough for each item to fall clear of the next.
        settings["boxesPerMinute"] = 60.into();
        let mut world = crate::World::from_plan(compile_at("box", settings, HEIGHT)).unwrap();
        let (mut seen, mut on_end, mut on_side) = (0, 0, 0);
        for _ in 0..900 {
            world.step().unwrap();
            for item in &world.cargo.boxes[seen..] {
                let (low, up) = stance(&item.pose, item.half);
                // The first step of the fall is under 3 mm.
                assert!((low - (HEIGHT - 0.4)).abs() < 5e-3, "{params} {low}");
                on_end += usize::from(up[0].abs() > 0.7);
                on_side += usize::from(up[2].abs() > 0.7);
            }
            seen = world.cargo.boxes.len();
        }
        assert!(seen >= 15, "{params} {seen}");
        assert!(on_end > 1 && on_side > 1, "{params} {on_end} {on_side}");
    }
}

#[test]
fn a_tumbled_feed_replays_exactly() {
    let plan = crate::ProjectPlan::from_plan(compile(
        "box",
        json!({"tumble":true,"fixedRate":false,"boxesPerMinute":240}),
    ));
    let mut run = plan.start_recorded().unwrap();
    run.step(150).unwrap();
    let mut replay = plan.replay(run.recording().unwrap()).unwrap();
    run.step(120).unwrap();
    replay.step(120).unwrap();
    assert_eq!(run.frame().unwrap(), replay.frame().unwrap());
}

#[test]
fn tumble_changes_the_random_sequence_only_when_it_is_on() {
    let old = json!({"boxesPerMinute":45,"turnSpread":15});
    let mut new = old.clone();
    new["tumble"] = false.into();
    let none = json!({});
    assert_eq!(seed(&new, &none), seed(&old, &none));
    assert_eq!(seed(&new, &json!({"tumble":false})), seed(&old, &none));
    assert_ne!(seed(&new, &json!({"tumble":true})), seed(&old, &none));
}

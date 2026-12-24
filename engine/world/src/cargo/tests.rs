use super::*;

struct TestContact(usize);
impl Drop for TestContact {
    fn drop(&mut self) {
        physics::free_world(self.0);
    }
}

fn factory() -> (TestContact, Cargo) {
    let world = TestContact(physics::create_world(false, 0));
    let product = json!({
        "kind": 0, "product": "box", "caps": 0, "half": [0.25,0.25,0.25],
        "mass": 3, "friction": 0.5, "sensor": [],
        "pieces": [{"pose":[0,0,0,0,0,0,1],"geometry":[0,0,0.25,0.25,0.25,0]}]
    });
    let config = json!({
        "restitution": 0, "stock": [], "units": [],
        "feeds": [{
            "id": "feed", "spec": product, "run": "run", "count": "made",
            "pos": [1,0,0], "fwd": [1,0,0], "offset":[0,0,0], "yaw":0, "floor":-0.25,
            "periodSec": 1, "disabled": false, "rearm": false, "keepSpacing": true
        }],
        "dispensers": [{"id":"stack","spec":product,"pos":[1,0,0],"fwd":[1,0,0]}],
        "grips": [{"id":"robot","name":"pad","scale":1,"zone":true,
            "half":[0.3,0.3,0.3],"offset":[0,0,0],"reach":0}]
    });
    let cargo = Cargo::new(world.0, &config).unwrap();
    (world, cargo)
}

#[test]
fn sparse_changes_require_an_adjacent_sample_and_stable_layout() {
    let (_world, mut cargo) = factory();
    let before = cargo.sample_revision;
    cargo.dispense("stack", &[0.25, 0.75]).unwrap();
    assert_eq!(cargo.changed_since(before), -1);
    let inserted = cargo.sample_revision;
    assert_eq!(cargo.changed_since(inserted), 0);
    cargo.sample().unwrap();
    assert_eq!(cargo.changed_since(inserted), 0);
    cargo.sample().unwrap();
    assert_eq!(cargo.changed_since(inserted), -1);
    let settled = cargo.sample_revision;
    cargo.remove_rows(&[0]).unwrap();
    assert_eq!(cargo.changed_since(settled), -1);
}

#[test]
fn fixed_feed_obeys_plc_and_counts_each_release() {
    let (_world, mut c) = factory();
    let mut tags = Tags::new();
    let mut driven = Tags::new();
    driven.insert("run".into(), true.into());
    let mut frame = Frame::default();
    let mut bus = Bus::default();
    c.bind_feeds(&mut bus, &driven, &[]);
    c.latch_feeds(&[]);
    for (run, count) in [(false, 0), (true, 1), (false, 1), (true, 2)] {
        tags.insert("run".into(), run.into());
        bus.links(tags.clone());
        c.step(0, &mut bus, 0.5, &mut frame).unwrap();
        let outputs = &frame.tags;
        assert_eq!(c.boxes.len(), count);
        assert_eq!(outputs["made"].as_f64(), Some(count as f64));
    }
    assert_eq!(c.boxes[0].pose[..3], [1., 0.25, 0.]);
}

#[test]
fn a_seeded_load_keeps_its_product_and_anchor_local_film_after_joining() {
    let (_world, mut c) = factory();
    c.dispense("stack", &[0.25, 0.75]).unwrap();
    c.units = serde_json::from_value(json!([{
        "id": "rack", "join": true, "filed": [0, 1], "stacked": [], "product": "unit",
        "marks": {"loadId":"L-001","wrapped":true},
        "dress": [{"id":"film","color":[1,0,0],"opacity":0.4}]
    }]))
    .unwrap();
    c.seed().unwrap();
    assert_eq!(c.boxes[0].load.as_deref(), Some("unit"));
    assert_eq!(c.boxes[0].unit_id.as_deref(), Some("rack"));
    let before = c.boxes[0].marks.clone().unwrap();
    c.scan(1);
    assert!(!before.contains_key("scanned"));
    for piece in &c.boxes {
        let marks = piece.marks.as_deref().unwrap();
        assert_eq!(marks["loadId"], "L-001");
        assert_eq!(marks["scanned"], true);
    }
    assert!(c.boxes[1].load.is_none());
    assert_eq!(c.boxes[0].body, c.boxes[1].body);
    let d = json!(c.dressings);
    assert_eq!(d[0]["anchor"], c.boxes[0].id);
    assert_eq!(d[0]["id"], "film");
    assert!(d[0]["min"][0].as_f64().unwrap() < -0.25);
    assert!(d[0]["max"][1].as_f64().unwrap() > 0.75);
}

#[test]
fn wrapping_extends_film_and_releases_the_web_when_the_roll_stops() {
    let (_world, mut c) = factory();
    c.dispense("stack", &[0.25, 0.75]).unwrap();
    c.wrappers = serde_json::from_value(json!({
        "wrap": {"id":"wrap","color":[0.5,0.5,0.5],"height":0}
    }))
    .unwrap();
    let mut pose = oip_motion::rig::IDENTITY;
    pose.p = [2., 0.1, 0.];
    c.dress("wrap", 0.4, Some(pose), &[0]);
    let initial = json!(c.dressings);
    assert_eq!(initial.as_array().unwrap().len(), 1);
    assert!(initial[0].get("web").is_none());
    pose.p[2] = 0.3;
    c.dress("wrap", 0.7, Some(pose), &[0]);
    let more = json!(c.dressings);
    assert!(more[0]["max"][1].as_f64() > initial[0]["max"][1].as_f64());
    assert_eq!(more[0]["web"]["from"][1], 0.3);
    c.cull().unwrap();
    let settled = json!(c.dressings);
    assert!(settled[0].get("web").is_none());
    assert_eq!(settled[0]["max"], more[0]["max"]);
}

#[test]
fn gripper_moves_the_whole_load_and_releases_it_once() {
    let (_world, mut c) = factory();
    c.dispense("stack", &[0.25, 0.75]).unwrap();
    c.wrap("wrapper", true, &[0]).unwrap();
    assert_eq!(c.boxes[0].body, c.boxes[1].body);
    assert_eq!(c.boxes[1].anchor, c.boxes[0].id);
    let mut frame = [1., 0.75, 0., 0., 0., 0., 1.];
    let mut port = GripPort::default();
    let before = c.grip_revision;
    let (held, width) = c.grip("robot", "pad#1", &mut port, true, frame).unwrap();
    assert_eq!(c.grip_revision, before + 1);
    assert!(held && width.is_finite());
    assert!(c.boxes.iter().all(|b| b.holder == Holder::Grip));
    assert!(
        !c.grip("robot", "pad#2", &mut GripPort::default(), true, frame)
            .unwrap()
            .0
    );
    frame[0] = 2.;
    c.grip("robot", "pad#1", &mut port, true, frame).unwrap();
    c.sample().unwrap();
    assert_eq!(c.boxes[0].pose[..3], [2., 0.25, 0.]);
    assert_eq!(c.boxes[1].pose[..3], [2., 0.75, 0.]);
    assert_eq!(c.grip_revision, before + 1);
    assert!(!c.grip("robot", "pad#1", &mut port, false, frame).unwrap().0);
    assert_eq!(c.grip_revision, before + 2);
    assert!(c.boxes.iter().all(|b| b.holder == Holder::Loose));
}

fn parcel_world() -> crate::World {
    soft_world(false)
}

fn soft_world(bag: bool) -> crate::World {
    let stock = |id: &str, y: f64, soft: bool| {
        let mut params = json!({"length":0.5,"width":0.5,"height":0.5,"mass":2});
        if soft && !bag {
            params["cargoModel"] = "softParcel".into();
        }
        let product = if soft && bag { "oip.polybag" } else { "oip.box" };
        json!({"type":"part","id":id,"packageId":product,"params":params,
            "position":[1,y,0],"rotationY":0})
    };
    let project = json!({"scene":{"version":4,"parts":[stock("base",0.25,false),stock("bag",0.75,true)]},"packages":[]});
    let mut plan =
        crate::compile_project(include_bytes!("../../web/catalog.json"), &project, 60).unwrap();
    plan["cargo"]["grips"] = json!([{"id":"robot","name":"pad","scale":1,"zone":true,
        "half":[0.2,0.2,0.2],"offset":[0,0,0],"reach":0}]);
    crate::World::from_plan(plan).unwrap()
}

#[test]
fn parcel_keeps_one_row_through_robot_pickup_pin_handoff_and_removal() {
    let mut world = parcel_world();
    let c = &mut world.cargo;
    let id = c.boxes[1].id;
    let mut pose = [1., 0.75, 0., 0., 0., 0., 1.];
    assert_eq!(c.parcel_ids().get(&c.boxes[1].body), Some(&id));
    assert!(c.geometry()[7] < 0.);
    let mut port = GripPort::default();
    let rev = c.layout_revision;
    assert!(c.grip("robot", "pad", &mut port, true, pose).unwrap().0);
    assert!(c.layout_revision > rev);
    assert!(c.parcel_ids().is_empty());
    assert!(c.geometry()[7] >= 0.);
    pose[0] = 1.5;
    c.grip("robot", "pad", &mut port, true, pose).unwrap();
    c.sample().unwrap();
    assert_eq!(c.boxes[1].pose[0], 1.5);
    c.pin("bag", true).unwrap();
    c.release_parcels().unwrap();
    assert!(c.parcel_ids().is_empty());
    assert_eq!(c.boxes[1].holder, Holder::Pin);
    assert!(c.pin_product(id, false).unwrap());
    c.grab(id).unwrap();
    c.release_parcels().unwrap();
    assert!(c.parcel_ids().is_empty());
    c.drop_grip(id).unwrap();
    assert!(c.parcel_ids().is_empty());
    c.remove_rows(&[0]).unwrap();
    c.release_parcels().unwrap();
    assert_eq!(c.by_id(id), Some(0));
    assert_eq!(c.parcel_ids().get(&c.boxes[0].body), Some(&id));
    assert!(c.geometry()[3] < 0.);
    c.grab(id).unwrap();
    c.remove_rows(&[0]).unwrap();
    c.release_parcels().unwrap();
    assert!(c.parcel_ids().is_empty());
}

#[test]
fn polybag_stays_soft_in_a_gripper_and_joins_a_load_once_released() {
    let mut world = soft_world(true);
    let c = &mut world.cargo;
    let id = c.boxes[1].id;
    assert_eq!(c.boxes[1].spec.friction, 0.41);
    let body = c.boxes[1].body;
    let mut pose = [1., 0.75, 0., 0., 0., 0., 1.];
    let mut port = GripPort::default();
    assert!(c.grip("robot", "pad", &mut port, true, pose).unwrap().0);
    assert_eq!(c.boxes[1].holder, Holder::Grip);
    for _ in 0..60 {
        let c = &mut world.cargo;
        pose[1] += 0.01;
        c.grip("robot", "pad", &mut port, true, pose).unwrap();
        world.step().unwrap();
    }
    let c = &mut world.cargo;
    // The same shell went up with the tool. Its middle sags a little.
    assert_eq!(c.parcel_ids().get(&body), Some(&id));
    assert!(
        (1.2..1.36).contains(&c.boxes[1].pose[1]),
        "{:?}",
        c.boxes[1].pose
    );
    // A held product never joins a load. Once let go, the bag becomes part of
    // the rigid load it rests on.
    let mut world = soft_world(true);
    let c = &mut world.cargo;
    let (mut port, pose) = (GripPort::default(), [1., 0.75, 0., 0., 0., 0., 1.]);
    assert!(c.grip("robot", "pad", &mut port, true, pose).unwrap().0);
    c.wrap("wrapper", true, &[0]).unwrap();
    c.release_parcels().unwrap();
    assert_eq!(c.parcel_ids().len(), 1);
    assert_ne!(c.boxes[0].body, c.boxes[1].body);
    c.grip("robot", "pad", &mut port, false, pose).unwrap();
    c.wrap("wrapper", true, &[0]).unwrap();
    c.release_parcels().unwrap();
    assert!(c.parcel_ids().is_empty());
    assert_eq!(c.boxes[0].body, c.boxes[1].body);
}

#[test]
fn joined_parcel_stays_rigid_until_split_and_keeps_its_initial_id() {
    let mut world = parcel_world();
    let c = &mut world.cargo;
    let id = c.boxes[1].id;
    c.wrap("wrapper", true, &[0]).unwrap();
    c.release_parcels().unwrap();
    assert_eq!(c.boxes[0].body, c.boxes[1].body);
    assert!(c.parcel_ids().is_empty());
    c.split(c.boxes[0].id).unwrap();
    c.release_parcels().unwrap();
    assert_ne!(c.boxes[0].body, c.boxes[1].body);
    assert_eq!(c.parcel_ids().get(&c.boxes[1].body), Some(&id));
    assert_eq!(c.by_id(id), Some(1));
    world.step().unwrap();
    let mut meshes = Vec::new();
    world.for_each_parcel(|id, points| meshes.push((id, points.len())));
    assert_eq!(meshes, [(id, 390)]);
}

#[test]
fn removing_a_held_product_invalidates_parked_gripper_feedback() {
    let mut port = GripPort::default();
    let (_world, mut c) = factory();
    c.dispense("stack", &[0.25]).unwrap();
    let frame = [1., 0.25, 0., 0., 0., 0., 1.];
    assert!(c.grip("robot", "pad#1", &mut port, true, frame).unwrap().0);
    let held = c.grip_revision;
    c.remove_rows(&[0]).unwrap();
    assert_ne!(c.grip_revision, held);
    assert!(!c.grip("robot", "pad#1", &mut port, true, frame).unwrap().0);
}

#[test]
fn culling_one_product_splits_the_load_and_keeps_other_rows_live() {
    let (_world, mut c) = factory();
    c.dispense("stack", &[-5.25, -4.75]).unwrap();
    c.wrap("wrapper", true, &[0]).unwrap();
    let survivor = c.boxes[1].id;
    c.cull().unwrap();
    assert_eq!(c.boxes.len(), 1);
    assert_eq!(c.boxes[0].id, survivor);
    assert_eq!(c.boxes[0].anchor, 0);
    assert_eq!(c.boxes[0].pose[1], -4.75);
    c.dispense("stack", &[0.25]).unwrap();
    assert!(c.boxes[1].id > survivor);
}

#[test]
fn operator_toggles_the_feed_without_bypassing_its_conveyor_interlock() {
    let (_world, mut c) = factory();
    c.feeds[0].conveyor = "belt".into();
    let belt = json!({
        "id":"belt", "kind":"passive", "slots":[[0]], "pos":[0,0,0],
        "fwd":[1,0,0], "bodies":[1]
    });
    let mut parts = [crate::Part::new(belt, 1).unwrap()];
    let mut frame = Frame::default();
    let mut bus = Bus::default();
    c.bind_feeds(&mut bus, &Tags::new(), &parts);
    c.latch_feeds(&parts);
    c.step(0, &mut bus, 1., &mut frame).unwrap();
    assert!(c.boxes.is_empty());
    parts[0].frame.speed = Some(1.);
    c.latch_feeds(&parts);
    assert!(c.use_feed("feed"));
    c.step(0, &mut bus, 1., &mut frame).unwrap();
    assert!(c.boxes.is_empty());
    c.step_count = 17;
    assert!(c.use_feed("feed"));
    c.step(0, &mut bus, 0.5, &mut frame).unwrap();
    assert_eq!(c.boxes.len(), 1);
    assert_eq!(c.boxes[0].born_step, 17);
}

#[test]
fn taking_a_piece_out_of_a_load_keeps_one_holder_and_the_other_piece_live() {
    let (_world, mut c) = factory();
    c.dispense("stack", &[0.25, 0.75]).unwrap();
    c.wrap("wrapper", true, &[0]).unwrap();
    let id = c.boxes[1].id;
    c.adopt(id, "picked");
    assert_eq!(c.boxes[0].spec.part_id, None);
    c.pin("picked", true).unwrap();
    assert_ne!(c.boxes[0].body, c.boxes[1].body);
    assert_eq!(c.boxes[0].holder, Holder::Loose);
    c.grab(id).unwrap();
    assert_eq!(c.boxes[1].holder, Holder::Pin);
    c.move_part("picked", [2., 1., 0.], Some([0., 1., 0., 0.]))
        .unwrap();
    c.move_part("picked", [3., 1., 0.], None).unwrap();
    assert_eq!(c.boxes[1].pose, [3., 1., 0., 0., 1., 0., 0.]);
    c.carry("picked", true).unwrap();
    c.aim("picked", [3., 2., 0.], 0.7);
    c.drive_holds().unwrap();
    assert_eq!(physics::step(c.world, 1. / 60.), 0);
    c.sample().unwrap();
    assert!(c.boxes[1].pose[1] > 1.);
    c.carry("picked", false).unwrap();
    c.grab(id).unwrap();
    c.pose_grip(id, [4., 2., 0.], [0., 0., 0., 1.]).unwrap();
    assert_eq!(c.boxes[1].pose[..3], [4., 2., 0.]);
    c.drop_grip(id).unwrap();
    assert_eq!(c.boxes[1].holder, Holder::Loose);
}

#[test]
fn experiment_counts_each_removed_row_once_in_simulated_seconds() {
    let (_world, mut cargo) = factory();
    assert!(cargo.completions.is_none());
    cargo.completions = Some(Completions {
        hz: 100.,
        count: 0,
        seconds: 0.,
    });
    cargo.step_count = 25;
    cargo.dispense("stack", &[0.25]).unwrap();
    cargo.step_count = 50;
    cargo.dispense("stack", &[0.75, 1.25]).unwrap();
    cargo.step_count = 100;
    assert!(cargo.remove_rows(&[1, 3]).is_err());
    cargo.remove_rows(&[2, 0, 2]).unwrap();
    let totals = cargo.completions.unwrap();
    assert_eq!((totals.count, totals.seconds), (2, 1.25));
    assert_eq!(cargo.boxes.len(), 1);
}

#[test]
fn beam_banks_keep_first_equal_hit_and_count_pilot_occlusion() {
    let (_world, mut cargo) = factory();
    cargo.dispense("stack", &[0.25, 0.75]).unwrap();
    let (low, high) = (cargo.boxes[0].id, cargo.boxes[1].id);
    let mut sensors: crate::sensors::Sensors = serde_json::from_value(json!({
        "beams":[
            {"name":"tie#0","origin":[-2,0.75,0],"dir":[1,0,0],"range":4},
            {"name":"tie#1","origin":[-2,0.25,0],"dir":[1,0,0],"range":4},
            {"name":"near#0","origin":[-2,0.25,0],"dir":[1,0,0],"range":4},
            {"name":"near#1","origin":[3,0.75,0],"dir":[-1,0,0],"range":4},
            {"name":"other#0","origin":[3,0.25,0],"dir":[-1,0,0],"range":4}
        ]
    }))
    .unwrap();
    let mut grid = crate::sensors::Grid::default();
    let readings = sensors.sample(cargo.world, &cargo, &mut grid);
    let tie = readings.slot("tie");
    let near = readings.slot("near");
    let other = readings.slot("other");
    assert_eq!(readings.product(tie).unwrap().0, high);
    assert_eq!(readings.product(near).unwrap().0, high);
    assert_eq!(readings.product(other).unwrap().0, low);
    cargo.set_pilot(Some([0., 0., 0.])).unwrap();
    grid.begin();
    let readings = sensors.sample(cargo.world, &cargo, &mut grid);
    assert!(readings.measure(near).hit);
    assert!(readings.product(near).is_none());
    assert_eq!(readings.product(other).unwrap().0, low);
    cargo.set_pilot(None).unwrap();
    cargo.remove_rows(&[0, 1]).unwrap();
    grid.begin();
    let readings = sensors.sample(cargo.world, &cargo, &mut grid);
    assert!(!readings.measure(near).hit);
    assert!(readings.product(tie).is_none());
}

#[test]
fn pilot_blocks_beams_and_carried_items_stay_out_of_the_despawner() {
    let (_world, mut c) = factory();
    c.step_count = 27;
    c.dispense("stack", &[0.25, 0.75, 1.25]).unwrap();
    let id = c.boxes[1].id;
    c.adopt(id, "held");
    c.carry("held", true).unwrap();
    c.set_pilot(Some([0., 0., 0.])).unwrap();
    let mut sensors: crate::sensors::Sensors = serde_json::from_value(json!({
        "beams":[{"name":"scanLine","origin":[-2,0.75,0],"dir":[1,0,0],"range":4}],
        "zones":[{"name":"mouth","cx":1,"cy":0.75,"cz":0,"hx":1,"hy":1,"hz":1,"cos":1,"sin":0}]
    }))
    .unwrap();
    let mut grid = crate::sensors::Grid::default();
    let readings = sensors.sample(c.world, &c, &mut grid);
    assert_eq!(readings.read, None);
    assert!((readings.measure(readings.slot("scanLine")).distance - 1.7).abs() < 1e-6);
    assert_eq!(readings.mouth.len(), 2);
    c.remove_rows(&readings.mouth).unwrap();
    assert_eq!(c.boxes.len(), 1);
    assert_eq!(c.boxes[0].id, id);
    assert_eq!(c.boxes[0].born_step, 27);
    c.set_pilot(None).unwrap();
    grid.begin();
    assert_eq!(sensors.sample(c.world, &c, &mut grid).read, Some(0));
    c.drive_holds().unwrap();
}

#[test]
fn paused_moves_invalidate_sensors_and_fallen_rows_even_if_a_sample_was_skipped() {
    let (_world, mut c) = factory();
    let mut eye: crate::sensors::Sensors = serde_json::from_value(json!({
        "beams":[{"name":"scanLine","origin":[-2,0.25,0],"dir":[1,0,0],"range":4}]
    }))
    .unwrap();
    let mut grid = crate::sensors::Grid::default();
    c.dispense("stack", &[0.25, 0.75, 1.25, 1.75]).unwrap();
    let id = c.boxes[0].id;
    c.grab(id).unwrap();
    let q = [0., 0., 0., 1.];
    c.cull().unwrap();
    assert_eq!(eye.sample(c.world, &c, &mut grid).read, Some(0));
    c.pose_grip(id, [8., 0.25, 0.], q).unwrap();
    c.cull().unwrap();
    assert_eq!(c.changed, 1);
    assert_eq!(eye.sample(c.world, &c, &mut grid).read, None);
    c.pose_grip(id, [1., 0.25, 0.], q).unwrap();
    c.sample().unwrap();
    assert_eq!(c.changed, 0);
    assert_eq!(eye.sample(c.world, &c, &mut grid).read, Some(0));
    c.cull().unwrap();
    c.pose_grip(id, [1., -6., 0.], q).unwrap();
    c.sample().unwrap();
    c.cull().unwrap();
    assert_eq!(c.boxes.len(), 3);
    assert!(c.boxes.iter().all(|p| p.id != id));
    assert_eq!(eye.sample(c.world, &c, &mut grid).read, None);
}

#[test]
fn replacing_a_box_with_a_wider_one_updates_sensor_reach_at_the_same_row_count() {
    let (_world, mut c) = factory();
    let mut eye: crate::sensors::Sensors = serde_json::from_value(json!({
        "beams":[{"name":"scanLine","origin":[-3,0.25,0],"dir":[1,0,0],"range":1}]
    }))
    .unwrap();
    let mut grid = crate::sensors::Grid::default();
    c.dispense("stack", &[0.25]).unwrap();
    assert_eq!(eye.sample(c.world, &c, &mut grid).read, None);
    c.remove_rows(&[0]).unwrap();
    let spec = Arc::make_mut(&mut c.dispensers.get_mut("stack").unwrap().spec);
    spec.half[0] = 3.25;
    c.dispense("stack", &[0.25]).unwrap();
    assert_eq!(eye.sample(c.world, &c, &mut grid).read, Some(0));
}

#[test]
#[ignore = "release timing probe"]
fn sparse_sensor_cost() {
    use crate::sensors::{Grid, Sensors};
    let (_world, mut c) = factory();
    let mut sensors: Sensors = serde_json::from_value(json!({
        "beams":[{"name":"scanLine","origin":[-2,1,0],"dir":[1,0,0],"range":4}]
    }))
    .unwrap();
    let mut grid = Grid::default();
    c.dispense("stack", &vec![2.; 10_000]).unwrap();
    for (i, p) in c.boxes.iter().enumerate() {
        let pose = [i as f32 * 3., 1., 0., 0., 0., 0., 1.];
        scratch(c.world, &pose);
        assert!(physics::change(c.world, p.body, 6, 0.));
    }
    c.sample().unwrap();
    let id = c.boxes[0].id;
    c.grab(id).unwrap();
    for _ in 0..6 {
        let start = std::time::Instant::now();
        for i in 0..500 {
            let x = if i % 2 == 0 { 0. } else { -4. };
            c.pose_grip(id, [x, 1., 0.], [0., 0., 0., 1.]).unwrap();
            c.cull().unwrap();
            grid.begin();
            let read = sensors.sample(c.world, &c, &mut grid).read;
            assert_eq!(read, (x == 0.).then_some(0));
        }
        println!(
            "One of 10,000 moved, {:.3} us/sample",
            start.elapsed().as_secs_f64() * 2_000.
        );
    }
}

use super::*;
use oip_motion::rig::Link;
use serde_json::json;

// One prismatic mount. The beam exercises publication even without a contact body.
fn fixture(kind: &str, params: Value) -> Value {
    let link = Link {
        rest: IDENTITY,
        axis: [0., 1., 0.],
        axis_length: -1.,
        value: 0.,
        row: 0,
        parent: -1,
        target: -1,
        flags: 0,
        up: [0., 1., 0.],
    };
    let mut plan: Vec<u32> = bytemuck::cast_slice(&[link]).to_vec();
    let drive = [0_f64, 0., 1., 0., 0., 1., 0., 0.];
    plan.extend_from_slice(bytemuck::cast_slice(&drive));
    json!({
        "kind":kind,"params":params,"scale":1,"pos":[0,1,0],"fwd":[1,0,0],
        "rotation":[0,0,0,1],"links":["gripper"],"joints":["lift"],"plan":plan,
        "count":0,"copies":[],"rays":["eye"],"packet":[0,1,0,1,1, 0,1,0,0,-2,0,0]
    })
}

#[test]
fn an_eye_tracks_the_clamped_link_and_wakes_after_settling() {
    let mut rig = Rig::new(&fixture("", json!({}))).unwrap();
    let mut joints = crate::frame::Fields::new();
    crate::put(&mut joints, "lift", 2.);
    rig.sync_joints(&joints);
    for _ in 0..3 {
        rig.drive(0).unwrap();
    }
    assert_eq!(rig.settled, 2);
    assert_eq!(rig.ray(0), ([1., 2., 0.], [-1., 0., 0.]));
    crate::put(&mut joints, "lift", 0.5);
    rig.sync_joints(&joints);
    rig.drive(0).unwrap();
    assert_eq!(rig.pose("gripper").unwrap().p, [0., 1.5, 0.]);
    assert_eq!(rig.ray(0).0, [1., 1.5, 0.]);
}

#[test]
fn mounted_beams_follow_the_first_matching_ray_in_sensor_order() {
    const N: usize = 1024;
    let mut rig = fixture("", json!({}));
    let mut packet = vec![0., 1., 0., (N + 1) as f64, 1.];
    let mut names = Vec::new();
    for i in 0..=N {
        // The last mount repeats the first name with a different origin.
        names.push(format!("eye{}", i % N));
        packet.extend([0., i as f64, 0., 0., 2., 0., 0.]);
    }
    rig["packet"] = json!(packet);
    rig["rays"] = json!(names);
    let beam = |name: &str| json!({"name":name,"origin":[0,0,0],"dir":[0,0,1],"range":2});
    let mut beams = vec![beam("fixed")];
    beams.extend(names[..N].iter().rev().map(|name| beam(name)));
    let mut part = crate::Part::new(
        json!({
            "id":"bank","kind":"passive","rig":rig,"beams":beams
        }),
        0,
    )
    .unwrap();
    let rig = part.rig.as_mut().unwrap();
    assert!(
        part.sensors
            .flow_beams()
            .all(|(_, _, _, p)| p == [0., 0., 2.])
    );
    for lift in [0., 0., 0., 0.5] {
        crate::put(&mut part.frame.joints, "lift", lift);
        rig.sync_joints(&part.frame.joints);
        rig.drive(0).unwrap();
        part.sensors.update(rig);
        let mut points = part.sensors.flow_beams().map(|(_, _, _, point)| point);
        assert_eq!(points.next(), Some([0., 0., 2.]));
        for i in (0..N).rev() {
            assert_eq!(points.next(), Some([i as f64 + 2., 1. + lift, 0.]));
        }
    }
}

#[test]
fn a_late_slide_binds_after_a_visual_joint_and_wakes_the_parked_rig() {
    let mut rig = Rig::new(&fixture("", json!({}))).unwrap();
    let mut joints = crate::frame::Fields::new();
    crate::put(&mut joints, "display", 0.25);
    for _ in 0..3 {
        rig.sync_joints(&joints);
        rig.drive(0).unwrap();
    }
    assert_eq!(rig.settled, 2);
    crate::put(&mut joints, "lift", 0.75);
    rig.sync_joints(&joints);
    rig.drive(0).unwrap();
    assert_eq!(rig.pose("gripper").unwrap().p[1], 1.75);
    for _ in 0..2 {
        rig.sync_joints(&joints);
        rig.drive(0).unwrap();
    }
    assert_eq!(rig.settled, 2);
    crate::put(&mut joints, "display", 0.5);
    rig.sync_joints(&joints);
    rig.drive(0).unwrap();
    assert!(rig.moved_last());
    assert_eq!(rig.pose("gripper").unwrap().p[1], 1.75);
    assert!(rig.mechanism.outputs.joints.is_empty());
}

#[test]
fn agv_latches_waypoint_on_execute_and_moves_its_root() {
    let mut rig = Rig::new(&fixture(
        "agv",
        json!({
            "driveSpeed":1,"turnSpeed":90,"liftSpeed":1,"maxLiftHeight":1,
            "commandTag":"Command","executeTag":"Execute","doneTag":"Done",
            "waypoints":[[0,0,0,0],[1,0,0,0]]
        }),
    ))
    .unwrap();
    let tags = json!({"Command":1,"Execute":true});
    let empty = Tags::new();
    let out = rig
        .tick(0.1, tags.as_object().unwrap(), &empty, &empty, &empty)
        .unwrap();
    assert_eq!(out["Done"], false);
    rig.drive(0).unwrap();
    assert_eq!(rig.pose("gripper").unwrap().p, [0.1, 1., 0.]);
    let mut frame = Frame::default();
    rig.frame(&mut frame);
    assert!(
        frame
            .joints
            .keys()
            .map(String::as_str)
            .eq(["lift", "piston", "wheelLF", "wheelRF", "wheelLR", "wheelRR"])
    );
    assert_eq!(frame.pos, Some([0.1, 1., 0.]));
    assert_eq!(frame.fwd, Some([1., 0., 0.]));
}

#[test]
fn dispenser_closes_copy_before_requesting_stock() {
    let mut cfg = fixture(
        "dispenser",
        json!({"capacity":2,"stock":1,"levelTag":"Level"}),
    );
    cfg["links"] = json!(["pos"]);
    cfg["magazine"] = json!({"count":2,"rest":[0,0.25,0,0,0,0,1]});
    let mut rig = Rig::new(&cfg).unwrap();
    let empty = Tags::new();
    let out = rig.tick(0.01, &empty, &empty, &empty, &empty).unwrap();
    assert_eq!(out["Level"].as_f64(), Some(1.));
    assert!(rig.dispenser().is_empty());
    let m = &rig.mechanism;
    assert_eq!(m.grips[1].name, "pos#1");
    assert!(m.grips[1].closed);
    assert_eq!(m.magazine_offset(1), [0.; 3]);
    rig.tick(0.01, &empty, &empty, &empty, &empty).unwrap();
    assert_eq!(rig.dispenser().len(), 1);
}

#[test]
fn manual_machine_requests_last_one_tick_and_defer_to_wired_inputs() {
    let empty = Tags::new();
    let zones = json!({"station":1});
    let zones = zones.as_object().unwrap();
    let wired = json!({"Request":false});
    let wired = wired.as_object().unwrap();
    for kind in ["wrapper", "dispenser"] {
        let mut cfg = fixture(
            kind,
            json!({
                "capacity":2,"stock":1,"liftSpeed":1,"rpm":30,"baseTurns":1,
                "dispenseTag":"Request","startTag":"Request","busyTag":"Busy"
            }),
        );
        if kind == "dispenser" {
            cfg["links"] = json!(["pos"]);
            cfg["magazine"] = json!({"count":2,"rest":[0,0.25,0,0,0,0,1]});
        }
        let mut rig = Rig::new(&cfg).unwrap();
        assert!(rig.operate());
        let idle = rig.tick(0.01, wired, wired, &empty, zones).unwrap();
        assert_eq!(idle["Busy"], false, "{kind} ignored the wired request");
        let idle = rig.tick(0.01, &empty, &empty, &empty, zones).unwrap();
        assert_eq!(idle["Busy"], false, "{kind} retained an ignored press");
        assert!(rig.operate());
        let active = rig.tick(0.01, &empty, &empty, &empty, zones).unwrap();
        assert_eq!(active["Busy"], true, "{kind} ignored a manual press");
        assert!(!rig.used);
    }
}

#[test]
fn wrapper_follows_the_eye_and_joins_once_per_start_edge() {
    let cfg = fixture(
        "wrapper",
        json!({
            "rpm":30,"baseTurns":0,"liftSpeed":1,"topTurns":0,
            "startTag":"Start","doneTag":"Done","inPositionTag":"InPosition"
        }),
    );
    let mut rig = Rig::new(&cfg).unwrap();
    let tags = json!({"Start":true});
    let zones = json!({"station":1});
    let mut beams = json!({"eye":true,"inPos":true});
    let tags = tags.as_object().unwrap();
    let mut joined = 0;
    for step in 0..400 {
        if step == 10 {
            assert!(rig.mechanism.outputs.joints["lift"].as_f64().unwrap() > 0.);
            beams["eye"] = false.into();
        }
        let out = rig
            .tick(
                0.02,
                tags,
                tags,
                beams.as_object().unwrap(),
                zones.as_object().unwrap(),
            )
            .unwrap();
        assert_eq!(out["InPosition"], true);
        joined += usize::from(rig.wrapper().0);
        if joined > 0 {
            assert_eq!(out["Done"], true);
        }
    }
    assert_eq!(joined, 1);
}

#[test]
fn robot_reads_enable_and_converts_taught_units_to_metres() {
    let mut cfg = fixture(
        "robot",
        json!({"enableTag":"Enable","readyTag":"Ready","gripperTag":"Grip"}),
    );
    let nan = f64::NAN;
    let data = [
        120., 720., 250., 12., 20., nan, 0., 0., 0., 0., 0., 0., 0., 0., 0., 1000., 0., 500., 500.,
        nan, nan,
    ];
    let words: &[u32] = bytemuck::cast_slice(&data);
    cfg["robot"] = json!({
        "joints":[{"name":"lift","toNative":0.001}], "tool":"gripper",
        "table":{"data":words,"poses":0,"jobs":0,"blends":0}
    });
    let mut rig = Rig::new(&cfg).unwrap();
    let empty = Tags::new();
    let driven = json!({"Enable":true});
    let driven = driven.as_object().unwrap();
    let out = rig.tick(0.01, &empty, driven, &empty, &empty).unwrap();
    assert_eq!(out["Ready"], false);
    let input = json!({"Enable":true,"Grip":true});
    let out = rig
        .tick(0.01, input.as_object().unwrap(), driven, &empty, &empty)
        .unwrap();
    assert_eq!(out["Ready"], true);
    assert!(rig.mechanism.grips[0].closed);
    rig.drive(0).unwrap();
    assert_eq!(rig.pose("gripper").unwrap().p, [0., 1.5, 0.]);
}

// A one-axis lift moves 100 mm above its taught point on each pattern layer.
fn pattern_arm(layer: f64) -> Rig {
    let mut cfg = fixture(
        "robot",
        json!({"executeTag":"Go", "indexTag":"Slot", "commandTag":"Cmd",
            "doneTag":"Done", "faultTag":"Fault", "busyTag":"Busy"}),
    );
    let nan = f64::NAN;
    let table = [
        500., 1000., 250., 12., 20., nan, 0., 1., 1., 1., 0., 0., 0., 0., 0., 1000., 0., 0., 0.,
        nan, nan, 0., 100., 1., 7., 1., 2., 100.,
    ];
    let mut header = [0f64; 28];
    header[1] = 1.;
    header[7] = nan;
    header[14] = nan;
    header[21..].copy_from_slice(&[0., 0., 0., 1., 0., 1., 0.]);
    let mut plan = bytemuck::cast_slice::<_, u32>(&header).to_vec();
    plan.extend(serde_json::from_value::<Vec<u32>>(cfg["plan"].clone()).unwrap());
    cfg["robot"] = json!({
        "joints":[{"name":"lift","toNative":0.001}], "tool":"gripper",
        "table":{"data":bytemuck::cast_slice::<_,u32>(&table),"poses":2,"jobs":1,"blends":0},
        "solver":{"data":plan,"links":1,"pattern":[2,1,1,0,0,layer,0]},
    });
    Rig::new(&cfg).unwrap()
}

#[test]
fn pattern_and_straight_move_finish_in_the_same_native_job() {
    let mut arm = pattern_arm(0.1);
    let tags = json!({"Go":true, "Cmd":1, "Slot":1});
    let input = tags.as_object().unwrap();
    let empty = Tags::new();
    let mut moving = false;
    for _ in 0..300 {
        let out = arm.tick(1. / 60., input, input, &empty, &empty).unwrap();
        assert_eq!(out["Fault"], false);
        moving |= out["Busy"] == true;
        if out["Done"] == true {
            assert!(moving);
            assert!((arm.mechanism.commands[0] - 0.2).abs() < 0.002);
            return;
        }
    }
    panic!("Robot did not finish the straight move");
}

#[test]
fn invalid_or_unreachable_pattern_sets_fault_without_moving() {
    for (layer, slot) in [(0.1, 2), (3., 1)] {
        let mut arm = pattern_arm(layer);
        let tags = json!({"Go":true, "Cmd":1, "Slot":slot});
        let input = tags.as_object().unwrap();
        let empty = Tags::new();
        let out = arm.tick(1. / 60., input, input, &empty, &empty).unwrap();
        assert_eq!(out["Fault"], true);
        assert_eq!(arm.mechanism.commands[0], 0.);
    }
}

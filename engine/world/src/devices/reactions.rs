use super::*;

fn tags(value: Value) -> Tags {
    value.as_object().unwrap().clone()
}

struct Panel {
    device: Device,
    frame: Frame,
}

impl Panel {
    fn bind(ops: Value, bus: &mut Bus, driven: &Tags) -> Self {
        let mut device = Device::new(&json!({"ops":ops})).unwrap();
        let frame = Frame::default();
        device.bind_bus(bus, driven, &frame);
        Self { device, frame }
    }

    fn run(&mut self, bus: &mut Bus, beams: &Tags) {
        let sensors = Sensors::from_samples(beams, &Tags::new());
        self.device.bind_sensors(&sensors);
        self.device
            .tick_attached(&mut self.frame, 0.1, &sensors, (None, None), bus)
            .unwrap();
        self.device.collect_physical(&self.frame, bus).unwrap();
    }

    fn scans(&self) -> usize {
        self.device.io.scans
    }
}

fn copy(input: &str, output: &str) -> Value {
    json!([{"kind":"logic","fields":[],"registers":[0],
        "inputs":[{"tag":input,"type":"BOOL"}],"outputs":[{"tag":output,"type":"BOOL"}],
        "code":[0,0,0,1,0, 21,0,0,0,0]}])
}

#[test]
fn a_prepared_placement_rebinds_each_runs_slots_and_retains_no_raw_code() {
    let layout =
        crate::PartLayout::try_from(json!({"id":"P","ops":copy("Drive", "Lamp")})).unwrap();
    assert_eq!(layout.programs.len(), 1);
    let op = &layout.row["ops"][0];
    assert!(
        op.get("code").is_none() && op.get("registers").is_none() && op.get("inputs").is_none()
    );
    for values in [json!({"Drive": true}), json!({"Other":true, "Drive":false})] {
        let mut bus = Bus::default();
        let commands = tags(values);
        bus.bind(&commands, &commands);
        let mut panel = Panel {
            device: Device::bind(&layout.row, &layout.programs).unwrap(),
            frame: Frame::default(),
        };
        panel.device.bind_bus(&mut bus, &commands, &panel.frame);
        bus.finish();
        bus.begin_step();
        panel.run(&mut bus, &Tags::new());
        assert_eq!(panel.frame.tags["Lamp"], commands["Drive"]);
    }
}

#[test]
fn sleeping_logic_keeps_its_output_and_wakes_only_for_a_changed_input() {
    let mut bus = Bus::default();
    let empty = Tags::new();
    let mut commands = tags(json!({"Drive":true,"Unrelated":false}));
    bus.bind(&commands, &commands);
    let mut panel = Panel::bind(copy("Drive", "Lamp"), &mut bus, &commands);
    let lamp = bus.sensor("Lamp");
    bus.finish();
    for _ in 0..5 {
        bus.begin_step();
        panel.run(&mut bus, &empty);
        assert_eq!(bus.samples[lamp].json(), true);
    }
    assert_eq!(panel.scans(), 1);

    for (name, value, scans) in [
        ("Unrelated", true, 1),
        ("Drive", false, 2),
        ("Drive", false, 2),
    ] {
        let pin = bus.drive(name);
        bus.stage(pin, Signal::number(f64::from(value), true));
        bus.commit(&mut commands);
        bus.begin_step();
        panel.run(&mut bus, &empty);
        assert_eq!(panel.scans(), scans);
        assert_eq!(panel.frame.tags["Lamp"], commands["Drive"]);
    }

    let high = tags(json!({"Drive":true}));
    for links in [&high, &high, &empty] {
        bus.links(links.clone());
        bus.begin_step();
        panel.run(&mut bus, &empty);
        assert_eq!(bus.samples[lamp].json(), !links.is_empty());
    }
    assert_eq!(panel.scans(), 4);
    commands["Drive"] = true.into();
    bus.reload(&commands);
    bus.begin_step();
    panel.run(&mut bus, &empty);
    assert_eq!(panel.scans(), 5);
    assert_eq!(bus.samples[lamp].json(), true);
}

#[test]
fn text_readers_see_retained_logic_cells_and_the_last_physical_writer() {
    let mut bus = Bus::default();
    let mut commands = tags(json!({"Drive":true}));
    bus.bind(&commands, &commands);
    let text = bus.text_input("Sense");
    let mut panel = Panel::bind(copy("Drive", "Sense"), &mut bus, &commands);
    bus.finish();
    let empty = Tags::new();
    for _ in 0..3 {
        bus.begin_step();
        panel.run(&mut bus, &empty);
        assert_eq!(bus.text(text).as_deref(), Some(&Value::Bool(true)));
    }
    assert_eq!(panel.scans(), 1);
    assert!(panel.device.io.physical.is_empty());
    let physical = bus.physical("Sense");
    let label = json!("scanner");
    for _ in 0..3 {
        bus.begin_step();
        bus.collect(physical, "Sense", &label).unwrap();
        assert_eq!(bus.text(text).as_deref(), Some(&label));
        panel.run(&mut bus, &empty);
        assert_eq!(bus.text(text).as_deref(), Some(&Value::Bool(true)));
    }
    assert_eq!(panel.scans(), 1);
    bus.collect(physical, "Sense", &label).unwrap();
    assert_eq!(bus.text(text).as_deref(), Some(&label));
    bus.collect(physical, "Sense", &Value::from(-0.)).unwrap();
    assert_eq!(
        bus.text(text).unwrap().as_f64().unwrap().to_bits(),
        (-0f64).to_bits()
    );
    bus.begin_step();
    panel.run(&mut bus, &empty);
    assert_eq!(bus.text(text).as_deref(), Some(&Value::Bool(true)));
    bus.stage(bus.drive("Drive"), Signal::flag(false));
    bus.commit(&mut commands);
    bus.begin_step();
    panel.run(&mut bus, &empty);
    assert_eq!(bus.text(text).as_deref(), Some(&Value::Bool(false)));
    assert_eq!(panel.scans(), 2);
    bus.set_override("Sense", &json!("held"));
    assert_eq!(bus.text(text).unwrap().as_str(), Some("held"));
    bus.receive(text, &[65]);
    assert_eq!(bus.text(text).unwrap().as_str(), Some("A"));
}

#[test]
fn sparse_reversed_changes_commit_once_and_retain_text_and_frame_order() {
    let mut bus = Bus::default();
    let mut commands = tags(json!({"First":0., "Name":"paused", "Last":false}));
    bus.bind(&commands, &commands);
    let mut panel = Panel::bind(
        json!([{"kind":"logic", "fields":[], "registers":[0,0],
            "inputs":[{"tag":"First","type":"REAL"},{"tag":"Last","type":"BOOL"}],
            "outputs":[{"tag":"X","type":"REAL"},{"tag":"Y","type":"BOOL"}],
            "code":[34,0,0,2,0, 35,0,0,2,0]}]),
        &mut bus,
        &commands,
    );
    assert!(panel.device.io.aligned);
    let first = bus.drive("First");
    let last = bus.drive("Last");
    bus.finish();
    let empty = Tags::new();
    for (number, bit) in [
        (0., false),
        (-0., false),
        (-0., true),
        (1.25, false),
        (1.25, false),
    ] {
        bus.stage(last, Signal::flag(!bit));
        bus.stage(last, Signal::flag(bit));
        bus.stage(first, Signal::number(number, false));
        bus.commit(&mut commands);
        bus.begin_step();
        panel.run(&mut bus, &empty);
        assert_eq!(commands["Name"], "paused");
        assert_eq!(
            commands["First"].as_f64().unwrap().to_bits(),
            number.to_bits()
        );
        assert_eq!(commands["Last"], bit);
        assert_eq!(
            panel.frame.tags["X"].as_f64().unwrap().to_bits(),
            number.to_bits()
        );
        assert_eq!(panel.frame.tags["Y"], bit);
        assert!(panel.frame.tags.keys().map(String::as_str).eq(["X", "Y"]));
    }
    assert_eq!(panel.scans(), 4);
}

#[test]
fn unnamed_ports_and_aliases_keep_last_writer_order() {
    let mut bus = Bus::default();
    let mut panel = Panel::bind(
        json!([{"kind":"logic", "fields":[], "registers":[1,2,3,4], "inputs":[],
            "outputs":[{"tag":"A","type":"DINT"},{"tag":"","type":"DINT"},
                {"tag":"B","type":"DINT"},{"tag":"A","type":"DINT"}],
            "code":[35,0,0,4,0]}]),
        &mut bus,
        &Tags::new(),
    );
    assert!(!panel.device.io.aligned);
    bus.finish();
    for _ in 0..3 {
        bus.begin_step();
        panel.run(&mut bus, &Tags::new());
        assert_eq!(panel.frame.tags.len(), 2);
        assert_eq!(panel.frame.tags["A"].as_f64(), Some(4.));
        assert_eq!(panel.frame.tags["B"].as_f64(), Some(3.));
        assert!(panel.frame.tags.keys().map(String::as_str).eq(["A", "B"]));
    }
}

#[test]
fn external_columns_rebind_without_waking_unaffected_readers() {
    let mut bus = Bus::default();
    let mut commands = tags(json!({"A":false,"B":true}));
    bus.bind(&commands, &commands);
    let a = bus.drive("A");
    let b = bus.drive("B");
    let first = bus.logic_row();
    let second = bus.logic_row();
    bus.watch(a, first);
    bus.watch(b, second);
    bus.finish();
    bus.poll(first);
    bus.poll(second);
    for (image, changed) in [
        (json!({"A":true, "X":true}), [true, false]),
        (json!({"A":true, "X":false}), [false, false]),
        (json!({"X":true, "B":false, "A":true}), [false, true]),
        (json!({"B":false, "A":true}), [false, false]),
        (json!({"B":true, "A":false}), [true, true]),
    ] {
        bus.links(tags(image));
        assert_eq!([bus.poll(first).0, bus.poll(second).0], changed);
    }
    commands["A"] = true.into();
    bus.reload(&commands);
    assert!(!bus.poll(first).0);
    assert_eq!(bus.command(a), 0.);
    bus.links(Tags::new());
    assert!(bus.poll(first).0);
    assert!(!bus.poll(second).0);
    assert_eq!(bus.command(a), 1.);
}

#[test]
fn timed_logic_runs_until_settled_and_local_feedback_lags_exactly_one_step() {
    let mut bus = Bus::default();
    let empty = Tags::new();
    let mut panel = Panel::bind(
        json!([{
            "kind":"logic","fields":[{}],"registers":[0,1,0.3,0,0],
            "inputs":[{"tag":"Done","type":"BOOL","previous":true}],
            "outputs":[{"tag":"Done","type":"BOOL"},{"tag":"Echo","type":"BOOL"}],
            "code":[19,3,1,0,2, 0,4,0,1,0, 21,0,3,0,0, 21,1,4,0,0]
        }]),
        &mut bus,
        &empty,
    );
    bus.finish();
    for step in 1..=12 {
        bus.begin_step();
        panel.run(&mut bus, &empty);
        assert_eq!(panel.frame.tags["Done"], step >= 3);
        assert_eq!(panel.frame.tags["Echo"], step >= 4);
        assert_eq!(panel.scans(), step.min(4));
    }
}

#[test]
fn a_changed_physical_reading_wakes_local_feedback_on_the_next_tick() {
    let mut bus = Bus::default();
    let mut panel = Panel::bind(
        json!([
            {"kind":"presence","beam":"lens","range":2,"tag":"Sense"},
            {"kind":"logic","fields":[],"registers":[0],
             "inputs":[{"tag":"Sense","type":"BOOL","previous":true}],
             "outputs":[{"tag":"Echo","type":"BOOL"}],"code":[0,0,0,1,0, 21,0,0,0,0]}
        ]),
        &mut bus,
        &Tags::new(),
    );
    bus.finish();
    let mut was = false;
    for hit in [false, false, true, true, true, false, false, false] {
        bus.begin_step();
        panel.run(&mut bus, &tags(json!({"lens":hit,"lens.distance":1})));
        assert_eq!(panel.frame.tags["Echo"], was);
        was = hit;
    }
    assert_eq!(panel.scans(), 3);
}

#[test]
fn a_local_sensor_skips_the_sleeping_output_bank() {
    let mut bus = Bus::default();
    let seen = bus.sensor("Sense");
    let outputs: Vec<_> = (0..10_000)
        .map(|i| json!({"tag":format!("Echo[{i}]"), "type":"BOOL"}))
        .collect();
    let mut panel = Panel::bind(
        json!([
            {"kind":"presence","beam":"lens","range":2,"tag":"Sense"},
            {"kind":"logic","fields":[],"registers":vec![0;10000],
             "inputs":[{"tag":"Sense","type":"BOOL","previous":true}],
             "outputs":outputs,"code":[0,0,0,1,0, 35,0,0,10000,0]}
        ]),
        &mut bus,
        &Tags::new(),
    );
    bus.finish();
    let mut previous = false;
    for hit in [false, false, true, true, true, false, false, false] {
        bus.begin_step();
        panel.run(&mut bus, &tags(json!({"lens":hit,"lens.distance":1})));
        assert_eq!(panel.device.io.physical.len(), 1);
        assert_eq!(panel.frame.tags.len(), 10_001);
        assert_eq!(panel.frame.tags["Echo[0]"], previous);
        assert_eq!(panel.frame.tags["Echo[9999]"], false);
        assert_eq!(bus.samples[seen].value != 0., hit);
        previous = hit;
    }
    assert_eq!(panel.scans(), 3);
}

#[test]
fn taking_over_a_sensor_keeps_its_last_completed_local_image_for_one_tick() {
    let mut bus = Bus::default();
    let mut panel = Panel::bind(
        json!([
            {"kind":"presence","beam":"lens","range":2,"tag":"Sense"},
            {"kind":"logic","fields":[],"registers":[0],
             "inputs":[{"tag":"Sense","type":"BOOL","previous":true}],
             "outputs":[{"tag":"Echo","type":"BOOL"}],"code":[0,0,0,1,0, 21,0,0,0,0]}
        ]),
        &mut bus,
        &Tags::new(),
    );
    bus.finish();
    let hit = tags(json!({"lens":true,"lens.distance":1}));
    panel.run(&mut bus, &hit);
    assert_eq!(panel.frame.tags["Sense"], true);
    assert_eq!(panel.frame.tags["Echo"], false);
    let mut bus = Bus::default();
    let owned = tags(json!({"Sense":false}));
    bus.bind(&owned, &owned);
    panel.device.bind_bus(&mut bus, &owned, &panel.frame);
    bus.finish();
    for expected in [true, false, false] {
        bus.begin_step();
        panel.run(&mut bus, &hit);
        assert!(!panel.frame.tags.contains_key("Sense"));
        assert_eq!(panel.frame.tags["Echo"], expected);
    }
}

#[test]
fn a_held_pin_never_makes_the_rest_of_its_writer_republish() {
    let mut bus = Bus::default();
    let commands = tags(json!({"Drive":true}));
    bus.bind(&commands, &commands);
    let mut panel = Panel::bind(copy("Drive", "Lamp"), &mut bus, &commands);
    let lamp = bus.sensor("Lamp");
    bus.finish();
    panel.run(&mut bus, &Tags::new());
    bus.set_override("Lamp", &false.into());
    for _ in 0..3 {
        let fault: Result<(), &str> = bus.with_overrides(|bus| {
            assert_eq!(bus.samples[lamp].json(), false);
            Err("PLC fault")
        });
        assert!(fault.is_err());
        assert_eq!(bus.samples[lamp].json(), true);
        assert_eq!(bus.poll(panel.device.io.row.unwrap()), (false, false));
    }
    bus.overrides(&Tags::new());
    bus.with_overrides(|bus| assert_eq!(bus.samples[lamp].json(), true));
    assert_eq!(panel.scans(), 1);
}

#[test]
fn taking_over_a_shared_sensor_refreshes_the_previous_writers_own_image_once() {
    let mut plan = crate::tests::factory();
    plan["parts"] = json!([
        {"id":"logic","ops":copy("Drive","Sense")},
        {"id":"beam","ops":[{"kind":"presence","beam":"lens","range":2,"tag":"Sense"}]}
    ]);
    let mut world = crate::World::from_plan(plan).unwrap();
    let set = |world: &mut crate::World, msg: Value| assert!(world.control(&msg).unwrap());
    set(&mut world, json!({"type":"setDrivenTags","tags":["Drive"]}));
    set(&mut world, json!({"type":"setTags","tags":{"Drive":true}}));
    world.step().unwrap();
    assert_eq!(world.frames().next().unwrap().1.tags["Sense"], true);
    assert_eq!(world.frames().last().unwrap().1.tags["Sense"], false);

    set(
        &mut world,
        json!({"type":"setDrivenTags","tags":["Drive","Sense"]}),
    );
    // The pending PLC scan still needs the beam's last completed sample.
    let pin = world.bus.sensor("Sense");
    assert_eq!(world.bus.samples[pin].json(), false);
    set(
        &mut world,
        json!({"type":"setTags","tags":{"Drive":false,"Sense":true}}),
    );
    world.step().unwrap();
    assert_eq!(world.frames().next().unwrap().1.tags["Sense"], false);
    assert!(!world.frames().last().unwrap().1.tags.contains_key("Sense"));
    assert_eq!(world.bus.poll(0), (false, false));
}

#[test]
fn sleeping_writers_republish_in_placement_order_after_overrides() {
    let mut bus = Bus::default();
    let empty = Tags::new();
    let commands = tags(json!({"A":true, "B":false}));
    bus.bind(&commands, &commands);
    let mut first = Panel::bind(copy("A", "Shared"), &mut bus, &commands);
    let mut last = Panel::bind(copy("B", "Shared"), &mut bus, &commands);
    let shared = bus.sensor("Shared");
    bus.finish();
    for step in 0..4 {
        bus.begin_step();
        first.run(&mut bus, &empty);
        assert_eq!(bus.samples[shared].json(), true);
        last.run(&mut bus, &empty);
        assert_eq!(bus.samples[shared].json(), false);
        if step == 1 {
            bus.overrides(&tags(json!({"Shared":true})));
            bus.with_overrides(|bus| assert_eq!(bus.samples[shared].json(), true));
            assert_eq!(bus.samples[shared].json(), false);
            bus.overrides(&empty);
        }
    }
    assert_eq!((first.scans(), last.scans()), (1, 1));
}

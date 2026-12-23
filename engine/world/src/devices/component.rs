use super::*;

impl Component {
    pub(super) fn bind(
        spec: &Value,
        plan: &mut Plan,
        previous: &[Component],
        programs: &mut std::slice::Iter<'_, LogicTemplate>,
        cells: &Value,
    ) -> Result<Self, String> {
        let row = previous.len();
        let code = match key(spec, "kind") {
            "surfaceDrive" => SURFACE,
            "gripper" => GRIPPER,
            "spawner" => SOURCE,
            "presence" => PRESENCE,
            "distance" => DISTANCE,
            "loadCell" => LOAD_CELL,
            "cargoMark" => CARGO_MARK,
            "cargoMass" => CARGO_MASS,
            "contact" => CONTACT,
            "indicator" => INDICATOR,
            "logic" => LOGIC,
            "jointActuator" => JOINT,
            "positionDrive" => POSITION_DRIVE,
            "servoDrive" => SERVO_DRIVE,
            "magazine" => MAGAZINE,
            "zoneSensor" => ZONE_SENSOR,
            "zoneMark" => ZONE_MARK,
            "zoneDress" => ZONE_DRESS,
            "zoneJoin" => ZONE_JOIN,
            "zoneProduct" => ZONE_PRODUCT,
            "textMatch" => TEXT_MATCH,
            "textSource" => TEXT_SOURCE,
            "rowPose" => ROW_POSE,
            "vehicle" => VEHICLE,
            "gate" => GATE,
            "transfer" => TRANSFER,
            "curtain" => CURTAIN,
            "color" => COLOR,
            "despawner" => SINK,
            "lampBank"
                if spec["lamps"]
                    .as_array()
                    .is_some_and(|rows| rows.len() <= 32) =>
            {
                LAMP_BANK
            }
            "cylinder" => CYLINDER,
            name => return Err(format!("Unsupported native component {name}")),
        };
        let requires = if matches!(code, INDICATOR | GRIPPER | SOURCE) && spec["requires"] != -1 {
            let source = spec["requires"]
                .as_u64()
                .ok_or("Missing cylinder prerequisite")? as usize;
            if !previous.get(source).is_some_and(|op| op.code == CYLINDER) {
                return Err("Expected a preceding cylinder".into());
            }
            Some(source)
        } else {
            None
        };
        let timed = matches!(code, JOINT | CYLINDER);
        let stroke = Stroke {
            cylinder: code == CYLINDER,
            gate: code == GATE,
            timed,
            stroke: number(&spec["stroke"]),
            travel: number(&spec[if timed { "seconds" } else { "rate" }]),
            retract: number(&spec["retract"]),
        };
        plan.component_bind(
            row,
            code,
            spec["nc"] == true,
            number(&spec["range"]),
            if code == COLOR {
                number(&spec["tolerance"])
            } else if code == SOURCE {
                number(&spec["interval"])
            } else {
                stroke.stroke
            },
            0.,
            0.,
        );
        if let Some(colors) = spec["colors"].as_array() {
            for rgb in colors {
                plan.add_color(row, rgb.as_u64().ok_or("invalid color")? as u32);
            }
        }
        let field = |name| Field::from(key(spec, name));
        let op = match code {
            LOGIC => Operation::Logic(match programs.next() {
                Some(template) => template.start(plan, row)?,
                None => LogicTemplate::parse(spec)?.start(plan, row)?,
            }),
            SURFACE => Operation::Surface {
                run_from: Some(key(spec, "runFrom"))
                    .filter(|name| !name.is_empty())
                    .map(LocalPort::new),
                motor: previous.iter().filter(|c| c.code == SURFACE).count(),
                angle: Target::field(spec, "angle"),
            },
            CARGO_MARK | CARGO_MASS => Operation::Cargo(Box::new(CargoPort::new(spec)?)),
            ZONE_SENSOR | ZONE_MARK | ZONE_DRESS | ZONE_JOIN | ZONE_PRODUCT => {
                Operation::Zone(Box::new(ZonePort::new(spec)?))
            }
            TEXT_MATCH | TEXT_SOURCE => Operation::Text(Box::new(TextPort::new(spec))),
            ROW_POSE => Operation::Row(Box::new(RowPose {
                row: key(spec, "row").into(),
                index: 0,
                axes: Deserialize::deserialize(&spec["axes"])
                    .map_err(|e| format!("Row axes: {e}"))?,
                scale: number(&spec["scale"]),
                speed: Deserialize::deserialize(&spec["speed"])
                    .map_err(|e| format!("Row speeds: {e}"))?,
                grip: Deserialize::deserialize(&spec["grip"])
                    .map_err(|e| format!("Row grips: {e}"))?,
                holding: match spec["holding"][0].as_str() {
                    Some(tag) if !tag.is_empty() => (0..spec["holding"][1].as_u64().unwrap_or(0))
                        .map(|i| Field::from(format!("{tag}[{i}]")))
                        .collect(),
                    _ => Vec::new(),
                },
            })),
            VEHICLE => Operation::Vehicle(Box::new(Vehicle::new(spec)?)),
            LOAD_CELL | CONTACT => {
                let name = key(spec, "link");
                let index = cells
                    .as_array()
                    .and_then(|rows| rows.iter().position(|c| c["name"] == name))
                    .ok_or_else(|| format!("Unknown load cell {name}"))?;
                Operation::LoadCell(index)
            }
            INDICATOR | GRIPPER => Operation::Light {
                lamp: field("lamp"),
                grip: (code == GRIPPER).then(|| {
                    Box::new(Gripper {
                        link: key(spec, "gripper").into(),
                        index: Default::default(),
                        holding: field("holdingTag"),
                    })
                }),
            },
            SOURCE => Operation::Source {
                count: field("count"),
                display: Field::from("spawned"),
                configured: !key(spec, "product").is_empty(),
                run: Target::field(spec, "run"),
                batch: spec["batch"].is_object(),
                offset: <[f64; 3]>::deserialize(&spec["offset"]).map_err(|e| e.to_string())?,
            },
            SINK => Operation::Sink(Box::new(Sink {
                zone: key(spec, "zone").into(),
                only: key(spec, "only").into(),
                nc: spec["nc"] == true,
                range: number(&spec["range"]),
                output: SinkFields::new(field),
                remove: false,
                total: 0.,
                rate: 0.,
                cycle: 0.,
            })),
            LAMP_BANK => Operation::Bank(Box::new(Bank {
                initial: number(&spec["value"]),
                test: number(&spec["testSeconds"]),
                mask: number(&spec["mask"]),
                value: field("maskParam"),
                lamps: Vec::<Field>::deserialize(&spec["lamps"])
                    .map_err(|e| format!("Invalid lamp names: {e}"))?,
            })),
            PRESENCE | DISTANCE | CURTAIN | COLOR => Operation::Beam {
                mark: key(spec, "mark").into(),
                lamp: field(if code == CURTAIN { "clearLamp" } else { "lamp" }),
                curtain: (code == CURTAIN)
                    .then(|| Box::new([field("stopLamp"), field("mutingLamp")])),
            },
            POSITION_DRIVE => Operation::Position(Box::new(PositionDrive {
                axis: field("axis"),
                min: number(&spec["min"]),
                max: number(&spec["max"]),
                speed: number(&spec["speed"]),
                position: field("positionTag"),
                arrived: field("inPositionTag"),
                ends: [field("atMinTag"), field("atMaxTag")],
                command: spec["command"] == true,
                scale: spec["scale"].as_f64().unwrap_or(1.),
                target: Target::new(spec),
            })),
            SERVO_DRIVE => Operation::Servo(Box::new(ServoDrive::new(spec)?)),
            MAGAZINE => Operation::Magazine(Box::new(Stock {
                link: key(spec, "magazine").into(),
                index: 0,
                count: field("countTag"),
                empty: field("emptyTag"),
            })),
            JOINT | CYLINDER | GATE | TRANSFER => Operation::Actuator(Box::new(Actuator {
                joint: field("joint"),
                hand: field("hand"),
                nc: spec["nc"] == true,
                speed: number(&spec["speed"]),
                fpm: spec["fpm"] == true,
                report: match code {
                    JOINT => ActuatorReport::Position(field("positionTag")),
                    CYLINDER => ActuatorReport::Ends([field("homeLamp"), field("awayLamp")]),
                    TRANSFER => {
                        ActuatorReport::Speed([field("speedParam"), field("fpmSpeedParam")])
                    }
                    _ => ActuatorReport::Gate,
                },
            })),
            _ => unreachable!(),
        };
        Ok(Self {
            op,
            requires,
            code,
            stroke,
            tag: field("tag"),
            auxiliary_name: key(
                spec,
                match code {
                    SURFACE => "angle",
                    CURTAIN => "muting",
                    POSITION_DRIVE | SERVO_DRIVE => "speedTag",
                    _ => "setpoint",
                },
            )
            .into(),
            beam_name: key(spec, "beam").into(),
            on: spec["initial"] == true,
            position: f64::NAN,
            beam: BeamSlot::None,
            command: Input::default(),
            auxiliary: Input::default(),
        })
    }
}

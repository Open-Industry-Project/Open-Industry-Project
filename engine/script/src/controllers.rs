//! Specialized controllers use the same parameter and rig names on every placement.
//! Check those names before the simulation binds the Rust implementation.
use super::{Body, Compiler, Result, Token, code};
use serde_json::{Value, json};

struct Controller {
    name: &'static str,
    reactive: bool,
    fields: &'static [(&'static str, &'static str)],
    definition: &'static str,
}

const CONTROLLERS: &[Controller] = &[
    Controller {
        name: "agv",
        reactive: true,
        fields: &[
            (
                "number",
                "driveSpeed turnSpeed liftSpeed maxLiftHeight forkSpread reverseRange",
            ),
            ("in:INT", "commandTag"),
            ("in:BOOL", "executeTag forkTag"),
            ("out:BOOL", "doneTag"),
            ("numberList:4", "waypoints"),
        ],
        definition: r#"{"joints":["lift","piston","wheelLF","wheelRF","wheelLR","wheelRR"],"grippers":["gripper"],"lamps":["beacon"]}"#,
    },
    Controller {
        name: "gantry",
        reactive: false,
        fields: &[
            ("number", "frameLength frameWidth frameHeight speed accel"),
            ("boolean", "vacuumOn"),
            ("enum", "mode"),
            ("in:BOOL", "enableTag executeTag gripperTag"),
            ("in:INT", "commandTag"),
            ("in:REAL", "targetXTag targetYTag targetZTag"),
            ("out:BOOL", "doneTag faultTag"),
            ("out:REAL", "actualXTag actualYTag actualZTag"),
            ("numberList:3", "waypoints"),
        ],
        definition: r#"{"servos":["x","y","z"],"grippers":["gripper"],"lamps":["vacuumLamp"]}"#,
    },
    Controller {
        name: "robot",
        reactive: true,
        fields: &[
            (
                "number",
                "speed accel scale toolSizeX toolSizeZ cupPitchX cupPitchZ cupMarginX cupMarginZ blendDeg lineSpeed lineBlend",
            ),
            ("numberList:6", "jointSpeeds jointAccels waypoints pose"),
            ("enum", "tool"),
            ("boolean", "cupsEnabled"),
            ("in:INT", "commandTag indexTag"),
            (
                "in:BOOL",
                "executeTag resetTag enableTag stopTag gripperTag in1Tag in2Tag in3Tag in4Tag",
            ),
            (
                "out:BOOL",
                "doneTag readyTag busyTag homeTag faultTag stoppedTag out1Tag out2Tag out3Tag out4Tag",
            ),
            ("string", "waypointNames jobNames"),
            ("numberList:1", "blendWaypoints"),
            ("numberList:5", "jobs"),
            ("numberList:7", "pattern"),
            ("numberList:3", "payload"),
        ],
        definition: r#"{"joints":["j1","j2","j3","j4","j5","j6","grip"],"grippers":["gripper"],"lamps":["vacuumLamp"],"robot":{"gripper":"gripper","lamp":"vacuumLamp","tool":"eoat","gripJoint":{"name":"grip","open":0.05,"closed":-0.05}}}"#,
    },
    Controller {
        name: "camera",
        reactive: true,
        fields: &[("number", "mountHeight reach tiltDeg fovDeg resX resY fps")],
        definition: r#"{}"#,
    },
    Controller {
        name: "boxFeed",
        reactive: false,
        fields: &[
            (
                "number",
                "boxesPerMinute length width height mass turn turnSpread",
            ),
            (
                "boolean",
                "fixedRate randomColors randomSize disable keepSpacing",
            ),
            ("string", "product productSettings mixAttribute mixValues"),
            ("color", "boxColor boxColors"),
            ("enum", "release"),
            ("partRef", "conveyorId"),
            ("in:BOOL", "runTag"),
            ("out:DINT", "countTag"),
        ],
        definition: r#"{"interactive":true}"#,
    },
    Controller {
        name: "palletFeed",
        reactive: false,
        fields: &[
            ("number", "palletsPerMinute mass"),
            ("boolean", "fixedRate disable"),
            ("string", "product"),
            ("enum", "palletSize"),
            ("color", "palletColor"),
            ("partRef", "conveyorId"),
            ("in:BOOL", "runTag"),
            ("out:DINT", "countTag"),
        ],
        definition: r#"{"interactive":true}"#,
    },
    Controller {
        name: "dispenser",
        reactive: true,
        fields: &[
            (
                "number",
                "capacity stock liftSpeed forkTime standHeight mass",
            ),
            ("boolean", "autoFeed autoRefill"),
            ("color", "frameColor guardColor palletColor"),
            ("enum", "palletSize"),
            ("in:BOOL", "dispenseTag enableTag"),
            ("out:BOOL", "busyTag bayTag"),
            ("out:DINT", "countTag"),
            ("out:INT", "levelTag"),
        ],
        definition: r#"{"interactive":true,"joints":["lift","forkW","forkE"],"lamps":["ready","low"]}"#,
    },
    Controller {
        name: "button",
        reactive: true,
        fields: &[
            (
                "boolean",
                "emergencyStop momentary startPressed startStruck normallyClosed",
            ),
            ("string", "text"),
            ("color", "buttonColor"),
            ("enum", "lampSource"),
            ("out:BOOL", "tag"),
            ("in:BOOL", "lampTag"),
        ],
        definition: r#"{"interactive":true,"lamps":["cap"]}"#,
    },
    Controller {
        name: "wrapper",
        reactive: false,
        fields: &[
            (
                "number",
                "rpm overlap liftSpeed baseTurns topTurns standHeight",
            ),
            ("boolean", "autoWrap showBeam"),
            ("color", "frameColor armColor"),
            ("in:BOOL", "startTag enableTag"),
            ("out:BOOL", "busyTag doneTag inPositionTag"),
        ],
        definition: r#"{"interactive":true,"joints":["arm","lift"],"lamps":["beacon"]}"#,
    },
    Controller {
        name: "scanner",
        reactive: false,
        fields: &[
            ("number", "width surfaceHeight clearance readDepth"),
            ("string", "codeMark"),
            ("boolean", "showBeam"),
            ("color", "beamColor"),
            ("out:BOOL", "readTag"),
            ("out:DINT", "countTag codeTag"),
            ("out:STRING", "labelTag"),
        ],
        definition: r#"{"lamps":["read","scan"]}"#,
    },
    Controller {
        name: "turntable",
        reactive: false,
        fields: &[
            (
                "number",
                "width standHeight speedFpm speed deckAngleDeg rotationSpeedDeg",
            ),
            ("boolean", "fpmUnits"),
            ("in:REAL", "angleTag speedTag speedFpmTag"),
            ("out:BOOL", "doneTag"),
            ("in:BOOL", "enableTag"),
        ],
        definition: r#"{"joints":["rotate"],"grippers":["deck"]}"#,
    },
    Controller {
        name: "flex",
        reactive: true,
        fields: &[
            ("numberList:2", "points"),
            ("number", "length width standHeight speedFpm speed meterGap"),
            (
                "boolean",
                "infeedBrakes dischargeBrakes sideGuides fpmUnits accumulate showBeam",
            ),
            ("in:REAL", "speedTag speedFpmTag"),
            ("in:BOOL", "runTag releaseTag"),
            ("out:BOOL", "fullTag"),
        ],
        definition: r#"{"joints":["h0","h1","h2","h3","h4","h5","h6","h7","h8","h9","h10","h11","h12","h13","h14","h15"]}"#,
    },
];

impl Controller {
    fn signature(&self) -> impl Iterator<Item = (&'static str, &'static str)> {
        self.fields
            .iter()
            .flat_map(|(ty, fields)| fields.split_ascii_whitespace().map(move |key| (key, *ty)))
    }

    fn binding(&self) -> Value {
        let definition: Value = serde_json::from_str(self.definition).unwrap();
        json!({"kind": self.name, "reactive": self.reactive, "definition":definition})
    }
}

pub(super) fn capabilities() -> Value {
    let mut out = json!({});
    for c in CONTROLLERS {
        let mut binding = c.binding();
        binding["params"] = c
            .signature()
            .map(|(k, v)| (k.to_string(), Value::from(v)))
            .collect::<serde_json::Map<_, _>>()
            .into();
        out[c.name] = binding;
    }
    out
}

impl Compiler<'_> {
    pub(super) fn matches_param(&self, name: &str, ty: &str) -> bool {
        self.params.get(name).is_some_and(|spec| {
            if let Some((kind, value)) = ty.split_once(':') {
                if kind == "numberList" {
                    spec["type"] == kind && spec["arity"].as_f64() == value.parse::<f64>().ok()
                } else {
                    spec["type"] == "tag" && spec["dir"] == kind && spec["stType"] == value
                }
            } else {
                spec["type"] == ty
            }
        })
    }

    pub(super) fn controller(&self, at: Token, script: &Body) -> Result<Value> {
        let Some(controller) = CONTROLLERS.iter().find(|c| c.name == at.text) else {
            return Err(at.error(
                code::UNKNOWN_NAME,
                format!("Unknown controller '{}'", at.text),
            ));
        };
        if script.passive.is_some()
            || script.logic.is_some()
            || !script.devices.is_empty()
            || !script.writes.is_empty()
            || !script.joints.is_empty()
            || !script.lamps.is_empty()
        {
            return Err(at.error(
                code::INVALID_TARGET,
                "A controller owns the part's behavior",
            ));
        }
        for (name, ty) in controller.signature() {
            if !self.matches_param(name, ty) {
                return Err(at.error(
                    code::TYPE_MISMATCH,
                    format!("Controller '{}' requires {name} ({ty})", at.text),
                ));
            }
        }
        for port in &script.ports {
            if self.params[port.text].get("length").is_some() {
                return Err(port.error(
                    code::TYPE_MISMATCH,
                    "A catalog controller expects scalar ports",
                ));
            }
            if !controller.signature().any(|(name, _)| port.text == name) {
                return Err(port.error(
                    code::INVALID_TARGET,
                    format!("Controller '{}' has no port '{}'", at.text, port.text),
                ));
            }
        }
        if matches!(at.text, "agv" | "gantry")
            && self.params["waypoints"]["default"]
                .as_array()
                .is_none_or(Vec::is_empty)
        {
            return Err(at.error(code::INVALID_VALUE, "Provide at least one default waypoint"));
        }
        Ok(controller.binding())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compile;

    fn script(body: &str) -> Value {
        let source = format!("oip Fixture {{ {body} }}");
        serde_json::from_str(&compile(&source)).unwrap()
    }

    #[test]
    fn a_controller_is_a_closed_interface() {
        let camera = r#"
            param mountHeight: number = 3;
            param reach: number = 1;
            param tiltDeg: number = 35;
            param fovDeg: number = 60;
            param resX: number = 800;
            param resY: number = 600;
            param fps: number = 30;
            controller camera;
        "#;
        let compiled = script(camera);
        assert_eq!(compiled["controller"]["kind"], "camera");
        assert_eq!(compiled["controller"]["reactive"], true);
        assert_eq!(
            script(&camera.replace("tiltDeg", "rotation"))["code"],
            code::TYPE_MISMATCH
        );
        assert_eq!(
            script(&camera.replace("number = 35", "bool = true"))["code"],
            code::TYPE_MISMATCH
        );
        for extra in [
            "passive;",
            "state x: number = 3;",
            "output result: bool = \"Result\";",
            "input arbitrary: bool = \"Tag\";",
        ] {
            let result = script(&format!("{camera} {extra}"));
            assert_eq!(result["code"], code::INVALID_TARGET, "{result}");
        }
        assert_eq!(script("controller other;")["code"], code::UNKNOWN_NAME);
        assert_eq!(
            script("controller camera; controller robot;")["code"],
            code::DUPLICATE
        );
        assert_eq!(
            script("output label: string = \"Label\"; write label = 0;")["code"],
            code::TYPE_MISMATCH
        );
    }

    #[test]
    fn drawing_names_and_parameters_are_checked_at_compile_time() {
        assert_eq!(
            script("drawing laserSensor; passive;")["drawing"],
            "laserSensor"
        );
        for (declaration, code) in [
            ("drawing unknownMesh; passive;", code::UNKNOWN_NAME),
            ("drawing beltConveyor; passive;", code::TYPE_MISMATCH),
            (
                "drawing laserSensor; drawing laserSensor; passive;",
                code::DUPLICATE,
            ),
            ("drawing \"file.js\"; passive;", code::SYNTAX),
        ] {
            let error = script(declaration);
            assert_eq!(error["code"], code, "{error}");
            assert_eq!(error["line"], 1);
            assert!(error["column"].as_u64().unwrap() > 1);
        }
    }
}

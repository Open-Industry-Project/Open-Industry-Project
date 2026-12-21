//! The compiler and the authoring tools read the same SDK field definitions.
use serde_json::{Value, json};

pub(super) struct Field {
    pub name: &'static str,
    pub ty: Type,
    pub required: bool,
}

#[derive(Clone, Copy)]
pub(super) enum Type {
    Rig,
    Name,
    Lamps,
    Tag(&'static str, &'static str),
    From(&'static str),
    Param(&'static str),
    PositiveParam,
    RangeParam,
    Choice(&'static [&'static str]),
    Number,
    Positive,
    Offset,
    Stroke,
    Object(&'static [Field]),
    List(&'static [Field]),
}
use Type::*;

const fn req(name: &'static str, ty: Type) -> Field {
    Field {
        name,
        ty,
        required: true,
    }
}

const fn opt(name: &'static str, ty: Type) -> Field {
    Field {
        name,
        ty,
        required: false,
    }
}

const NUM: Type = Param("number");
const BOOL: Type = Param("boolean");
const COMMAND: Type = Tag("in", "BOOL");
const SETPOINT: Type = Tag("in", "REAL");
const BIT: Type = Tag("out", "BOOL");
const REAL: Type = Tag("out", "REAL");
const INT: Type = Tag("out", "INT");
pub(super) const SCALAR: &str = "BOOL/INT/DINT/REAL";

pub(super) fn scalar(st: &str) -> bool {
    matches!(st, "BOOL" | "INT" | "DINT" | "REAL")
}

// Read and write the same scalar. Both compilers enforce a complete
// enable/value pair so an absent field cannot silently write zero.
pub(super) fn cargo_write(c: &Value) -> Result<(), &'static str> {
    let external = c.get("valueTagParam").is_some();
    let local = c.get("valueFrom").is_some();
    if external != c.get("enableTagParam").is_some()
        || local != c.get("enableFrom").is_some()
        || external && local
    {
        return Err(
            "Supply enableTagParam and valueTagParam together, or enableFrom and valueFrom",
        );
    }
    Ok(())
}

pub(super) const UNIT: &[Field] = &[
    opt("joinWhen", BOOL),
    opt("pieces", Object(&[req("pallet", Name), req("case", Name)])),
    opt(
        "dress",
        List(&[
            req("id", Name),
            req("material", Name),
            opt("when", BOOL),
            opt("colorParam", Param("color")),
            opt("opacityParam", NUM),
        ]),
    ),
];

pub(super) const EXTENT: &[Field] = &[
    req("endParam", NUM),
    opt("startParam", NUM),
    opt("startOffset", Number),
];

const DRIVE_FPM: &[Field] = &[
    req("enabledParam", BOOL),
    req("speedParam", NUM),
    opt("setpointTagParam", SETPOINT),
    opt("ratedSpeedParam", NUM),
];
const TRANSFER_FPM: &[Field] = &[
    req("enabledParam", BOOL),
    req("speedParam", NUM),
    opt("setpointTagParam", SETPOINT),
];

const KINDS: &[(&str, &[Field])] = &[
    (
        "surfaceDrive",
        &[
            opt("surface", Choice(&["linear", "roller", "arc"])),
            opt("skewParam", NUM),
            opt("innerRadiusParam", NUM),
            opt("widthParam", NUM),
            req("speedParam", NUM),
            opt("setpointTagParam", SETPOINT),
            opt("ratedSpeedParam", NUM),
            opt("fpm", Object(DRIVE_FPM)),
            opt("accelTimeParam", NUM),
            opt("decelTimeParam", NUM),
            opt("runTagParam", COMMAND),
            opt("runFrom", From("BOOL")),
            opt("runningTagParam", BIT),
            opt("velocityTagParam", REAL),
            opt("reverseParam", BOOL),
        ],
    ),
    (
        "encoder",
        &[
            opt("distanceTagParam", REAL),
            opt("pulseTagParam", BIT),
            opt("pitchParam", NUM),
            opt("pitchUnit", Choice(&["m", "in"])),
        ],
    ),
    ("loadCell", &[req("link", Rig), req("tagParam", REAL)]),
    ("contact", &[req("link", Rig), req("tagParam", BIT)]),
    (
        "cargoMark",
        &[
            req("beam", Rig),
            req("markParam", Param("string")),
            req("tagParam", Tag("out", SCALAR)),
            opt("validTagParam", BIT),
            opt("enableTagParam", COMMAND),
            opt("valueTagParam", Tag("in", SCALAR)),
            opt("enableFrom", From("BOOL")),
            opt("valueFrom", From(SCALAR)),
        ],
    ),
    (
        "cargoMass",
        &[
            req("beam", Rig),
            req("tagParam", REAL),
            opt("validTagParam", BIT),
            opt("enableTagParam", COMMAND),
            opt("valueTagParam", SETPOINT),
            opt("enableFrom", From("BOOL")),
            opt("valueFrom", From("REAL")),
        ],
    ),
    (
        "presence",
        &[
            req("beam", Rig),
            req("rangeParam", RangeParam),
            req("tagParam", BIT),
            opt("lamp", Rig),
            opt("normallyClosedParam", BOOL),
            opt("markParam", Param("string")),
        ],
    ),
    (
        "distance",
        &[
            req("beam", Rig),
            req("rangeParam", RangeParam),
            req("tagParam", REAL),
            opt("lamp", Rig),
        ],
    ),
    (
        "color",
        &[
            req("beam", Rig),
            req("rangeParam", RangeParam),
            req("tagParam", INT),
            req("lamp", Rig),
            req("colorsParam", Param("color")),
            req("toleranceParam", NUM),
        ],
    ),
    (
        "curtain",
        &[
            req("beam", Rig),
            req("rangeParam", RangeParam),
            req("tagParam", BIT),
            req("mutingTagParam", COMMAND),
            req("clearLamp", Rig),
            req("stopLamp", Rig),
            req("mutingLamp", Rig),
        ],
    ),
    (
        "jointActuator",
        &[
            req("joint", Rig),
            req("tagParam", COMMAND),
            req("travelSeconds", Positive),
            req("stroke", Stroke),
            opt("activeParam", BOOL),
            opt("positionTagParam", REAL),
        ],
    ),
    (
        "positionDrive",
        &[
            req("joint", Rig),
            req("speedParam", PositiveParam),
            req("min", Number),
            req("max", Number),
            opt("targetTagParam", SETPOINT),
            opt("targetFrom", From("REAL")),
            opt("positionTagParam", REAL),
            opt("inPositionTagParam", BIT),
        ],
    ),
    (
        "gate",
        &[
            req("joint", Rig),
            req("tagParam", BIT),
            req("activeParam", BOOL),
            req("angleParam", NUM),
            req("speedParam", NUM),
            opt("normallyClosedParam", BOOL),
        ],
    ),
    (
        "transfer",
        &[
            req("joint", Rig),
            req("tagParam", COMMAND),
            req("activeParam", BOOL),
            req("stroke", Positive),
            req("timeParam", NUM),
            req("speedParam", NUM),
            opt("setpointTagParam", SETPOINT),
            opt("fpm", Object(TRANSFER_FPM)),
        ],
    ),
    (
        "cylinder",
        &[
            req("joint", Rig),
            req("tagParam", COMMAND),
            req("strokeParam", PositiveParam),
            req("extendTimeParam", PositiveParam),
            opt("retractTimeParam", PositiveParam),
            opt("activeParam", BOOL),
            opt("homeLamp", Rig),
            opt("awayLamp", Rig),
        ],
    ),
    (
        "gripper",
        &[
            req("gripper", Rig),
            req("tagParam", COMMAND),
            opt("holdingTagParam", BIT),
            opt("whenExtended", Rig),
            opt("lamp", Rig),
        ],
    ),
    (
        "indicator",
        &[
            req("tagParam", COMMAND),
            req("lamp", Rig),
            opt("whenExtended", Rig),
        ],
    ),
    (
        "lampBank",
        &[
            req("lamps", Lamps),
            req("tagParam", Tag("in", "INT")),
            req("maskParam", Param("number")),
            opt("countParam", Param("number")),
            opt("testSeconds", Positive),
        ],
    ),
    (
        "spawner",
        &[
            req("productParam", Param("string")),
            req("intervalParam", PositiveParam),
            req("offset", Offset),
            opt("runTagParam", COMMAND),
            opt("countTagParam", INT),
            opt("whenExtended", Rig),
        ],
    ),
    (
        "despawner",
        &[
            req("zone", Rig),
            opt("blockTagParam", COMMAND),
            opt("countOnlyParam", Param("string")),
            opt("countTagParam", INT),
            opt("rateTagParam", REAL),
            opt("cycleTagParam", REAL),
        ],
    ),
];

pub(super) fn fields(kind: &str) -> Option<&'static [Field]> {
    KINDS
        .iter()
        .find_map(|&(name, fields)| (kind == name).then_some(fields))
}

fn describe(ty: Type) -> Value {
    match ty {
        Rig => json!("rig name"),
        Name => json!("nonempty string"),
        Lamps => json!("array of 1 to 16 lamp names, low bit first"),
        Tag(dir, st) => json!(format!("{dir} {st} port")),
        From(ty) => json!(format!("local {ty} output from the preceding step")),
        Param("boolean") => json!("bool parameter"),
        Param(kind) => json!(format!("{kind} parameter")),
        PositiveParam => json!("positive number parameter"),
        RangeParam => json!("nonnegative number parameter"),
        Choice(options) => json!({"oneOf": options}),
        Number => json!("number"),
        Positive => json!("positive number"),
        Offset => json!("[x, y, z] in metres"),
        Stroke => json!({"oneOf": ["number", describe_fields(EXTENT)]}),
        Object(fields) => describe_fields(fields),
        List(fields) => json!([describe_fields(fields)]),
    }
}

pub(super) fn describe_fields(fields: &[Field]) -> Value {
    let mut result = json!({"required": {}, "optional": {}});
    for field in fields {
        let group = if field.required {
            "required"
        } else {
            "optional"
        };
        result[group][field.name] = describe(field.ty);
    }
    result
}

pub(super) fn kinds() -> Value {
    KINDS
        .iter()
        .map(|&(name, fields)| (name, describe_fields(fields)))
        .collect()
}

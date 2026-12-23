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
    /// An array output of the script.
    Row(&'static str),
    /// A scalar output of the script, read after the script has run.
    Now(&'static str),
    /// An array output that the component writes.
    Cells(&'static str),
    Param(&'static str),
    /// A record from another part's parameter names to this part's parameters.
    Settings,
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

/// Parameter types a product's own parameter can take its value from.
pub(super) fn setting(ty: &str) -> bool {
    matches!(ty, "number" | "boolean" | "string" | "enum" | "color")
}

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

/// Every zone effect has one switch and at most one value, so a missing
/// field cannot act on cargo unasked.
pub(super) fn zone(kind: &str, c: &Value) -> Result<(), &'static str> {
    let count = |keys: &[&str]| keys.iter().filter(|key| c.get(**key).is_some()).count();
    if kind == "zoneSensor" {
        if count(&["countTagParam", "presentTagParam", "ageTagParam"]) == 0 {
            return Err("A zoneSensor needs countTagParam, presentTagParam or ageTagParam");
        }
        // Both runtimes keep a zone's totals by product, by kind and by mark,
        // and the ages of the first two.
        if count(&["productParam", "cargo", "markParam"]) > 1 {
            return Err("Choose at most one of productParam, cargo and markParam");
        }
        if c.get("markParam").is_some() && c.get("ageTagParam").is_some() {
            return Err("ageTagParam cannot be used with markParam");
        }
        return Ok(());
    }
    if count(&["enableTagParam", "enableFrom"]) != 1 {
        return Err("Choose exactly one of enableTagParam and enableFrom");
    }
    if count(&["valueTagParam", "valueFrom", "textParam"]) > 1 {
        return Err("Choose at most one of valueTagParam, valueFrom and textParam");
    }
    if count(&["topTagParam", "topFrom"]) > 1 {
        return Err("Choose at most one of topTagParam and topFrom");
    }
    if c.get("rollLink").is_some() != c.get("rollHeight").is_some()
        || c.get("rollOffset").is_some() && c.get("rollLink").is_none()
    {
        return Err("Supply rollLink and rollHeight together. rollOffset needs both");
    }
    Ok(())
}

/// Text components name what they compare or send, so none can be silent.
pub(super) fn text(kind: &str, c: &Value) -> Result<(), &'static str> {
    let has = |key: &str| c.get(key).is_some();
    if kind == "textMatch" {
        if !["matchTagParam", "indexTagParam", "lengthTagParam"]
            .iter()
            .any(|key| has(key))
        {
            return Err("A textMatch needs matchTagParam, indexTagParam or lengthTagParam");
        }
        if (has("matchTagParam") || has("indexTagParam")) != has("textParam") {
            return Err("matchTagParam and indexTagParam need textParam to compare with");
        }
        return Ok(());
    }
    if !["textParam", "textTagParam", "beam", "numberFrom"]
        .iter()
        .any(|key| has(key))
    {
        return Err("A textSource needs textParam, textTagParam, beam or numberFrom");
    }
    if has("beam") != has("markParam") {
        return Err("Supply beam and markParam together");
    }
    if has("indexFrom") && !has("textParam") {
        return Err("indexFrom picks from the list in textParam");
    }
    if has("digits") && !has("numberFrom") {
        return Err("digits needs numberFrom");
    }
    if has("enableTagParam") && has("enableFrom") {
        return Err("Choose at most one of enableTagParam and enableFrom");
    }
    Ok(())
}

pub(super) const AXES: [&str; 6] = ["xFrom", "yFrom", "zFrom", "rxFrom", "ryFrom", "rzFrom"];

pub(super) fn row(c: &Value) -> Result<(), &'static str> {
    let has = |key: &str| c.get(key).is_some();
    if !AXES.iter().any(|key| has(key)) && !has("speedFrom") && !has("gripFrom") {
        return Err(
            "A rowPose needs at least one of xFrom, yFrom, zFrom, rxFrom, ryFrom, rzFrom, speedFrom and gripFrom",
        );
    }
    if has("holdingTagParam") && !has("gripFrom") {
        return Err("holdingTagParam needs gripFrom");
    }
    if c.get("unit").is_some() && AXES[3..].iter().all(|key| c.get(*key).is_none()) {
        return Err("unit needs rxFrom, ryFrom or rzFrom");
    }
    Ok(())
}

/// A vehicle takes its speeds from the script, or a point to steer to.
pub(super) fn vehicle(c: &Value) -> Result<(), &'static str> {
    let count = |keys: &[&str]| keys.iter().filter(|key| c.get(**key).is_some()).count();
    let speeds = count(&["forwardFrom", "turnFrom"]);
    let point = count(&["xFrom", "zFrom", "speedParam", "turnRateParam"]);
    if (speeds, point) != (2, 0) && (speeds, point) != (0, 4) {
        return Err(
            "A vehicle needs forwardFrom and turnFrom, or xFrom, zFrom, speedParam and turnRateParam",
        );
    }
    Ok(())
}

/// A drive for one deck runs along it, or at an angle to it.
pub(super) fn deck(c: &Value) -> Result<(), &'static str> {
    let has = |key: &str| c.get(key).is_some();
    if has("deck") && c["surface"] == "roller" {
        return Err(
            "A drive with a deck takes angleTagParam or angleFrom instead of a roller surface",
        );
    }
    if (has("angleTagParam") || has("angleFrom")) && (!has("deck") || c["surface"] == "arc") {
        return Err("angleTagParam and angleFrom need a linear drive with a deck");
    }
    if has("angleTagParam") && has("angleFrom") {
        return Err("Choose at most one of angleTagParam and angleFrom");
    }
    Ok(())
}

/// Rules a field table cannot express. The compiler and the binder both apply them.
pub(super) fn motion(kind: &str, c: &Value) -> Result<(), &'static str> {
    let has = |key: &str| c.get(key).is_some();
    let targets = [
        "targetTagParam",
        "targetFrom",
        "commandTagParam",
        "runTagParam",
    ]
    .iter()
    .filter(|key| has(key))
    .count();
    if kind == "positionDrive" {
        if targets != 1 {
            return Err("Choose exactly one of targetTagParam, targetFrom and commandTagParam");
        }
        if has("speedParam") == has("travelTimeParam") {
            return Err("Choose exactly one of speedParam and travelTimeParam");
        }
        let limit = |key: &str| c[key].as_f64().unwrap_or(f64::NAN);
        if !matches!(
            limit("min").partial_cmp(&limit("max")),
            Some(std::cmp::Ordering::Less)
        ) {
            return Err("Position limits need a min below max");
        }
    } else {
        if targets != 1 {
            return Err("Choose exactly one of runTagParam, targetTagParam and targetFrom");
        }
        if has("runTagParam") {
            if ["positionTagParam", "inPositionTagParam", "unit"]
                .iter()
                .any(|key| has(key))
            {
                return Err("A servoDrive with runTagParam reports atSpeedTagParam only");
            }
        } else if has("atSpeedTagParam") {
            return Err("atSpeedTagParam needs runTagParam");
        }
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
            opt("deck", Rig),
            opt("angleTagParam", SETPOINT),
            opt("angleFrom", From("REAL")),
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
            opt("speedParam", PositiveParam),
            opt("travelTimeParam", PositiveParam),
            opt("speedTagParam", SETPOINT),
            req("min", Number),
            req("max", Number),
            opt("unit", Choice(&["deg"])),
            opt("commandTagParam", COMMAND),
            opt("targetTagParam", SETPOINT),
            opt("targetFrom", From("REAL")),
            opt("positionTagParam", REAL),
            opt("inPositionTagParam", BIT),
            opt("atMinTagParam", BIT),
            opt("atMaxTagParam", BIT),
        ],
    ),
    (
        "servoDrive",
        &[
            req("servo", Rig),
            req("speedParam", NUM),
            opt("speedTagParam", SETPOINT),
            opt("speedUnit", Choice(&["rpm"])),
            opt("unit", Choice(&["deg"])),
            opt("runTagParam", COMMAND),
            opt("atSpeedTagParam", BIT),
            opt("targetTagParam", SETPOINT),
            opt("targetFrom", From("REAL")),
            opt("positionTagParam", REAL),
            opt("inPositionTagParam", BIT),
        ],
    ),
    (
        "magazine",
        &[
            req("magazine", Rig),
            req("dispenseTagParam", COMMAND),
            opt("countTagParam", INT),
            opt("emptyTagParam", BIT),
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
            opt("offsetTo", Choice(&["center", "underside"])),
            opt("productParams", Settings),
            opt("areaLengthParam", NUM),
            opt("areaWidthParam", NUM),
            opt("perReleaseParam", NUM),
            opt("arrangement", Choice(&["grid", "scattered"])),
            opt("tumbleParam", BOOL),
            opt("runTagParam", COMMAND),
            opt("runFrom", From("BOOL")),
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
    (
        "zoneSensor",
        &[
            req("zone", Rig),
            opt("productParam", Param("string")),
            opt("cargo", Choice(&["box", "pallet", "tote"])),
            opt("markParam", Param("string")),
            opt("countTagParam", INT),
            opt("presentTagParam", BIT),
            opt("ageTagParam", REAL),
        ],
    ),
    (
        "zoneMark",
        &[
            req("zone", Rig),
            req("markParam", Param("string")),
            opt("enableTagParam", COMMAND),
            opt("enableFrom", From("BOOL")),
            opt("valueTagParam", Tag("in", SCALAR)),
            opt("valueFrom", From(SCALAR)),
            opt("textParam", Param("string")),
        ],
    ),
    (
        "zoneDress",
        &[
            req("zone", Rig),
            req("material", Name),
            opt("id", Name),
            opt("opacityParam", NUM),
            opt("enableTagParam", COMMAND),
            opt("enableFrom", From("BOOL")),
            opt("topTagParam", SETPOINT),
            opt("topFrom", From("REAL")),
            opt("rollLink", Rig),
            opt("rollHeight", Positive),
            opt("rollOffset", Offset),
        ],
    ),
    (
        "zoneJoin",
        &[
            req("zone", Rig),
            opt("enableTagParam", COMMAND),
            opt("enableFrom", From("BOOL")),
        ],
    ),
    (
        "zoneProduct",
        &[
            req("zone", Rig),
            req("productParam", Param("string")),
            opt("enableTagParam", COMMAND),
            opt("enableFrom", From("BOOL")),
        ],
    ),
    (
        "textMatch",
        &[
            req("tagParam", Tag("in", "STRING")),
            opt("textParam", Param("string")),
            opt("compare", Choice(&["exact", "prefix", "contains"])),
            opt("matchTagParam", BIT),
            opt("indexTagParam", INT),
            opt("lengthTagParam", INT),
        ],
    ),
    (
        "textSource",
        &[
            req("tagParam", Tag("out", "STRING")),
            opt("textParam", Param("string")),
            opt("indexFrom", From("INT")),
            opt("textTagParam", Tag("in", "STRING")),
            opt("beam", Rig),
            opt("markParam", Param("string")),
            opt("numberFrom", From("DINT")),
            opt("digits", Positive),
            opt("enableTagParam", COMMAND),
            opt("enableFrom", From("BOOL")),
        ],
    ),
    (
        "rowPose",
        &[
            req("row", Rig),
            opt("xFrom", Row("REAL")),
            opt("yFrom", Row("REAL")),
            opt("zFrom", Row("REAL")),
            opt("rxFrom", Row("REAL")),
            opt("ryFrom", Row("REAL")),
            opt("rzFrom", Row("REAL")),
            opt("unit", Choice(&["deg"])),
            opt("speedFrom", Row("REAL")),
            opt("gripFrom", Row("BOOL")),
            opt("holdingTagParam", Cells("BOOL")),
        ],
    ),
    (
        "vehicle",
        &[
            opt("forwardFrom", Now("REAL")),
            opt("turnFrom", Now("REAL")),
            opt("xFrom", Now("REAL")),
            opt("zFrom", Now("REAL")),
            opt("speedParam", NUM),
            opt("turnRateParam", NUM),
            opt("unit", Choice(&["deg"])),
            opt("xTagParam", REAL),
            opt("zTagParam", REAL),
            opt("headingTagParam", REAL),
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
        Row(ty) => json!(format!("local {ty} array output, one element per item")),
        Now(ty) => json!(format!(
            "local {ty} output, read on the step that writes it"
        )),
        Cells(ty) => json!(format!("out {ty} array port, one element per item")),
        Param("boolean") => json!("bool parameter"),
        Param(kind) => json!(format!("{kind} parameter")),
        Settings => json!({"<product parameter>": "parameter of this part"}),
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

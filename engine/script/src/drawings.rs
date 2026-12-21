//! The catalog parts whose drawing a script can name, with the parameters that each one reads.
//! A script selects a fixed operation. It cannot supply a path or executable code.
use super::{Compiler, Result, Token, code};
use serde_json::{Value, json};

type Drawing = (&'static str, &'static [(&'static str, &'static str)]);

const DRAWINGS: &[Drawing] = &[
    (
        "barcodeScanner",
        &[
            ("number", "width surfaceHeight clearance"),
            ("color", "beamColor"),
        ],
    ),
    (
        "beltConveyor",
        &[
            ("numberList:2", "segments"),
            (
                "number",
                "width height standHeight guardHeight tailLegOffset tailLegClearance headLegOffset headLegClearance legSpacing exclusionStart exclusionEnd",
            ),
            ("enum", "beltTexture"),
            (
                "boolean",
                "frameRails leftGuard rightGuard legs tailLeg headLeg middleLegs",
            ),
            (
                "numberList:3",
                "guardOpenings guardHoles guardMitres railCuts guardExtents legRests",
            ),
        ],
    ),
    (
        "bladeStop",
        &[("number", "width raiseHeight airPressureHeight")],
    ),
    (
        "bollards",
        &[
            ("number", "count spacing height radius"),
            ("color", "color"),
        ],
    ),
    ("chainTransfer", &[("number", "chains distance laneLength")]),
    ("colorSensor", &[]),
    (
        "curvedConveyor",
        &[
            (
                "number",
                "innerRadius width height sweepDeg guardHeight standHeight",
            ),
            ("boolean", "reverse innerGuard outerGuard"),
            ("numberList:3", "guardHoles"),
        ],
    ),
    (
        "curvedRoller",
        &[
            (
                "number",
                "innerRadius width frameHeight sweepDeg speed guardHeight standHeight",
            ),
            ("boolean", "reverse innerGuard outerGuard"),
            ("numberList:3", "guardHoles"),
        ],
    ),
    ("diffuseSensor", &[("number", "maxRange"), ("enum", "mode")]),
    ("diverter", &[("number", "divertDistance standHeight")]),
    (
        "fence",
        &[
            ("number", "length height"),
            ("color", "postColor meshColor"),
            ("boolean", "omitPostStart omitPostEnd"),
        ],
    ),
    (
        "flexConveyor",
        &[
            ("numberList:2", "points"),
            ("number", "length width standHeight"),
            ("boolean", "sideGuides accumulate"),
        ],
    ),
    (
        "floorMarking",
        &[
            ("number", "length width stripeSize borderWidth"),
            ("enum", "style"),
            ("color", "primaryColor secondaryColor"),
        ],
    ),
    ("laserSensor", &[]),
    (
        "lightCurtain",
        &[("number", "width fieldBottom fieldHeight")],
    ),
    (
        "palletDispenser",
        &[
            ("number", "standHeight"),
            ("color", "frameColor guardColor"),
            ("enum", "palletSize"),
        ],
    ),
    (
        "platform",
        &[
            ("number", "length width height"),
            ("color", "color"),
            ("boolean", "showSupports"),
        ],
    ),
    (
        "pushButton",
        &[("boolean", "emergencyStop"), ("color", "buttonColor")],
    ),
    (
        "rack",
        &[
            (
                "number",
                "length depth numShelves shelfSpacing poleInterval",
            ),
            ("boolean", "enableAutoPoles locationLabels"),
            ("color", "shelfColor frameColor"),
        ],
    ),
    ("rollerConveyor", &[("number", "length width speed skew")]),
    (
        "safetyGate",
        &[
            ("number", "length"),
            ("color", "postColor meshColor handleColor"),
            ("boolean", "omitPostStart omitPostEnd"),
        ],
    ),
    (
        "shape",
        &[
            ("enum", "shape"),
            ("number", "length width height sides"),
            ("color", "color"),
            ("boolean", "solid"),
        ],
    ),
    (
        "spurConveyor",
        &[
            (
                "number",
                "length width height angleFrontDeg angleBackDeg conveyorCount guardHeight standHeight",
            ),
            ("enum", "beltTexture"),
            ("boolean", "leftGuard rightGuard"),
            (
                "numberList:3",
                "guardHoles guardExtents guardMitres guardGaps railCuts",
            ),
        ],
    ),
    (
        "spurRollerConveyor",
        &[
            (
                "number",
                "length width frameHeight speed angleFrontDeg angleBackDeg guardHeight standHeight",
            ),
            ("enum", "rollerClass"),
            ("boolean", "leftGuard rightGuard"),
            (
                "numberList:3",
                "guardHoles guardExtents guardMitres guardGaps railCuts",
            ),
        ],
    ),
    (
        "stairs",
        &[
            ("number", "numSteps width"),
            ("boolean", "showHandrails"),
            ("color", "color railColor"),
        ],
    ),
    (
        "stretchWrapper",
        &[("number", "standHeight"), ("color", "frameColor armColor")],
    ),
    (
        "turntableConveyor",
        &[("number", "width standHeight speed")],
    ),
];

pub(super) fn capabilities() -> Value {
    let mut out = json!({});
    for &(name, fields) in DRAWINGS {
        let mut params = json!({});
        for &(ty, keys) in fields {
            for key in keys.split_ascii_whitespace() {
                params[key] = json!(ty);
            }
        }
        out[name] = params;
    }
    out
}

impl Compiler<'_> {
    pub(super) fn drawing(&self, at: Token) -> Result<Value> {
        let Some((_, fields)) = DRAWINGS.iter().find(|(name, _)| *name == at.text) else {
            return Err(at.error(code::UNKNOWN_NAME, format!("Unknown drawing '{}'", at.text)));
        };
        for &(ty, keys) in *fields {
            for name in keys.split_ascii_whitespace() {
                if !self.matches_param(name, ty) {
                    return Err(at.error(
                        code::TYPE_MISMATCH,
                        format!("Drawing '{}' requires {name} ({ty})", at.text),
                    ));
                }
            }
        }
        Ok(json!(at.text))
    }
}

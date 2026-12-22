//! The compiler and its callers use the same limits, operator groups and type names.
use super::{BOOL, NUMBER, PORT_TYPES, encode, expr, lex};
use serde_json::json;
use std::collections::BTreeMap;

pub(super) mod limits {
    pub const SOURCE_BYTES: usize = 4 * 1024 * 1024;
    pub const TOKENS: usize = 1 << 20;
    pub const DEPTH: u8 = 32;
    pub const INPUTS: usize = 1 << 20;
    pub const MIN_OUTPUTS: usize = 1;
    pub const OUTPUTS: usize = 1 << 20;
    pub const MODES: usize = 64;
    pub const FIELDS: usize = 1 << 20;
    pub const FIELD_BYTES: usize = 32 << 20;
    pub const INSTRUCTIONS: usize = 1 << 20;
    pub const REGISTERS: usize = 1 << 20;
    pub const SCAN_WORK: usize = 1 << 24;
    pub const DRAW_INSTRUCTIONS: usize = 4096;
    pub const DRAW_DEPTH: usize = 12;
    pub const VALUE_SLOTS: usize = 1 << 20;
    pub const DRAW_VALUE_SLOTS: usize = 128;
    pub const TYPE_DEPTH: usize = 8;
    pub const ARGUMENTS: usize = 16;
    pub const FUNCTION_LOCALS: usize = 64;
    pub const CALL_DEPTH: usize = 8;
    pub const LOOP_DEPTH: usize = 8;
    pub const ITERATIONS: usize = 1 << 20;
    pub const EXPANSION: usize = 1 << 24;
    pub const COMPONENTS: usize = 64;
    pub const LINKS: usize = 64;
    pub const COPIES: usize = 256;
}

pub(super) mod code {
    pub const SYNTAX: &str = "syntax";
    pub const LIMIT: &str = "limit";
    pub const UNKNOWN_NAME: &str = "unknown_name";
    pub const RESERVED_NAME: &str = "reserved_name";
    pub const DUPLICATE: &str = "duplicate";
    pub const TYPE_MISMATCH: &str = "type_mismatch";
    pub const INVALID_TARGET: &str = "invalid_target";
    pub const MISSING_WRITE: &str = "missing_write";
    pub const INVALID_VALUE: &str = "invalid_value";
    pub const ENCODING: &str = "encoding";
    pub const ALL: &[&str] = &[
        SYNTAX,
        LIMIT,
        UNKNOWN_NAME,
        RESERVED_NAME,
        DUPLICATE,
        TYPE_MISMATCH,
        INVALID_TARGET,
        MISSING_WRITE,
        INVALID_VALUE,
        ENCODING,
    ];
}

pub fn capabilities() -> String {
    let ports: BTreeMap<_, _> = PORT_TYPES.iter().copied().collect();
    let binary: Vec<Vec<_>> = expr::BINARY
        .iter()
        .map(|group| group.iter().map(|&(name, _)| name).collect())
        .collect();
    encode(json!({
        "language": "OIP Script",
        "version": 1,
        "limits": {
            "sourceBytes": limits::SOURCE_BYTES, "tokens": limits::TOKENS,
            "expressionDepth": limits::DEPTH, "inputs": limits::INPUTS,
            "minOutputs": limits::MIN_OUTPUTS, "outputs": limits::OUTPUTS,
            "machines": 1, "modes": limits::MODES, "fields": limits::FIELDS, "fieldNameBytes": limits::FIELD_BYTES,
            "instructions": limits::INSTRUCTIONS, "registers": limits::REGISTERS,
            "scanWork": limits::SCAN_WORK,
            "valueSlots": limits::VALUE_SLOTS, "typeDepth": limits::TYPE_DEPTH,
            "functionArguments": limits::ARGUMENTS, "functionLocals": limits::FUNCTION_LOCALS,
            "callDepth": limits::CALL_DEPTH,
            "loopDepth": limits::LOOP_DEPTH, "maxLoopBound": limits::ITERATIONS,
            "expansion": limits::EXPANSION
        },
        "types": {"ports": ports, "values": [BOOL, NUMBER, "vec3", "mat3", "quat", "record", "[T; N]"]},
        "algorithms": {
            "record": "record Sample { valid: bool, pos: vec3 }",
            "constructor": "Sample(true, vec3(1, 2, 3))",
            "function": "fn count(samples: [Sample; 2]) -> number { let n = 0; for i in 0..len(samples) { n = n + (samples[i].valid ? 1 : 0); } return n; }",
            "scope": "These rules are for functions outside draw. Declare record types before use. A record constructor takes one value per field in declaration order. Functions take typed arguments by value. Pass external values explicitly. The functionLocals limit counts arguments, active loop indices and let names in scope. Assign locals or their fields and elements. End with one return. No recursion.",
            "loop": "Nonempty half-open ranges. Bound a loop with nonnegative integer literals or len(array). A dynamic index outside the array or with a fractional part reads zero or false. Its writes are ignored.",
            "ports": "input eyes: [bool; 10000] = \"Eye\"; output lamps: [bool; 10000] = \"Lamp\"; for i in 0..len(eyes) { write lamps[i] = eyes[i]; }",
            "state": "Use nested literal constructors or repetition, for example state history: [number; 2] = [0; 2]; next history = [sample, history[0]];"
        },
        "spatial": super::spatial::capabilities(),
        "draw": super::draw::capabilities(),
        "syntax": {
            "script": "oip Name { ... }", "lineComment": "//",
            "identifier": "^[A-Za-z_][A-Za-z0-9_]*$", "caseSensitive": true,
            "reservedNamesAndTags": lex::RESERVED, "reservedNamesOnly": ["true", "false"],
            "literals": ["true", "false", "finite decimal with optional exponent"],
            "tag": "double-quoted JSON string",
            "grouping": "(expression)"
        },
        "statements": {
            "input": "input request: bool = \"Request\";",
            "output": "output busy: bool = \"Busy\";",
            "param": "param delay: number = 0.5;",
            "state": "state count: number = 0;",
            "edge": "edge start = rising(request);",
            "timer": "timer done = after(delay, in(run));",
            "machine": "machine idle { idle -> run when start; run -> idle when done; }",
            "next": "next count = start && in(idle) ? count + 1 : count;",
            "write": "write busy = in(run);"
        },
        "functions": {
            "dt": "dt() gives one simulation step in seconds.",
            "len": "len(value) counts array elements, vector or quaternion components, or matrix rows.",
            "sqrt": "sqrt(x) returns the square root or zero for negative x.",
            "pi": "pi is the number 3.141592653589793, unless the script declares the name itself.",
            "sin": "sin(angle) uses radians.",
            "cos": "cos(angle) uses radians.",
            "atan2": "atan2(y, x) gives the angle of a direction in radians, from -pi to pi.",
            "floor": "floor(x) rounds down to a whole number. The remainder of a / b is a - floor(a / b) * b, and floor(x + 0.5) rounds to the nearest.",
            "abs": "abs(value) gives the magnitude of a number.",
            "min": "min(a, b) gives the smaller number.",
            "max": "max(a, b) gives the larger number.",
            "clamp": "clamp(value, low, high) applies the lower limit first, otherwise the upper limit. Supply low <= high.",
            "approach": "approach(current, target, maxDelta) moves at most abs(maxDelta) toward the target without crossing it. Use next position = approach(position, target, speed * dt()) for a rate in units per second.",
            "rising": "Use rising(bool) in an edge declaration to detect a change from false to true.",
            "falling": "Use falling(bool) in an edge declaration to detect a change from true to false.",
            "after": "Use after(seconds, bool) in a timer declaration. It stays true once elapsed and resets when disabled. Use a positive literal or number parameter.",
            "in": "in(mode) tests the active machine mode.",
            "previous": "Read this placement's own output from the preceding step. Use previous(detected) for a beam or previous(lamps)[i] for an array. Starts at zero or false. Each referenced output consumes one input slot per element. Bind it to a nonempty tag.",
            "driven": "driven(input) tests whether the input has a finite value. Use driven(eyes)[i] to test one element."
        },
        "operators": {
            "unary": ["!", "-"], "binary": binary, "binaryOrder": "lowToHigh",
            "conditional": "?:"
        },
        "semantics": {
            "scan": ["edges and timers", "next and transitions", "commit", "write"],
            "events": "Each edge and timer runs once after its dependencies. An edge can sample a timer on the same step. Edges start false. Use state to break cycles.",
            "machine": "Start in the named mode. The first enabled transition from the current mode wins.",
            "state": "Evaluate next and transition conditions against old state. Commit together. Untouched elements hold their values.",
            "outputs": "Write outputs using committed state. Untouched output elements are zero or false. Use previous to read the preceding step.",
            "assignments": "Use one whole assignment or indexed assignments for each destination. In each scan phase the last indexed assignment to a cell wins. Scan loops accept indexed next, write and nested loops.",
            "arrayTags": "Declare [T; N] with a scalar port type T and a positive integer N. A base tag Eye maps to Eye[0] through Eye[N-1]. Physical component fields use scalar ports.",
            "fields": "Each scalar state leaf, edge, timer and machine consumes one stored field.",
            "types": "Logic uses scalar parameters. State can also store fixed-size values. All numeric ports use number in expressions. Both conditional branches must have the same type."
        },
        "geometry": {
            "limits": {"blocks": 1, "links": limits::LINKS, "copiesPerLink": limits::COPIES,
                "profilePoints":64,"pathPoints":256,"curveRows":64,"curveTurns":32,"meshVertices":512,"triangles":1024},
            "rules": "Use one geometry block in a rig, alone with parameters or alongside logic and components. Supply geometry.kind=rig with links and joints arrays in the manifest. Leave links empty if the script declares every shape. Manifest joints can reference script links. Names must be unique across both sources. Box and cylinder links collide by default. Link options may appear in any order.",
            "shapes": {
                "box": "box \"plate\" (length, height, width) at (x, y, z);",
                "cylinder": "cylinder \"pin\" (radius, height) at (x, y, z);",
                "frame": "frame \"pivot\" at (x, y, z);",
                "extrude": "extrude \"tab\" ((0,0),(0.1,0),(0,0.1)) from -0.01 to 0.01 axis z;",
                "sweep": "sweep \"rail\" ((-0.02,-0.02),(0.02,-0.02),(0,0.02)) along ((0,0,0),(1,0,0));",
                "curve": "sweep \"bend\" ((-0.02,-0.02),(0.02,-0.02),(0,0.02)) rows ((0.5,0,0),(90,1,0.2));",
                "mesh": "mesh \"fin\" ((0,0,0),(1,0,0),(0,1,0)) triangles ((0,1,2)) uv ((0,0),(1,0),(0,1));"
            },
            "surfaces": "Extrusions, sweeps and meshes are visual. Add box or cylinder links for collision. Use a simple polygon with at least three points and omit the closing point. Extrude along x, y or z (default z). A sweep carries (up,width) along XYZ stations or rows of (extent,radius,rise). Start along +X. Use metres for a straight row (radius zero) or degrees for a turn (positive radius bends toward -Z). Mesh triangles use zero-based indices with counterclockwise front faces. The optional uv list has one pair per vertex.",
            "coordinates": "Parent-relative metres, Y up, cylinders along local Y, XYZ rotation in radians. Each axis accepts a literal or one number parameter with a constant scale and offset, such as -0.5 * width + 0.05. Size defaults must be positive.",
            "options": {
                "transform": "at (x, y, z), rotate (x, y, z), parent \"name\". The default offset and rotation are zero.",
                "material": "color (red, green, blue), metalness value, roughness value. Use numeric literals from 0 to 1.",
                "collision": "visual disables collisions. throughDeck marks a solid passing through a conveyor deck. conveys makes a box a conveyor deck. Choose at most one.",
                "repeat": "repeat count by (dx, dy, dz) starts the row at the link offset. Append centered to put its midpoint there. Use an integer literal or number parameter for count. Frames only support transform options."
            },
            "example": "oip Rack {\n  param levels: number = 3;\n  param pitch: number = 0.4;\n  param width: number = 1;\n  geometry {\n    box \"shelf\" (width, 0.04, 0.6) at (0, 0.1, 0) repeat levels by (0, pitch, 0) color (0.2, 0.4, 0.6);\n  }\n}"
        },
        "components": super::components::capabilities(),
        "drawings": {"syntax": "drawing NAME; draws the meshes of a catalog part, named by its folder in camel case. Supply the named parameters, rig and materials.", "kinds": super::drawings::capabilities()},
        "controllers": {"syntax": "controller NAME; owns the behavior. Declare its required parameters and ports and supply its rig.", "kinds": super::controllers::capabilities()},
        "unit": super::components::unit_capabilities(),
        "parameters": {
            "types": ["bool","number","string","color","enum","partRef","numberList"],
            "numberList": "param waypoints: numberList = [[0, 0], [1, 2]] { arity: 2, columns: [\"X\", \"Z\"] }; Use rows for fixed row counts, rowNames for a string parameter naming each row, rowsOf to index another numberList, program for operations with row, choice or number arguments, and handle for path, sweep or flexPath editing.",
            "metadata": "After a default, before the semicolon: { label: \"Length\", min: 0.1, unit: \"m\", handle: {kind: \"face\", axis: \"x\"} }. Also desc, group, max, step, bits, product, settings, hidden, visibleWhen, whenAbsent, imperialUnits, stamps, values, alpha, onlyWhenDriven, attribute (bool, number or string), list, suggest, autoWhenDriven, setpointFor or enum options [{value: \"a\", label: \"A\"}].",
            "visibility": "Use hidden: true or visibleWhen: { param: \"mode\", is: \"auto\" }. Match a boolean, an enum value or product id, or a list of accepted strings. onlyWhenDriven: true marks inputs the controller must drive before they apply.",
            "product": "A string parameter with product: true selects cargo. settings: \"config\" names a hidden string parameter for the selected product's JSON settings.",
            "passive": "Use passive; for a manifest-only part with parameters and no behavior."
        },
        "physical": {
            "limits": {"components": limits::COMPONENTS, "minOutputs": 0, "outputs": limits::OUTPUTS},
            "paramTypes": [BOOL, NUMBER, "string"],
            "rules": "Combine devices with geometry and optional logic. Each output has one writer, either a component or write. Beam, lamp, joint and position are shorthand. A joint can omit position feedback. Use previous(output) for local feedback.",
            "functions": {
                "beam": "Write a bool output with beam(name, range[, normallyClosed][, mark]). Use a nonnegative number parameter for range, a bool parameter for normallyClosed and a string parameter for mark. An optional lamp names this output.",
                "move": "Assign a joint with move(command, travel, seconds[, hand]). Use a bool input, a stroke, a positive numeric literal in seconds and an optional bool parameter for hand control.",
                "stroke": "Travel can be a numeric literal, a number parameter or stroke(end, start, offset). The latter subtracts the start parameter and literal offset from the end parameter.",
                "position": "Write a real output with position(name) for the declared joint."
            },
            "examples": {
                "presence": "oip Eye {\n  output detected: bool = \"Detected\";\n  param range: number = 2;\n  param nc: bool = false;\n  param mark: string = \"\";\n  write detected = beam(\"lens\", range, nc, mark);\n  lamp \"led\" = detected;\n}",
                "jointActuator": "oip Stop {\n  input up: bool = \"Raise\";\n  output height: real = \"Height\";\n  param active: bool = false;\n  param stroke: number = 0.04;\n  joint \"raise\" = move(up, stroke, 0.15, active);\n  write height = position(\"raise\");\n}"
            }
        },
        "diagnostics": {
            "codes": code::ALL, "lineBase": 1, "columnBase": 1, "columnUnit": "UTF-16 code units"
        }
    }))
}

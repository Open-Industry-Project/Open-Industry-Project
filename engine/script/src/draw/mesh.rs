//! Emit one command per source statement. Each execution samples its argument
//! registers, including the mesh number, the current loop index and temporaries.
use super::{Ty, Val};
use crate::{
    Compiler, Op, Result, Token, Tokens, code,
    components::{literal, record},
    physical::rig_name,
    tables::fields,
};
use oip_drawing::{Command, MAX_COMMAND_ARGS, MAX_MESHES};
use serde_json::{Value as Json, json};
use std::collections::BTreeMap;

pub(super) const PROFILE: usize = 64;
pub(super) const SEGMENTS: usize = 256;
pub(super) const COMMAND_WORDS: usize = 65_536;

const COMMANDS: &[(&str, Command)] = &[
    ("box", Command::Box),
    ("bevelBox", Command::BevelBox),
    ("lathe", Command::Lathe),
    ("sweep", Command::Sweep),
    ("loft", Command::Loft),
    ("extrude", Command::Extrude),
    ("vertex", Command::Vertex),
    ("triangle", Command::Triangle),
    ("quad", Command::Quad),
    ("instance", Command::Instance),
    ("transform", Command::Transform),
];

pub(super) const FINISHES: &[&str] = &[
    "frame", "guard", "leg", "bolt", "gapfill", "roller", "belt", "tread", "deck", "mesh",
];

pub(super) fn command(name: &str) -> Option<Command> {
    COMMANDS.iter().find(|c| c.0 == name).map(|c| c.1)
}

pub(super) fn command_names() -> String {
    COMMANDS.iter().map(|c| c.0).collect::<Vec<_>>().join(", ")
}

#[derive(Default)]
pub(super) struct Meshes<'a> {
    pub(super) options: Vec<Json>,
    pub(super) declared: Vec<Token<'a>>,
    // Which of them have a command that draws.
    pub(super) drawn: Vec<bool>,
    // The first mesh of a declaration, and how many it declares as an array.
    names: BTreeMap<&'a str, (usize, Option<usize>)>,
}

fn numbers(value: &Json, count: usize, valid: impl Fn(f64) -> bool) -> bool {
    value.as_array().is_some_and(|items| {
        items.len() == count && items.iter().all(|n| n.as_f64().is_some_and(&valid))
    })
}

fn positive(value: &Json) -> bool {
    value.as_f64().is_some_and(|n| n > 0.)
}

fn named(value: &Json) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty())
}

fn lamp(value: &Json) -> bool {
    let color = |v: &Json| numbers(v, 3, |n| (0. ..=1.).contains(&n));
    named(&value["name"])
        && color(&value["emissive"])
        && fields(value, |key, v| match key {
            "name" | "emissive" => true,
            "offColor" => color(v),
            "opacity" => positive(v) && v.as_f64() <= Some(1.),
            _ => false,
        })
}

fn spin(value: Json) -> Option<Json> {
    let mut spin = if value.is_number() {
        json!({"radius": value})
    } else {
        value
    };
    let valid = positive(&spin["radius"])
        && fields(&spin, |key, v| match key {
            "radius" => true,
            "axis" | "center" => numbers(v, 3, f64::is_finite),
            "speed" => named(v),
            _ => false,
        });
    if !valid {
        return None;
    }
    if spin.get("axis").is_none() {
        spin["axis"] = json!([0, 0, -1]);
    }
    Some(spin)
}

/// Put the number of a mesh in place of {i}.
fn number(value: &mut Json, i: usize) {
    match value {
        Json::String(text) => *text = text.replace("{i}", &i.to_string()),
        Json::Array(items) => items.iter_mut().for_each(|v| number(v, i)),
        Json::Object(fields) => fields.values_mut().for_each(|v| number(v, i)),
        _ => {}
    }
}

impl<'a> Compiler<'a> {
    fn mesh_option(&self, key: Token, t: &mut Tokens) -> Result<Json> {
        if matches!(key.text, "link" | "material") {
            return Ok(Json::String(rig_name(t.next())?));
        }
        let at = t.peek();
        let value = literal(t, 1)?;
        let (valid, expected) = match key.text {
            "castShadow" | "instanced" | "omitEmpty" | "doubleSided" => {
                if !value.is_boolean() {
                    return Err(at.error(code::TYPE_MISMATCH, "Expected true or false"));
                }
                return Ok(value);
            }
            "spin" => {
                return spin(value).ok_or_else(|| {
                    at.error(
                        code::INVALID_VALUE,
                        "Expected a positive radius or { radius: 0.04, speed: \"rollerSpeed\", axis: [0, 0, -1], center: [0, 0, 0] }",
                    )
                });
            }
            "colorParam" => (named(&value), "the name of a color parameter"),
            "finish" => (
                value.as_str().is_some_and(|f| FINISHES.contains(&f)),
                "frame, guard, leg, bolt, gapfill, roller, belt, tread, deck or mesh",
            ),
            "collision" => (value == "box" || value == "hull", "\"box\" or \"hull\""),
            "friction" => (
                value.as_f64().is_some_and(|n| (0. ..=2.).contains(&n)),
                "a number from 0 to 2",
            ),
            "scroll" => (
                positive(&value["tilesPerMeter"])
                    && fields(&value, |key, v| {
                        key == "tilesPerMeter" || (key == "speed" && named(v))
                    }),
                "{ tilesPerMeter: 16, speed: \"chainSpeed\" }",
            ),
            "lamps" => (
                value
                    .as_array()
                    .is_some_and(|v| v.len() == 1 && lamp(&v[0])),
                "one lamp, such as [{ name: \"ready\", emissive: [0, 1, 0] }] with red, green and blue from 0 to 1",
            ),
            _ => {
                return Err(key.error(
                    code::UNKNOWN_NAME,
                    format!("Unknown mesh option '{}'", key.text),
                ));
            }
        };
        if !valid {
            return Err(at.error(code::INVALID_VALUE, format!("Expected {expected}")));
        }
        Ok(value)
    }

    pub(super) fn declare_mesh(&mut self, t: &mut Tokens<'a>) -> Result<()> {
        let name = t.name()?;
        let meshes = &self.scope().meshes;
        if meshes.names.contains_key(name.text) {
            return Err(name.error(code::DUPLICATE, format!("Duplicate mesh '{}'", name.text)));
        }
        let first = meshes.options.len();
        let copies = if t.take("[") {
            let at = t.next();
            let count = at.text.parse::<usize>().ok().filter(|&n| n > 0);
            t.expect("]")?;
            Some(count.ok_or_else(|| {
                at.error(code::INVALID_VALUE, "Expected a whole number of meshes")
            })?)
        } else {
            None
        };
        if copies.unwrap_or(1) > MAX_MESHES - first {
            return Err(name.error(code::LIMIT, "A drawing supports at most 64 meshes"));
        }
        let mut color = name.offset;
        let mesh = record(t, |key, t| {
            if key.text == "colorParam" {
                color = t.peek().offset;
            }
            self.mesh_option(key, t)
        })?;
        t.expect(";")?;
        if mesh["instanced"] == true && mesh.get("collision").is_some() {
            return Err(name.error(
                code::INVALID_VALUE,
                "The collision shape of a mesh does not follow its instances. Give each solid its own mesh, as in mesh posts[2] { ... }",
            ));
        }
        self.scope().meshes.names.insert(name.text, (first, copies));
        for i in 0..copies.unwrap_or(1) {
            let mut mesh = mesh.clone();
            if copies.is_some() {
                number(&mut mesh, i);
            }
            if let Some(text) = mesh["colorParam"].as_str() {
                let offset = color;
                self.parameter(Token { text, offset }, "color")?;
            }
            let meshes = &mut self.scope().meshes;
            meshes.options.push(mesh);
            meshes.declared.push(name);
            meshes.drawn.push(false);
        }
        Ok(())
    }

    /// A mesh without geometry would remove the whole drawing.
    pub(super) fn check_meshes(&mut self, at: Token) -> Result<()> {
        let meshes = &self.scope().meshes;
        if !meshes.drawn.contains(&true) {
            return Err(at.error(code::SYNTAX, "Expected a mesh command in draw"));
        }
        for (i, name) in meshes.declared.iter().enumerate() {
            if !meshes.drawn[i] && meshes.options[i]["omitEmpty"] != true {
                let (first, copies) = meshes.names[name.text];
                let index = copies.map_or(String::new(), |_| format!("[{}]", i - first));
                let message = format!(
                    "Nothing draws on mesh '{}{index}'. Remove it or give it omitEmpty: true",
                    name.text
                );
                return Err(name.error(code::SYNTAX, message));
            }
        }
        Ok(())
    }

    /// The number of a declared mesh, or the list of them for an array.
    pub(super) fn mesh_value(&mut self, name: Token) -> Result<Option<Val>> {
        let Some(&(first, copies)) = self.scope().meshes.names.get(name.text) else {
            return Ok(None);
        };
        let regs = (0..copies.unwrap_or(1))
            .map(|i| self.literal(false, (first + i) as f64))
            .collect();
        let ty = match copies {
            Some(n) => self.types.array(name, Ty::Mesh, n)?,
            None => Ty::Mesh,
        };
        Ok(Some(Val { ty, regs }))
    }

    // A local of type mesh hides a mesh of the same name. Other locals do not.
    fn target(&mut self, t: &mut Tokens<'a>) -> Result<usize> {
        let name = t.name()?;
        let local = self.draw_local(name.text);
        let local = local.map(|i| self.scope().locals[i].value.clone());
        let value = match local.filter(|v| self.types.holds_mesh(v.ty)) {
            Some(value) => value,
            None => self.mesh_value(name)?.ok_or_else(|| {
                let message = format!("Unknown mesh '{}'. Declare it above this line", name.text);
                name.error(code::UNKNOWN_NAME, message)
            })?,
        };
        let level = self.scope().level;
        let value = self.select(name, value, t, level)?;
        self.types.require(name, value.ty, Ty::Mesh)?;
        Ok(value.regs[0].slot)
    }

    pub(super) fn mesh_statement(
        &mut self,
        at: Token<'a>,
        kind: Command,
        t: &mut Tokens<'a>,
    ) -> Result<()> {
        self.impure(at)?;
        let name = t.peek();
        let mesh = self.target(t)?;
        let known = self.known(mesh).map(|n| n as usize);
        let scope = self.scope();
        let live = scope.dead == 0;
        if kind == Command::Instance {
            if live && scope.places > 0 {
                return Err(at.error(
                    code::INVALID_TARGET,
                    "place does not move instances. Transform each instance",
                ));
            }
            if live && known.is_some_and(|i| scope.meshes.options[i]["instanced"] != true) {
                return Err(name.error(
                    code::INVALID_TARGET,
                    "Declare this mesh with instanced: true",
                ));
            }
        } else if kind != Command::Transform {
            match known {
                Some(i) => scope.meshes.drawn[i] = true,
                None => scope.meshes.drawn.fill(true),
            }
        } else if live && scope.calls == 0 && known.is_some_and(|i| !scope.meshes.drawn[i]) {
            return Err(name.error(
                code::INVALID_TARGET,
                "Emit geometry before transforming a mesh",
            ));
        }
        t.expect("(")?;
        let args = match kind {
            Command::Lathe => self.lathe_args(t)?,
            Command::Sweep | Command::Loft => self.loft_args(t, kind == Command::Loft)?,
            Command::Extrude => self.extrude_args(t)?,
            Command::BevelBox => self.bevel_args(t)?,
            _ => self.mesh_args(kind, at, t)?,
        };
        t.take(",");
        t.expect(")")?;
        t.expect(";")?;
        self.command(at, kind, mesh, args)
    }

    pub(super) fn command(
        &mut self,
        at: Token,
        kind: Command,
        mesh: usize,
        args: Vec<usize>,
    ) -> Result<()> {
        if args.len() > MAX_COMMAND_ARGS {
            return Err(at.error(
                code::LIMIT,
                "A drawing command supports at most 1024 scalar arguments",
            ));
        }
        let commands = &mut self.scope().commands;
        let record = commands.len();
        if record + args.len() > COMMAND_WORDS {
            return Err(at.error(
                code::LIMIT,
                "The commands of a drawing support at most 65536 scalar arguments together",
            ));
        }
        commands.extend([kind as usize, args.len()]);
        commands.extend(args);
        self.emit(at, Op::Emit, record, mesh, 0, 0)
    }

    pub(super) fn mesh_args(
        &mut self,
        kind: Command,
        at: Token,
        t: &mut Tokens<'a>,
    ) -> Result<Vec<usize>> {
        use Ty::{Num, Quat, Vec3};
        let mut types = Vec::new();
        let mut slots = Vec::new();
        while t.peek().text != ")" {
            let start = t.peek();
            if types.len() == 4 {
                return Err(start.error(code::TYPE_MISMATCH, "Too many mesh arguments"));
            }
            let value = self.draw_expr(t)?;
            if matches!(kind, Command::Triangle | Command::Quad) && value.ty == Num {
                let index = value.regs[0].slot;
                let whole = |i: f64| i >= 0. && i.fract() == 0.;
                let expected = "Expected a nonnegative integer vertex index";
                self.check_constant(start, index, whole, expected)?;
            }
            types.push(value.ty);
            slots.extend(value.regs.into_iter().map(|reg| reg.slot));
            if !t.take(",") {
                break;
            }
        }
        let reason = match (kind, types.as_slice()) {
            (Command::Box, [Vec3, Vec3])
            | (Command::Vertex, [Vec3] | [Vec3, Num, Num])
            | (Command::Quad, [Num, Num, Num, Num] | [Vec3, Vec3, Vec3, Vec3])
            | (Command::Triangle, [Num, Num, Num] | [Vec3, Vec3, Vec3])
            | (
                Command::Instance | Command::Transform | Command::Place,
                [Vec3] | [Vec3, Vec3 | Quat] | [Vec3, Quat, Vec3],
            ) => return Ok(slots),
            (Command::Box, _) => "Expected box size and center as two vec3 values",
            (Command::Vertex, _) => {
                "Expected a vec3 position and optionally two numeric UV coordinates"
            }
            (Command::Quad, _) => "Expected four vertex indices or four vec3 positions",
            (Command::Triangle, _) => "Expected three vertex indices or three vec3 positions",
            _ => "Expected a vec3 position, optional quat rotation and optional vec3 scale",
        };
        Err(at.error(code::TYPE_MISMATCH, reason))
    }

    /// Refuse a constant that is not `valid`. The builder checks what depends on the placement.
    pub(super) fn check_constant(
        &mut self,
        at: Token,
        slot: usize,
        valid: impl Fn(f64) -> bool,
        message: &str,
    ) -> Result<()> {
        if self.scope().dead == 0 && self.known(slot).is_some_and(|n| !valid(n)) {
            return Err(at.error(code::INVALID_VALUE, message));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn script(body: &str) -> Json {
        let source = format!("oip Part {{ param angle: number = 0.4; draw {{\n{body}\n}} }}");
        serde_json::from_str(&crate::compile(&source)).unwrap()
    }

    // Each command's kind, mesh number and argument slots, in emission order.
    fn commands(draw: &Json) -> Vec<(u64, f64, Vec<usize>)> {
        let words = |key: &str| -> Vec<usize> {
            let list = draw[key].as_array().unwrap().iter();
            list.map(|n| n.as_u64().unwrap() as usize).collect()
        };
        let (code, table) = (words("code"), words("commands"));
        let emits = code.as_chunks::<5>().0.iter();
        emits
            .filter(|op| op[0] == Op::Emit as usize)
            .map(|op| {
                let mesh = draw["registers"][op[2]].as_f64().unwrap();
                let [kind, count, args @ ..] = &table[op[1]..] else {
                    panic!("no command record");
                };
                (*kind as u64, mesh, args[..*count].to_vec())
            })
            .collect()
    }

    #[test]
    fn templates_and_instances_share_mesh_indices_and_emit_at_the_call_site() {
        let result = script(
            r#"
            mesh tube { link: "roller", spin: 0.024, finish: "roller", instanced: true };
            mesh bar { material: "metal", instanced: true, omitEmpty: true, };
            lathe tube("z", 18, angle, true, [[0,-0.938], [1,0], [0,0.938]]);
            lathe tube("x", 6, 0, false, [[1,0], [1,1]]);
            box bar(vec3(1,1,1), vec3(0,0,0));
            for i in 0..gridCount() {
                let p = gridPoint(i);
                instance bar(p);
                instance bar(p, vec3(1,2,3));
                instance tube(p, quat(0,0,0,1));
                instance tube(p, quat(0,0,0,1), vec3(2,2,1));
            }
        "#,
        );
        let draw = &result["draw"];
        assert!(result.get("error").is_none(), "{result}");
        assert_eq!(
            draw["meshes"],
            json!([
                {"link":"roller", "spin":{"radius":0.024,"axis":[0,0,-1]}, "finish":"roller", "instanced":true},
                {"material":"metal", "instanced":true, "omitEmpty":true}
            ])
        );
        let commands = commands(draw);
        let value = |slot: usize| draw["registers"][slot].as_f64().unwrap();
        let lathe: Vec<_> = commands[0].2[..7].iter().map(|&s| value(s)).collect();
        assert_eq!(lathe, [2., 18., 1., 0.4, 0., 0., 0.]);
        assert_eq!(commands[0].2[3], draw["bindings"][0]["slot"]);
        assert_eq!(value(commands[1].2[2]), 0.);
        let expected = [
            (Command::Lathe, 0., 13),
            (Command::Lathe, 0., 11),
            (Command::Box, 1., 6),
            (Command::Instance, 1., 3),
            (Command::Instance, 1., 6),
            (Command::Instance, 0., 7),
            (Command::Instance, 0., 10),
        ];
        assert_eq!(commands.len(), expected.len());
        for (command, (kind, mesh, slots)) in commands.iter().zip(expected) {
            assert_eq!((command.0, command.1), (kind as u64, mesh));
            assert_eq!(command.2.len(), slots);
        }
    }

    #[test]
    fn surface_faces_accept_positions_or_indices() {
        let result = script(
            r#"
            mesh plate { doubleSided: true, castShadow: false };
            let a = vec3(0,0,0);
            let b = vec3(1,0,0);
            let c = vec3(1,1,0);
            let d = vec3(0,1,0);
            vertex plate(a, 0, 0);
            vertex plate(b);
            vertex plate(c);
            vertex plate(d);
            triangle plate(0,1,2);
            triangle plate(a,b,c);
            quad plate(0,1,2,3);
            quad plate(a,b,c,d);
        "#,
        );
        let draw = &result["draw"];
        assert_eq!(
            draw["meshes"][0],
            json!({"doubleSided":true,"castShadow":false})
        );
        let lengths: Vec<_> = commands(draw).iter().map(|c| c.2.len()).collect();
        assert_eq!(lengths, [5, 3, 3, 3, 3, 9, 4, 12]);
    }

    #[test]
    fn options_keep_the_names_and_shape_of_the_sdk() {
        let source = r##"oip Part {
            param tint: color = "#336699";
            draw {
                mesh cap {
                    colorParam: "tint", collision: "hull", friction: 0.4,
                    lamps: [{ name: "ready", emissive: [0, 1, 0.25], offColor: [0, 0, 0], opacity: 0.5 }],
                };
                mesh chain { material: "chain", scroll: { tilesPerMeter: 16, speed: "chainSpeed" } };
                mesh fan { spin: { radius: 0.2, speed: "fanSpeed", axis: [1, 0, 0], center: [0, 1, 0] } };
                for m in [cap, chain, fan] { box m(vec3(1,1,1), vec3(0,0,0)); }
            }
        }"##;
        let result: Json = serde_json::from_str(&crate::compile(source)).unwrap();
        assert_eq!(
            result["draw"]["meshes"],
            json!([
                {"colorParam":"tint", "collision":"hull", "friction":0.4,
                    "lamps":[{"name":"ready","emissive":[0.0,1.0,0.25],"offColor":[0.0,0.0,0.0],"opacity":0.5}]},
                {"material":"chain", "scroll":{"tilesPerMeter":16.0,"speed":"chainSpeed"}},
                {"spin":{"radius":0.2,"speed":"fanSpeed","axis":[1.0,0.0,0.0],"center":[0.0,1.0,0.0]}}
            ]),
            "{result}"
        );
    }

    #[test]
    fn every_name_in_the_options_of_a_mesh_array_takes_its_number() {
        let source = r##"oip Part {
            param tint0: color = "#336699";
            param tint1: color = "#669933";
            draw {
                mesh cap[2] {
                    link: "arm{i}", colorParam: "tint{i}", spin: { radius: 0.1, speed: "turn{i}" },
                    lamps: [{ name: "ready{i}", emissive: [0, 1, 0] }],
                };
                for m in cap { box m(vec3(1,1,1), vec3(0,0,0)); }
            }
        }"##;
        let result: Json = serde_json::from_str(&crate::compile(source)).unwrap();
        for i in 0..2 {
            let mesh = &result["draw"]["meshes"][i];
            assert_eq!(mesh["link"], format!("arm{i}"), "{result}");
            assert_eq!(mesh["colorParam"], format!("tint{i}"));
            assert_eq!(mesh["spin"]["speed"], format!("turn{i}"));
            assert_eq!(mesh["lamps"][0]["name"], format!("ready{i}"));
        }
        let bad = crate::compile(&source.replace("cap[2]", "cap[3]"));
        let bad: Json = serde_json::from_str(&bad).unwrap();
        assert_eq!(
            (&bad["code"], &bad["line"]),
            (&json!(code::UNKNOWN_NAME), &json!(6))
        );
    }

    #[test]
    fn a_mesh_that_nothing_draws_on_needs_omit_empty() {
        let shape = "box a(vec3(1,1,1), vec3(0,0,0));";
        let bad = script(&format!(
            "mesh a {{}}; {shape}\nmesh b[2] {{}}; box b[0](vec3(1,1,1), vec3(0,0,0));"
        ));
        assert_eq!(
            (&bad["code"], &bad["line"]),
            (&json!(code::SYNTAX), &json!(3))
        );
        assert!(bad["error"].as_str().unwrap().contains("'b[1]'"), "{bad}");
        for declaration in [
            "mesh b { omitEmpty: true };",
            "mesh b {}; let m = angle > 1 ? a : b; box m(vec3(1,1,1), vec3(0,0,0));",
        ] {
            let good = script(&format!("mesh a {{}}; {shape} {declaration}"));
            assert!(good.get("error").is_none(), "{good}");
        }
    }

    #[test]
    fn malformed_mesh_commands_get_located_diagnostics() {
        for (kind, body) in [
            (code::DUPLICATE, "mesh m {}; mesh m {};"),
            (code::DUPLICATE, "mesh m { spin: 1, spin: 2 };"),
            (code::INVALID_VALUE, "mesh m { spin: 0 };"),
            (code::INVALID_VALUE, "mesh m { spin: true };"),
            (code::INVALID_VALUE, r#"mesh m { spin: "fanSpeed" };"#),
            (code::INVALID_VALUE, "mesh m { spin: [0, 1, 0] };"),
            (
                code::INVALID_VALUE,
                r#"mesh m { spin: { speed: "fanSpeed" } };"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m { spin: { radius: 1, axis: [0, 1] } };"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m { spin: { radius: 1, speed: 2 } };"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m { spin: { radius: 1, rate: 2 } };"#,
            ),
            (code::INVALID_VALUE, "mesh m { scroll: 16 };"),
            (
                code::INVALID_VALUE,
                r#"mesh m { scroll: { speed: "chain" } };"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m { scroll: { tilesPerMeter: 1, speed: 2 } };"#,
            ),
            (code::INVALID_VALUE, "mesh m { friction: -1 };"),
            (
                code::INVALID_VALUE,
                "mesh m { lamps: [{ emissive: [0, 1, 0] }] };",
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m { lamps: [{ name: "on", emissive: [0, 1, 0], offColor: 1 }] };"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m { lamps: [{ name: "on", emissive: [0, 1, 0], opacity: 2 }] };"#,
            ),
            (code::INVALID_VALUE, r#"mesh m { collision: "mesh" };"#),
            (code::INVALID_VALUE, "mesh m { friction: 3 };"),
            (
                code::INVALID_VALUE,
                r#"mesh m { lamps: [{ name: "on", emissive: [0, 2, 0] }] };"#,
            ),
            (code::INVALID_VALUE, "mesh m { lamps: [] };"),
            (
                code::INVALID_VALUE,
                r#"mesh m { lamps: [{ name: "a", emissive: [0, 1, 0] }, { name: "b", emissive: [0, 1, 0] }] };"#,
            ),
            (code::TYPE_MISMATCH, r#"mesh m { colorParam: "angle" };"#),
            (code::UNKNOWN_NAME, r#"mesh m { colorParam: "tint" };"#),
            (code::TYPE_MISMATCH, "mesh m { castShadow: 1 };"),
            (code::INVALID_VALUE, r#"mesh m { finish: "polished" };"#),
            (code::UNKNOWN_NAME, "mesh m { typo: true };"),
            (code::INVALID_VALUE, "mesh m[0] {};"),
            (code::INVALID_VALUE, "mesh m[angle] {};"),
            (code::UNKNOWN_NAME, "vertex m(vec3(0,0,0));"),
            (code::RESERVED_NAME, "mesh __proto__ {};"),
            (code::INVALID_TARGET, "mesh m {}; instance m(vec3(1,2,3));"),
            (code::TYPE_MISMATCH, "mesh m {}; quad m(0,1,2,vec3(1,2,3));"),
            (
                code::TYPE_MISMATCH,
                "mesh m {}; vertex m(vec3(1,2,3), false, 0);",
            ),
            (code::TYPE_MISMATCH, "mesh m {}; box m(vec3(1,2,3));"),
            (code::INVALID_VALUE, "mesh m {}; triangle m(0, 0.5, 1);"),
            (code::INVALID_VALUE, "mesh m {}; triangle m(0, 1 - 2, 1);"),
            (
                code::INVALID_VALUE,
                r#"mesh m {}; lathe m("x", 2, 0, false, [[1,0], [1,1]]);"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m {}; lathe m("w", 8, 0, false, [[1,0], [1,1]]);"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m {}; lathe m("x", 6, 0, false, [[1,0], [-1,1]]);"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m {}; lathe m("x", 6, 0, false, [[1,0]]);"#,
            ),
            (
                code::TYPE_MISMATCH,
                r#"mesh m {}; lathe m("x", 6, 0, 1, [[1,0], [1,1]]);"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m {}; bevelBox m(vec3(1,1,1), vec3(0,0,0), 0.1, ["top"]);"#,
            ),
            (
                code::DUPLICATE,
                r#"mesh m {}; bevelBox m(vec3(1,1,1), vec3(0,0,0), 0.1, ["x-", "x-"]);"#,
            ),
            (
                code::LIMIT,
                r#"mesh m {}; let s = [[0, 0]; 64];
                fn f() { for i in 0..1 { extrude m("z", 0, 1, s, [s, s, s, s, s, s]); } }
                fn g() { f(); f(); f(); f(); f(); f(); f(); f(); f(); f(); }
                g(); g(); g(); g(); g(); g(); g(); g();"#,
            ),
            (
                code::INVALID_VALUE,
                r#"mesh m {}; extrude m("z", 0, 1, [[0,0], [1,0], [0,1]], [], 0.1, [3]);"#,
            ),
        ] {
            let result = script(body);
            assert_eq!(result["code"], kind, "{body}: {result}");
            assert!(result["line"].as_u64() >= Some(2), "{body}: {result}");
            assert!(result.get("draw").is_none());
        }
    }

    #[test]
    fn solids_and_faces_can_share_a_mesh() {
        let result = script("mesh m {}; vertex m(vec3(1,2,3)); box m(vec3(1,1,1), vec3(0,0,0));");
        assert_eq!(commands(&result["draw"]).len(), 2, "{result}");
    }

    #[test]
    fn declaration_and_command_limits_bound_the_compiled_drawing() {
        let names: String = (0..=MAX_MESHES)
            .map(|i| format!("mesh m{i} {{}};"))
            .collect();
        assert_eq!(script(&names)["code"], code::LIMIT);
        assert_eq!(script("mesh m {}; mesh n[64] {};")["code"], code::LIMIT);
        let profile = "[1,1],".repeat(PROFILE + 1);
        let lathe = format!(r#"mesh m {{}}; lathe m("x", 256, 0, false, [{profile}]);"#);
        assert_eq!(script(&lathe)["code"], code::LIMIT);
    }
}

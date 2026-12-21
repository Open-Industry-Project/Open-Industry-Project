//! Placement-time instructions have their own registers. A loop may depend on
//! the resolved pitch grid, so its locals keep stable slots across iterations.
mod arrays;
mod fold;
mod functions;
mod inputs;
mod mesh;
mod profiles;
#[cfg(test)]
mod tests;

use super::{
    Compiler, Op, Reg, Result, Token, Tokens, Value, code, json, limits,
    values::{Ty, Val},
};
use functions::Function;
use mesh::Meshes;
use oip_drawing::Command;
use std::{
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};

struct Local<'a> {
    name: &'a str,
    value: Val,
    mutable: bool,
}

#[derive(Default)]
pub(super) struct Scope<'a> {
    // Parameters get registers when the drawing first reads them.
    inputs: BTreeMap<&'a str, Val>,
    locals: Vec<Local<'a>>,
    // A function sees the first `shared` locals and those from `frame` on.
    shared: usize,
    frame: usize,
    functions: BTreeMap<&'a str, Rc<Function<'a>>>,
    // How many of them the current body sees. Outside a body it is none, and all are seen.
    above: Option<usize>,
    meshes: Meshes<'a>,
    commands: Vec<usize>,
    // Where the source has each instruction.
    pub(super) offsets: Vec<usize>,
    // Names that a statement assigns, and names that an index follows.
    assigned: BTreeSet<&'a str>,
    indexed: BTreeSet<&'a str>,
    // Registers that assignments change, each with the position of its local.
    mutable: BTreeMap<usize, usize>,
    loops: usize,
    places: usize,
    calls: usize,
    // Expression nesting at the call that runs the current body.
    level: u8,
    // Inside a function compiled for one call, with the arguments of that call.
    inlined: bool,
    // Inside code that cannot run.
    dead: usize,
    // Inside a function that returns a value.
    pure: bool,
}

const CALLS: &[(&str, Op, usize)] = &[
    ("floor", Op::Floor, 1),
    ("ceil", Op::Ceil, 1),
    ("tan", Op::Tan, 1),
    ("atan2", Op::Atan2, 2),
    ("hypot", Op::Hypot, 2),
    ("mod", Op::Mod, 2),
    ("gridCount", Op::GridCount, 0),
    ("gridPitch", Op::GridPitch, 0),
    ("gridPoint", Op::GridPoint, 1),
    ("buttHead", Op::ButtHead, 0),
    ("buttTail", Op::ButtTail, 0),
];

const STATEMENTS: &[&str] = &[
    "mesh", "let", "fn", "return", "if", "else", "for", "while", "place",
];

/// Whether an optional argument follows. A comma can end the last one.
fn another(t: &mut Tokens) -> bool {
    t.take(",") && t.peek().text != ")"
}

pub(super) fn builtin(name: &str) -> bool {
    CALLS.iter().any(|item| item.0 == name)
}

pub(super) fn capabilities() -> Value {
    let finishes = mesh::FINISHES.join(", ");
    let options = format!(
        "Optional link and material IDs, finish, colorParam, castShadow, doubleSided, instanced, omitEmpty, spin, scroll, lamps, collision and friction. A finish is {finishes}. Use one draw block or a named drawing."
    );
    let limits = json!({"instructions": limits::DRAW_INSTRUCTIONS, "depth": limits::DRAW_DEPTH, "valueSlots": limits::DRAW_VALUE_SLOTS,
        "profilePoints":mesh::PROFILE, "pathPoints":profiles::PATH_POINTS, "commandArguments":oip_drawing::MAX_COMMAND_ARGS, "arguments":mesh::COMMAND_WORDS,
        "meshes":oip_drawing::MAX_MESHES, "latheProfile":mesh::PROFILE, "latheSegments":mesh::SEGMENTS,
        "executed": oip_drawing::MAX_STEPS, "meshVertices":oip_drawing::MAX_VERTICES, "meshIndices":6 * oip_drawing::MAX_VERTICES,
        "vertices":oip_drawing::MAX_TOTAL_VERTICES, "indices":6 * oip_drawing::MAX_TOTAL_VERTICES, "instances":65536});
    json!({
        "example": "draw { mesh rail { finish: \"frame\" }; box rail(vec3(length, 0.1, 0.04), vec3(0, 0, 0)); }",
        "options": options,
        "failure": "One failed command removes the whole drawing. Box sizes and scales must be positive and every triangle needs an area. A mesh that some settings leave empty needs omitEmpty: true.",
        "motion": "spin: 0.024 turns a mesh about its negative Z axis at the conveyor speed over this radius. Write spin: { radius: 0.04, speed: \"rollerSpeed\" } to name a reported value or parameter. Optional axis and center are [x, y, z]. scroll: { tilesPerMeter: 16, speed: \"chainSpeed\" } moves the texture along U.",
        "lamps": "lamps: [{ name: \"ready\", emissive: [0, 1, 0] }] lights the mesh with the lamp of that name. Optional offColor and opacity.",
        "solids": "collision: \"box\" or \"hull\" makes a mesh solid in a part without a rig. One box or convex hull goes around everything on the mesh, so give each solid its own mesh. friction is 0 to 2.",
        "loop": "for i in 0..n { } counts from 0 to n - 1. Both ends are evaluated once and rounded down, so a loop can run zero times. for p in points { } visits the elements of an array. while test { } repeats while its test holds.",
        "scope": "Build visual meshes once per geometry evaluation. Use parameters, typed functions and block locals. No scan state, tags or time.",
        "control": ["let n = gridCount();", "for i in 0..n { ... }", "for side in [-1, 1] { ... }", "while y < height { ... }", "if buttHead() { ... } else if n > 4 { ... } else { ... }"],
        "functions": CALLS.iter().map(|c| c.0).collect::<Vec<_>>(),
        "declare": ["fn post(m: mesh, x: number) { box m(vec3(0.05, 1, 0.05), vec3(x, 0.5, 0)); }", "fn offset(i: number) -> number { return i * pitch; }"],
        "functionRules": "Declare a fn at the top level of draw, above its first call. It sees the parameters, meshes, functions and locals declared above it. An argument can have the name of an outer local, but a let in a block cannot. Without a result type it draws and can assign those locals. With a result type it only computes and ends in return. Each call compiles the body again, so prefer a loop to many calls.",
        "arrays": "let sizes = [0; 8]; makes an array of eight zeros. Its type is [number; 8], and [[number; 2]; 4] is the type of four points. An index can be computed. One that comes out outside the array or not whole reads zero, so write floor(i / 2). Assigning there is an error, and so is a plain number outside the array. An array in draw holds at most 128 numbers. If a loop fills one again in every pass, declare it above the loop.",
        "numbers": "Angles are in radians and pi is a number. Write round(x) as floor(x + 0.5). atan2 takes y, then x. mod(a, b) has the sign of a. Division by zero gives zero.",
        "parameters": "mode == \"flat\" and mode != \"flat\" compare an enum parameter. opacity(tint) reads the alpha of a color parameter, from 0 to 1. hingeTurns(points) gives the turn in radians, positive toward -Z, at the start of each section of a flexPath parameter.",
        "grid": "gridPoint(i) gives the resolved vec3 delta at zero-based index i, or zero outside the grid. gridPitch() gives spacing.",
        "mesh": "mesh tubes { link: \"roller\", finish: \"roller\", spin: 0.024, instanced: true };",
        "meshes": "mesh frames[4] { link: \"bay{i}\", finish: \"frame\" }; declares four meshes, each with its number in place of {i} in every text. Draw on one with box frames[k](size, center);. A mesh is also a value for a local or an argument of type mesh.",
        "place": "place (position, quaternion, scale) { ... } moves everything that its block draws. Blocks can nest. Rotation and scale are optional, and a vec3 after the position is a scale. Write a rotation as a quat, such as axisAngle(vec3(0, 1, 0), angle). Give instances their own transforms instead.",
        "commands": [
            "box name(size, center);",
            "bevelBox name(size, center, 0.003, [\"y-\"]);",
            "lathe name(\"z\", segments, startAngle, smooth, [[radius0, z0], [radius1, z1]], center);",
            "sweep name(profile, path, true, \"level\");",
            "loft name([startProfile, endProfile], path, true, \"transport\");",
            "extrude name(\"z\", from, to, outline, [hole], bevel, [0, 2]);",
            "transform name(position, quaternion, scale);",
            "vertex name(point);", "vertex name(point, u, v);",
            "triangle name(a, b, c);",
            "quad name(a, b, c, d);",
            "instance name(position, quaternion, scale);"
        ],
        "solidShapes": "bevelBox cuts every edge at 45 degrees except those of the listed sides, which stay square. The last extrude list numbers the outline edges whose caps stay square. Edge 0 joins points 0 and 1. The optional lathe center moves the shape.",
        "axes": "An axis is \"x\", \"y\" or \"z\". An argument for one has type number. The other two are y, z for \"x\", x, z for \"y\" and x, y for \"z\". An extrude outline lists them in this order. A lathe starts at the first and turns to the second.",
        "profiles": "A profile or outline is a list of 3 to 64 [a, b] pairs, or an array of them. Holes and loft sections are a list of these, or one array that holds them all. Do not repeat the first point. A lathe profile is an open line of 2 to 64 points: start and end it on the axis, or repeat the first point for a ring. For sweep and loft the pairs are up and width. Supply two sections to interpolate or one per explicit path point. Caps default to false and frame to level.",
        "direction": "Faces point outward when a sweep or loft section runs counterclockwise, with a to the right and b up, and a lathe profile runs from low to high. The other way makes the mesh inside out. An extrude outline can run either way. List the points of a face counterclockwise as seen from its front.",
        "paths": ["[vec3(0,0,0), vec3(length,0,0)]", "fillet(points, radius, 6)", "arc(center, radius, startAngle, endAngle, 8)", "sweptPath([[extent, radius, rise]], 10)"],
        "pathRules": "fillet and arc bend in the XY plane, with angles in radians. Use place to turn them. A fillet uses at most half of each leg beside a corner. A radius that needs more becomes smaller. sweptPath starts at the origin toward +X. Its extent is metres at zero radius, degrees otherwise. A positive radius turns toward -Z. Radius and rise are metres and the sampling step is degrees. Use at most 64 rows and 32 turns. Write these calls as the path of a sweep or loft, not in a let.",
        "arguments": "Points and sizes are vec3. Optional arguments go by position, so write [] for no holes before a bevel. A face uses all zero-based indices or all vec3 points. An index counts the vertex commands and points of faces on this mesh. transform moves what this mesh already has. Meshes emit in declaration order.",
        "limits": limits
    })
}

impl<'a> Compiler<'a> {
    fn scope(&mut self) -> &mut Scope<'a> {
        self.draw.as_mut().unwrap()
    }

    /// Script functions inside a drawing keep their own names and rules.
    pub(super) fn draws(&self) -> bool {
        self.draw.is_some() && !self.functions.active()
    }

    /// The program, and the lines of its instructions and then of its meshes.
    pub(super) fn draw_program(
        &mut self,
        source: &str,
        at: Token,
        body: Tokens<'a>,
    ) -> Result<(Value, Value)> {
        let (assigned, indexed) = crate::lex::uses(body);
        // Only type identities, parameters and pure function definitions are shared with the scan.
        let mut builder = Compiler {
            draw: Some(Scope {
                assigned,
                indexed,
                ..Default::default()
            }),
            functions: std::mem::take(&mut self.functions),
            types: std::mem::take(&mut self.types),
            params: std::mem::take(&mut self.params),
            ..Default::default()
        };
        builder.types.drawing = true;
        // Instructions name register zero where they need no operand.
        builder.literal(false, 0.);
        builder.draw_block(body, 0)?;
        builder.check_meshes(at)?;
        builder.types.drawing = false;
        self.types = std::mem::take(&mut builder.types);
        self.functions = std::mem::take(&mut builder.functions);
        self.params = std::mem::take(&mut builder.params);
        let Scope {
            offsets, meshes, ..
        } = builder.scope();
        let places = offsets.iter().copied();
        let places = places.chain(meshes.declared.iter().map(|name| name.offset));
        let lines = json!(crate::lines(source, places));
        Ok((builder.compact(), lines))
    }

    pub(super) fn draw_builtin(&mut self, at: Token, args: &[Val]) -> Result<Val> {
        let &(_, op, arity) = CALLS.iter().find(|item| item.0 == at.text).unwrap();
        if args.len() != arity {
            return Err(at.error(
                code::TYPE_MISMATCH,
                format!("Expected {arity} arguments for {}", at.text),
            ));
        }
        let mut slots = [0; 2];
        for (arg, slot) in args.iter().zip(&mut slots) {
            *slot = arg.check(at, false)?.slot;
        }
        if matches!(op, Op::GridPoint) {
            let regs = (0..3)
                .map(|axis| self.calc(at, op, false, slots[0], axis, 0))
                .collect::<Result<_>>()?;
            return Ok(Val { ty: Ty::Vec3, regs });
        }
        let bit = matches!(op, Op::ButtHead | Op::ButtTail);
        Ok(self.calc(at, op, bit, slots[0], slots[1], 0)?.into())
    }

    fn draw_local(&self, name: &str) -> Option<usize> {
        let scope = self.draw.as_ref()?;
        scope.visible().find(|&i| scope.locals[i].name == name)
    }

    pub(super) fn draw_value(&mut self, id: Token<'a>) -> Result<Val> {
        if let Some(i) = self.draw_local(id.text) {
            return Ok(self.scope().locals[i].value.clone());
        }
        if let Some(value) = self.draw_setting(id) {
            return Ok(value);
        }
        if let Some(value) = self.mesh_value(id)? {
            return Ok(value);
        }
        let known = self.params.get(id.text).and_then(|p| p["type"].as_str());
        Err(id.error(
            code::UNKNOWN_NAME,
            match known {
                Some("enum") => {
                    format!("Compare '{0}' with an option, as in {0} == \"a\"", id.text)
                }
                Some("color") => format!(
                    "Use colorParam on a mesh or opacity({}) to read this color",
                    id.text
                ),
                Some("tag") => format!("A drawing cannot read the tag '{}'", id.text),
                Some(kind) => format!("A drawing cannot read '{}', a {kind} parameter", id.text),
                None => format!("Unknown name '{}'. Declare it above this line", id.text),
            },
        ))
    }

    fn draw_expr(&mut self, t: &mut Tokens<'a>) -> Result<Val> {
        let level = self.scope().level;
        self.expr(t, 0, level)
    }

    fn declare_draw(&mut self, id: Token<'a>, value: Val, mutable: bool) -> Result<()> {
        let setting = self.setting(id.text).is_some();
        let scope = self.scope();
        let locals = &scope.locals[scope.frame..];
        let parameter = scope.calls == 0 && setting;
        if parameter || locals.iter().any(|v| v.name == id.text) {
            let what = if parameter { "a parameter" } else { "declared" };
            let message = format!("'{}' is already {what}. Choose another name", id.text);
            return Err(id.error(code::DUPLICATE, message));
        }
        scope.locals.push(Local {
            name: id.text,
            value,
            mutable,
        });
        Ok(())
    }

    /// Compile instructions that are not part of the program, for their diagnostics.
    /// `dead` code is in the drawing but cannot run. A constant out of range is no mistake in it, and a mesh
    /// that it draws on counts as drawn, as it does behind a test of a parameter.
    fn discard<T>(&mut self, dead: bool, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let program = std::mem::take(&mut self.code);
        let commands = std::mem::take(&mut self.scope().commands);
        let offsets = std::mem::take(&mut self.scope().offsets);
        let drawn = self.scope().meshes.drawn.clone();
        self.scope().dead += usize::from(dead);
        let result = f(self)?;
        self.code = program;
        let scope = self.scope();
        scope.dead -= usize::from(dead);
        scope.commands = commands;
        scope.offsets = offsets;
        if !dead {
            scope.meshes.drawn = drawn;
        }
        Ok(result)
    }

    fn draw_block(&mut self, mut t: Tokens<'a>, depth: usize) -> Result<()> {
        if depth > limits::DRAW_DEPTH {
            return Err(t
                .peek()
                .error(code::LIMIT, "Drawing blocks exceed 12 levels"));
        }
        let first = self.scope().locals.len();
        while !t.take("}") {
            self.draw_statement(&mut t, depth)?;
        }
        self.scope().locals.truncate(first);
        Ok(())
    }

    fn draw_statement(&mut self, t: &mut Tokens<'a>, depth: usize) -> Result<()> {
        let at = t.name()?;
        self.spend(at, 1)?;
        let next = t.peek().text;
        // A local can have the name of a statement, and a condition can start with a list.
        let local = self.draw_local(at.text).is_some();
        let assigns = crate::lex::assigns(*t) && !STATEMENTS.contains(&at.text);
        if matches!(next, "=" | "." | "[") && (local || assigns) {
            return self.draw_assignment(at, t);
        }
        match at.text {
            "mesh" | "fn" if depth > 0 => Err(at.error(
                code::INVALID_TARGET,
                if at.text == "mesh" {
                    "Declare meshes at the top level of draw"
                } else {
                    "Declare functions at the top level of draw"
                },
            )),
            "mesh" => self.declare_mesh(t),
            "fn" => self.declare_function(t),
            "let" => {
                let id = t.name()?;
                let ty = if t.take(":") {
                    Some(self.types.read(t)?)
                } else {
                    None
                };
                t.expect("=")?;
                let value = self.draw_expr(t)?;
                t.expect(";")?;
                if let Some(ty) = ty {
                    self.types.require(id, value.ty, ty)?;
                }
                self.bind(id, value)
            }
            "if" => self.draw_if(at, t, depth),
            "for" => self.draw_for(at, t, depth),
            "return" => Err(at.error(
                code::INVALID_TARGET,
                "Use return only as the last statement of a function with a result",
            )),
            "while" => {
                let start = self.code.len();
                self.scope().loops += 1;
                let test = self.draw_flag(t)?;
                let body = t.block()?;
                self.when(self.known(test) != Some(0.), |c| {
                    let exit = c.jump(at, Op::Unless, test)?;
                    c.draw_block(body, depth + 1)?;
                    c.emit(at, Op::Jump, start, 0, 0, 0)?;
                    c.land(exit);
                    Ok(())
                })?;
                self.scope().loops -= 1;
                Ok(())
            }
            "place" => {
                self.impure(at)?;
                t.expect("(")?;
                let args = self.mesh_args(Command::Place, at, t)?;
                t.expect(")")?;
                self.command(at, Command::Place, 0, args)?;
                self.scope().places += 1;
                self.draw_block(t.block()?, depth + 1)?;
                self.scope().places -= 1;
                self.command(at, Command::End, 0, vec![])
            }
            _ if next == "(" => self.draw_call(at, t),
            _ => match mesh::command(at.text) {
                Some(kind) => self.mesh_statement(at, kind, t),
                None if local || self.mesh_value(at)?.is_some() => self.draw_assignment(at, t),
                None => Err(at.error(
                    code::UNKNOWN_NAME,
                    format!(
                        "Unknown drawing statement '{}'. The mesh commands are {}",
                        at.text,
                        mesh::command_names()
                    ),
                )),
            },
        }
    }

    /// Compile one side of `?:`, `&&` or `||`, which counts when the test is `wanted`. A side that a constant
    /// rules out is not part of the program. One that assigns by index or repeats runs only when it counts, because
    /// it could fail. Others run always, which needs no jump.
    pub(super) fn choice<T>(
        &mut self,
        at: Token,
        test: Reg,
        wanted: bool,
        f: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<T> {
        if let Some(test) = self.known(test.slot) {
            return self.when((test != 0.) == wanted, f);
        }
        let start = self.code.len();
        let test = if wanted {
            test
        } else {
            self.calc(at, Op::Not, true, test.slot, 0, 0)?
        };
        let exit = self.jump(at, Op::Unless, test.slot)?;
        let first = self.code.len();
        let value = f(self)?;
        let jumps = self.code[first..].as_chunks::<5>().0.iter().any(|op| {
            let op = Op::decode(op[0] as u32);
            matches!(op, Some(Op::Store | Op::Jump | Op::Unless))
        });
        if jumps {
            self.land(exit);
        } else {
            self.code.drain(start..first);
            self.scope().offsets.drain(start / 5..first / 5);
        }
        Ok(value)
    }

    /// Compile code in its place, or only for its diagnostics if it never `runs`.
    fn when<T>(&mut self, runs: bool, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        if runs { f(self) } else { self.discard(true, f) }
    }

    /// A jump. Its destination is set by `land`.
    fn jump(&mut self, at: Token, op: Op, test: usize) -> Result<usize> {
        self.emit(at, op, 0, test, 0, 0)?;
        Ok(self.code.len() - 4)
    }

    fn land(&mut self, target: usize) {
        self.code[target] = self.code.len();
    }

    fn draw_if(&mut self, at: Token<'a>, t: &mut Tokens<'a>, depth: usize) -> Result<()> {
        let mut ends = Vec::new();
        // A condition known to hold makes the rest of the chain unreachable.
        let mut live = true;
        loop {
            let test = self.when(live, |c| c.draw_flag(t))?;
            let body = t.block()?;
            let known = self.known(test);
            if live && known.is_none() {
                let exit = self.jump(at, Op::Unless, test)?;
                self.draw_block(body, depth + 1)?;
                if t.peek().text == "else" {
                    ends.push(self.jump(at, Op::Jump, 0)?);
                }
                self.land(exit);
            } else {
                let runs = live && known != Some(0.);
                self.when(runs, |c| c.draw_block(body, depth + 1))?;
                live &= !runs;
            }
            if !t.take("else") {
                break;
            }
            if !t.take("if") {
                let body = t.block()?;
                self.when(live, |c| c.draw_block(body, depth + 1))?;
                break;
            }
        }
        for end in ends {
            self.land(end);
        }
        Ok(())
    }

    /// A register that the program changes, starting from this value.
    fn variable(&mut self, at: Token, value: Reg) -> Result<Reg> {
        let first = self.known(value.slot).filter(|_| self.scope().loops == 0);
        let reg = self.register(value.bit, first.unwrap_or(0.));
        if first.is_none() {
            self.emit(at, Op::Copy, reg.slot, value.slot, 0, 0)?;
        }
        Ok(reg)
    }

    fn draw_for(&mut self, at: Token<'a>, t: &mut Tokens<'a>, depth: usize) -> Result<()> {
        let paren = t.peek();
        if paren.text == "(" {
            let message = "Write a loop without parentheses, as in for i in 0..3 { }";
            return Err(paren.error(code::SYNTAX, message));
        }
        let id = t.name()?;
        t.expect("in")?;
        let from = t.peek();
        let first = self.draw_expr(t)?;
        // The body can assign the bounds or the list, so the loop keeps its own.
        let (start, end, list) = if matches!(first.ty, Ty::Array(_)) {
            let (ty, _) = self.types.elements(first.ty, id)?;
            let list = self.list(id, &first.regs, true)?;
            let end = self.literal(false, list.len() as f64);
            (self.literal(false, 0.), end, Some((ty, list)))
        } else {
            let start = first.check(from, false)?;
            let start = self.calc(at, Op::Floor, false, start.slot, 0, 0)?;
            t.expect("..")?;
            let dot = t.peek();
            if dot.text.starts_with('.') {
                return Err(dot.error(code::SYNTAX, "Write two dots, as in 0..3"));
            }
            let end = self.draw_number(t)?;
            let end = self.calc(at, Op::Floor, false, end, 0, 0)?;
            (start, end, None)
        };
        let step = list.as_ref().map_or(1, |&(ty, _)| self.types.width(ty));
        let body = t.block()?;
        let index = self.variable(id, start)?;
        let head = self.code.len();
        let ends = self.known(start.slot).zip(self.known(end.slot));
        self.scope().loops += 1;
        self.when(ends.is_none_or(|(start, end)| start < end), |c| {
            let test = c.calc(id, Op::Lt, true, index.slot, end.slot, 0)?;
            let exit = c.jump(at, Op::Unless, test.slot)?;
            let value = match list {
                Some((ty, list)) => {
                    let regs = c.load(id, &list, 0..step, index.slot)?;
                    Val { ty, regs }
                }
                None => index.into(),
            };
            c.declare_draw(id, value, false)?;
            c.draw_block(body, depth + 1)?;
            c.scope().locals.pop();
            let step = c.literal(false, step as f64);
            c.emit(id, Op::Add, index.slot, index.slot, step.slot, 0)?;
            c.emit(at, Op::Jump, head, 0, 0, 0)?;
            c.land(exit);
            Ok(())
        })?;
        self.scope().loops -= 1;
        Ok(())
    }
}

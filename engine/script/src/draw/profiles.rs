//! Profiles are bounded lists of expressions. The number of points is known at compile time.
//! Coordinates, axes and segments are sampled at the command's execution site.
use super::mesh::{PROFILE, SEGMENTS};
use super::{Ty, Val, another};
use crate::{Compiler, Result, Tokens, code};

pub(super) const PATH_POINTS: usize = 256;

// The order of the square bits in engine/drawing/src/primitives.rs.
const SIDES: &[&str] = &["x-", "x+", "y-", "y+", "z-", "z+"];

/// Whether a list is written out here. In [a, b][i] the list is part of an expression.
fn written(t: &Tokens) -> bool {
    let mut depth = 0;
    let mut rest = t.0.iter().skip_while(|token| {
        match token.text {
            "[" => depth += 1,
            "]" => depth -= 1,
            _ => {}
        }
        depth > 0
    });
    t.peek().text == "[" && rest.nth(1).is_none_or(|next| next.text != "[")
}

impl<'a> Compiler<'a> {
    pub(super) fn draw_number(&mut self, t: &mut Tokens<'a>) -> Result<usize> {
        let at = t.peek();
        Ok(self.draw_expr(t)?.check(at, false)?.slot)
    }

    pub(super) fn draw_flag(&mut self, t: &mut Tokens<'a>) -> Result<usize> {
        let at = t.peek();
        let value = self.draw_expr(t)?;
        let next = t.peek();
        if next.text == "=" {
            return Err(next.error(code::SYNTAX, "Compare with =="));
        }
        Ok(value.check(at, true)?.slot)
    }

    fn draw_vec(&mut self, t: &mut Tokens<'a>, slots: &mut Vec<usize>) -> Result<()> {
        let at = t.peek();
        let Val { ty, regs } = self.draw_expr(t)?;
        self.types.require(at, ty, Ty::Vec3)?;
        slots.extend(regs.iter().map(|r| r.slot));
        Ok(())
    }

    /// The registers of a list of points, which is written out or the value of an expression.
    fn draw_points(
        &mut self,
        t: &mut Tokens<'a>,
        point: Ty,
        (least, most): (usize, usize),
        rule: &str,
    ) -> Result<Vec<usize>> {
        let at = t.peek();
        let width = self.types.width(point);
        let mut slots = Vec::new();
        if written(t) {
            t.list(|t| {
                let item = t.peek();
                if slots.len() >= width * most {
                    return Err(item.error(code::LIMIT, rule));
                }
                let Val { ty, regs } = self.draw_expr(t)?;
                self.types.require(item, ty, point)?;
                slots.extend(regs.iter().map(|r| r.slot));
                Ok(())
            })?;
        } else {
            let Val { ty, regs } = self.draw_expr(t)?;
            let (item, _) = self.types.elements(ty, at)?;
            self.types.require(at, item, point)?;
            slots.extend(regs.iter().map(|r| r.slot));
        }
        if slots.len() < width * least {
            return Err(at.error(code::INVALID_VALUE, rule));
        }
        Ok(slots)
    }

    fn draw_section(&mut self, t: &mut Tokens<'a>) -> Result<Vec<usize>> {
        let pair = self.types.array(t.peek(), Ty::Num, 2)?;
        let rule = "A closed section needs 3 to 64 points";
        self.draw_points(t, pair, (3, PROFILE), rule)
    }

    /// Several sections, each in a list of its own or all of them in one value.
    fn draw_sections(&mut self, t: &mut Tokens<'a>, rule: &str) -> Result<Vec<Vec<usize>>> {
        let mut sections = Vec::new();
        if written(t) {
            t.list(|t| {
                sections.push(self.draw_section(t)?);
                Ok(())
            })?;
            return Ok(sections);
        }
        let at = t.peek();
        let pair = self.types.array(at, Ty::Num, 2)?;
        let Val { ty, regs } = self.draw_expr(t)?;
        let sizes = self.types.elements(ty, at).and_then(|(section, count)| {
            let (point, points) = self.types.elements(section, at)?;
            self.types.require(at, point, pair)?;
            Ok((count, points))
        });
        let Some((count, 3..)) = sizes.ok() else {
            return Err(at.error(code::TYPE_MISMATCH, rule));
        };
        let slots: Vec<_> = regs.iter().map(|r| r.slot).collect();
        sections.extend(slots.chunks(slots.len() / count).map(Vec::from));
        Ok(sections)
    }

    fn draw_path_points(&mut self, t: &mut Tokens<'a>) -> Result<Vec<usize>> {
        let rule = "A path needs 2 to 256 points";
        self.draw_points(t, Ty::Vec3, (2, PATH_POINTS), rule)
    }

    fn draw_segments(&mut self, t: &mut Tokens<'a>, least: usize) -> Result<usize> {
        let at = t.peek();
        let count = self.draw_number(t)?;
        let valid = |n: f64| n.fract() == 0. && (least..=SEGMENTS).contains(&(n as usize));
        let expected = format!("Expected {least} to {SEGMENTS} segments, a whole number");
        self.check_constant(at, count, valid, &expected)?;
        Ok(count)
    }

    fn path_segments(&mut self, t: &mut Tokens<'a>, default: f64) -> Result<usize> {
        if another(t) {
            self.draw_segments(t, 1)
        } else {
            Ok(self.literal(false, default).slot)
        }
    }

    // The path tags match the SDK requests in engine/drawing/src/path.rs.
    fn draw_path(&mut self, t: &mut Tokens<'a>) -> Result<(usize, Vec<usize>)> {
        let at = t.peek();
        let call = t.0.get(1).is_some_and(|next| next.text == "(");
        if !call || !matches!(at.text, "fillet" | "arc" | "sweptPath") || self.scripted(at.text) {
            return Ok((0, self.draw_path_points(t)?));
        }
        t.next();
        t.expect("(")?;
        let (mode, slots) = match at.text {
            "fillet" => {
                let points = self.draw_path_points(t)?;
                t.expect(",")?;
                let mut args = vec![self.draw_number(t)?, self.path_segments(t, 6.)?];
                args.extend(points);
                (11, args)
            }
            "arc" => {
                let mut args = Vec::new();
                self.draw_vec(t, &mut args)?;
                for _ in 0..3 {
                    t.expect(",")?;
                    args.push(self.draw_number(t)?);
                }
                args.push(self.path_segments(t, 8.)?);
                (12, args)
            }
            _ => {
                let row = self.types.array(at, Ty::Num, 3)?;
                let rule = "A swept path needs 1 to 64 rows of extent, radius and rise";
                let rows = self.draw_points(t, row, (1, 64), rule)?;
                let step = if another(t) {
                    self.draw_number(t)?
                } else {
                    self.literal(false, 10.).slot
                };
                (13, [vec![step], rows].concat())
            }
        };
        t.take(",");
        t.expect(")")?;
        Ok((mode, slots))
    }

    pub(super) fn loft_args(&mut self, t: &mut Tokens<'a>, loft: bool) -> Result<Vec<usize>> {
        let at = t.peek();
        let sections = if loft {
            self.draw_sections(t, "Expected a list of sections, as in [start, end]")?
        } else {
            vec![self.draw_section(t)?]
        };
        t.expect(",")?;
        let (mode, path) = self.draw_path(t)?;
        let n = sections.len();
        if loft && (n < 2 || (n != 2 && (mode != 0 || n != path.len() / 3))) {
            return Err(at.error(
                code::INVALID_VALUE,
                "Give two sections or one per explicit path point",
            ));
        }
        let size = sections[0].len();
        if sections.iter().any(|section| section.len() != size) {
            return Err(at.error(
                code::INVALID_VALUE,
                "Loft sections must have the same number of points",
            ));
        }
        let caps = if another(t) {
            let at = t.peek();
            if at.text.starts_with('"') {
                let message = "Give caps before the frame, as in false, \"transport\"";
                return Err(at.error(code::TYPE_MISMATCH, message));
            }
            self.draw_flag(t)?
        } else {
            self.literal(false, 0.).slot
        };
        let transport = if another(t) {
            let frame = t.next();
            match frame.string()?.as_str() {
                "level" => 0.,
                "transport" => 1.,
                _ => {
                    return Err(
                        frame.error(code::INVALID_VALUE, "Expected level or transport frame")
                    );
                }
            }
        } else {
            0.
        };
        let mut args: Vec<_> = [mode, size / 2, n]
            .map(|x| self.literal(false, x as f64).slot)
            .into();
        args.extend([caps, self.literal(false, transport).slot]);
        args.extend(sections.concat());
        args.extend(path);
        Ok(args)
    }

    fn draw_axis(&mut self, t: &mut Tokens<'a>) -> Result<usize> {
        let at = t.peek();
        let axis = self.draw_number(t)?;
        let expected = "Expected axis \"x\", \"y\" or \"z\"";
        self.check_constant(at, axis, |n| matches!(n, 0. | 1. | 2.), expected)?;
        Ok(axis)
    }

    pub(super) fn lathe_args(&mut self, t: &mut Tokens<'a>) -> Result<Vec<usize>> {
        let axis = self.draw_axis(t)?;
        t.expect(",")?;
        let segments = self.draw_segments(t, 3)?;
        t.expect(",")?;
        let start = self.draw_number(t)?;
        t.expect(",")?;
        let at = t.peek();
        let smooth = self.draw_expr(t)?;
        if smooth.ty != Ty::Bool {
            let message = "Give true for smooth sides or false before the profile";
            return Err(at.error(code::TYPE_MISMATCH, message));
        }
        let smooth = smooth.regs[0].slot;
        t.expect(",")?;
        let at = t.peek();
        let pair = self.types.array(at, Ty::Num, 2)?;
        let rule = "A lathe profile needs 2 to 64 points";
        let profile = self.draw_points(t, pair, (2, PROFILE), rule)?;
        for &[radius, _] in profile.as_chunks::<2>().0 {
            let expected = "A lathe radius cannot be negative";
            self.check_constant(at, radius, |r| r >= 0., expected)?;
        }
        let mut args = vec![axis, segments, smooth, start];
        if another(t) {
            self.draw_vec(t, &mut args)?;
        } else {
            args.extend([self.literal(false, 0.).slot; 3]);
        }
        args.extend(profile);
        Ok(args)
    }

    pub(super) fn bevel_args(&mut self, t: &mut Tokens<'a>) -> Result<Vec<usize>> {
        let mut args = Vec::new();
        self.draw_vec(t, &mut args)?;
        t.expect(",")?;
        self.draw_vec(t, &mut args)?;
        t.expect(",")?;
        let bevel = t.peek();
        if bevel.text == "[" {
            return Err(bevel.error(code::TYPE_MISMATCH, "Give the bevel before the sides"));
        }
        args.push(self.draw_number(t)?);
        let mut square = 0;
        if another(t) {
            t.list(|t| {
                let side = t.next();
                let bit = SIDES.iter().position(|s| side.text.trim_matches('"') == *s);
                let Some(bit) = bit.filter(|_| side.text.starts_with('"')) else {
                    let sides = SIDES.join("\", \"");
                    let message = format!("Expected one of the sides \"{sides}\"");
                    return Err(side.error(code::INVALID_VALUE, message));
                };
                if square & (1u32 << bit) != 0 {
                    return Err(side.error(code::DUPLICATE, "Duplicate side"));
                }
                square |= 1u32 << bit;
                Ok(())
            })?;
        }
        args.push(self.literal(false, f64::from(square)).slot);
        Ok(args)
    }

    pub(super) fn extrude_args(&mut self, t: &mut Tokens<'a>) -> Result<Vec<usize>> {
        let mut args = vec![self.draw_axis(t)?];
        for _ in 0..2 {
            t.expect(",")?;
            args.push(self.draw_number(t)?);
        }
        t.expect(",")?;
        let outline = self.draw_section(t)?;
        let edges = outline.len() / 2;
        let mut rings = vec![outline];
        if another(t) {
            let rule = "Expected a list of holes, as in [hole]. Write [] for none";
            rings.extend(self.draw_sections(t, rule)?);
        }
        args.push(if another(t) {
            self.draw_number(t)?
        } else {
            self.literal(false, 0.).slot
        });
        let mut square = Vec::new();
        if another(t) {
            let at = t.peek();
            let rule = format!("Expected the numbers of edges, 0 to {}", edges - 1);
            square = self.draw_points(t, Ty::Num, (0, edges), &rule)?;
            for &edge in &square {
                let valid = |n: f64| n.fract() == 0. && (0. ..edges as f64).contains(&n);
                self.check_constant(at, edge, valid, &rule)?;
            }
        }
        // The kernel reads every list after its length.
        args.push(self.literal(false, square.len() as f64).slot);
        args.extend(square);
        for ring in rings {
            args.push(self.literal(false, (ring.len() / 2) as f64).slot);
            args.extend(ring);
        }
        Ok(args)
    }
}

#[cfg(test)]
mod tests {
    use crate::code;
    use serde_json::Value;

    fn compile(body: &str) -> Value {
        let source = format!("oip Part {{ draw {{ mesh m {{}};\n{body}\n}} }}");
        serde_json::from_str(&crate::compile(&source)).unwrap()
    }

    #[test]
    fn malformed_sections_paths_and_transforms_have_locations() {
        let s = "[[0,0],[1,0],[1,1]]";
        let path = "[vec3(0,0,0),vec3(1,0,0)]";
        for (diagnostic, body) in [
            (code::INVALID_VALUE, format!("sweep m([[0,0]],{path});")),
            (code::INVALID_VALUE, format!("sweep m({s},[vec3(0,0,0)]);")),
            (code::TYPE_MISMATCH, format!("sweep m({s},[1,2]);")),
            (code::TYPE_MISMATCH, format!("sweep m({s},{s});")),
            (code::TYPE_MISMATCH, format!("sweep m([1,2,3],{path});")),
            (
                code::INVALID_VALUE,
                format!("sweep m({s},arc(vec3(0,0,0),1,0,1,257));"),
            ),
            (
                code::INVALID_VALUE,
                format!("sweep m({s},{path},true,\"unknown\");"),
            ),
            (
                code::INVALID_VALUE,
                format!("loft m([{s},{s},{s}],{path});"),
            ),
            (
                code::INVALID_VALUE,
                format!("loft m([{s},[[0,0],[1,0],[1,1],[0,1]]],{path});"),
            ),
            (code::INVALID_VALUE, format!("extrude m(\"u\",0,1,{s});")),
            (code::INVALID_VALUE, format!("extrude m(3,0,1,{s});")),
            (code::TYPE_MISMATCH, format!("extrude m(\"z\",0,true,{s});")),
            (code::INVALID_TARGET, "transform m(vec3(1,2,3));".into()),
            (
                code::TYPE_MISMATCH,
                format!("sweep m({s},{path}); transform m(1);"),
            ),
        ] {
            let result = compile(&body);
            assert_eq!(result["code"], diagnostic, "{body}: {result}");
            assert_eq!(result["line"], 2, "{result}");
            assert!(result.get("draw").is_none());
        }
    }

    #[test]
    fn a_path_can_compute_its_segments_and_the_last_argument_can_end_in_a_comma() {
        let s = "[[0,0],[1,0],[1,1],]";
        for body in [
            format!("let n = gridCount() + 2; sweep m({s}, arc(vec3(0,0,0), 1, 0, 1, n));"),
            format!(
                "sweep m({s}, fillet([vec3(0,0,0), vec3(1,0,0), vec3(1,1,0),], 0.1, floor(6.5),), true, \"level\",);"
            ),
            format!("sweep m({s}, sweptPath([[1, 0, 0],], 5,),);"),
            format!("loft m([{s}, {s},], [vec3(0,0,0), vec3(1,0,0)], true,);"),
            format!("extrude m(\"z\", 0, 1, {s}, [], 0.1, [0, 2,],);"),
            format!("extrude m(\"z\", 0, 1, {s}, [{s},],);"),
            "lathe m(\"z\", 18, 0, true, [[1, 0], [1, 1],], vec3(0, 0, 0,),);".into(),
            "bevelBox m(vec3(1,1,1), vec3(0,0,0), 0.1, [\"y-\",],);".into(),
            "fn f(a: number, b: number,) { box m(vec3(a, b, 1), vec3(0,0,0),); } f(1, 2,);".into(),
        ] {
            let result = compile(&body);
            assert!(result.get("error").is_none(), "{body}: {result}");
        }
    }

    #[test]
    fn a_path_uses_a_function_of_the_script_with_the_name_of_a_path() {
        let setup = "fn arc(x: number) -> [vec3; 2] { return [vec3(0,0,0), vec3(x,0,0)]; }";
        let sweep = |path: &str| {
            let body = format!("{setup} sweep m([[0,0],[1,0],[1,1]], {path});");
            let result = compile(&body);
            assert!(result.get("error").is_none(), "{result}");
            result["draw"]["commands"].clone()
        };
        assert_eq!(sweep("arc(2)"), sweep("[vec3(0,0,0), vec3(2,0,0)]"));
    }

    const LISTS: &str = "let a = [[0,0],[1,0],[1,1]]; let b = [[0,0],[2,0],[2,2]];
        let p = [vec3(0,0,0), vec3(1,0,0)]; let q = [vec3(0,0,0), vec3(2,0,0)];
        let both = [a, b]; let edges = [0, 2];";

    fn draw(body: &str) -> Value {
        let result = compile(&format!("{LISTS} {body}"));
        assert!(result.get("error").is_none(), "{body}: {result}");
        result["draw"]["commands"].clone()
    }

    #[test]
    fn one_value_can_hold_all_holes_sections_or_edges() {
        for (value, written) in [
            (
                "extrude m(\"z\", 0, 1, a, both);",
                "extrude m(\"z\", 0, 1, a, [a, b]);",
            ),
            (
                "extrude m(\"z\", 0, 1, a, [], 0.1, edges);",
                "extrude m(\"z\", 0, 1, a, [], 0.1, [0, 2]);",
            ),
            ("loft m(both, p);", "loft m([a, b], p);"),
            ("loft m([both, [b, a]][1], p);", "loft m([b, a], p);"),
        ] {
            assert_eq!(draw(value), draw(written), "{value}");
        }
        for (body, message) in [
            ("extrude m(\"z\", 0, 1, a, b);", "Expected a list of holes"),
            (
                "extrude m(\"z\", 0, 1, a, 0.1);",
                "Expected a list of holes",
            ),
            ("extrude m(\"z\", 0, 1, a, p);", "Expected a list of holes"),
            ("loft m(a, p);", "Expected a list of sections"),
            ("loft m([], p);", "Give two sections"),
        ] {
            let error = compile(&format!("{LISTS} {body}"))["error"].to_string();
            assert!(error.contains(message), "{body}: {error}");
        }
    }

    #[test]
    fn an_index_can_pick_the_outline_or_the_path() {
        assert_eq!(
            draw("extrude m(\"z\", 0, 1, [a, b][1], [[b, a][1]]);"),
            draw("extrude m(\"z\", 0, 1, b, [a]);")
        );
        assert_eq!(
            draw("sweep m([a, b][0], [p, q][1]);"),
            draw("sweep m(a, q);")
        );
        assert_eq!(
            draw("loft m([[a, b][1], a], p);"),
            draw("loft m([b, a], p);")
        );
    }

    #[test]
    fn large_commands_fail_before_emission() {
        let section = format!("[{}]", "[0,1],".repeat(64));
        let path = format!("[{}]", "vec3(0,0,0),".repeat(256));
        let result = compile(&format!("loft m([{section},{section}],{path});"));
        assert_eq!(result["code"], code::LIMIT, "{result}");
    }
}

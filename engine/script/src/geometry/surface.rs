//! Profiles and paths stay compact in the rig. The mesh builder samples them
//! with the same sweep frames as conveyors, once it knows placement parameters.
use super::{Compiler, Result, Tokens, code};
use crate::Token;
use serde_json::{Value, json};

const PROFILE: usize = 64;

impl Compiler<'_> {
    fn scalar(&self, args: &mut Tokens) -> Result<Value> {
        let (value, reference) = self.coordinate(args)?;
        Ok(if let Some(mut binding) = reference {
            binding["value"] = json!(value);
            binding
        } else {
            json!(value)
        })
    }

    fn points<const N: usize>(
        &self,
        args: &mut Tokens,
        min: usize,
        max: usize,
    ) -> Result<Vec<[Value; N]>> {
        let start = args.peek();
        args.expect("(")?;
        let mut points = Vec::new();
        loop {
            if points.len() >= max {
                return Err(args
                    .peek()
                    .error(code::LIMIT, format!("Expected at most {max} points")));
            }
            args.expect("(")?;
            let mut row = [const { Value::Null }; N];
            for (axis, item) in row.iter_mut().enumerate() {
                if axis > 0 {
                    args.expect(",")?;
                }
                *item = self.scalar(args)?;
            }
            args.expect(")")?;
            points.push(row);
            if !args.take(",") {
                break;
            }
        }
        args.expect(")")?;
        if points.len() < min {
            return Err(start.error(
                code::INVALID_VALUE,
                format!("Expected at least {min} points"),
            ));
        }
        Ok(points)
    }

    pub(super) fn surface(&self, kind: Token, args: &mut Tokens) -> Result<Value> {
        if kind.text == "mesh" {
            return self.indexed_mesh(args);
        }
        let profile = self.points::<2>(args, 3, PROFILE)?;
        let mut area = 0.;
        for (i, [x, y]) in profile.iter().enumerate() {
            let [a, b] = &profile[(i + 1) % profile.len()];
            if number(a) == number(x) && number(b) == number(y) {
                return Err(kind.error(
                    code::INVALID_VALUE,
                    "Omit repeated points. The profile closes automatically.",
                ));
            }
            area += number(x) * number(b) - number(a) * number(y);
        }
        if !area.is_finite() || area == 0. {
            return Err(kind.error(code::INVALID_VALUE, "Expected a profile with nonzero area"));
        }
        if kind.text == "extrude" {
            args.expect("from")?;
            let from = self.scalar(args)?;
            args.expect("to")?;
            let to = self.scalar(args)?;
            if number(&from) == number(&to) {
                return Err(kind.error(
                    code::INVALID_VALUE,
                    "Extrusion needs two different endpoints",
                ));
            }
            let axis = if args.take("axis") {
                let axis = args.name()?;
                if !matches!(axis.text, "x" | "y" | "z") {
                    return Err(axis.error(code::INVALID_VALUE, "Expected x, y or z"));
                }
                axis.text
            } else {
                "z"
            };
            return Ok(json!({"kind":"extrude","profile":profile,"from":from,"to":to,"axis":axis}));
        }
        if args.take("rows") {
            let rows = self.points::<3>(args, 1, 64)?;
            let mut degrees = 0.;
            for [extent, radius, _] in &rows {
                if number(extent) <= 0. || number(radius).abs() >= 1000. {
                    return Err(kind.error(
                        code::INVALID_VALUE,
                        "Expected positive row extent and absolute radius below 1000 m",
                    ));
                }
                if number(radius) != 0. {
                    degrees += number(extent);
                }
            }
            if degrees > 32. * 360. {
                return Err(kind.error(code::LIMIT, "A path can turn at most 32 times"));
            }
            Ok(json!({"kind":"curve","profile":profile,"rows":rows}))
        } else {
            args.expect("along")?;
            let path = self.points::<3>(args, 2, 256)?;
            if path.windows(2).any(|pair| same_point(&pair[0], &pair[1])) {
                return Err(kind.error(
                    code::INVALID_VALUE,
                    "Adjacent path stations must be distinct",
                ));
            }
            Ok(json!({"kind":"sweep","profile":profile,"path":path}))
        }
    }

    fn indexed_mesh(&self, args: &mut Tokens) -> Result<Value> {
        let vertices = self.points::<3>(args, 3, 512)?;
        args.expect("triangles")?;
        args.expect("(")?;
        let mut triangles = Vec::new();
        loop {
            let at = args.peek();
            if triangles.len() >= 1024 {
                return Err(at.error(code::LIMIT, "Expected at most 1024 triangles"));
            }
            args.expect("(")?;
            let mut tri = [0; 3];
            for (i, index) in tri.iter_mut().enumerate() {
                if i > 0 {
                    args.expect(",")?;
                }
                let at = args.next();
                let n = at.number()?;
                if n.fract() != 0. || n < 0. || n >= vertices.len() as f64 {
                    return Err(at.error(code::INVALID_VALUE, "Expected a zero-based vertex index"));
                }
                *index = n as usize;
            }
            args.expect(")")?;
            let [a, b, c] = tri;
            if a == b || b == c || a == c {
                return Err(at.error(
                    code::INVALID_VALUE,
                    "A triangle needs three distinct vertices",
                ));
            }
            triangles.push(tri);
            if !args.take(",") {
                break;
            }
        }
        args.expect(")")?;
        let uv = if args.take("uv") {
            Some(self.points::<2>(args, vertices.len(), vertices.len())?)
        } else {
            None
        };
        let mut recipe = json!({"kind":"mesh","vertices":vertices,"triangles":triangles});
        if let Some(uv) = uv {
            recipe["uv"] = json!(uv);
        }
        Ok(recipe)
    }
}

fn number(v: &Value) -> f64 {
    v.as_f64().unwrap_or_else(|| v["value"].as_f64().unwrap())
}

fn same_point(a: &[Value; 3], b: &[Value; 3]) -> bool {
    a.iter().zip(b).all(|(x, y)| number(x) == number(y))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    fn build(command: &str) -> Value {
        serde_json::from_str(&crate::compile(&format!(
            "oip Rail {{ param span:number=2; geometry {{\n {command} }} }}"
        )))
        .unwrap()
    }

    #[test]
    fn published_surface_commands_compile_and_keep_parameter_bindings() {
        let caps: Value = serde_json::from_str(&crate::capabilities()).unwrap();
        for op in ["extrude", "sweep", "curve", "mesh"] {
            let out = build(caps["geometry"]["shapes"][op].as_str().unwrap());
            let link = &out["geometry"]["links"][0];
            assert_eq!(link["shape"]["recipe"]["kind"], op, "{out}");
            assert_eq!(link["collision"], "none");
        }
        let deck = build(r#"box "lane" (span,0.1,0.5) conveys;"#);
        assert_eq!(deck["geometry"]["links"][0]["conveys"], true);
        let out = build(
            r#"sweep "bar" ((0,0),(1,0),(0,1)) along ((0,0,0),(span/2+1,0,0)) parent "lane";"#,
        );
        let link = &out["geometry"]["links"][0];
        assert_eq!(link["parent"], "lane");
        assert_eq!(
            link["shape"]["recipe"]["path"][1][0],
            json!({"param":"span","value":2.,"add":1.,"scale":0.5})
        );
    }

    #[test]
    fn malformed_surfaces_and_conveyors_have_source_locations() {
        for cmd in [
            r#"box "lane" (1,1,1) visual conveys;"#,
            r#"box "lane" (1,1,1) conveys throughDeck;"#,
            r#"cylinder "lane" (1,1) conveys;"#,
            r#"extrude "tab" ((0,0),(1,0),(0,1)) from 0 to 0;"#,
            r#"extrude "tab" ((0,0),(1,0),(2,0)) from 0 to 1;"#,
            r#"extrude "tab" ((0,0),(1,0),(0,1)) from 0 to 1 axis w;"#,
            r#"sweep "bar" ((0,0),(1,0),(0,1)) rows ((18000,1,0));"#,
            r#"sweep "bar" ((0,0),(1,0),(0,1)) along ((0,0,0),(0,0,0));"#,
            r#"mesh "fin" ((0,0,0),(1,0,0),(0,1,0)) triangles ((0,1,3));"#,
            r#"mesh "fin" ((0,0,0),(1,0,0),(0,1,0)) triangles ((0,1,1));"#,
            r#"mesh "fin" ((0,0,0),(1,0,0),(0,1,0)) triangles ((0,1,2)) uv ((0,0));"#,
            r#"mesh "fin" ((0,0,0),(1,0,0),(0,1,0)) triangles ((0,1,2)) throughDeck;"#,
        ] {
            let out = build(cmd);
            assert_eq!(out["line"], 2, "{cmd}: {out}");
            assert!(out["column"].as_u64().unwrap() > 1);
            assert!(out.get("geometry").is_none());
        }
    }
}

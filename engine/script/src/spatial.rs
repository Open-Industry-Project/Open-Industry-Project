//! Spatial values are groups of scalar registers. Constructors and transposes
//! only reorder references. Arithmetic shares the scan's instruction budget.
use super::{
    Compiler, Op, Reg, Result, Token, code,
    values::{Ty, Val},
};

const SIGNATURES: &[(&str, &str)] = &[
    ("vec3", "vec3(x, y, z) takes three numbers."),
    ("mat3", "mat3(row0, row1, row2) takes three vec3 rows."),
    ("quat", "quat(x, y, z, w) takes four numbers, scalar last."),
    (
        "add",
        "add(a, b) adds matching vec3, mat3 or quat values component by component.",
    ),
    (
        "sub",
        "sub(a, b) subtracts matching vec3, mat3 or quat values component by component.",
    ),
    (
        "scale",
        "scale(value, factor) multiplies a vec3, mat3 or quat by a number.",
    ),
    ("dot", "dot(vec3, vec3) returns the scalar dot product."),
    (
        "cross",
        "cross(vec3, vec3) returns the right-handed vector product.",
    ),
    (
        "length",
        "length(value) returns the magnitude of a vec3 or quat.",
    ),
    (
        "normalize",
        "normalize(value) returns a unit vec3 or quat. A zero vector stays zero. A zero quaternion gives the identity.",
    ),
    (
        "transform",
        "transform(mat3, vec3) multiplies the matrix by a column vector.",
    ),
    ("transpose", "transpose(mat3) swaps rows and columns."),
    (
        "mul",
        "mul(a, b) takes two mat3 or two quat values. The product applies b first.",
    ),
    (
        "axisAngle",
        "axisAngle(axis, radians) returns a right-handed quaternion. The vec3 axis is normalized. A zero axis gives the identity.",
    ),
    (
        "rotationMatrix",
        "rotationMatrix(quat) returns a mat3. Quaternion scale is ignored. Zero gives the identity.",
    ),
    (
        "rotate",
        "rotate(quat, vec3) applies the quaternion's rotation matrix to a vector.",
    ),
];

pub(super) fn capabilities() -> serde_json::Value {
    SIGNATURES.iter().copied().collect()
}

pub(super) fn builtin(name: &str) -> bool {
    SIGNATURES.iter().any(|&(key, _)| name == key)
}

impl Compiler<'_> {
    pub(super) fn spatial(&mut self, at: Token, args: &[Val]) -> Result<Val> {
        use Ty::{Mat3, Num, Quat, Vec3};
        let mut math = Math { compiler: self, at };
        let kinds: Vec<_> = args.iter().map(|a| a.ty).collect();
        let regs = |i: usize| args[i].regs.as_slice();
        let packed = || args.iter().flat_map(|a| a.regs.iter().copied()).collect();
        let (ty, regs) = match (at.text, kinds.as_slice()) {
            ("vec3", [Num, Num, Num]) => (Vec3, packed()),
            ("quat", [Num, Num, Num, Num]) => (Quat, packed()),
            ("mat3", [Vec3, Vec3, Vec3]) => (Mat3, packed()),
            ("add" | "sub", [Vec3, Vec3] | [Quat, Quat] | [Mat3, Mat3]) => {
                let op = if at.text == "add" { Op::Add } else { Op::Sub };
                let result = regs(0)
                    .iter()
                    .zip(regs(1))
                    .map(|(&x, &y)| math.binary(op, x, y));
                (args[0].ty, result.collect::<Result<_>>()?)
            }
            ("scale", [Vec3 | Mat3 | Quat, Num]) => (args[0].ty, math.scale(regs(0), regs(1)[0])?),
            ("dot", [Vec3, Vec3]) => (Num, vec![math.dot(regs(0), regs(1))?]),
            ("cross", [Vec3, Vec3]) => (Vec3, math.cross(regs(0), regs(1))?),
            ("length", [Vec3 | Quat]) => {
                let (scaled, max) = math.rescale(regs(0))?;
                let length = math.norm(&scaled)?;
                (Num, vec![math.binary(Op::Mul, length, max)?])
            }
            ("normalize", [Vec3 | Quat]) => (args[0].ty, math.normalize(regs(0))?.0),
            ("transpose", [Mat3]) => (Mat3, transpose(regs(0))),
            ("transform", [Mat3, Vec3]) => (Vec3, math.product(regs(0), regs(1))?),
            ("mul", [Mat3, Mat3]) => (Mat3, math.product(regs(0), &transpose(regs(1)))?),
            ("mul", [Quat, Quat]) => (Quat, math.hamilton(regs(0), regs(1))?),
            ("axisAngle", [Vec3, Num]) => (Quat, math.axis_angle(regs(0), regs(1)[0])?),
            ("rotationMatrix", [Quat]) => (Mat3, math.rotation(regs(0))?),
            ("rotate", [Quat, Vec3]) => {
                let matrix = math.rotation(regs(0))?;
                (Vec3, math.product(&matrix, regs(1))?)
            }
            _ => {
                let help = SIGNATURES.iter().find(|&&(name, _)| name == at.text);
                return Err(at.error(
                    code::TYPE_MISMATCH,
                    help.map_or("Invalid spatial call", |p| p.1),
                ));
            }
        };
        Ok(Val { ty, regs })
    }
}

fn transpose(m: &[Reg]) -> Vec<Reg> {
    [0, 3, 6, 1, 4, 7, 2, 5, 8].map(|i| m[i]).to_vec()
}

struct Math<'c, 's, 't> {
    compiler: &'c mut Compiler<'s>,
    at: Token<'t>,
}

impl Math<'_, '_, '_> {
    fn unary(&mut self, op: Op, x: Reg) -> Result<Reg> {
        self.compiler.calc(self.at, op, false, x.slot, 0, 0)
    }

    fn binary(&mut self, op: Op, x: Reg, y: Reg) -> Result<Reg> {
        self.compiler.calc(self.at, op, false, x.slot, y.slot, 0)
    }

    fn or_zero_case(&mut self, size: Reg, value: Reg, fallback: f64) -> Result<Reg> {
        let other = self.compiler.literal(false, fallback);
        self.compiler.calc(
            self.at,
            Op::Select,
            false,
            size.slot,
            value.slot,
            other.slot,
        )
    }

    fn scale(&mut self, v: &[Reg], factor: Reg) -> Result<Vec<Reg>> {
        v.iter().map(|&x| self.binary(Op::Mul, x, factor)).collect()
    }

    fn dot(&mut self, a: &[Reg], b: &[Reg]) -> Result<Reg> {
        let mut sum = self.binary(Op::Mul, a[0], b[0])?;
        for i in 1..a.len() {
            let term = self.binary(Op::Mul, a[i], b[i])?;
            sum = self.binary(Op::Add, sum, term)?;
        }
        Ok(sum)
    }

    fn cross(&mut self, a: &[Reg], b: &[Reg]) -> Result<Vec<Reg>> {
        let mut result = Vec::with_capacity(3);
        for (j, k) in [(1, 2), (2, 0), (0, 1)] {
            let first = self.binary(Op::Mul, a[j], b[k])?;
            let second = self.binary(Op::Mul, a[k], b[j])?;
            result.push(self.binary(Op::Sub, first, second)?);
        }
        Ok(result)
    }

    // Keep the largest component at one before squaring. Even a representable
    // length can have a square outside the range of a register.
    fn rescale(&mut self, v: &[Reg]) -> Result<(Vec<Reg>, Reg)> {
        let mut max = self.unary(Op::Abs, v[0])?;
        for &x in &v[1..] {
            let magnitude = self.unary(Op::Abs, x)?;
            max = self.binary(Op::Max, max, magnitude)?;
        }
        // A division by zero in the scan yields zero, so zero stays zero.
        let values = v
            .iter()
            .map(|&x| self.binary(Op::Div, x, max))
            .collect::<Result<_>>()?;
        Ok((values, max))
    }

    fn norm(&mut self, v: &[Reg]) -> Result<Reg> {
        let square = self.dot(v, v)?;
        self.unary(Op::Sqrt, square)
    }

    fn normalize(&mut self, v: &[Reg]) -> Result<(Vec<Reg>, Reg)> {
        let (mut values, max) = self.rescale(v)?;
        let norm = self.norm(&values)?;
        for x in &mut values {
            *x = self.binary(Op::Div, *x, norm)?;
        }
        if values.len() == 4 {
            values[3] = self.or_zero_case(max, values[3], 1.)?;
        }
        Ok((values, max))
    }

    fn product(&mut self, rows: &[Reg], columns: &[Reg]) -> Result<Vec<Reg>> {
        let mut result = Vec::with_capacity(columns.len());
        for row in rows.as_chunks::<3>().0 {
            for column in columns.as_chunks::<3>().0 {
                result.push(self.dot(row, column)?);
            }
        }
        Ok(result)
    }

    fn hamilton(&mut self, a: &[Reg], b: &[Reg]) -> Result<Vec<Reg>> {
        let mut product = self.cross(a, b)?;
        for i in 0..3 {
            let left = self.binary(Op::Mul, a[3], b[i])?;
            let right = self.binary(Op::Mul, b[3], a[i])?;
            let sum = self.binary(Op::Add, left, right)?;
            product[i] = self.binary(Op::Add, sum, product[i])?;
        }
        let real = self.binary(Op::Mul, a[3], b[3])?;
        let dot = self.dot(&a[..3], &b[..3])?;
        product.push(self.binary(Op::Sub, real, dot)?);
        Ok(product)
    }

    fn axis_angle(&mut self, axis: &[Reg], angle: Reg) -> Result<Vec<Reg>> {
        let (axis, max) = self.normalize(axis)?;
        let half = self.compiler.literal(false, 0.5);
        let half_angle = self.binary(Op::Mul, angle, half)?;
        let theta = self.or_zero_case(max, half_angle, 0.)?;
        let sine = self.unary(Op::Sin, theta)?;
        let mut q = self.scale(&axis, sine)?;
        q.push(self.unary(Op::Cos, theta)?);
        Ok(q)
    }

    fn rotation(&mut self, q: &[Reg]) -> Result<Vec<Reg>> {
        let (q, _) = self.rescale(q)?;
        let one = self.compiler.literal(false, 1.);
        let two = self.compiler.literal(false, 2.);
        let norm2 = self.dot(&q, &q)?;
        // Dividing by the squared length lets us skip the square root. At zero
        // the scale is zero, leaving only the ones on the diagonal.
        let factor = self.binary(Op::Div, two, norm2)?;
        let s = self.scale(&q[..3], factor)?;
        let mut m = vec![one; 9];
        for (i, j, k) in [(0, 1, 2), (1, 2, 0), (2, 0, 1)] {
            let diagonal = self.binary(Op::Mul, q[i], s[i])?;
            for axis in [j, k] {
                m[4 * axis] = self.binary(Op::Sub, m[4 * axis], diagonal)?;
            }
            let pair = self.binary(Op::Mul, q[j], s[k])?;
            let spin = self.binary(Op::Mul, q[3], s[i])?;
            m[3 * j + k] = self.binary(Op::Sub, pair, spin)?;
            m[3 * k + j] = self.binary(Op::Add, pair, spin)?;
        }
        Ok(m)
    }
}

#[cfg(test)]
mod tests {
    use crate::{
        compile,
        tests::{bind, step},
    };
    use serde_json::Value;

    fn script(body: &str) -> Value {
        serde_json::from_str(&compile(&format!("oip Frame {{ {body} }}"))).unwrap()
    }

    #[test]
    fn vector_functions_share_the_device_input_registers() {
        let mut plan = bind(&script(
            r#"
            fn distance(v: vec3) -> number { return length(v); }
            input x: number = "X";
            output travel: number = "Travel";
            output normal: number = "Normal";
            output delta: number = "Delta";
            write travel = distance(vec3(x, 4, 0));
            write normal = dot(cross(vec3(x, 0, 0), vec3(0, 2, 0)), vec3(0, 0, 1));
            write delta = sub(add(vec3(1, 2, 3), scale(vec3(x, 0, 0), 2)), vec3(4, 0, 0)).x;
        "#,
        ));
        step(&mut plan, &[3.], &[5., 6., 3.]);
        step(&mut plan, &[-3.], &[5., -6., -9.]);
    }

    #[test]
    fn matrix_rows_and_quaternion_composition_apply_the_right_operand_first() {
        let mut plan = bind(&script(
            r#"
            fn axes() -> mat3 { return mat3(vec3(1, 2, 3), vec3(4, 5, 6), vec3(7, 8, 9)); }
            output entry: number = "Entry";
            output product: number = "Product";
            output spin: number = "Spin";
            output rotated: number = "Rotated";
            write entry = transpose(axes())[2].y;
            write product = transform(mul(axes(), transpose(axes())), vec3(0, 1, 0)).x;
            write spin = mul(quat(1, 0, 0, 1), quat(0, 1, 0, 1)).z;
            write rotated = rotate(mul(quat(1, 0, 0, 1), quat(0, 1, 0, 1)), vec3(0, 0, 1)).x;
        "#,
        ));
        step(&mut plan, &[], &[6., 32., 1., 1.]);
    }

    #[test]
    fn yaw_rotates_the_positive_z_axis_towards_positive_x() {
        let mut plan = bind(&script(
            r#"
            fn yaw(t: number) -> quat { return axisAngle(vec3(0, 2, 0), t); }
            input angle: number = "Angle";
            output x: number = "X";
            output z: number = "Z";
            output projected: number = "Projected";
            write x = rotate(yaw(angle), vec3(0, 0, 1)).x;
            write z = rotate(yaw(angle), vec3(0, 0, 1)).z;
            write projected = transform(rotationMatrix(yaw(angle)), vec3(0, 0, 1)).x;
        "#,
        ));
        for angle in [
            -std::f64::consts::FRAC_PI_2,
            0.,
            0.1,
            0.8,
            std::f64::consts::PI,
        ] {
            plan.logic_inputs(0).unwrap()[0] = angle;
            plan.logic_step(0, 0.25).unwrap();
            let row = plan.logic_outputs(0).unwrap();
            assert!((row[0] - angle.sin()).abs() < 1e-14);
            assert!((row[1] - angle.cos()).abs() < 1e-14);
            assert_eq!(row[0], row[2]);
        }
    }

    #[test]
    fn zero_axes_give_identity_and_normalization_handles_extreme_magnitudes() {
        let mut plan = bind(&script(
            r#"
            input k: number = "K";
            output unit: number = "Unit";
            output radius: number = "Radius";
            output orientation: number = "Orientation";
            output identity: number = "Identity";
            output y: number = "Y";
            write unit = normalize(vec3(k, 0, 0)).x;
            write radius = length(quat(0, k, 0, 0));
            write orientation = normalize(quat(0, k, 0, 0)).w;
            write identity = axisAngle(vec3(0, 0, 0), 4).w;
            write y = rotate(quat(0, 0, 0, 0), vec3(1, 2, 3)).y;
        "#,
        ));
        step(&mut plan, &[0.], &[0., 0., 1., 1., 2.]);
        step(&mut plan, &[1e280], &[1., 1e280, 0., 1., 2.]);
        step(&mut plan, &[-1e-280], &[-1., 1e-280, 0., 1., 2.]);
    }

    #[test]
    fn invalid_calls_report_the_expected_signature_at_the_call_site() {
        for expression in [
            "vec3(1, true, 0)",
            "mat3(1, 2, 3)",
            "quat(1, 2, 3)",
            "rotate(vec3(1, 0, 0), vec3(1, 0, 0))",
            "mul(vec3(1, 0, 0), quat(1, 0, 0, 0))",
            "scale(2, vec3(1, 0, 0))",
            "length(1)",
            "axisAngle(vec3(1, 0, 0), false)",
        ] {
            let error = script(&format!(
                "output x: number = \"X\";\nwrite x = {expression};"
            ));
            assert_eq!(error["code"], "type_mismatch", "{error}");
            assert_eq!(error["line"], 2);
            assert_eq!(error["column"], 11);
            assert!(
                error["error"]
                    .as_str()
                    .unwrap()
                    .contains(expression.split('(').next().unwrap())
            );
        }
    }

    #[test]
    fn nested_rotations_fit_the_scan_instruction_budget() {
        let nested = (0..12).fold(String::from("vec3(0, 0, 1)"), |v, _| {
            format!("rotate(quat(0, 0, 0, 1), {v})")
        });
        let result = script(&format!("output x: number = \"X\"; write x = {nested}.z;"));
        let mut plan = bind(&result);
        step(&mut plan, &[], &[1.]);
    }
}

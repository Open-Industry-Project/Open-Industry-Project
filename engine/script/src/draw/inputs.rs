//! A parameter gets a register when the drawing first reads it. The host draws
//! again only when a parameter with a register has changed.
use super::{Ty, Val};
use crate::{Compiler, Op, Result, Token, Tokens, code};
use serde_json::{Value as Json, json};

// A color is "#rrggbb" or "#rrggbbaa".
fn alpha(color: &str) -> f64 {
    let digits = color.get(7..9).filter(|_| color.len() == 9);
    let byte = digits.and_then(|hex| u8::from_str_radix(hex, 16).ok());
    f64::from(byte.unwrap_or(255)) / 255.
}

impl<'a> Compiler<'a> {
    fn input(&mut self, id: Token<'a>, ty: Ty, defaults: &[f64], mut binding: Json) -> Val {
        if let Some(value) = self.scope().inputs.get(id.text) {
            return value.clone();
        }
        let bit = ty == Ty::Bool;
        let regs: Vec<_> = defaults.iter().map(|&n| self.register(bit, n)).collect();
        binding["key"] = json!(id.text);
        binding["slot"] = json!(regs[0].slot);
        self.bindings.push(binding);
        let value = Val { ty, regs };
        self.scope().inputs.insert(id.text, value.clone());
        value
    }

    /// Whether the script declares a function or record with the name of a drawing function.
    pub(super) fn scripted(&self, name: &str) -> bool {
        self.draw_declared(name)
            || self.functions.declared(name)
            || self.types.named(name).is_some()
    }

    /// The type and default of a number or bool parameter.
    pub(super) fn setting(&self, name: &str) -> Option<(Ty, f64)> {
        match &self.params.get(name)?["default"] {
            Json::Bool(on) => Some((Ty::Bool, f64::from(*on))),
            Json::Number(n) => Some((Ty::Num, n.as_f64()?)),
            _ => None,
        }
    }

    pub(super) fn draw_setting(&mut self, id: Token<'a>) -> Option<Val> {
        let (ty, default) = self.setting(id.text)?;
        Some(self.input(id, ty, &[default], json!({})))
    }

    /// Operands that only a drawing has: an axis, an enum comparison, and values
    /// that the host derives from a parameter.
    pub(crate) fn draw_primary(
        &mut self,
        at: Token<'a>,
        t: &mut Tokens<'a>,
    ) -> Result<Option<Val>> {
        if at.text.starts_with('"') {
            let Some(axis) = ["\"x\"", "\"y\"", "\"z\""]
                .iter()
                .position(|&a| a == at.text)
            else {
                return Err(at.error(
                    code::INVALID_VALUE,
                    "Expected axis \"x\", \"y\" or \"z\". Compare an enum parameter as in mode == \"a\"",
                ));
            };
            return Ok(Some(self.literal(false, axis as f64).into()));
        }
        let next = t.peek().text;
        if matches!(next, "==" | "!=")
            && self.draw_local(at.text).is_none()
            && let Some(spec) = self.params.get(at.text).filter(|p| p["type"] == "enum")
        {
            let options = spec["options"].as_array().unwrap();
            let options: Vec<_> = options.iter().map(|o| o["value"].clone()).collect();
            let default = options.iter().position(|o| *o == spec["default"]).unwrap();
            let operator = t.next();
            let name = t.next();
            let choice = Json::String(name.string()?);
            let Some(index) = options.iter().position(|o| *o == choice) else {
                return Err(name.error(
                    code::INVALID_VALUE,
                    format!("{choice} is not an option of '{}'", at.text),
                ));
            };
            let binding = json!({"options": options});
            let value = self.input(at, Ty::Num, &[default as f64], binding);
            let index = self.literal(false, index as f64);
            let op = if operator.text == "==" {
                Op::Eq
            } else {
                Op::Ne
            };
            let test = self.calc(operator, op, true, value.regs[0].slot, index.slot, 0)?;
            return Ok(Some(test.into()));
        }
        if next != "(" || !matches!(at.text, "opacity" | "hingeTurns") || self.scripted(at.text) {
            return Ok(None);
        }
        t.next();
        let id = t.name()?;
        t.expect(")")?;
        if at.text == "opacity" {
            let default = alpha(self.parameter(id, "color")?["default"].as_str().unwrap());
            let binding = json!({"opacity": true});
            return Ok(Some(self.input(id, Ty::Num, &[default], binding)));
        }
        let handle = &self.parameter(id, "numberList")?["handle"];
        let Some(sections) = handle["sections"].as_f64() else {
            return Err(id.error(
                code::INVALID_TARGET,
                "hingeTurns needs a parameter with a flexPath handle",
            ));
        };
        let sections = sections as usize;
        let ty = self.types.array(at, Ty::Num, sections)?;
        let binding = json!({"turns": sections});
        Ok(Some(self.input(id, ty, &vec![0.; sections], binding)))
    }
}

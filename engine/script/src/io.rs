//! Ports retain one editable tag per declaration. The scan addresses scalar
//! slots in declaration order, with all elements of an array contiguous.
use super::{
    Compiler, PORT_TYPES, Reg, Result, Symbol, Token, Tokens, code, lex, limits,
    values::{Ty, Val},
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) const TEXT_PORT: &str =
    "The script's logic has no text values. Read a string port with a textMatch component and write one with textSource";

struct Tag<'a> {
    at: Token<'a>,
    st: &'static str,
    width: usize,
    written: usize,
}

#[derive(Default)]
pub(super) struct Ports<'a> {
    pub arrays: BTreeMap<&'a str, Ty>,
    widths: [usize; 2],
    tags: BTreeMap<(String, bool), Tag<'a>>,
    previous: BTreeMap<&'a str, usize>,
    ranges: BTreeMap<(usize, usize), usize>,
    loads: Vec<usize>,
}

pub(super) fn width(port: &Value) -> usize {
    port["length"].as_u64().unwrap_or(1) as usize
}

impl<'a> Compiler<'a> {
    pub(super) fn port(
        &mut self,
        id: Token<'a>,
        input: bool,
        tokens: &mut Tokens<'a>,
    ) -> Result<()> {
        tokens.expect(":")?;
        let array = tokens.take("[");
        let ty = tokens.next();
        let st = if !array && ty.text == "string" {
            "STRING"
        } else if let Some(&(_, st)) = PORT_TYPES.iter().find(|(name, _)| *name == ty.text) {
            st
        } else {
            return Err(ty.error(
                code::TYPE_MISMATCH,
                "Expected bool, number, real, int or dint",
            ));
        };
        let bit = st == "BOOL";
        // Components read text inputs. They take no slot of the script.
        let text = input && st == "STRING";
        let mut port = json!({"tag":id.text, "type":st});
        let n = if array {
            tokens.expect(";")?;
            let (at, n) = tokens.length()?;
            let element = if bit { Ty::Bool } else { Ty::Num };
            self.io
                .arrays
                .insert(id.text, self.types.array(at, element, n)?);
            port["length"] = n.into();
            n
        } else {
            1
        };
        let side = usize::from(!input);
        let index = self.io.widths[side];
        self.io.widths[side] += if text { 0 } else { n };
        if self.io.widths[side] > [limits::INPUTS, limits::OUTPUTS][side] {
            return Err(id.error(
                code::LIMIT,
                if input {
                    "Input slot budget exceeded"
                } else {
                    "Output slot budget exceeded"
                },
            ));
        }
        tokens.expect("=")?;
        let token = tokens.next();
        let tag = serde_json::from_str::<String>(token.text)
            .map_err(|_| token.error(code::SYNTAX, "Expected a double-quoted tag name"))?;
        if lex::RESERVED.contains(&tag.as_str()) {
            return Err(token.error(code::RESERVED_NAME, "Reserved tag name"));
        }
        if !tag.is_empty() {
            let entry = self.io.tags.entry((tag.clone(), array)).or_insert(Tag {
                at: token,
                st,
                width: n,
                written: 0,
            });
            if entry.st != st {
                return Err(token.error(
                    code::TYPE_MISMATCH,
                    format!("Conflicting types for logic tag {tag}"),
                ));
            }
            entry.width = entry.width.max(n);
            if !input && std::mem::replace(&mut entry.written, n) != 0 {
                return Err(token.error(code::DUPLICATE, format!("Duplicate logic output {tag}")));
            }
        }
        let dir = if input {
            self.symbols.insert(id.text, Symbol::Input(index, bit));
            if !text {
                self.inputs.push(port);
            }
            "in"
        } else {
            self.symbols.insert(id.text, Symbol::Output(index, bit));
            self.outputs.push(port);
            "out"
        };
        let mut spec = json!({"type":"tag", "dir":dir, "stType":st, "default":tag});
        if array {
            spec["length"] = n.into();
        }
        self.params.insert(id.text.into(), spec);
        self.metadata(id, tokens)?;
        tokens.expect(";")
    }

    // A scalar can name one array element. Check the overlap without
    // materializing all of the default cell names in the compiler.
    pub(super) fn validate_cell_tags(&self) -> Result<()> {
        for ((name, array), cell) in &self.io.tags {
            if *array {
                continue;
            }
            let Some((base, index)) = name.strip_suffix(']').and_then(|s| s.rsplit_once('['))
            else {
                continue;
            };
            let Ok(i) = index.parse::<usize>() else {
                continue;
            };
            let Some(port) = self.io.tags.get(&(base.to_owned(), true)) else {
                continue;
            };
            if i >= port.width || i.to_string() != index {
                continue;
            }
            let at = if cell.at.offset > port.at.offset {
                cell.at
            } else {
                port.at
            };
            if cell.st != port.st {
                return Err(at.error(
                    code::TYPE_MISMATCH,
                    format!("Conflicting types for logic tag {name}"),
                ));
            }
            if cell.written != 0 && i < port.written {
                return Err(at.error(code::DUPLICATE, format!("Duplicate logic output {name}")));
            }
        }
        Ok(())
    }

    pub(super) fn previous_port(
        &mut self,
        id: Token<'a>,
        tokens: &mut Tokens<'a>,
        depth: u8,
    ) -> Result<Val> {
        let spec = self.parameter(id, "tag")?;
        if spec["dir"] != "out" {
            return Err(id.error(code::INVALID_TARGET, "previous requires an output port"));
        }
        if spec["stType"] == "STRING" {
            return Err(id.error(code::TYPE_MISMATCH, TEXT_PORT));
        }
        let bit = spec["stType"] == "BOOL";
        let index = if let Some(&index) = self.io.previous.get(id.text) {
            index
        } else {
            let mut port = json!({"tag":id.text,"type":spec["stType"],"previous":true});
            if let Some(len) = spec.get("length") {
                port["length"] = len.clone();
            }
            let index = self.io.widths[0];
            self.io.widths[0] += width(&port);
            if self.io.widths[0] > limits::INPUTS {
                return Err(id.error(
                    code::LIMIT,
                    "Input slot budget exceeded including previous outputs",
                ));
            }
            self.inputs.push(port);
            self.io.previous.insert(id.text, index);
            index
        };
        self.read_port(id, index, bit, false, tokens, depth)
    }

    pub(super) fn read_port(
        &mut self,
        at: Token,
        index: usize,
        bit: bool,
        driven: bool,
        tokens: &mut Tokens<'a>,
        depth: u8,
    ) -> Result<Val> {
        if self.params[at.text]["stType"] == "STRING" {
            return Err(at.error(code::TYPE_MISMATCH, TEXT_PORT));
        }
        let Some(mut ty) = self.io.arrays.get(at.text).copied() else {
            return Ok(if driven {
                self.calc(at, super::Op::Driven, true, index, 0, 0)?
            } else {
                self.calc(at, super::Op::Input, bit, index, bit.into(), 0)?
            }
            .into());
        };
        let n = self.types.width(ty);
        let mode = if driven { 2 } else { bit.into() };
        if driven {
            ty = self.types.array(at, Ty::Bool, n)?;
        }
        // A demand inside a loop still loads the port just once per scan.
        let base = if let Some(&base) = self.io.ranges.get(&(index, mode)) {
            base
        } else {
            let base = self.reserve(at, n)?;
            self.io.ranges.insert((index, mode), base);
            self.io
                .loads
                .extend([super::scan::INPUT_RANGE, base, index, n, mode]);
            base
        };
        let p = self.location(ty, tokens, depth)?;
        let width = self.types.width(p.ty);
        self.spend(at, width)?;
        let base = base + p.offset;
        let regs = (base..base + width)
            .map(|slot| Reg {
                slot,
                bit: bit || driven,
            })
            .collect();
        self.load_value(at, p, regs)
    }

    pub(super) fn load_inputs(&mut self) {
        if !self.io.loads.is_empty() {
            self.io.loads.append(&mut self.code);
            self.code = std::mem::take(&mut self.io.loads);
        }
    }
}

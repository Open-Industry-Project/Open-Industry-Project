//! Evaluate nested text operations in source order. Each expression
//! borrows typed slots from the module's private arena tail. These slots
//! are dead once the result has been consumed by its enclosing expression.
use super::*;

impl Body<'_> {
    fn text_result(&self, r: &[u32], id: u32, depth: usize) -> Option<bool> {
        if depth > 48 {
            return None;
        }
        let (kind, at) = node(r, id)?;
        if kind != Kind::Call as u32 {
            return Some(
                self.kind(at)? == lexer::STR
                    || self.read_slot(r, id).is_some_and(|s| s.capacity > 0),
            );
        }
        let name = self.word(at)?;
        if name == "SEL" {
            let [_, a, b] = self.text_arguments(r, id)?[..] else {
                return None;
            };
            return self.text_result(r, if a != 0 { a } else { b }, depth + 1);
        }
        Some(
            matches!(name.as_str(), "CONCAT" | "LEFT" | "RIGHT" | "MID")
                || name.ends_with("_TO_STRING")
                || name.ends_with("_TO_WSTRING"),
        )
    }

    fn temporary(&mut self, ty: Scalar, capacity: u16) -> Option<Slot> {
        let offset = self.cursor.checked_next_multiple_of(4)?;
        let size = if capacity == 0 {
            4
        } else {
            2 + 2 * u32::from(capacity)
        };
        let end = offset.checked_add(size)?;
        if end > crate::source_build::ARENA_BYTES {
            return None;
        }
        self.cursor = end;
        self.ctx.scratch.set(self.ctx.scratch.get().max(end));
        Some(Slot {
            ty,
            capacity,
            bulk_bytes: 0,
            base: 1,
            offset,
        })
    }

    fn materialize(&mut self, r: &[u32], id: u32, depth: usize, count: &mut usize) -> Option<Slot> {
        if depth > 48 || id == 0 {
            return None;
        }
        // Capture a variable before the next argument can modify it.
        let (ty, cap) = if let Some(text) = self.text(r, id) {
            let len = text.pieces.iter().try_fold(0usize, |n, p| {
                n.checked_add(match p {
                    Piece::Data(d) => d.len(),
                    Piece::Slice(s, _, n, _) => usize::from(s.capacity.min(*n)),
                })
            })?;
            (text.ty, len)
        } else {
            let (kind, at) = node(r, id)?;
            if kind != Kind::Call as u32 {
                return None;
            }
            let name = self.word(at)?;
            let args = self.text_arguments(r, id)?;
            match (name.as_str(), args.as_slice()) {
                ("LEFT" | "RIGHT", [source, _]) | ("MID", [source, _, _]) => {
                    let input = self.materialize(r, *source, depth + 1, count)?;
                    for &index in &args[1..] {
                        if self.text_index(r, index).is_some() {
                            continue;
                        }
                        let slot = self.temporary(Scalar::Dint, 0)?;
                        self.store(slot, r, index, depth + 1)?;
                        self.temporaries.insert(index, slot);
                        *count += 1;
                    }
                    (input.ty, usize::from(input.capacity))
                }
                ("SEL", [gate, a, b]) => {
                    // Evaluate the selector before either arm. When an arm
                    // contains a function call its side effects stay ordered.
                    let condition = self.temporary(Scalar::Bool, 0)?;
                    self.store(condition, r, *gate, depth + 1)?;
                    self.temporaries.insert(*gate, condition);
                    *count += 1;
                    let a = self.materialize(r, *a, depth + 1, count)?;
                    let b = self.materialize(r, *b, depth + 1, count)?;
                    if a.ty != b.ty {
                        return None;
                    }
                    (a.ty, usize::from(a.capacity.max(b.capacity)))
                }
                ("CONCAT", _) if args.len() >= 2 => {
                    let mut ty = None;
                    let mut len = 0usize;
                    for &arg in &args {
                        let item = self.materialize(r, arg, depth + 1, count)?;
                        if ty.replace(item.ty).is_some_and(|t| t != item.ty) {
                            return None;
                        }
                        len = len.checked_add(item.capacity as usize)?;
                    }
                    (ty?, len)
                }
                (_, [arg]) => {
                    let (from, to) = name.split_once("_TO_")?;
                    let to = crate::source::scalar(to)?;
                    if !matches!(to, Narrow | Wide) {
                        return None;
                    }
                    let cap = if matches!(from, "STRING" | "WSTRING") {
                        usize::from(self.materialize(r, *arg, depth + 1, count)?.capacity)
                    } else if from == "TIME" {
                        128
                    } else {
                        64
                    };
                    (to, cap)
                }
                _ => return None,
            }
        };
        if !matches!(ty, Narrow | Wide) {
            return None;
        }
        let slot = self.temporary(ty, u16::try_from(cap.max(1)).ok()?)?;
        self.text_store(slot, r, id, depth + 1)?;
        self.temporaries.insert(id, slot);
        *count += 1;
        Some(slot)
    }

    pub(in crate::source_body) fn nested_text(
        &mut self,
        r: &[u32],
        root: u32,
        depth: usize,
        target: Option<Slot>,
    ) -> Option<()> {
        let (kind, at) = node(r, root)?;
        if depth > 48 {
            return None;
        }
        let name = self.word(at)?;
        let (id, other, result) = if target.is_some() {
            if kind != Kind::Call as u32 {
                return None;
            }
            if !matches!(
                name.as_str(),
                "LEFT"
                    | "RIGHT"
                    | "MID"
                    | "CONCAT"
                    | "SEL"
                    | "STRING_TO_WSTRING"
                    | "WSTRING_TO_STRING"
            ) {
                return None;
            }
            (root, None, None)
        } else if matches!(
            name.as_str(),
            "=" | "<>" | "<" | ">" | "<=" | ">=" | "EQ" | "NE" | "LT" | "GT" | "LE" | "GE" | "FIND"
        ) {
            let [left, right] = if kind == Kind::Binary as u32 {
                [r[root as usize + 1], r[root as usize + 2]]
            } else {
                self.text_arguments(r, root)?.try_into().ok()?
            };
            // A literal searched for a variable's text needs a slot too.
            let literal = name == "FIND" && self.kind(node(r, left)?.1)? == lexer::STR;
            if !(literal
                || node(r, left)?.0 == Kind::Call as u32
                || node(r, right)?.0 == Kind::Call as u32)
                || !self.text_result(r, left, depth)?
                || !self.text_result(r, right, depth)?
            {
                return None;
            }
            (
                left,
                Some(right),
                Some(if name == "FIND" {
                    Scalar::Int
                } else {
                    Scalar::Bool
                }),
            )
        } else {
            if kind != Kind::Call as u32 {
                return None;
            }
            let (from, to) = name.split_once("_TO_")?;
            if !matches!(from, "STRING" | "WSTRING") {
                return None;
            }
            let [arg] = self.text_arguments(r, root)?[..] else {
                return None;
            };
            if node(r, arg)?.0 != Kind::Call as u32 {
                return None;
            }
            (arg, None, Some(crate::source::scalar(to)?))
        };
        let save_cursor = self.cursor;
        let save_high = self.ctx.scratch.get();
        let saved = std::mem::take(&mut self.temporaries);
        let out = std::mem::take(&mut self.packet);
        let code = std::mem::take(&mut self.code);
        let patches = std::mem::take(&mut self.patches);
        let real = std::mem::take(&mut self.real_calls);
        let generated = (|| {
            let mut count = 0;
            let source = self.materialize(r, id, depth + 1, &mut count)?;
            if let Some(other) = other {
                self.materialize(r, other, depth + 1, &mut count)?;
            }
            if count == 0 {
                return None;
            }
            let types = check::Checker::default().check(&self.code);
            if types.len() != self.code.len() {
                return None;
            }
            self.patch(0, 0, &types)?;
            let mut packet = vec![emit::EVAL];
            if let Some(dst) = target {
                self.copy_text(dst, source)?;
                count += 1;
            } else {
                let t = result?;
                packet.push(t as u8);
                if calendar::TEXT_TYPES.contains(&t) {
                    self.text_calendar(t, r, root)?;
                } else {
                    self.text_value(r, root, kind, &name)?;
                }
            }
            emit::uint(&mut packet, count);
            packet.append(&mut self.packet);
            Some(packet)
        })();
        self.cursor = save_cursor;
        self.temporaries = saved;
        self.packet = out;
        self.code = code;
        self.patches = patches;
        self.real_calls = real;
        let Some(generated) = generated else {
            self.ctx.scratch.set(save_high);
            return None;
        };
        self.packet.extend(generated);
        if let Some(t) = result {
            self.code.push(t as u32);
        }
        Some(())
    }
}

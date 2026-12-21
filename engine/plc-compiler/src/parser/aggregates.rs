use super::{IDENT, Id, KW, Kind, MAX_DEPTH, NUM, OP, Parser, scalar_keyword};

impl Parser<'_> {
    // The section supplies visibility and storage. A single name and a type
    // can also declare an alias. Only a TYPE block accepts a structure.
    pub(super) fn declaration(&mut self) -> Option<Id> {
        loop {
            self.name()?;
            if self.take(OP, b",").is_none() {
                break;
            }
        }
        self.take(OP, b":")?;
        if self.kw(b"STRUCT") && self.at == self.start + 2 {
            let at = self.at;
            self.at += 1;
            let mark = self.lists.len();
            while !self.kw(b"END_STRUCT") {
                let name = self.name()?;
                self.take(OP, b":")?;
                let field = self.typed_value(false)?;
                self.lists.extend([name, field]);
            }
            self.at += 1;
            if !self.kw(b"END_TYPE") {
                self.take(OP, b";")?;
            }
            let fields = self.list(mark);
            return Some(self.node(Kind::Structure, at, &[fields]));
        }
        self.typed_value(true)
    }

    fn name(&mut self) -> Option<u32> {
        if self.kind(self.at) != IDENT {
            return None;
        }
        let offset = (self.at - self.start) as u32;
        self.at += 1;
        Some(offset)
    }

    fn typed_value(&mut self, allow_open: bool) -> Option<Id> {
        let ty = self.at;
        let detail = if self.kw(b"ARRAY") {
            self.array_type(allow_open)?
        } else {
            self.element()?
        };
        let init = if self.take(OP, b":=").is_some() {
            self.initializer(0)?
        } else {
            0
        };
        self.take(OP, b";")?;
        Some(self.node(Kind::Declaration, ty, &[init, detail]))
    }

    // Only plain integer tokens take this path. The host handles typed
    // literals, other radices, constant capacities and malformed bounds.
    fn decimal(&self, at: usize) -> Option<u32> {
        if self.kind(at) != NUM {
            return None;
        }
        let mut n = 0u32;
        for &ch in self.raw(at) {
            match ch {
                48..=57 => n = n.checked_mul(10)?.checked_add(u32::from(ch - 48))?,
                95 => (),
                _ => return None,
            }
        }
        Some(n)
    }

    // A capacity of zero means the type's default capacity.
    fn element(&mut self) -> Option<u32> {
        if self.kind(self.at) == IDENT {
            self.at += 1;
            return Some(0);
        }
        if self.kind(self.at) != KW || !scalar_keyword(self.raw(self.at)) {
            return None;
        }
        let string = self.kw(b"STRING") || self.kw(b"WSTRING") || self.kw(b"USTRING");
        self.at += 1;
        if !string || !(self.op(b"[") || self.op(b"(")) {
            return Some(0);
        }
        let close = if self.op(b"[") { b"]" } else { b")" };
        self.at += 1;
        let capacity = self.decimal(self.at)?;
        self.at += 1;
        self.take(OP, close)?;
        (capacity > 0).then_some(capacity)
    }

    fn array_type(&mut self, allow_open: bool) -> Option<Id> {
        let at = self.at;
        self.at += 1;
        self.take(OP, b"[")?;
        let open = allow_open && self.op(b"*");
        let mark = self.lists.len();
        loop {
            if open {
                self.take(OP, b"*")?;
                self.lists.extend([0, 0]);
            } else {
                let (lo, low) = self.bound()?;
                self.take(OP, b"..")?;
                let (hi, high) = self.bound()?;
                if let (Some(a), Some(b)) = (low, high)
                    && b < a
                {
                    return None;
                }
                self.lists.extend([lo, hi]);
            }
            if self.take(OP, b",").is_none() {
                break;
            }
        }
        self.take(OP, b"]")?;
        self.take(KW, b"OF")?;
        let elem = (self.at - self.start) as u32;
        let capacity = self.element()?;
        let dims = self.list(mark);
        Some(self.node(Kind::Array, at, &[dims, elem, capacity]))
    }

    fn bound(&mut self) -> Option<(Id, Option<i64>)> {
        let start = self.at;
        let num = start + usize::from(self.op(b"-"));
        if self.kind(num) == NUM
            && (self.matches(num + 1, OP, b"..")
                || self.matches(num + 1, OP, b",")
                || self.matches(num + 1, OP, b"]"))
        {
            let n = i64::from(self.decimal(num)?);
            self.at = num + 1;
            return Some((
                self.node(Kind::Bound, start, &[]),
                Some(if start == num { n } else { -n }),
            ));
        }
        Some((self.expr(5, 0)?.id, None))
    }

    // Keep repetitions compact in the record. Projection creates fresh
    // nodes for each element since checking annotates the tree.
    fn initializer(&mut self, depth: usize) -> Option<Id> {
        if depth > MAX_DEPTH {
            return None;
        }
        let at = self.at;
        let mark = self.lists.len();
        let kind = if self.take(OP, b"[").is_some() {
            while !self.op(b"]") {
                let (count, value) =
                    if self.kind(self.at) == NUM && self.matches(self.at + 1, OP, b"(") {
                        let count = self.decimal(self.at)?;
                        self.at += 2;
                        let value = self.initializer(depth + 1)?;
                        self.take(OP, b")")?;
                        (count, value)
                    } else {
                        (1, self.initializer(depth + 1)?)
                    };
                self.lists.extend([count, value]);
                if self.take(OP, b",").is_none() {
                    break;
                }
            }
            self.take(OP, b"]")?;
            Kind::ArrayInit
        } else if self.op(b"(") && self.kind(at + 1) == IDENT && self.matches(at + 2, OP, b":=") {
            self.at += 1;
            while !self.op(b")") {
                let name = self.name()?;
                self.take(OP, b":=")?;
                let value = self.initializer(depth + 1)?;
                self.lists.extend([name, value]);
                if self.take(OP, b",").is_none() {
                    break;
                }
            }
            self.take(OP, b")")?;
            Kind::StructInit
        } else {
            return Some(self.expr(1, depth)?.id);
        };
        let entries = self.list(mark);
        Some(self.node(kind, at, &[entries]))
    }
}

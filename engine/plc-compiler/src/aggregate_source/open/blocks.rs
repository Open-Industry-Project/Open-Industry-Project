//! Only statically selected elements can use a fixed set of references
//! across differently shaped calls. The block and all its locals stay shared.
use super::*;

#[derive(Clone, Copy, PartialEq)]
enum Index {
    Literal(i32),
    Endpoint(usize),
}
struct Binding {
    pin: String,
    rank: usize,
    element: String,
    endpoints: Vec<(bool, usize)>,
    references: Vec<Vec<Index>>,
}

impl Binding {
    fn endpoint(&mut self, d: &Document, i: &mut usize) -> Option<usize> {
        let (name, upper, dim, next) = query(d, *i, &HashMap::new())?;
        if name != self.pin || dim == 0 || dim > self.rank {
            return None;
        }
        *i = next;
        let item = (upper, dim);
        if let Some(n) = self.endpoints.iter().position(|q| *q == item) {
            return Some(n);
        }
        self.endpoints.push(item);
        Some(self.endpoints.len() - 1)
    }

    fn reference(
        &mut self,
        d: &Document,
        i: &mut usize,
        known: &HashMap<String, usize>,
    ) -> Option<usize> {
        if d.words.get(*i + 1)? != "[" {
            return None;
        }
        *i += 2;
        let mut indices = Vec::new();
        for dimension in 0..self.rank {
            let key = d.key(*i);
            indices.push(if let Some(&slot) = known.get(&key) {
                *i += 1;
                Index::Endpoint(slot)
            } else if matches!(key.as_str(), "LOWER_BOUND" | "UPPER_BOUND") {
                Index::Endpoint(self.endpoint(d, i)?)
            } else {
                Index::Literal(d.integer(i)?)
            });
            if d.words.get(*i)? != if dimension + 1 == self.rank { "]" } else { "," } {
                return None;
            }
            *i += 1;
        }
        if let Some(n) = self.references.iter().position(|q| *q == indices) {
            return Some(n);
        }
        if self.references.len() >= 256 {
            return None;
        }
        self.references.push(indices);
        Some(self.references.len() - 1)
    }

    fn body(
        &mut self,
        d: &Document,
        mut i: usize,
        end: usize,
        locals: &HashSet<String>,
    ) -> Option<String> {
        let mut known = HashMap::new();
        let mut text = String::new();
        while i < end {
            let stmt = d.root(i, STMT)?;
            if !stmt.is(Kind::Assign) {
                return None;
            }
            let target = d.key(i);
            known.remove(&target);
            // A DINT local just assigned a bound can name that same
            // coordinate until its next assignment.
            if locals.contains(&target)
                && d.words[i + 1] == ":="
                && matches!(d.key(i + 2).as_str(), "LOWER_BOUND" | "UPPER_BOUND")
            {
                let mut p = i + 2;
                let value = self.endpoint(d, &mut p)?;
                if p + 1 == stmt.next() {
                    known.insert(target, value);
                }
            }
            while i < stmt.next() {
                let key = d.key(i);
                if key == self.pin {
                    let id = self.reference(d, &mut i, &known)?;
                    text.push_str(&format!("OIP_RESULT_Cell{id} "));
                } else if matches!(key.as_str(), "LOWER_BOUND" | "UPPER_BOUND") {
                    let id = self.endpoint(d, &mut i)?;
                    text.push_str(&format!("OIP_RESULT_Bound{id} "));
                } else {
                    // A call could mutate a coordinate passed by reference.
                    if (d.kinds[i] == lexer::IDENT && d.words[i + 1] == "(") || key == "." {
                        return None;
                    }
                    text.push_str(&d.words[i]);
                    text.push(' ');
                    i += 1;
                }
            }
            if text.len() > MAX_DOCUMENT {
                return None;
            }
        }
        Some(text)
    }

    fn definition(d: &Document, start: usize, end: usize) -> Option<(Self, String)> {
        let mut i = start + 2;
        let mut pin = None;
        let mut locals = HashSet::new();
        let mut text = d.words[start..i].join(" ");
        text.push(' ');
        while matches!(
            d.key(i).as_str(),
            "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT"
        ) {
            let mode = d.key(i);
            let first = i;
            i += 1;
            while d.key(i) != "END_VAR" {
                let decl = d.root(i, DECL)?;
                let ty = decl.token();
                if !decl.is(Kind::Declaration) {
                    return None;
                }
                if mode == "VAR_IN_OUT" {
                    if pin.is_some()
                        || ty != i + 2
                        || d.key(ty) != "ARRAY"
                        || decl.child(1).is_some()
                        || d.key(decl.next()) != "END_VAR"
                    {
                        return None;
                    }
                    let arr = decl.child(2)?;
                    if arr.pairs().is_empty()
                        || arr.pairs().len() > 8
                        || arr.pairs().iter().any(|&[a, b]| a != 0 || b != 0)
                    {
                        return None;
                    }
                    let at = arr.index(arr.r[arr.id + 2]);
                    source::scalar(&d.key(at))?;
                    let element = d
                        .words
                        .get(at..decl.next() - 1)?
                        .join(" ")
                        .to_ascii_uppercase();
                    pin = Some(Self {
                        pin: d.key(i),
                        rank: arr.pairs().len(),
                        element,
                        endpoints: Vec::new(),
                        references: Vec::new(),
                    });
                } else if mode == "VAR" && d.key(ty) == "DINT" {
                    for n in (i..ty).step_by(2) {
                        locals.insert(d.key(n));
                    }
                }
                i = decl.next();
            }
            i += 1;
            if mode != "VAR_IN_OUT" {
                text.push_str(&d.words[first..i].join(" "));
                text.push(' ');
            }
        }
        let mut binding = pin?;
        if d.words[start + 2..i]
            .iter()
            .filter(|w| w.eq_ignore_ascii_case(&binding.pin))
            .count()
            != 1
        {
            return None;
        }
        let body = binding.body(d, i, end, &locals)?;
        if binding.references.is_empty() {
            return None;
        }
        for j in 0..binding.endpoints.len() {
            text.push_str(&format!("VAR_INPUT OIP_RESULT_Bound{j}:DINT; END_VAR "));
        }
        for j in 0..binding.references.len() {
            text.push_str(&format!(
                "VAR_IN_OUT OIP_RESULT_Cell{j}:{}; END_VAR ",
                binding.element
            ));
        }
        text.push_str(&body);
        text.push_str(" END_FUNCTION_BLOCK ");
        Some((binding, text))
    }

    fn bind(
        &self,
        d: &Document,
        at: usize,
        vars: &HashMap<String, Shape>,
    ) -> Option<(String, usize)> {
        let (args, next) = arguments(d, at)?;
        let mut pins = Vec::new();
        let mut bound = false;
        for r in args {
            if r.len() < 3 || !matches!(d.words[r.start + 1].as_str(), ":=" | "=>") {
                return None;
            }
            if d.key(r.start) != self.pin {
                pins.push(d.words[r].join(" "));
                continue;
            }
            if bound || r.len() != 3 || d.words[r.start + 1] != ":=" {
                return None;
            }
            bound = true;
            let name = &d.words[r.start + 2];
            let shape = vars.get(&d.key(r.start + 2))?;
            if self.element != shape.element || self.rank != shape.dims.len() {
                return None;
            }
            let mut endpoints = Vec::new();
            for (j, &(upper, dim)) in self.endpoints.iter().enumerate() {
                let v = shape.endpoint(upper, dim)?;
                endpoints.push(v);
                pins.push(format!("OIP_RESULT_Bound{j}:={v}"));
            }
            let mut used = HashSet::new();
            for (j, indices) in self.references.iter().enumerate() {
                let coord = indices
                    .iter()
                    .map(|ix| match ix {
                        Index::Literal(v) => v.to_string(),
                        Index::Endpoint(n) => endpoints[*n].to_string(),
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                if !used.insert(coord.clone())
                    || name.len() + coord.len() > MAX_DOCUMENT / self.references.len()
                {
                    return None;
                }
                pins.push(format!("OIP_RESULT_Cell{j}:={name}[{coord}]"));
            }
        }
        bound.then(|| (format!("{}({})", d.words[at], pins.join(",")), next))
    }
}

pub(super) fn lower(doc: Document) -> Option<Document> {
    let d = &doc;
    if !d
        .words
        .iter()
        .any(|w| w.eq_ignore_ascii_case("FUNCTION_BLOCK"))
        || !d
            .words
            .windows(3)
            .any(|w| w[0].eq_ignore_ascii_case("ARRAY") && w[1] == "[" && w[2] == "*")
    {
        return Some(doc);
    }
    let mut blocks = HashMap::new();
    let mut used = HashSet::new();
    let mut types = HashMap::new();
    let mut vars = HashMap::new();
    let mut text = String::new();
    let mut in_type = false;
    let mut i = 0;
    while i + 1 < d.words.len() {
        if text.len() > MAX_DOCUMENT {
            return None;
        }
        let key = d.key(i);
        if key == "FUNCTION_BLOCK" {
            let end = i + d.words[i..]
                .iter()
                .position(|w| w.eq_ignore_ascii_case("END_FUNCTION_BLOCK"))?;
            if d.words[i..end]
                .windows(3)
                .any(|w| w[0].eq_ignore_ascii_case("ARRAY") && w[1] == "[" && w[2] == "*")
            {
                let (block, body) = Binding::definition(d, i, end)?;
                if blocks.insert(d.key(i + 1), block).is_some() {
                    return None;
                }
                text.push_str(&body);
            } else {
                text.push_str(&d.words[i..=end].join(" "));
            }
            i = end + 1;
        } else if let Some(decl) = d.root(i, DECL) {
            if decl.is(Kind::Declaration)
                && let Some(shape) = Shape::read(d, decl, &types)
            {
                if in_type && !shape.dims.is_empty() {
                    types.insert(key, shape);
                } else if !in_type {
                    for n in (i..decl.token()).step_by(2) {
                        vars.insert(d.key(n), shape.clone());
                    }
                }
            }
            text.push_str(&d.words[i..decl.next()].join(" "));
            i = decl.next();
        } else if d.words[i + 1] == "("
            && let Some(ty) = vars.get(&key)
            && let Some(block) = blocks.get(&ty.element)
        {
            if !ty.dims.is_empty() || i == 0 || d.words[i - 1] == "." {
                return None;
            }
            let (invoke, next) = block.bind(d, i, &vars)?;
            used.insert(ty.element.clone());
            text.push_str(&invoke);
            i = next;
        } else {
            match key.as_str() {
                "TYPE" => in_type = true,
                "END_TYPE" => in_type = false,
                "END_PROGRAM" | "END_FUNCTION" => vars.clear(),
                _ => (),
            }
            text.push_str(&d.words[i]);
            i += 1;
        }
        text.push(' ');
    }
    if blocks.is_empty() {
        return Some(doc);
    }
    if used.len() != blocks.len() || text.len() > MAX_DOCUMENT {
        return None;
    }
    Document::read(&text, Some(doc.inline))
}

#[cfg(test)]
mod tests {
    #[test]
    fn preserves_block_state_across_different_lower_bounds() {
        let src="FUNCTION_BLOCK Fill
            VAR_IN_OUT data : ARRAY[*,*] OF DINT; END_VAR
            VAR_OUTPUT result : DINT; END_VAR
            VAR x, y, calls : DINT; END_VAR
            x := UPPER_BOUND(data, 1); y := LOWER_BOUND(ARR := data, DIM := 2);
            calls:=calls+1; data[x, y] := data[x, y] + calls;
            result := data[x, y];
            END_FUNCTION_BLOCK
            VAR f : Fill; a : ARRAY[1..2, -3..-1] OF DINT; b : ARRAY[0..0,8..9] OF DINT; x, y : DINT; END_VAR
            f(data := a, result => x); f(data := b, result => y);";
        let compile =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        let image = compile(src).unwrap();
        assert_eq!(image.blocks.len(), 1);
        assert!(compile(&src.replace("8..9] OF DINT", "8..9] OF INT")).is_none());
        assert!(compile(&src.replace("data := b,", "")).is_none());
        assert!(compile(&src.replace("calls:=calls+1;", "x:=x+1;")).is_none());
    }

    #[test]
    fn open_text_pin_requires_the_exact_element_capacity() {
        let src = "FUNCTION_BLOCK Fill
            VAR_IN_OUT data : ARRAY[*] OF STRING[8]; END_VAR
            data[LOWER_BOUND(data, 1)] := 'ok';
            END_FUNCTION_BLOCK
            VAR f:Fill; a:ARRAY[-2..2] OF STRING[8]; END_VAR f(data:=a);";
        let compile =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        compile(src).unwrap();
        assert!(compile(&src.replacen("STRING[8]", "STRING[7]", 1)).is_none());
    }
}

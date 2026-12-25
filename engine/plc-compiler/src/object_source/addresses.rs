//! A reference can point into a fixed record or array. Bind it once when
//! REF runs, even if the subscript changes before a later dereference.
//! The arena holds a selector. Only declared, type-checked places can be
//! selected and the aggregate pass resolves their fields and offsets.
use super::*;

struct Local {
    ty: usize,
    bounds: Option<(i16, i16)>,
}

struct Pointer {
    ty: usize,
    flag: String,
    targets: Vec<String>,
    used: bool,
}

struct Address {
    targets: Vec<String>,
    index: Option<(usize, i16, i16)>,
}

#[derive(Default)]
struct Scope<'a> {
    records: HashMap<&'a str, HashMap<&'a str, usize>>,
    blocks: HashMap<&'a str, (usize, usize)>,
    locals: HashMap<&'a str, Local>,
    pointers: HashMap<&'a str, Pointer>,
}

fn index(d: &Tokens, i: &mut usize) -> Option<i16> {
    let sign = if d.take(i, "-") { -1 } else { 1 };
    let n = d.key(*i).parse::<i32>().ok()?.checked_mul(sign)?;
    *i += 1;
    n.try_into().ok()
}

impl<'a> Scope<'a> {
    // Keep all value declarations for the aggregate pass. A named reference
    // has an identity slot instead, and uses the same target check as REF_TO.
    fn types(
        &mut self,
        d: &'a Tokens,
        i: &mut usize,
        text: &mut String,
    ) -> Option<HashMap<&'a str, usize>> {
        let mut references = HashMap::new();
        let mut names = HashSet::new();
        let mut scalars = HashMap::new();
        while d.take(i, "TYPE") {
            let mut open = false;
            if d.key(*i) == "END_TYPE" {
                return None;
            }
            while !d.take(i, "END_TYPE") {
                let start = d.name(i)?;
                let name = d.key(start);
                if !names.insert(name) || source::scalar(name).is_some() {
                    return None;
                }
                d.require(i, ":")?;
                if d.take(i, "REF_TO") {
                    let ty = *i;
                    if source::scalar(d.key(ty)).is_none() && d.kinds.get(ty) != Some(&lexer::IDENT)
                    {
                        return None;
                    }
                    *i += 1;
                    if !d.take(i, ";") && d.key(*i) != "END_TYPE" {
                        return None;
                    }
                    references.insert(name, ty);
                    continue;
                }
                if !open {
                    text.push_str("TYPE ");
                    open = true;
                }
                if d.take(i, "STRUCT") {
                    let mut fields = HashMap::new();
                    while !d.take(i, "END_STRUCT") {
                        let field = d.name(i)?;
                        d.require(i, ":")?;
                        let ty = *i;
                        if fields.insert(d.key(field), ty).is_some() {
                            return None;
                        }
                        d.until(i, ";")?;
                    }
                    self.records.insert(name, fields);
                } else {
                    let ty = *i;
                    if matches!(d.key(ty + 1), ";" | "END_TYPE" | ":=")
                        || matches!(d.key(ty), "STRING" | "WSTRING" | "USTRING")
                            && d.key(ty + 1) == "["
                    {
                        scalars.insert(name, ty);
                    }
                    while !matches!(d.key(*i), ";" | "END_TYPE") {
                        if d.key(*i).is_empty() {
                            return None;
                        }
                        *i += 1;
                    }
                }
                if !d.take(i, ";") && d.key(*i) != "END_TYPE" {
                    return None;
                }
                text.push_str(&d.text[start..*i].join(" "));
                text.push(' ');
            }
            if open {
                text.push_str("END_TYPE\n");
            }
            d.take(i, ";");
        }
        for &ty in references.values() {
            let mut target = d.key(ty);
            let mut depth = 0;
            while let Some(&base) = scalars.get(target) {
                depth += 1;
                if depth > 128 {
                    return None;
                }
                target = d.key(base);
            }
            if source::scalar(target).is_none() && !self.records.contains_key(target) {
                return None;
            }
        }
        Some(references)
    }
    fn declarations(&mut self, d: &'a Tokens, i: &mut usize, text: &mut String) -> Option<()> {
        let references = self.types(d, i, text)?;
        while d.key(*i) == "FUNCTION" {
            let start = *i;
            d.until(i, "END_FUNCTION")?;
            if d.keys[start..*i]
                .iter()
                .any(|w| w == "REF_TO" || references.contains_key(w.as_str()))
            {
                return None;
            }
            text.push_str(&d.text[start..*i].join(" "));
            text.push('\n');
        }
        // With one reference and no other state, input/output transfer
        // cannot observe an alias of the target while the block runs.
        while d.take(i, "FUNCTION_BLOCK") {
            let block = d.name(i)?;
            d.require(i, "VAR_INPUT")?;
            let arg = d.name(i)?;
            d.require(i, ":")?;
            d.require(i, "REF_TO")?;
            let ty = d.scalar(i)?;
            d.require(i, ";")?;
            d.require(i, "END_VAR")?;
            if self.blocks.insert(d.key(block), (arg, ty)).is_some() {
                return None;
            }
            text.push_str(&format!("FUNCTION_BLOCK {} VAR_INPUT OIP_FN_OBJ_ARG:{}; END_VAR VAR_OUTPUT OIP_FN_OBJ_BACK:{}; END_VAR OIP_FN_OBJ_BACK:=OIP_FN_OBJ_ARG;\n",d.text[block],d.text[ty],d.text[ty]));
            while !d.take(i, "END_FUNCTION_BLOCK") {
                if d.take(i, d.key(arg)) {
                    d.require(i, "^")?;
                    text.push_str("OIP_FN_OBJ_BACK ");
                } else {
                    if d.key(*i).is_empty() || d.kinds[*i] == lexer::IDENT {
                        return None;
                    }
                    text.push_str(&d.text[*i]);
                    text.push(' ');
                    *i += 1;
                }
            }
            d.take(i, ";");
            text.push_str("END_FUNCTION_BLOCK\n");
        }
        while matches!(d.key(*i), "VAR" | "VAR_INPUT" | "VAR_OUTPUT") {
            let private = d.key(*i) == "VAR";
            text.push_str(&d.text[*i]);
            text.push(' ');
            *i += 1;
            while !d.take(i, "END_VAR") {
                let name = d.name(i)?;
                let key = d.key(name);
                if self.locals.contains_key(key) || self.pointers.contains_key(key) {
                    return None;
                }
                d.require(i, ":")?;
                let alias = references.get(d.key(*i)).copied();
                if alias.is_some() || d.take(i, "REF_TO") {
                    if !private
                        || alias.is_none()
                            && !(self.records.contains_key(d.key(*i))
                                || source::scalar(d.key(*i)).is_some())
                    {
                        return None;
                    }
                    let ty = alias.unwrap_or(*i);
                    *i += 1;
                    d.require(i, ";")?;
                    let flag = format!("OIP_FN_OBJ_REF{name}");
                    text.push_str(&format!("{flag}:DINT; "));
                    self.pointers.insert(
                        key,
                        Pointer {
                            ty,
                            flag,
                            targets: vec![],
                            used: false,
                        },
                    );
                } else {
                    let bounds = if d.take(i, "ARRAY") {
                        d.require(i, "[")?;
                        let lo = index(d, i)?;
                        d.require(i, "..")?;
                        let hi = index(d, i)?;
                        d.require(i, "]")?;
                        d.require(i, "OF")?;
                        Some((lo, hi))
                    } else {
                        None
                    };
                    let ty = *i;
                    d.until(i, ";")?;
                    text.push_str(&d.text[name..*i].join(" "));
                    text.push(' ');
                    self.locals.insert(key, Local { ty, bounds });
                }
            }
            text.push_str("END_VAR\n");
        }
        Some(())
    }

    fn address(&self, d: &Tokens, i: &mut usize, expected: usize) -> Option<Address> {
        d.require(i, "REF")?;
        d.require(i, "(")?;
        let place = d.name(i)?;
        let local = self.locals.get(d.key(place))?;
        let mut ty = local.ty;
        if d.key(ty + 1) == "[" {
            return None;
        }
        let name = &d.text[place];
        let mut dynamic = None;
        let mut targets = if let Some((lo, hi)) = local.bounds {
            d.require(i, "[")?;
            let indices = if d.kinds.get(*i) == Some(&lexer::IDENT) {
                let ix = d.name(i)?;
                let slot = self.locals.get(d.key(ix))?;
                if d.key(slot.ty) != "INT"
                    || slot.bounds.is_some()
                    || !(0..32).contains(&(i32::from(hi) - i32::from(lo)))
                {
                    return None;
                }
                dynamic = Some((ix, lo, hi));
                lo..=hi
            } else {
                let k = index(d, i)?;
                if !(lo..=hi).contains(&k) {
                    return None;
                }
                k..=k
            };
            d.require(i, "]")?;
            indices.map(|n| format!("{name}[{n}]")).collect()
        } else {
            vec![name.clone()]
        };
        if d.take(i, ".") {
            let field = d.name(i)?;
            ty = *self.records.get(d.key(ty))?.get(d.key(field))?;
            if d.key(ty + 1) == "[" {
                return None;
            }
            for target in &mut targets {
                target.push('.');
                target.push_str(&d.text[field]);
            }
        }
        d.require(i, ")")?;
        if d.key(ty) != d.key(expected) {
            return None;
        }
        Some(Address {
            targets,
            index: dynamic,
        })
    }

    fn bind(&mut self, d: &Tokens, i: &mut usize, text: &mut String) -> Option<()> {
        let name = d.key(*i);
        // The later passes move this position back to the source with the others.
        let at = text.encode_utf16().count();
        let pointer = self.pointers.get(name)?;
        *i += 2;
        if d.take(i, "NULL") {
            text.push_str(&format!("{}:=0;\n", pointer.flag));
            return d.require(i, ";");
        }
        let address = self.address(d, i, pointer.ty)?;
        d.require(i, ";")?;
        let pointer = self.pointers.get_mut(name)?;
        let flag = &pointer.flag;
        if let Some((ix, lo, hi)) = address.index {
            let x = &d.text[ix];
            text.push_str(&format!(
                "IF ({x} < {lo}) OR ({x} > {hi}) THEN OIP_FN_ARRAY_BOUND_AT_{at}({x}, {lo}, {hi}); END_IF;\n"
            ));
        }
        for (n, target) in address.targets.into_iter().enumerate() {
            let selector = if let Some(k) = pointer
                .targets
                .iter()
                .position(|t| t.eq_ignore_ascii_case(&target))
            {
                k + 1
            } else {
                // A new target after an earlier read could reach that read
                // on a later scan. Decline unless all targets were known.
                if pointer.used || pointer.targets.len() >= 64 {
                    return None;
                }
                pointer.targets.push(target);
                pointer.targets.len()
            };
            if let Some((ix, lo, _)) = address.index {
                text.push_str(&format!(
                    "IF {} = {} THEN {flag}:={selector}; END_IF;\n",
                    d.text[ix],
                    i32::from(lo) + n as i32
                ));
            } else {
                text.push_str(&format!("{flag}:={selector};\n"));
            }
        }
        Some(())
    }

    fn assignment(&mut self, d: &Tokens, i: &mut usize, text: &mut String) -> Option<()> {
        let body = d.until(i, ";")?;
        let Some(root) = body.clone().find(|&n| d.key(n + 1) == "^") else {
            for n in body {
                if let Some(pointer) = self.pointers.get(d.key(n)) {
                    if !matches!(d.key(n + 1), "=" | "<>") || d.key(n + 2) != "NULL" {
                        return None;
                    }
                    text.push_str(&pointer.flag);
                } else if d.key(n) == "NULL" && n >= 2 && self.pointers.contains_key(d.key(n - 2)) {
                    text.push('0');
                } else {
                    text.push_str(&d.text[n]);
                }
                text.push(' ');
            }
            text.push_str(";\n");
            return Some(());
        };
        let pointer = self.pointers.get_mut(d.key(root))?;
        if pointer.targets.is_empty() {
            return None;
        }
        pointer.used = true;
        for (k, target) in pointer.targets.iter().enumerate() {
            text.push_str(&format!(
                "{} {}={} THEN ",
                if k == 0 { "IF" } else { "ELSIF" },
                pointer.flag,
                k + 1
            ));
            let mut pos = body.start;
            while pos < body.end {
                if d.take(&mut pos, d.key(root)) {
                    d.require(&mut pos, "^")?;
                    text.push_str(target);
                } else {
                    text.push_str(&d.text[pos]);
                    pos += 1;
                }
                text.push(' ');
                if text.len() > MAX_DOCUMENT {
                    return None;
                }
            }
            text.push_str(";\n");
        }
        text.push_str("ELSE OIP_FN_NULL_REF(); END_IF;\n");
        Some(())
    }
}

pub(super) fn expand(d: &Tokens) -> Option<(String, Vec<String>)> {
    let mut scope = Scope::default();
    let mut i = 0;
    let mut text = String::new();
    scope.declarations(d, &mut i, &mut text)?;
    // Where each statement or token started in the new text and in the source.
    let mut origins = Vec::new();
    while i + 1 < d.keys.len() {
        if text.len() > MAX_DOCUMENT {
            return None;
        }
        origins.push((text.encode_utf16().count() as u32, d.offsets[i]));
        let head = i > 0 && matches!(d.key(i - 1), "END_VAR" | ";" | "THEN" | "ELSE" | "DO");
        let key = d.key(i);
        if head && d.key(i + 1) == ":=" && scope.pointers.contains_key(key) {
            scope.bind(d, &mut i, &mut text)?;
        } else if head && matches!(d.key(i + 1), ":=" | "^") {
            scope.assignment(d, &mut i, &mut text)?;
        } else if let Some((arg, ty)) = scope
            .locals
            .get(key)
            .and_then(|f| scope.blocks.get(d.key(f.ty)))
        {
            if !head {
                return None;
            }
            let instance = d.name(&mut i)?;
            d.require(&mut i, "(")?;
            d.require(&mut i, d.key(*arg))?;
            d.require(&mut i, ":=")?;
            let address = scope.address(d, &mut i, *ty)?;
            if address.index.is_some() {
                return None;
            }
            let place = address.targets.first()?;
            d.require(&mut i, ")")?;
            d.require(&mut i, ";")?;
            text.push_str(&format!(
                "{}(OIP_FN_OBJ_ARG:={place}, OIP_FN_OBJ_BACK=>{place});\n",
                d.text[instance]
            ));
        } else {
            if scope.pointers.contains_key(key) {
                return None;
            }
            text.push_str(&d.text[i]);
            text.push(' ');
            i += 1;
        }
    }
    let (text, names) = crate::aggregate_source::expand(&text)?;
    let text = crate::lower_source::move_sites(&text, |at| {
        let n = origins.partition_point(|o| o.0 <= at);
        n.checked_sub(1).map_or(at, |n| origins[n].1)
    });
    if d.keys.iter().any(|k| k == "FUNCTION") {
        return Some((crate::function_source::expand(&text)?, names));
    }
    Some((text, names))
}

#[cfg(test)]
mod tests {
    #[test]
    fn named_references_keep_alias_identity_and_subrange_defaults() {
        let source = "TYPE Label: Text; Text:STRING[18]:='initial'; Link:REF_TO Label;
            Mode: (Idle, Active):=Active; State:Mode; Item:STRUCT title:Label; activity:State; END_STRUCT;
            Row:ARRAY[1..2] OF Item; Shelf:Row; Capacity:INT(1..4):=2; END_TYPE
            FUNCTION Initial: Capacity END_FUNCTION
            VAR label:Label; addr:Link; modes:ARRAY[1..3] OF State; a:Shelf; b:Row; n:Capacity; END_VAR
            addr:=REF(label); a:=b; n:=Initial();";
        let compile =
            |src: &str| crate::Compiler::default().compile(&src.encode_utf16().collect::<Vec<_>>());
        let (text, names) = super::super::lower(source).expect("named references");
        assert!(compile(source).is_some(), "{text}");
        assert!(names.iter().any(|s| s.starts_with("#n:Capacity:1:4")));
        for wrong in [
            source.replace("REF(label)", "REF(n)"),
            source.replace("REF_TO Label", "REF_TO Unknown"),
            source.replace("1..4", "3..4"),
            source.replace("addr:Link", "addr:Link:=0"),
        ] {
            assert!(compile(&wrong).is_none(), "{wrong}");
        }
    }

    #[test]
    fn indexed_addresses_capture_the_index_once() {
        let src = "TYPE Pkg:STRUCT id:INT; dest:INT; END_STRUCT; END_TYPE
          FUNCTION_BLOCK Raise VAR_INPUT target:REF_TO INT; END_VAR
          target^:=target^+1; END_FUNCTION_BLOCK
          VAR_INPUT pick:INT; END_VAR VAR a:INT:=5; b:INT:=50; zones:ARRAY[1..3] OF Pkg;
          ra:REF_TO INT; z:REF_TO Pkg; up:Raise; valid:BOOL; x:INT; i:INT; END_VAR
          valid:=ra<>NULL;
          IF pick=1 THEN ra:=REF(a); ELSE ra:=REF(b); END_IF;
          ra^:=ra^+1; x:=ra^; i:=pick; z:=REF(zones[i]); i:=2;
          z^.id:=z^.id+10; up(target:=REF(zones[2].dest)); x:=zones[1].id;";
        let (text, names) = super::super::lower(src).expect("address lowering");
        assert_eq!(names.len(), 6);
        assert_eq!(text.matches("OIP_FN_ARRAY_BOUND").count(), 1);
        assert!(
            crate::Compiler::default()
                .compile(&src.encode_utf16().collect::<Vec<_>>())
                .is_some(),
            "{text}"
        );
        for invalid in [
            src.replace("REF_TO Pkg", "REF_TO INT"),
            src.replace("REF(a)", "REF(zones[2])"),
            src.replace("REF(zones[2].dest)", "REF(zones[4].dest)"),
            src.replace("REF(zones[i])", "REF(zones[valid])"),
        ] {
            assert!(super::super::lower(&invalid).is_none());
        }
    }
}

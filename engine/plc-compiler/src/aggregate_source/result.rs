//! A whole-value result uses the ordinary typed output binding. Reset every
//! local and the result on entry, including fields not written on this path.
use super::*;

struct Function {
    name: String,
    block: String,
    result: String,
    pure: bool,
    inputs: Vec<String>,
}

impl Function {
    fn read(
        doc: &Document,
        i: &mut usize,
        types: &HashSet<String>,
        text: &mut String,
    ) -> Option<Self> {
        let name = doc.key(*i + 1);
        if doc.kinds[*i + 1] != lexer::IDENT
            || crate::function_source::reserved(&name)
            || types.contains(&name)
            || doc.words.get(*i + 2)? != ":"
        {
            return None;
        }
        let block = format!("OIP_RESULT_Def{i}");
        let result = &doc.words[*i + 3];
        text.push_str(&format!("FUNCTION_BLOCK {block} VAR_OUTPUT {name} : {result}; END_VAR VAR OIP_RESULT_Empty : {result}; END_VAR "));
        let mut reset = format!("{name} := OIP_RESULT_Empty; ");
        let mut inputs = Vec::new();
        let mut pure = true;
        let mut locals = HashSet::from([name.clone()]);
        *i += 4;
        while matches!(
            doc.key(*i).as_str(),
            "VAR" | "VAR_INPUT" | "VAR_TEMP" | "VAR_IN_OUT"
        ) {
            let mode = doc.key(*i);
            pure &= mode != "VAR_IN_OUT";
            let input = matches!(mode.as_str(), "VAR_INPUT" | "VAR_IN_OUT");
            text.push_str(match mode.as_str() {
                "VAR_INPUT" => "VAR_INPUT ",
                "VAR_IN_OUT" => "VAR_IN_OUT ",
                _ => "VAR ",
            });
            *i += 1;
            while doc.key(*i) != "END_VAR" {
                let d = doc.root(*i, DECL)?;
                let ty = doc.key(d.token());
                if !d.is(Kind::Declaration)
                    || (source::scalar(&ty).is_none() && !types.contains(&ty) && ty != "ARRAY")
                {
                    return None;
                }
                text.push_str(&doc.words.get(*i..d.next())?.join(" "));
                text.push(' ');
                for at in (*i..d.token()).step_by(2) {
                    let key = doc.key(at);
                    if !locals.insert(key.clone()) {
                        return None;
                    }
                    if input {
                        inputs.push(key);
                    } else {
                        if text.len() > MAX_DOCUMENT {
                            return None;
                        }
                        let init = format!("OIP_RESULT_Init{at}");
                        text.push_str(&format!(
                            "{init} : {} ",
                            doc.words.get(d.token()..d.next())?.join(" ")
                        ));
                        reset.push_str(&format!("{key} := {init}; "));
                    }
                }
                *i = d.next();
            }
            text.push_str("END_VAR ");
            *i += 1;
        }
        text.push_str(&reset);
        let start = *i;
        while doc.key(*i) != "END_FUNCTION" {
            let stmt = doc.root(*i, STMT)?;
            for at in *i..stmt.next() {
                if doc.kinds[at] == lexer::IDENT
                    && doc.words[at - 1] != "."
                    && !locals.contains(&doc.key(at))
                {
                    return None;
                }
            }
            *i = stmt.next();
        }
        text.push_str(&doc.words[start..*i].join(" "));
        text.push_str(" END_FUNCTION_BLOCK ");
        *i += 1;
        if doc.words.get(*i).is_some_and(|s| s == ";") {
            *i += 1;
        }
        Some(Self {
            name,
            block,
            result: result.clone(),
            pure,
            inputs,
        })
    }

    fn bind(
        &self,
        doc: &Document,
        call: Node,
        end: usize,
        instance: &str,
        output: &str,
    ) -> Option<String> {
        if doc.words.get(end)? != ")" {
            return None;
        }
        let formal = call.r[call.id + 2] != 0;
        let pairs = call.pairs();
        if pairs.len() != self.inputs.len() {
            return None;
        }
        let mut pins = Vec::new();
        let mut cursor = call.token() + 2;
        let mut seen = HashSet::new();
        for (i, &[key, _]) in pairs.iter().enumerate() {
            if key >> 31 != 0 || call.index(key) != cursor {
                return None;
            }
            let next = if let Some(&[arg, _]) = pairs.get(i + 1) {
                if arg >> 31 != 0 {
                    return None;
                }
                call.index(arg).checked_sub(1)?
            } else {
                end
            };
            let pin = if formal {
                let pin = doc.key(cursor);
                if !self.inputs.contains(&pin) || !seen.insert(pin.clone()) {
                    return None;
                }
                cursor += 2;
                pin
            } else {
                self.inputs[i].clone()
            };
            let value = doc.words.get(cursor..next)?;
            // Empty named arguments are absent from the parser's pair list.
            // Do not let a skipped binding pass through in the previous value.
            if value.is_empty()
                || value.last()?.as_str() == ","
                || value.iter().any(|s| matches!(s.as_str(), ":=" | "=>"))
            {
                return None;
            }
            pins.push(format!("{pin} := {}", value.join(" ")));
            cursor = next + 1;
        }
        if pairs.is_empty() && cursor != end {
            return None;
        }
        pins.push(format!("{} => {output}", self.name));
        Some(format!("{instance}({}); ", pins.join(", ")))
    }
}

pub(super) fn lower(doc: Document) -> Option<Document> {
    if !doc.words.iter().any(|s| s.eq_ignore_ascii_case("FUNCTION")) {
        return Some(doc);
    }
    let mut types = HashSet::new();
    let mut in_type = false;
    let mut need = false;
    for i in 0..doc.words.len() - 1 {
        let key = doc.key(i);
        match key.as_str() {
            "TYPE" => in_type = true,
            "END_TYPE" => in_type = false,
            "FUNCTION" if i + 3 < doc.words.len() && types.contains(&doc.key(i + 3)) => need = true,
            _ if in_type => {
                if let Some(decl) = doc.root(i, DECL)
                    && (decl.is(Kind::Structure) || doc.key(decl.token()) == "ARRAY")
                {
                    types.insert(key);
                }
            }
            _ => {}
        }
    }
    if !need {
        return Some(doc);
    }
    let mut result = String::new();
    let mut body = String::new();
    let mut functions = HashMap::new();
    let mut used = HashSet::new();
    let mut i = 0;
    while i + 1 < doc.words.len() {
        if result.len() + body.len() > MAX_DOCUMENT {
            return None;
        }
        let word = doc.key(i);
        if matches!(word.as_str(), "FUNCTION" | "FUNCTION_BLOCK" | "PROGRAM")
            && !used.insert(doc.key(i + 1))
        {
            return None;
        }
        if word == "FUNCTION" && i + 3 < doc.words.len() && types.contains(&doc.key(i + 3)) {
            let f = Function::read(&doc, &mut i, &types, &mut result)?;
            functions.insert(f.name.clone(), f);
        } else if let Some(stmt) = doc.root(i, STMT) {
            let call = if stmt.is(Kind::Assign) {
                stmt.child(2).filter(|t| t.is(Kind::Call))
            } else {
                None
            };
            if let Some(call) = call
                && let Some(f) = functions.get(&doc.key(call.token()))
            {
                if !stmt.child(1)?.is(Kind::Atom) || call.token() != stmt.token() + 2 {
                    return None;
                }
                let instance = format!("OIP_RESULT_Call{i}");
                result.push_str(&format!("VAR {instance}:{}; END_VAR ", f.block));
                body.push_str(&f.bind(
                    &doc,
                    call,
                    stmt.next().checked_sub(2)?,
                    &instance,
                    &doc.words[stmt.token()],
                )?);
            } else {
                // A distinct local keeps each record result alive until the
                // enclosing call has copied every argument.
                let mut cursor = i;
                let mut expr = String::new();
                if let Some(call) = call {
                    for &[_, value] in call.pairs() {
                        let arg = call.at(value);
                        if !arg.is(Kind::Call) {
                            continue;
                        }
                        let at = arg.token();
                        let Some(f) = functions.get(&doc.key(at)) else {
                            continue;
                        };
                        if !f.pure || result.len() + body.len() + expr.len() > MAX_DOCUMENT {
                            return None;
                        }
                        let (_, next) = open::arguments(&doc, at)?;
                        let slot = format!("OIP_RESULT_Value{at}");
                        let instance = format!("OIP_RESULT_Call{at}");
                        result.push_str(&format!(
                            "VAR {instance}:{}; {slot}:{}; END_VAR ",
                            f.block, f.result
                        ));
                        body.push_str(&f.bind(&doc, arg, next - 1, &instance, &slot)?);
                        expr.push_str(&doc.words.get(cursor..at)?.join(" "));
                        expr.push(' ');
                        expr.push_str(&slot);
                        expr.push(' ');
                        cursor = next;
                    }
                }
                body.push_str(&expr);
                body.push_str(&doc.words.get(cursor..stmt.next())?.join(" "));
                body.push(' ');
            }
            i = stmt.next();
        } else {
            result.push_str(&body);
            body.clear();
            result.push_str(&doc.words[i]);
            result.push(' ');
            i += 1;
        }
    }
    result.push_str(&body);
    if result.len() > MAX_DOCUMENT {
        return None;
    }
    Document::new(&result)
}

#[cfg(test)]
mod tests {
    fn compile(src: &str) -> Option<crate::Image> {
        crate::Compiler::default().compile(&src.encode_utf16().collect::<Vec<_>>())
    }
    #[test]
    fn copies_structure_and_array_results_to_the_destination() {
        let src = "TYPE Pkg : STRUCT id : DINT; dest : INT; END_STRUCT; END_TYPE
             FUNCTION MakePkg : Pkg VAR_INPUT id : DINT; dest : INT; END_VAR
             MakePkg.id := id; MakePkg.dest := dest; END_FUNCTION
             FUNCTION DestOf : INT VAR_INPUT p : Pkg; END_VAR DestOf := p.dest; END_FUNCTION
             VAR box : Pkg; END_VAR VAR_OUTPUT boxId : DINT; boxDest : INT; END_VAR
             box := MakePkg(5, 2); boxId := box.id; boxDest := DestOf(box);";
        compile(src).unwrap();
        compile(&src.replace("MakePkg(5, 2)", "MakePkg(dest:=2,id:=5)")).unwrap();
        assert!(compile(&src.replace("MakePkg(5, 2)", "MakePkg(5)")).is_none());
        assert!(compile(&src.replace("MakePkg(5, 2)", "MakePkg(dest:=5,dest:=2)")).is_none());
        compile(
            "TYPE Row : ARRAY [1..3] OF INT; END_TYPE
            FUNCTION Doubled : Row VAR_INPUT r : Row; END_VAR VAR i : INT; END_VAR
            FOR i := 1 TO 3 DO Doubled[i] := r[i] * 2; END_FOR; END_FUNCTION
            VAR a : Row := [1, 2, 3]; b : Row; END_VAR VAR_OUTPUT b2 : INT; a2 : INT; END_VAR
            b := Doubled(a); a[2] := 20; b2 := b[2]; a2 := a[2];",
        )
        .unwrap();
    }
}

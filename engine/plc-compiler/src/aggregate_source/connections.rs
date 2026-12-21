//! Expand configured connections after every named program has a layout.
//! Validate the whole type before generating scalar endpoint transfers.
use super::*;

// Text exports keep globals inside CONFIGURATION. Imported projects can put
// the same declarations before TYPE. Resolve both in declaration order after
// the type definitions, before flattening program ports.
pub(super) fn ordered_globals(d: Document) -> Option<Document> {
    let Some(config) = d
        .words
        .iter()
        .position(|w| w.eq_ignore_ascii_case("CONFIGURATION"))
    else {
        return Some(d);
    };
    let section_end = |at: usize, end: &str| {
        d.words
            .get(at..)?
            .iter()
            .position(|w| w.eq_ignore_ascii_case(end))
            .map(|n| at + n + 1)
    };
    let mut cursor = 0;
    let mut types = vec![];
    let mut globals = vec![];
    let mut reorder = false;
    while cursor < config {
        match d.key(cursor).as_str() {
            "TYPE" => {
                let end = section_end(cursor, "END_TYPE")?;
                reorder |= !globals.is_empty();
                types.push(cursor..end);
                cursor = end;
            }
            "VAR_GLOBAL" => {
                let end = section_end(cursor, "END_VAR")?;
                globals.push(cursor..end);
                cursor = end;
            }
            _ => break,
        }
    }
    let mut rest = config + 2;
    while d
        .words
        .get(rest)
        .is_some_and(|w| w.eq_ignore_ascii_case("VAR_GLOBAL"))
    {
        let end = section_end(rest, "END_VAR")?;
        globals.push(rest..end);
        rest = end;
        reorder = true;
    }
    if !reorder {
        return Some(d);
    }
    let mut text = String::new();
    for range in types
        .into_iter()
        .chain(globals)
        .chain([cursor..config + 2, rest..d.words.len()])
    {
        text.push_str(&d.words.get(range)?.join(" "));
        text.push(' ');
    }
    (text.len() <= MAX_DOCUMENT).then_some(())?;
    Document::read(&text, Some(d.inline))
}

fn transferable(ty: &Shape) -> bool {
    match &ty.kind {
        Form::Enum(_) => false,
        Form::Atom(raw) => source::scalar(raw.split('[').next().unwrap_or_default()).is_some(),
        Form::Row(_, fields) => fields.iter().all(|f| transferable(&f.ty)),
        Form::Array { element, .. } => transferable(element),
    }
}

pub(super) fn connect(
    d: &Document,
    start: usize,
    programs: &HashMap<String, Scope>,
    globals: &Scope,
) -> Option<String> {
    let mut owners = HashMap::new();
    let mut calls = Vec::new();
    for at in start..d.words.len() - 1 {
        if d.key(at) != "PROGRAM" {
            continue;
        }
        let name = at + 1 + usize::from(matches!(d.key(at + 1).as_str(), "RETAIN" | "NON_RETAIN"));
        if *d.kinds.get(name)? != lexer::IDENT {
            return None;
        }
        let colon = name + 1 + if d.key(name + 1) == "WITH" { 2 } else { 0 };
        if d.words.get(colon)? != ":" {
            continue;
        }
        let program = programs.get(&d.key(colon + 1))?;
        if owners.insert(d.key(name), program).is_some() {
            return None;
        }
        if d.words.get(colon + 2)? == "(" && d.words.get(colon + 3)? != ")" {
            calls.push((colon + 1, program));
        }
    }
    let mut cursor = start;
    let mut text = String::new();
    for (at, program) in calls {
        text.push_str(&d.words.get(cursor..at + 2)?.join(" "));
        let (args, end) = super::open::arguments(d, at)?;
        let mut comma = false;
        for r in args {
            if r.len() < 3
                || d.kinds[r.start] != lexer::IDENT
                || !matches!(d.key(r.start + 1).as_str(), ":=" | "=>" | "WITH")
            {
                return None;
            }
            let pin = d.key(r.start);
            let op = &d.words[r.start + 1];
            let mut add = |value: &str| -> Option<()> {
                if comma {
                    text.push_str(", ");
                }
                text.push_str(value);
                comma = true;
                (text.len() <= MAX_DOCUMENT).then_some(())
            };
            // Scheduled blocks have no scalar pin to expand. The configuration
            // reader still validates the instance and task after lowering.
            if op.eq_ignore_ascii_case("WITH")
                || (!program.places.contains_key(&pin) && !program.enums.contains_key(&pin))
            {
                add(&d.words[r].join(" "))?;
                continue;
            }
            let first = r.start + 2;
            let (scope, prefix) = match r.len() {
                3 => (globals, String::new()),
                5 if d.words[first + 1] == "." => {
                    (*owners.get(&d.key(first))?, format!("{}.", d.words[first]))
                }
                _ => return None,
            };
            let key = d.key(r.end - 1);
            if let Some(left) = program.enums.get(&pin) {
                let Some(right) = scope.enums.get(&key) else {
                    crate::diagnostics::record_span(0, 1, 1, 1, true, || {
                        format!("'{pin}' needs exactly matching enumeration type")
                    });
                    return None;
                };
                if program.roots.get(&pin)? != scope.roots.get(&key)? {
                    crate::diagnostics::record_span(0, 1, 1, 1, true, || {
                        format!("'{pin}' needs exactly matching enumeration type")
                    });
                    return None;
                }
                add(&format!("OIP_ENUM_{left} {op} {prefix}OIP_ENUM_{right}"))?;
            } else {
                let left = program.places.get(&pin)?;
                if key.starts_with('%') || key.starts_with("OIP_IO_") {
                    crate::diagnostics::record_span(0, 1, 1, 1, true, || {
                        format!(
                            "direct address '{}' only accepts an elementary type, not '{}'",
                            d.words[r.end - 1],
                            d.words[r.start]
                        )
                    });
                    return None;
                }
                let right = scope.places.get(&key)?;
                if !left.ty.same(&right.ty)
                    || !transferable(&left.ty)
                    || left.leaves.len() != right.leaves.len()
                {
                    crate::diagnostics::record_span(0, 1, 1, 1, true, || {
                        if !transferable(&left.ty) {
                            format!("'{pin}' holds function-block instances")
                        } else {
                            format!("'{pin}' needs exactly matching type")
                        }
                    });
                    return None;
                }
                for (a, b) in left.leaves.clone().zip(right.leaves.clone()) {
                    add(&format!("OIP_DATA_{a} {op} {prefix}OIP_DATA_{b}"))?;
                }
            }
        }
        text.push_str(") ");
        cursor = end;
    }
    text.push_str(&d.words.get(cursor..)?.join(" "));
    (text.len() <= MAX_DOCUMENT).then_some(text)
}

#[cfg(test)]
mod tests {
    fn image(s: &str) -> Option<crate::Image> {
        crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>())
    }

    #[test]
    fn record_connects_with_instance_and_global_endpoints() {
        let src = "TYPE Shipment:STRUCT id:DINT; sizes:ARRAY[1..2] OF INT; END_STRUCT; END_TYPE
        VAR_GLOBAL latest:Shipment; END_VAR
        PROGRAM Producer VAR_OUTPUT packet:Shipment; END_VAR packet.id:=packet.id+1; END_PROGRAM
        PROGRAM Consumer VAR_INPUT data:Shipment; END_VAR END_PROGRAM
        CONFIGURATION Cell RESOURCE CPU ON PLC
        PROGRAM B : Consumer(data:=A.packet);
        PROGRAM A : Producer(packet=>latest);
        END_RESOURCE END_CONFIGURATION";
        let s = image(src).unwrap().schedule.unwrap();
        assert_eq!(s.instances[0].connections.len(), 3);
        assert_eq!(s.instances[1].connections.len(), 3);
        let globals = "VAR_GLOBAL latest:Shipment; END_VAR";
        let declarations = src.replace(globals, "");
        for ordered in [
            format!("{globals} {declarations}"),
            declarations.replace(
                "CONFIGURATION Cell",
                &format!("CONFIGURATION Cell {globals}"),
            ),
        ] {
            let relocated = image(&ordered).unwrap().schedule.unwrap();
            assert_eq!(relocated.instances[0].connections.len(), 3);
            assert_eq!(relocated.instances[1].connections.len(), 3);
        }
        assert!(image(&src.replace("id:DINT", "id:DINT; delay:TON")).is_none());
        assert!(
            image(&src.replace(
                "PROGRAM A :",
                "PROGRAM C:Producer(packet=>latest); PROGRAM A :"
            ))
            .is_none()
        );
    }

    #[test]
    fn array_and_enum_wires_check_type_identity() {
        let src = "TYPE Mode:(Idle,Active); Row:ARRAY[-1..1] OF INT; END_TYPE
        VAR_GLOBAL source:Row:=[1,2,3]; dest:Row; state:Mode:=Active; result:Mode; END_VAR
        PROGRAM CopyRow VAR_INPUT items:Row; requested:Mode; END_VAR
        VAR_OUTPUT outputRow:Row; actual:Mode; END_VAR
        outputRow:=items; actual:=requested; END_PROGRAM
        CONFIGURATION Cell RESOURCE R ON PLC
        PROGRAM Copier : CopyRow(items:=source,outputRow=>dest,requested:=state,actual=>result);
        END_RESOURCE END_CONFIGURATION";
        assert_eq!(
            image(src).unwrap().schedule.unwrap().instances[0]
                .connections
                .len(),
            8
        );
        assert!(image(&src.replace("result:Mode", "result:INT")).is_none());
        assert!(image(&src.replace("dest:Row", "dest:ARRAY[-1..1] OF INT")).is_none());
    }
}

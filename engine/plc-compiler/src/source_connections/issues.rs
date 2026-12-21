//! Checks that depend on the ordering of controller sections.
use crate::{diagnostics::Diagnostic, lexer, source_build::word};

pub(crate) fn diagnose(source: &[u16], tokens: &[u32]) -> Option<Vec<Diagnostic>> {
    let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
    if rows.len() > 65536 || rows.last()?[0] != lexer::EOF {
        return None;
    }
    let key = |i| word(source, tokens, i);
    // A detached path at statement level needs an assignment. Resume
    // after its semicolon so a leftover END_VAR has its own diagnostic.
    if rows.first()?[0] == lexer::IDENT {
        let mut at = 1;
        while key(at)? == "." && rows.get(at + 1)?[0] == lexer::IDENT {
            at += 2;
        }
        let op = key(at)?;
        if op == "=" || op == ";" && at > 1 || op == "ON" && rows.get(at + 1)?[0] == lexer::IDENT {
            let [_, offset, _, line, column] = rows[at];
            let mut errors = vec![Diagnostic {
                offset,
                line,
                column,
                length: 1,
                message: "expected ':='".into(),
            }];
            let mut next = at;
            while rows.get(next)?[0] != lexer::EOF && key(next)? != ";" {
                next += 1
            }
            if rows[next][0] != lexer::EOF {
                next += 1;
            }
            if key(next)? == "END_VAR" {
                let [_, offset, _, line, column] = rows[next];
                let name = super::Span::at(tokens, next)?.text(source)?;
                errors.push(Diagnostic {
                    offset,
                    line,
                    column,
                    length: 1,
                    message: format!("unsupported statement near '{name}'"),
                });
                next += 1;
            }
            if rows.get(next)?[0] == lexer::EOF {
                return Some(errors);
            }
        }
    }
    let report = |at: usize, message: String| {
        let [_, offset, end, line, column] = rows[at];
        Some(vec![Diagnostic {
            offset,
            line,
            column,
            length: (end - offset).max(1),
            message,
        }])
    };
    let mut inside = false;
    let mut programs = Vec::new();
    let mut top = None;
    let mut initial = false;
    let mut inout = None;
    let mut nested = false;
    for (i, r) in rows.iter().enumerate() {
        if !matches!(r[0], lexer::IDENT | lexer::KW) {
            continue;
        }
        let token = key(i)?;
        if matches!(
            token.as_str(),
            "FUNCTION" | "FUNCTION_BLOCK" | "CLASS" | "INTERFACE"
        ) {
            nested = true;
            continue;
        }
        if matches!(
            token.as_str(),
            "END_FUNCTION" | "END_FUNCTION_BLOCK" | "END_CLASS" | "END_INTERFACE"
        ) {
            nested = false;
            continue;
        }
        if nested {
            continue;
        }
        match token.as_str() {
            "PROGRAM" if rows.get(i+1)?[0]==lexer::IDENT && !inside=>{
                if initial{return report(i,"PROGRAM cannot stand here: a PROGRAM is declared at the top level of a file, before any statement; a file that declares PROGRAMs puts every variable and statement inside one".into());}
                programs.push(i);
                inside=true;
            }
            "VAR_IN_OUT" if inside && inout.is_none() && rows.get(i+1)?[0]==lexer::IDENT=>inout=Some(i+1),
            "TASK" if !inside && rows.get(i+1)?[0]==lexer::IDENT && key(i+2)?=="("=>return report(i,"TASK cannot stand here: a TASK is declared inside a CONFIGURATION, or inside its RESOURCE".into()),
            "END_PROGRAM"=>inside=false,
            "CONFIGURATION" if rows.get(i+1)?[0]==lexer::IDENT => {
                if inside || !programs.is_empty(){return None;}
                return unbound(source,tokens,i)
            },
            "VAR"|"VAR_INPUT"|"VAR_OUTPUT" if !inside && !programs.is_empty() && top.is_none()=>top=Some(i),
            "VAR"|"VAR_INPUT"|"VAR_OUTPUT" if !inside && programs.is_empty()=>initial=true,
            _=>{}
        }
    }
    if inside {
        return None;
    }
    if let Some(at) = top {
        return report(
            at,
            format!(
                "'{}' is outside every POU: a file that declares a PROGRAM puts its variables and statements inside one, or runs them from a CONFIGURATION with a PROGRAM instance that names no type (PROGRAM Main WITH <task>;)",
                key(at)?
            ),
        );
    }
    if programs.len() > 1 {
        return report(
            programs[1],
            format!(
                "{} PROGRAMs are declared, and no CONFIGURATION says which task runs each one; declare one: CONFIGURATION ... TASK ... PROGRAM <instance> WITH <task> : <type>; ... END_CONFIGURATION",
                programs.len()
            ),
        );
    }
    if let Some(at) = inout {
        let name = super::Span::at(tokens, at)?.text(source)?;
        return report(
            at,
            format!(
                "a PROGRAM cannot take VAR_IN_OUT '{name}' without a CONFIGURATION connecting it to a writable global"
            ),
        );
    }
    None
}

// When the only body is implicit, an instance naming a type cannot run
// it. Parse the untyped binding first so malformed schedules and missing
// tasks are left to the full recovery pass.
fn unbound(source: &[u16], tokens: &[u32], config: usize) -> Option<Vec<Diagnostic>> {
    use crate::{diagnostics::CONFIGURATION, parser, source};
    let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
    let key = |i| word(source, tokens, i);
    let mut found = None;
    for (i, row) in rows.iter().enumerate().skip(config + 2) {
        if row[0] == lexer::IDENT && key(i)? == "PROGRAM" && found.replace(i).is_some() {
            return None;
        }
    }
    let mut pos = found? + 1;
    if matches!(key(pos)?.as_str(), "RETAIN" | "NON_RETAIN") {
        pos += 1;
    }
    if rows.get(pos)?[0] != lexer::IDENT {
        return None;
    }
    pos += 1;
    if key(pos)? == "WITH" {
        pos += 2;
    }
    if key(pos)? != ":" || rows.get(pos + 1)?[0] != lexer::IDENT || key(pos + 2)? != ";" {
        return None;
    }
    let mut shortened = tokens.to_vec();
    shortened.drain(pos * lexer::STRIDE..(pos + 2) * lexer::STRIDE);
    let mut tree = Vec::new();
    parser::parse(source, &shortened, &mut tree, None);
    let unit = source::parse(source, &shortened, &tree)?;
    let mut errors = Vec::new();
    if let Some(&i) = unit.main.body.first() {
        if key(i)? == "IF" {
            return None;
        }
        let [_, offset, _, line, column] = rows[i];
        errors.push(Diagnostic{offset,line,column,length:CONFIGURATION|1,message:"this is outside every POU, and no PROGRAM instance runs that code: run it from one that names no type (PROGRAM Main WITH <task>;), or move it into a PROGRAM".into()});
    }
    let name = super::Span::at(tokens, pos + 1)?.text(source)?;
    let [_, offset, end, line, column] = rows[pos + 1];
    let message = if unit
        .blocks
        .iter()
        .any(|b| b.name.and_then(key).as_deref() == Some(&name.to_ascii_uppercase()))
    {
        format!("'{name}' is a FUNCTION_BLOCK, not a PROGRAM")
    } else {
        format!("unknown PROGRAM '{name}'")
    };
    errors.push(Diagnostic {
        offset,
        line,
        column,
        length: CONFIGURATION | (end - offset),
        message,
    });
    Some(errors)
}

#[cfg(test)]
mod tests {
    #[test]
    fn orphan_body_and_missing_program_are_configuration_spans() {
        let src="VAR x:BOOL; END_VAR x:=TRUE; CONFIGURATION C TASK T(INTERVAL:=T#1ms,PRIORITY:=1); PROGRAM P WITH T:Missing; END_CONFIGURATION".encode_utf16().collect::<Vec<_>>();
        let issues = crate::diagnose(&src);
        assert_eq!(issues.iter().map(|d| d.length).collect::<Vec<_>>(), [1, 7]);
        let words = crate::Compiler::default().issues(&src);
        assert_eq!(words[3], (1 << 31) | 1);
        assert_eq!(words[8 + words[4] as usize], (1 << 31) | 7);
    }
}

//! Generate ordinary ST functions from a library with one elementary alias.
//! Keep each replacement on a lexer span so comments and literals survive.
use super::{
    EOF, IDENT, KW, OUTLINE_FUNCTION, OUTLINE_STRIDE, STRIDE, eq_ascii, lex, outline_rows,
};
use crate::{Compiler, Scalar, function_source, incremental::MAX_DOCUMENT, rules::TYPES};
use std::collections::HashSet;

fn scalar(name: &str) -> Option<Scalar> {
    crate::source::scalar(name).or_else(|| crate::source_body::calendar::type_name(name))
}

fn targets(request: &str) -> Result<Vec<String>, String> {
    let mut types = Vec::new();
    let mut seen = 0;
    for raw in request.split(',') {
        let name = raw.trim().to_ascii_uppercase();
        if name.is_empty() {
            return Err("Expected a scalar type or family".into());
        }
        let members = scalar(&name)
            .map(|ty| 1 << ty as u32)
            .or_else(|| function_source::members(&name))
            .ok_or_else(|| format!("Unsupported scalar type or family '{name}'"))?;
        for ty in TYPES {
            if members & !seen & (1 << ty as u32) != 0 {
                types.push(format!("{ty:?}").to_ascii_uppercase());
            }
        }
        seen |= members;
    }
    Ok(types)
}

fn check(source: &[u16], label: &str) -> Result<(), String> {
    if Compiler::default().compile(source).is_some() {
        return Ok(());
    }
    let mut error = format!("{label} does not compile");
    if let Some(d) = crate::diagnose(source).first() {
        error.push_str(&format!(" at {}:{}: {}", d.line, d.column, d.message));
    }
    Err(error)
}

const ALIAS: &str = "Expected one simple scalar alias, such as TYPE Reading : INT; END_TYPE";
const FUNCTIONS: &str = "Expected only FUNCTION declarations and one scalar alias";
const LIMIT: &str = "ST library exceeds the compiler document limit";

struct Template {
    text: Vec<u16>,
    inserts: Vec<usize>,
}

fn prepare(source: &[u16], types: &[String]) -> Result<Template, String> {
    let mut tokens = Vec::new();
    lex(source, &mut tokens);
    let rows = tokens.as_chunks::<STRIDE>().0;
    let rows = &rows[..rows
        .iter()
        .position(|r| r[0] == EOF)
        .ok_or("Invalid ST source")?];
    let outline = outline_rows(source, rows);
    let mut functions = outline
        .as_chunks::<OUTLINE_STRIDE>()
        .0
        .iter()
        .filter(|r| r[0] == OUTLINE_FUNCTION)
        .peekable();
    let word = |i: usize| &source[rows[i][1] as usize..rows[i][2] as usize];
    let key = |i| String::from_utf16_lossy(word(i)).to_ascii_uppercase();
    let mut names = HashSet::new();
    let mut declaration = None;
    let mut i = 0;
    while i < rows.len() {
        if eq_ascii(word(i), b"TYPE") {
            if declaration.is_some()
                || i + 6 > rows.len()
                || rows[i + 1][0] != IDENT
                || !eq_ascii(word(i + 2), b":")
                || scalar(&key(i + 3)).is_none()
                || !eq_ascii(word(i + 4), b";")
                || !eq_ascii(word(i + 5), b"END_TYPE")
            {
                return Err(ALIAS.into());
            }
            declaration = Some(i..i + 6);
            i += 6;
        } else if let Some(f) = functions.next_if(|f| f[3] == rows[i][1]) {
            let name = String::from_utf16_lossy(&source[f[1] as usize..f[2] as usize])
                .to_ascii_uppercase();
            if !names.insert(name.clone()) {
                return Err(format!("Duplicate function '{name}'"));
            }
            i = rows.partition_point(|r| r[1] < f[4]);
        } else {
            return Err(FUNCTIONS.into());
        }
    }
    let declaration = declaration.ok_or(ALIAS)?;
    let alias = key(declaration.start + 1);
    if names.is_empty() {
        return Err(FUNCTIONS.into());
    }
    if names.contains(&alias) || scalar(&alias).is_some() {
        return Err(format!("Ambiguous alias '{alias}'"));
    }

    // Insert each concrete type at the omitted alias uses and after the
    // underscore on function declarations, result assignments and calls.
    let mut template = Vec::with_capacity(source.len());
    let mut inserts = Vec::new();
    let mut cursor = 0;
    let mut vars = false;
    let mut declaring = false;
    for (i, &[kind, start, end, ..]) in rows.iter().enumerate() {
        if declaration.contains(&i) {
            template.extend_from_slice(&source[cursor..start as usize]);
            cursor = end as usize;
            continue;
        }
        if kind == KW {
            match key(i).as_str() {
                "VAR" | "VAR_TEMP" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_EXTERNAL" => {
                    vars = true;
                    declaring = true;
                }
                "END_VAR" => {
                    vars = false;
                    declaring = false;
                }
                _ => {}
            }
        }
        if vars && eq_ascii(word(i), b":") {
            declaring = false;
        } else if vars && eq_ascii(word(i), b";") {
            declaring = true;
        }
        if kind != IDENT {
            continue;
        }
        let name = key(i);
        let function = names.contains(&name);
        if declaring
            && (name == alias
                || function
                || name.rsplit_once('_').is_some_and(|(base, ty)| {
                    names.contains(base) && types.iter().any(|t| t == ty)
                }))
        {
            return Err(format!("Ambiguous variable '{name}'"));
        }
        if function || name == alias {
            template.extend_from_slice(&source[cursor..start as usize]);
            if function {
                template.extend_from_slice(word(i));
                template.push(b'_' as u16);
            }
            inserts.push(template.len());
            cursor = end as usize;
        }
    }
    template.extend_from_slice(&source[cursor..]);
    Ok(Template {
        text: template,
        inserts,
    })
}

/// Requests may combine comma-separated elementary types and generic families.
/// Input spans and the compiler document limit are measured in UTF-16 units.
pub fn specialize_functions(source: &[u16], request: &str) -> Result<String, String> {
    if source.len() > MAX_DOCUMENT || request.len() > MAX_DOCUMENT {
        return Err(LIMIT.into());
    }
    let types = targets(request)?;
    let Template { text, inserts } = prepare(source, &types)?;
    check(source, "Input library")?;
    let visible = |&unit: &u16| unit > b' ' as u16;
    let first = text.iter().position(visible).ok_or(FUNCTIONS)?;
    let end = text.iter().rposition(visible).ok_or(FUNCTIONS)? + 1;
    let mut result = Vec::new();
    for ty in types {
        let width = end - first + ty.len() * inserts.len();
        let gap = if result.is_empty() { 0 } else { 2 };
        if result.len() + gap + width > MAX_DOCUMENT {
            return Err(LIMIT.into());
        }
        if gap != 0 {
            result.extend([b'\n' as u16; 2]);
        }
        let mut from = first;
        for &at in &inserts {
            result.extend_from_slice(&text[from..at]);
            result.extend(ty.encode_utf16());
            from = at;
        }
        result.extend_from_slice(&text[from..end]);
    }
    check(&result, "Generated library")?;
    Ok(String::from_utf16_lossy(&result))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIB: &str = "TYPE Reading : INT; END_TYPE\n\nFUNCTION Twice : Reading\nVAR_INPUT sample : Reading; END_VAR\nTwice := sample + sample;\nEND_FUNCTION\n";

    fn specialize(library: &str, request: &str) -> Result<String, String> {
        specialize_functions(&library.encode_utf16().collect::<Vec<_>>(), request)
    }

    #[test]
    fn expands_families_in_request_order_once() {
        let st = specialize(LIB, "DINT, any_real, REAL, int").unwrap();
        let expected = ["DINT", "REAL", "LREAL", "INT"].map(|ty| {
            format!("FUNCTION Twice_{ty} : {ty}\nVAR_INPUT sample : {ty}; END_VAR\nTwice_{ty} := sample + sample;\nEND_FUNCTION")
        });
        assert_eq!(st, expected.join("\n\n"));
        assert_eq!(
            targets("ANY_BIT,ANY_BIT").unwrap(),
            ["BOOL", "BYTE", "WORD", "DWORD", "LWORD"]
        );
        assert_eq!(targets("ANY,ANY_ELEMENTARY").unwrap().len(), TYPES.len());
    }

    #[test]
    fn preserves_comments_literals_and_substrings_and_renames_nested_calls() {
        let lib = format!(
            "{LIB}(* Twice 📐 Reading *)\nFUNCTION TwiceAgain : Reading
VAR_INPUT v : reading; END_VAR
VAR label : STRING; END_VAR
label := 'Twice, Reading';
TwiceAgain := TWICE(Twice(v));
END_FUNCTION"
        );
        let st = specialize(&lib, "REAL").unwrap();
        assert!(st.contains("(* Twice 📐 Reading *)"));
        assert!(st.contains("'Twice, Reading'"));
        assert!(st.contains("TwiceAgain_REAL := TWICE_REAL(Twice_REAL(v));"));
    }

    #[test]
    fn refuses_ambiguous_or_non_library_source() {
        for bad in [
            LIB.replace("Reading : INT;", "Reading : INT; Another : DINT;"),
            LIB.replace("Reading : INT;", "Reading : INT := 1;"),
            LIB.replace("Reading : INT;", "Reading : STRING[8];"),
            LIB.replace("sample", "twice"),
            LIB.replace("sample", "reading"),
            LIB.replace("sample", "Twice_DINT"),
            LIB.replace("TYPE Reading : INT; END_TYPE", ""),
            format!("{LIB}\nPROGRAM P END_PROGRAM"),
            format!("{LIB}\nFUNCTION_BLOCK FB END_FUNCTION_BLOCK"),
            format!("{LIB}\nVAR count : INT; END_VAR"),
            "TYPE Reading : INT; END_TYPE".into(),
        ] {
            assert!(specialize(&bad, "DINT").is_err(), "{bad}");
        }
    }

    #[test]
    fn validates_both_compilations_and_the_output_budget() {
        for bad in ["", "INT,", "ANY_DERIVED", "INT,UNKNOWN"] {
            assert!(specialize(LIB, bad).is_err());
        }
        assert!(
            specialize(&LIB.replace("sample + sample", "missing"), "DINT")
                .unwrap_err()
                .contains("Input library")
        );
        assert!(
            specialize(LIB, "INT,BOOL")
                .unwrap_err()
                .contains("Generated library")
        );
        let big = format!("{LIB}(*{}*)", " ".repeat(MAX_DOCUMENT / 2));
        assert!(
            specialize(&big, "INT,DINT")
                .unwrap_err()
                .contains("document limit")
        );
    }
}

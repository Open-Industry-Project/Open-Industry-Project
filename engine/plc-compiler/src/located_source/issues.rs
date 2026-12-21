//! Check simple AT declarations before binding removes the written addresses.
//! Defer mixed bodies and declarations needing user types to the full checker.
use super::*;
use crate::diagnostics::Diagnostic;

fn size_name(size: u8) -> (&'static str, &'static str) {
    match size {
        b'X' => ("bit", "BOOL"),
        b'B' => ("byte", "BYTE, SINT, USINT"),
        b'W' => ("word", "INT, UINT, WORD"),
        b'D' => ("double-word", "DINT, UDINT, DWORD, REAL"),
        _ => ("long-word", "LINT, ULINT, LWORD, LREAL"),
    }
}

fn address_error(s: &str) -> Option<String> {
    let (area, size, fields) = Address::parts(s)?;
    if fields == "*" {
        return Some(format!(
            "{s} is an incomplete address, which only a VAR_CONFIG can complete. Write the full address here"
        ));
    }
    let numbers = fields
        .split('.')
        .map(str::parse::<u64>)
        .collect::<Result<Vec<_>, _>>();
    let Ok(numbers) = numbers else {
        return Some(format!("'{s}' has a number too large to address"));
    };
    let count = numbers.len();
    Some(if numbers.iter().any(|n| *n >= 1 << 53) {
        format!("'{s}' has a number too large to address")
    } else if size != b'X' {
        format!(
            "a {} address is one number, like %{area}{}4; '{s}' has {count}",
            size_name(size).0,
            char::from(size)
        )
    } else if count != 2 {
        let reason = if count == 1 {
            "no bit"
        } else {
            "more than two levels"
        };
        format!("a bit address is byte.bit, like %{area}X0.3; '{s}' has {reason}")
    } else {
        format!("bit {} does not exist in a byte (0-7): '{s}'", numbers[1])
    })
}

fn conflict(points: &[(Address, String)], point: &Address, name: &str) -> Option<String> {
    let addr = &point.key;
    let memory = addr.starts_with("%M");
    let (span, bits) = point.span();
    for (other, prev) in points {
        if other.key == *addr {
            let what = if memory { "address" } else { "I/O point" };
            return Some(format!(
                "{addr} is already the address of '{prev}'; one {what}, one variable"
            ));
        }
        if memory && other.key.starts_with("%M") {
            let (range, mask) = other.span();
            if range.start < span.end && span.start < range.end && bits & mask != 0 {
                return Some(format!(
                    "'{name}' at {addr} shares memory with '{prev}' at {}; targets disagree on what overlapping memory addresses mean (some overlay them, OpenPLC keeps each size apart), so give each variable bytes of its own",
                    other.key
                ));
            }
        }
    }
    None
}

pub(crate) fn diagnose(source: &[u16], tokens: &[u32]) -> Option<Vec<Diagnostic>> {
    let (rows, rest) = tokens.as_chunks::<STRIDE>();
    if source.len() > 65536
        || rows.len() > 4096
        || !rest.is_empty()
        || rows.last()?[0] != EOF
        || !rows.iter().any(|r| r[0] == ADDR)
        || rows
            .iter()
            .any(|r| r[0] >= lexer::QUALIFIED || r[2].checked_sub(r[1]).is_none_or(|len| len > 256))
    {
        return None;
    }
    let raw = |i: usize| {
        let row = rows.get(i)?;
        String::from_utf16(source.get(row[1] as usize..row[2] as usize)?).ok()
    };
    let issue = |i: usize, message: String| {
        let [_, offset, end, line, column] = rows[i];
        Diagnostic {
            offset,
            line,
            column,
            length: end - offset,
            message,
        }
    };
    let words = (0..rows.len())
        .map(|i| word(source, tokens, i))
        .collect::<Option<Vec<_>>>()?;
    let key = |i: usize| words.get(i).map(String::as_str).unwrap_or("");
    for (i, row) in rows.iter().enumerate() {
        if row[0] != ADDR {
            continue;
        }
        if i > 0 && key(i - 1) == "." {
            return None;
        }
        if !Address::parts(key(i)).is_some_and(|(_, _, s)| {
            s == "*"
                || s.split('.')
                    .all(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
        }) {
            return Some(vec![issue(
                i,
                format!(
                    "'{}' is not a direct address; one reads like %IX0.0 (input bit), %QX0.0 (output bit) or %IW0 (input word)",
                    raw(i)?
                ),
            )]);
        }
    }
    let mut in_struct = 0usize;
    for (i, row) in rows.iter().enumerate() {
        match key(i) {
            "STRUCT" => in_struct += 1,
            "END_STRUCT" => in_struct = in_struct.saturating_sub(1),
            _ if in_struct > 0 && row[0] == ADDR && !key(i).ends_with('*') => {
                return Some(vec![issue(
                    i,
                    format!("a struct field cannot be located at {}", raw(i)?),
                )]);
            }
            _ => {}
        }
    }
    if let Some((at, msg, len)) = contextual(&words, rows, &raw) {
        let mut d = issue(at, msg);
        if let Some(length) = len {
            d.length = length;
        }
        return Some(vec![d]);
    }
    let mut points = Vec::new();
    let mut names = HashSet::new();
    let mut types = HashMap::new();
    let mut errors = Vec::new();
    let mut i = 0;
    while matches!(key(i), "VAR" | "VAR_GLOBAL" | "VAR_INPUT" | "VAR_OUTPUT") {
        let section = key(i);
        i += 1;
        let constant = key(i) == "CONSTANT";
        i += usize::from(constant);
        while key(i) != "END_VAR" {
            let first = i;
            loop {
                if rows.get(i)?[0] != IDENT || names.len() >= 256 || !names.insert(key(i)) {
                    return None;
                }
                i += 1;
                if key(i) != "," {
                    break;
                }
                i += 1;
            }
            let location = if key(i) == "AT" && rows.get(i + 1)?[0] == ADDR {
                if i > first + 1 {
                    let list = (first..i)
                        .step_by(2)
                        .map(|n| Some(format!("'{}'", raw(n)?)))
                        .collect::<Option<Vec<_>>>()?
                        .join(", ");
                    return Some(vec![issue(
                        i + 1,
                        format!(
                            "one address locates one variable: declare {list} on lines of their own"
                        ),
                    )]);
                }
                i += 2;
                Some(i - 1)
            } else {
                None
            };
            if key(i) != ":" {
                return None;
            }
            i += 1;
            let ty = source::scalar(key(i));
            let label = if key(i) == "ARRAY"
                && key(i + 1) == "["
                && key(i + 3) == ".."
                && key(i + 5) == "]"
                && key(i + 6) == "OF"
            {
                let low = key(i + 2).parse::<u16>().ok()?;
                let high = key(i + 4).parse::<u16>().ok()?;
                if high < low || high - low > 1024 {
                    return None;
                }
                i += 7;
                source::scalar(key(i))?;
                format!("ARRAY[{low}..{high}] OF {}", key(i))
            } else {
                if ty.is_none() {
                    crate::standard_records::kind(key(i))?;
                }
                key(i).to_owned()
            };
            i += 1;
            if key(i) == ":=" && ty == Some(Scalar::Bool) && matches!(key(i + 1), "TRUE" | "FALSE")
            {
                i += 2;
            } else if key(i) == ":="
                && ty.is_some_and(|t| t.number() && !t.real())
                && !constant
                && location.is_some()
            {
                let mut parens = 0u32;
                let mut operand = true;
                i += 1;
                while key(i) != ";" {
                    match key(i) {
                        "(" if operand => parens += 1,
                        ")" if !operand => parens = parens.checked_sub(1)?,
                        "+" | "-" | "*" if !operand => operand = true,
                        value if operand && value.parse::<i16>().is_ok() => operand = false,
                        _ => return None,
                    }
                    i += 1;
                }
                if parens != 0 || operand {
                    return None;
                }
            } else if constant {
                return None;
            }
            if key(i) != ";" {
                return None;
            }
            i += 1;
            if !constant && let Some(t) = ty {
                types.insert(key(first), t);
            }
            let Some(at) = location else { continue };
            let name = raw(first)?;
            let spelling = key(at);
            if spelling.ends_with('*') {
                return None;
            }
            let point = Address::parse(spelling);
            let addr = point.as_ref().map_or(spelling, |p| p.key.as_str());
            let message = if matches!(section, "VAR_INPUT" | "VAR_OUTPUT") {
                if matches!(label.as_str(), "STRING" | "WSTRING" | "USTRING") {
                    return None;
                }
                format!(
                    "a located variable is declared in VAR, because its address already says which way it goes: VAR {name} AT {addr} : {label}; END_VAR (not {section})"
                )
            } else if let Some(point) = point {
                if constant {
                    format!(
                        "'{name}' is CONSTANT, and a located variable cannot be: its value is the I/O point's"
                    )
                } else if let Some(ty) = ty {
                    if !point.fits(ty) {
                        let (size, allowed) = size_name(point.size);
                        format!(
                            "'{name}' is {label}, which does not fit the {size} address {}; a {size} holds {allowed}",
                            point.key
                        )
                    } else if let Some(message) = conflict(&points, &point, &name) {
                        message
                    } else {
                        points.push((point, name));
                        continue;
                    }
                } else {
                    format!(
                        "'{name}' is {label}; only an elementary type (BOOL, INT, REAL, ...) can be located at an I/O point"
                    )
                }
            } else {
                address_error(spelling)?
            };
            if errors.len() < 100 {
                errors.push(issue(at, message))
            }
        }
        i += 1;
    }
    if i + 1 == rows.len() {
        return (!errors.is_empty()).then_some(errors);
    }
    // Keep declaration diagnostics when the remaining statements are
    // simple, independently checked copies. Defer other recovery.
    if !errors.is_empty() {
        while i + 1 < rows.len() {
            if key(i + 1) != ":=" || key(i + 3) != ";" {
                return None;
            }
            let ty = *types.get(key(i))?;
            let rhs = key(i + 2);
            if types.get(rhs) != Some(&ty)
                && !(ty == Scalar::Bool && matches!(rhs, "TRUE" | "FALSE"))
                && !rhs
                    .parse::<i128>()
                    .is_ok_and(|n| crate::check::literals::integer_fits(n, ty))
            {
                return None;
            }
            i += 4;
        }
        return Some(errors);
    }
    if i + 5 != rows.len() || key(i + 1) != ":=" || key(i + 3) != ";" {
        return None;
    }
    if names.contains(key(i)) && rows[i + 2][0] == ADDR && Address::parse(key(i + 2)).is_none() {
        return Some(vec![issue(i + 2, address_error(key(i + 2))?)]);
    }
    if rows[i][0] == ADDR && matches!(key(i + 2), "TRUE" | "FALSE") {
        let addr = Address::parse(key(i))?.key;
        if addr.starts_with("%IX") && addr == key(i) {
            return Some(vec![issue(
                i,
                format!("{addr} is a read-only input. Write to an output (%Q) or memory (%M)"),
            )]);
        }
    }
    None
}

// Reject an input operand used as a destination before canonicalization
// turns it into the same storage slot as its named AT declaration.
fn contextual(
    words: &[String],
    rows: &[[u32; STRIDE]],
    raw: &impl Fn(usize) -> Option<String>,
) -> Option<(usize, String, Option<u32>)> {
    let key = |i: usize| words.get(i).map_or("", String::as_str);
    let mut home = "";
    let mut owner = "";
    let mut config = false;
    let mut formals = HashSet::new();
    let mut types = HashMap::new();
    let mut global = HashMap::new();
    let mut local = HashSet::new();
    let mut locations = HashMap::new();
    let mut seen = HashMap::new();
    let mut section = "";
    for i in 0..words.len() {
        match key(i) {
            "CONFIGURATION" if rows.get(i + 1)?[0] == IDENT => config = true,
            "PROGRAM" if config => {
                let inst = i + 1 + usize::from(matches!(key(i + 1), "RETAIN" | "NON_RETAIN"));
                let at = inst + 1 + 2 * usize::from(key(inst + 1) == "WITH");
                if key(at) != ":" {
                    continue;
                }
                let ty = key(at + 1);
                if let Some((program, name, addr)) = locations.get(ty)
                    && let Some(prev) = seen.insert(ty, raw(inst)?)
                {
                    return Some((
                        inst,
                        format!(
                            "PROGRAM '{program}' locates '{name}' at {addr}, so it can run as one instance only: '{prev}' and '{}' would both be that I/O point",
                            raw(inst)?
                        ),
                        None,
                    ));
                }
            }
            "PROGRAM" | "FUNCTION" | "FUNCTION_BLOCK" if rows.get(i + 1)?[0] == IDENT => {
                owner = key(i + 1);
                home = key(i);
                local.clear();
            }
            "END_PROGRAM" | "END_FUNCTION_BLOCK" | "END_FUNCTION" => {
                owner = "";
                home = "";
                local.clear();
            }
            "VAR" | "VAR_GLOBAL" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" => section = key(i),
            "END_VAR" => section = "",
            _ => {}
        }
        if !section.is_empty() && rows[i][0] == IDENT && key(i + 1) == ":" {
            if section == "VAR_IN_OUT" && home == "FUNCTION_BLOCK" {
                formals.insert((owner, key(i)));
            }
            if section != "VAR_GLOBAL" {
                local.insert(key(i));
                types.insert(key(i), key(i + 2));
            }
        }
        if rows[i][0] != ADDR {
            continue;
        }
        let Some(addr) = Address::parse(key(i)) else {
            if i > 0 && key(i - 1) != "AT" && !config && !key(i).ends_with('*') {
                return Some((i, address_error(key(i))?, None));
            }
            continue;
        };
        let addr = addr.key;
        if i >= 2 && key(i - 1) == "AT" && !config {
            let name = raw(i - 2)?;
            if matches!(home, "FUNCTION_BLOCK" | "FUNCTION") {
                let (what, reason) = if home == "FUNCTION_BLOCK" {
                    ("function block", "block is instantiated")
                } else {
                    ("function", "function is called")
                };
                return Some((
                    i,
                    format!(
                        "'{name}' is located at {addr}, and a {what} cannot declare a located variable: an address is one I/O point, while a {reason} any number of times. Locate it in the PROGRAM and pass the value in"
                    ),
                    None,
                ));
            }
            if home == "PROGRAM" && section == "VAR" {
                let program = words[..i]
                    .windows(2)
                    .rposition(|w| w[0] == "PROGRAM" && w[1] == owner)?;
                locations
                    .entry(owner)
                    .or_insert((raw(program + 1)?, name, addr));
            } else if section == "VAR_GLOBAL" {
                global.insert(addr, (key(i - 2), name));
            }
            continue;
        }
        let len = Some(addr.len() as u32);
        if let Some((k, name)) = global.get(&addr)
            && local.contains(k)
        {
            return Some((
                i,
                format!(
                    "{addr} names the global '{name}' hidden by a local variable. Give the local a different name"
                ),
                len,
            ));
        }
        if !addr.starts_with("%I") || config {
            continue;
        }
        let reference = i >= 2 && key(i - 1) == "(" && key(i - 2) == "REF";
        let inout = i >= 4
            && key(i - 1) == ":="
            && key(i - 3) == "("
            && types
                .get(key(i - 4))
                .is_some_and(|ty| formals.contains(&(*ty, key(i - 2))));
        if reference
            || inout
            || key(i + 1) == ":="
            || (i > 0 && key(i - 1) == "=>")
            || (key(i + 1) == "." && key(i + 3) == ":=")
        {
            return Some((
                i,
                format!("{addr} is a read-only input. Write to an output (%Q) or memory (%M)"),
                len,
            ));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    fn check(text: &str) -> Option<Vec<Diagnostic>> {
        let src = text.encode_utf16().collect::<Vec<_>>();
        let mut tokens = Vec::new();
        lexer::lex(&src, &mut tokens);
        diagnose(&src, &tokens)
    }
    #[test]
    fn located_errors_use_authored_spans() {
        let errors = check("VAR\n Flag AT %iw000 : BOOL; b AT %IX0.9 : BOOL; END_VAR").unwrap();
        assert_eq!(errors.len(), 2);
        assert_eq!(
            (
                errors[0].offset,
                errors[0].line,
                errors[0].column,
                errors[0].length
            ),
            (13, 2, 10, 6)
        );
        assert_eq!(
            errors[0].message,
            "'Flag' is BOOL, which does not fit the word address %IW0; a word holds INT, UINT, WORD"
        );
        assert_eq!(
            errors[1].message,
            "bit 9 does not exist in a byte (0-7): '%IX0.9'"
        );
        assert!(
            check("VAR a AT %zz1 : BOOL; END_VAR").unwrap()[0]
                .message
                .starts_with("'%zz1' is not")
        );
        assert!(
            check("VAR a AT %MW0 : ARRAY[0..1] OF INT; END_VAR").unwrap()[0]
                .message
                .contains("ARRAY[0..1] OF INT")
        );
        assert!(
            check("VAR q : BOOL; END_VAR q := %I*;").unwrap()[0]
                .message
                .contains("incomplete address")
        );
    }
    #[test]
    fn located_conflicts_use_canonical_addresses() {
        let errors=check("VAR d AT %MD0 : DINT; w AT %MW1 : INT; a AT %q00.0 : BOOL; b AT %QX0.0 : BOOL; END_VAR").unwrap();
        assert_eq!(errors.len(), 2);
        assert!(errors[0].message.contains("shares memory with 'd' at %MD0"));
        assert_eq!(
            errors[1].message,
            "%QX0.0 is already the address of 'a'; one I/O point, one variable"
        );
        assert!(check("VAR a AT %M0.1 : BOOL; b AT %M0.2 : BOOL; END_VAR").is_none());
        assert!(check("VAR a AT %MW0 : BOOL; END_VAR foo();").is_none());
    }
}

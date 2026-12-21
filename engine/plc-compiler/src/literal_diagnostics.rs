//! The lexer retains invalid digits and escapes in the token. Report the
//! first bad UTF-16 unit before parsing can obscure it with a syntax error.
use super::Diagnostic;
use crate::rules::Scalar;
use crate::source_body::long_calendar::long;
use crate::{lexer, source};

fn calendar(t: Scalar) -> bool {
    super::clock_type(t) && !matches!(t, Scalar::Time | Scalar::Ltime)
}

pub(super) fn clock_error(op: &str, left: Scalar, right: Scalar, cmp: bool) -> Option<String> {
    let (l, r) = (super::ty_name(left), super::ty_name(right));
    if calendar(left) || calendar(right) {
        if cmp {
            let want = if calendar(left) { &l } else { &r };
            return (left != right)
                .then(|| format!("cannot compare {l} with {r}; both sides must be {want}"));
        }
        return Some(format!(
            "{l} {op} {r} is not defined. Add or subtract an LTIME from an LTOD or LDT, or subtract two calendar values of the same type"
        ));
    }
    let (duration, other) = if super::clock_type(left) {
        (&l, &r)
    } else {
        (&r, &l)
    };
    if cmp {
        return Some(format!(
            "cannot compare {l} with {r}; both sides must be {duration}"
        ));
    }
    if matches!(op, "+" | "-") {
        return Some(format!(
            "{op} on {duration} needs both operands to be {duration} (got {other})"
        ));
    }
    if op == "*" && (left.number() || right.number()) || op == "/" && right.number() {
        return None;
    }
    Some(format!("{op} is not defined on {duration} operands"))
}
pub(super) fn call_error(name: &str, args: &[Scalar]) -> Option<String> {
    let ty = |s: &str| source::scalar(s).or_else(|| crate::source_body::calendar::type_name(s));
    if let Some(t) = name.strip_prefix("CONCAT_").and_then(ty) {
        let pins: &[&str] = match t {
            Scalar::Date | Scalar::Ldate => &["YEAR", "MONTH", "DAY"],
            Scalar::Tod | Scalar::Ltod => &["HOUR", "MINUTE", "SECOND", "MILLISECOND"],
            Scalar::Dt | Scalar::Ldt => &[
                "YEAR",
                "MONTH",
                "DAY",
                "HOUR",
                "MINUTE",
                "SECOND",
                "MILLISECOND",
            ],
            _ => return None,
        };
        if pins.len() != args.len() {
            return Some(format!(
                "'{name}' expects {} argument(s), got {}",
                pins.len(),
                args.len()
            ));
        }
        for (&pin, &arg) in pins.iter().zip(args) {
            if !arg.number() || arg.real() {
                return Some(format!(
                    "'{name}' {pin} needs an integer, got {}",
                    super::ty_name(arg)
                ));
            }
        }
    }
    if let [a, b] = *args
        && matches!(name, "ADD" | "SUB")
        && (long(a) || long(b))
        && !calendar(a)
        && !calendar(b)
        && a != b
    {
        let op = if name == "ADD" { "+" } else { "-" };
        let (l, r) = (super::ty_name(a), super::ty_name(b));
        let expected = if super::clock_type(a) { &l } else { &r };
        return Some(format!(
            "'{name}': {op} needs both operands to be {expected}, got {l} and {r}"
        ));
    }
    let [arg] = *args else {
        return None;
    };
    let (src, dst) = name.split_once("_TO_")?;
    let (from, to) = (ty(src)?, ty(dst)?);
    if !long(from) && !long(to) && !long(arg) {
        return None;
    }
    if (long(from) || long(to))
        && (calendar(from) || calendar(to))
        && !super::text_type(from)
        && !super::text_type(to)
        && crate::standard::plan(&[2, 28, from as u32, to as u32, 0, from as u32]).is_empty()
    {
        return Some(format!(
            "{src}_TO_{dst} does not exist. Convert between the same calendar types or take the date or time of day from a timestamp"
        ));
    }
    if arg != from && (super::clock_type(from) || super::clock_type(arg)) {
        return Some(format!(
            "{name} needs {}, got {}",
            super::ty_name(from),
            super::ty_name(arg)
        ));
    }
    None
}

type Problem = (usize, usize, String);

fn based(raw: &[u16]) -> Option<Problem> {
    let hash = raw.iter().rposition(|&c| c == b'#' as u16)?;
    // Only typed numeric literals have two separators, e.g. WORD#16#FF.
    let prefix = raw[..hash].iter().position(|&c| c == b'#' as u16);
    if prefix.is_none() && !matches!(raw.first(), Some(48..=57)) {
        return None;
    }
    let mut start = prefix.map_or(0, |p| p + 1);
    if matches!(raw.get(start), Some(43 | 45)) {
        start += 1;
    }
    let base = String::from_utf16(&raw[start..hash]).ok()?;
    let radix = match base.replace('_', "").parse::<u32>() {
        Ok(n @ (2 | 8 | 16)) => n,
        _ => {
            return Some((
                hash,
                1,
                format!("unsupported literal base '{base}' (IEC allows 2, 8 and 16)"),
            ));
        }
    };
    if hash + 1 == raw.len() {
        return Some((hash + 1, 1, format!("empty base-{radix} literal")));
    }
    for (i, &unit) in raw.iter().enumerate().skip(hash + 1) {
        let c = char::from_u32(unit.into())?;
        if c != '_' && !c.is_digit(radix) {
            return Some((i, 1, format!("'{c}' is not a base-{radix} digit")));
        }
    }
    None
}

// Only revisit a string when the shared literal decoder rejects it.
fn quoted(raw: &[u16], terminated: bool) -> Option<Problem> {
    let q = raw.iter().position(|c| matches!(c, 34 | 39))?;
    let prefix = String::from_utf16(&raw[..q.saturating_sub(1)])
        .ok()?
        .to_ascii_uppercase();
    let wide = raw[q] == 34;
    let utf8 = prefix.starts_with('U');
    if q != 0 && !utf8 && wide != prefix.starts_with('W') {
        return Some((0, 1, format!("wrong quote for {prefix}")));
    }
    let digits = if utf8 {
        6
    } else if wide {
        4
    } else {
        2
    };
    let mut i = q + 1;
    let mut units = Vec::new();
    let end = raw.len() - usize::from(terminated);
    while i < end {
        let c = raw[i];
        i += 1;
        if c != b'$' as u16 {
            units.push(c);
            continue;
        }
        if i == end {
            break;
        }
        let esc = char::from_u32(raw[i].into())?;
        if esc.is_ascii_hexdigit() {
            let code = raw.get(i..i + digits).and_then(|s| {
                s.iter().try_fold(0, |n, &d| {
                    Some((n << 4) | char::from_u32(d.into())?.to_digit(16)?)
                })
            });
            if let Some(code) = code {
                if utf8 {
                    if char::from_u32(code).is_none() {
                        return Some((i, 1, "invalid Unicode scalar value".into()));
                    }
                    // Valid scalars cannot be half of a surrogate pair.
                    units.push(0);
                } else {
                    units.push(code as u16);
                }
                i += digits;
                continue;
            }
            if utf8 {
                return Some((
                    i,
                    1,
                    "a Unicode character escape needs six hex digits".into(),
                ));
            }
            if wide {
                return Some((
                    i,
                    1,
                    "a character code in a WSTRING literal is four hex digits: \"$0041\"".into(),
                ));
            }
        }
        if !matches!(
            esc.to_ascii_uppercase(),
            '$' | '\'' | '"' | 'L' | 'N' | 'P' | 'R' | 'T'
        ) {
            return Some((i, 1, format!("unknown string escape '${esc}'")));
        }
        units.push(0);
        i += 1;
    }
    if !terminated {
        return Some((0, 1, "unterminated string literal".into()));
    }
    if (utf8 || prefix == "WCHAR") && char::decode_utf16(units).any(|c| c.is_err()) {
        return Some((0, 1, "invalid Unicode scalar value".into()));
    }
    // The decoder already checked character count and representability.
    if prefix.ends_with("CHAR") {
        let width = if prefix == "CHAR" { "8-bit " } else { "" };
        return Some((
            0,
            raw.len(),
            format!("{prefix} requires one {width}character"),
        ));
    }
    None
}

pub(super) fn diagnose(source: &[u16], tokens: &[u32]) -> Option<Diagnostic> {
    for (index, &[kind, start, end, line, column]) in
        tokens.as_chunks::<{ lexer::STRIDE }>().0.iter().enumerate()
    {
        let raw = source.get(start as usize..end as usize)?;
        let problem = match kind {
            lexer::EOF => break,
            lexer::NUM => {
                if matches!(raw.first(), Some(76 | 108)) && raw.contains(&35) {
                    let text = String::from_utf16(raw).ok()?;
                    if let Some(Err(reason)) =
                        crate::source_body::long_calendar::literal(&text.to_ascii_uppercase())
                    {
                        return Some(Diagnostic {
                            offset: start,
                            line,
                            column,
                            length: end - start,
                            message: format!("{text}: {reason}"),
                        });
                    }
                }
                based(raw)
            }
            lexer::STR if source::quoted(source, tokens, index).is_none() => quoted(raw, true),
            lexer::ERROR if raw.starts_with(&[40, 42]) => {
                Some((0, 1, "unterminated comment".into()))
            }
            lexer::ERROR if raw.first() == Some(&123) => {
                Some((0, 1, "unterminated pragma: expected '}'".into()))
            }
            lexer::ERROR
                if raw.last() == Some(&35)
                    && raw.len() > 1
                    && !raw.iter().any(|c| matches!(c, 34 | 39)) =>
            {
                Some((
                    0,
                    1,
                    format!("unknown literal prefix '{}'", String::from_utf16(raw).ok()?),
                ))
            }
            lexer::ERROR if raw.len() == 1 && !matches!(raw[0], 34 | 39) => Some((
                0,
                1,
                format!("unexpected character '{}'", String::from_utf16_lossy(raw)),
            )),
            lexer::ERROR => {
                // A dollar at the end of the line escapes the newline.
                let newline = usize::from(source.get(end as usize) == Some(&10));
                quoted(&source[start as usize..end as usize + newline], false)
            }
            _ => continue,
        };
        if let Some((at, length, message)) = problem {
            return Some(Diagnostic {
                offset: start + at as u32,
                line,
                column: column + at as u32,
                length: length as u32,
                message,
            });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn issue(text: &str) -> Option<Diagnostic> {
        let source: Vec<_> = text.encode_utf16().collect();
        let mut tokens = Vec::new();
        lexer::lex(&source, &mut tokens);
        diagnose(&source, &tokens)
    }

    #[test]
    fn based_tokens_point_to_first_bad_digit() {
        let d = issue("// 🚦\r\nx:=WORD#-16#fG;").unwrap();
        assert_eq!((d.offset, d.line, d.column, d.length), (20, 2, 14, 1));
        assert_eq!(d.message, "'G' is not a base-16 digit");
        let d = issue("x := 2#;").unwrap();
        assert_eq!((d.offset, d.message.as_str()), (7, "empty base-2 literal"));
        assert_eq!(
            issue("3#1").unwrap().message,
            "unsupported literal base '3' (IEC allows 2, 8 and 16)"
        );
        assert_eq!(issue("8#1_8").unwrap().offset, 4);
        assert!(issue("16#Ff; WORD#8#73; 2#1_0; T#5ms; DT#2020-01-01-10:00:00;").is_none());
    }

    #[test]
    fn errors_in_multiline_input_use_the_opening_token() {
        for (text, message) in [
            ("(* a\nb", "unterminated comment"),
            ("{ a", "unterminated pragma: expected '}'"),
            ("'a\nb'", "unterminated string literal"),
            ("WSTRING#\"a$", "unterminated string literal"),
            ("Foo#1", "unknown literal prefix 'Foo#'"),
        ] {
            let d = issue(&format!("\n  {text}")).unwrap();
            assert_eq!((d.line, d.column, d.length), (2, 3, 1));
            assert_eq!(d.message, message);
        }
    }

    #[test]
    fn character_count_and_escape_errors_have_different_spans() {
        for (text, at, len, message) in [
            ("wchar#\"AB\"", 0, 10, "WCHAR requires one character"),
            ("CHAR#'λ'", 0, 8, "CHAR requires one 8-bit character"),
            ("UCHAR#'🚦a'", 0, 11, "UCHAR requires one character"),
            ("CHAR#\"a\"", 0, 1, "wrong quote for CHAR"),
            ("UCHAR#'$11FFFF'", 8, 1, "invalid Unicode scalar value"),
            ("WCHAR#\"$D800\"", 0, 1, "invalid Unicode scalar value"),
            ("'$Z'", 2, 1, "unknown string escape '$Z'"),
            (
                "USTRING#'$AD'",
                10,
                1,
                "a Unicode character escape needs six hex digits",
            ),
        ] {
            let d = issue(text).unwrap();
            assert_eq!(
                (d.offset, d.length, d.message.as_str()),
                (at, len, message),
                "{text}"
            );
        }
        assert!(issue("CHAR#'$FF' UCHAR#'🚦' WCHAR#\"$0041\" 'a$$$N$''").is_none());
    }
}

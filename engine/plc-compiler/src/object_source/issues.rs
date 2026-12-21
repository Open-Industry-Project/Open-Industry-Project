//! Report source errors before references and accessors become ordinary cells.
//! Positions are original lexer offsets, including any UTF-16 surrogate pairs.
use super::*;
use crate::Diagnostic;
mod functions;
mod references;

struct Issues<'a> {
    d: &'a Tokens,
    rows: &'a [[u32; lexer::STRIDE]],
}

impl Issues<'_> {
    fn issue(&self, i: usize, len: u32, message: impl Into<String>) -> Diagnostic {
        let [_, offset, end, line, column] = self.rows[i];
        Diagnostic {
            offset,
            line,
            column,
            length: if len == 0 { end - offset } else { len },
            message: message.into(),
        }
    }

    fn syntax(&self) -> Option<Diagnostic> {
        let d = self.d;
        let mut class = false;
        let mut iface = false;
        let mut method = false;
        let mut section = false;
        let mut block = false;
        for i in 0..d.keys.len() - 1 {
            let next = d.key(i + 1);
            let prev = d.key(i.wrapping_sub(1));
            let followed_by_name = d.kinds[i + 1] == lexer::IDENT;
            let op = d
                .key(i)
                .split_once('#')
                .map_or(d.key(i), |(_, token)| token);
            if matches!(op, "AND_THEN" | "OR_ELSE")
                && i > 0
                && (matches!(
                    d.kinds[i - 1],
                    lexer::NUM | lexer::IDENT | lexer::STR | lexer::QUALIFIED
                ) || matches!(prev, ")" | "]" | "TRUE" | "FALSE" | "^"))
                && !matches!(next, ":=" | "=>" | "," | ":" | ";" | ")")
            {
                return Some(self.issue(i,op.len() as u32,if op=="AND_THEN" {
                    "AND_THEN is not part of IEC 61131-3; use nested IF statements, or AND (which evaluates both sides)"
                } else {
                    "OR_ELSE is not part of IEC 61131-3; use IF ... ELSIF statements, or OR (which evaluates both sides)"
                }));
            }
            match d.key(i) {
                "CLASS" if followed_by_name && !section => class = true,
                "INTERFACE" if followed_by_name && !section => iface = true,
                "END_INTERFACE" => iface = false,
                "FUNCTION_BLOCK" => block = true,
                "END_FUNCTION_BLOCK" => block = false,
                "END_CLASS" => class = false,
                "METHOD" if !section => {
                    method = true;
                    let mut m = i + 1;
                    while matches!(
                        d.key(m),
                        "PUBLIC" | "PRIVATE" | "PROTECTED" | "INTERNAL" | "ABSTRACT" | "FINAL" | "OVERRIDE"
                    ) {
                        if iface && d.key(m) != "PUBLIC" {
                            return Some(self.issue(
                                m,
                                0,
                                format!("an INTERFACE method takes no {}", d.key(m)),
                            ));
                        }
                        m += 1;
                    }
                    if d.kinds.get(m) == Some(&lexer::IDENT) {
                        if matches!(
                            d.key(m),
                            "ADD" | "SUB" | "MUL" | "DIV" | "MOD" | "MOVE" | "SEL" | "MUX"
                                | "LIMIT" | "MIN" | "MAX" | "ABS" | "SQRT" | "LN" | "LOG" | "EXP"
                                | "SIN" | "COS" | "TAN" | "ASIN" | "ACOS" | "ATAN" | "EXPT"
                                | "SHL" | "SHR" | "ROL" | "ROR" | "LEN" | "LEFT" | "RIGHT" | "MID"
                                | "CONCAT" | "INSERT" | "DELETE" | "REPLACE" | "FIND" | "TRUNC"
                                | "ROUND" | "LOWER_BOUND" | "UPPER_BOUND"
                        ) {
                            return Some(self.issue(
                                m,
                                0,
                                format!("'{}' is the name of the standard function {}", d.text[m], d.key(m)),
                            ));
                        }
                        if d.key(m + 1) == ":" && matches!(d.key(m + 2), "ARRAY" | "STRUCT") {
                            return Some(self.issue(
                                m + 2,
                                0,
                                "a result must be a type name",
                            ));
                        }
                    }
                }
                "PROPERTY_GET" | "PROPERTY_SET" if followed_by_name => method = true,
                "END_METHOD" | "END_PROPERTY" => method = false,
                "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_TEMP" if class && !method => {
                    return Some(self.issue(i, 1, format!("a CLASS declares fields in VAR, not {}. Declare parameters on a METHOD",d.key(i))));
                }
                "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_TEMP" => section=true,
                "END_VAR" => section=false,
                "PROPERTY" if followed_by_name && !section => return Some(self.issue(i, 0,
                    "Unsupported PROPERTY declaration. Use PROPERTY_GET or PROPERTY_SET with END_PROPERTY.")),
                "VAR_INST" if followed_by_name && !section => return Some(self.issue(i, 0,
                    "VAR_INST is not part of IEC 61131-3; declare the variable in the FUNCTION_BLOCK's VAR instead, where it keeps its value between calls")),
                "REFERENCE" if next == "TO" && prev == ":" => return Some(self.issue(i, 0,
                    "REFERENCE TO is not IEC 61131-3; declare REF_TO and dereference with ^")),
                "POINTER" if next == "TO" && prev == ":" => return Some(self.issue(i, 0,
                    "POINTER TO is not IEC 61131-3 and is not implemented; declare REF_TO, take a reference with REF() and dereference it with ^")),
                "REF" if next == "=" && self.rows[i][2] == self.rows[i+1][1] && d.kinds.get(i.wrapping_sub(1)) == Some(&lexer::IDENT) =>
                    return Some(self.issue(i,4,"REF= is not IEC 61131-3; declare the variable REF_TO and give it a reference with REF(): r := REF(place);")),
                "__ISVALIDREF" if next=="(" => return Some(self.issue(i, 0,
                    "__ISVALIDREF is not IEC 61131-3; declare the reference REF_TO and compare it with NULL: r <> NULL")),
                "THIS" if next=="^" => return Some(self.issue(i+1,1,
                    "THIS^ is not how IEC 61131-3 writes it: THIS is used as it is, THIS.x, THIS.Method()")),
                "SUPER" if class && next == "^" && d.key(i + 2) == "(" => return Some(self.issue(i, 0,
                    "CLASS has no body to call with SUPER^()")),
                "SUPER" if matches!(next, "." | "(") => return Some(self.issue(i, 0,
                    "write SUPER^ to refer to the base class")),
                "REF_TO" => {
                    let mut k = i + 1;
                    while d.key(k) == "REF_TO" {
                        k += 1;
                    }
                    if d.key(k + 1) == ":=" && d.key(k + 2) != "NULL" {
                        return Some(self.issue(
                            k + 1,
                            0,
                            "a REF_TO has no initial value (it starts NULL)",
                        ));
                    }
                }
                "THIS" if next=="." && !class && !block && !method && !section => return Some(self.issue(i,0,
                    "THIS is the instance a function block's body or method runs on, and there is none here")),
                _ if class && !section && !method && next==":=" => return Some(self.issue(i,1,
                    "a CLASS contains fields and METHOD declarations, then END_CLASS. Put statements in a METHOD")),
                _ => {}
            }
        }
        if method && d.key(d.keys.len().wrapping_sub(2)) == ";" {
            return Some(self.issue(d.keys.len() - 1, 1, "expected END_METHOD"));
        }
        None
    }
}

pub(crate) fn diagnose(source: &[u16], tokens: &[u32]) -> Option<Vec<Diagnostic>> {
    let (rows, tail) = tokens.as_chunks::<{ lexer::STRIDE }>();
    if !tail.is_empty() || rows.len() > 12000 || rows.last()?[0] != lexer::EOF {
        return None;
    }
    let d = Tokens::from_tokens(source, tokens)?;
    let reader = Issues { d: &d, rows };
    if let Some(error) = reader.syntax() {
        let mut errors = vec![error];
        if let Some(i) = rows.iter().position(|row| row[1] == errors[0].offset)
            && matches!(d.key(i), "AND_THEN" | "OR_ELSE")
            && d.keys[..i]
                .iter()
                .rev()
                .take_while(|k| k.as_str() != ";")
                .any(|k| k == "IF")
        {
            let then = (i + 1..d.keys.len()).find(|&n| d.key(n) == "THEN")?;
            let end = (then + 1..d.keys.len()).find(|&n| d.key(n) == ";")? + 1;
            if d.key(end) != "END_IF" {
                return None;
            }
            errors.push(reader.issue(end, 1, "unsupported statement near 'END_IF'"));
        }
        if let Some(i) = rows.iter().position(|row| row[1] == errors[0].offset)
            && d.key(i) == "VAR_INST"
            && d.key(i.wrapping_sub(1)) != ":"
            && d.keys[..i]
                .iter()
                .rev()
                .find(|s| matches!(s.as_str(), "METHOD" | "END_METHOD" | "FUNCTION_BLOCK"))
                .is_some_and(|word| word == "FUNCTION_BLOCK")
        {
            let end = (i + 1..d.keys.len()).find(|&n| d.key(n) == "END_VAR")?;
            if d.key(end - 1) != ";" {
                return None;
            }
            errors.push(reader.issue(end, 1, "unsupported statement near 'END_VAR'"));
        }
        return Some(errors);
    }
    if d.keys.iter().any(|s| s == "FUNCTION")
        && let Some(issues) = reader.functions()
    {
        return Some(issues);
    }
    if d.keys.iter().any(|s| {
        matches!(
            s.as_str(),
            "METHOD"
                | "CLASS"
                | "EXTENDS"
                | "ABSTRACT"
                | "PROPERTY_GET"
                | "PROPERTY_SET"
                | "IMPLEMENTS"
                | "INTERFACE"
        )
    }) && let Some((at, len, text)) = handles::members(&d)
    {
        let mut issues = vec![reader.issue(at, len, text)];
        if let Some(extra) = handles::unknown_parameter(&d, at) {
            issues.push(reader.issue(extra, 1, format!("unknown type '{}'", d.text[extra + 2])));
        }
        return Some(issues);
    }
    if d.keys
        .iter()
        .any(|s| matches!(s.as_str(), "REF_TO" | "REF" | "^"))
    {
        return reader.reference().map(|e| vec![e]);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    fn problems(text: &str) -> Vec<Diagnostic> {
        let source = text.encode_utf16().collect::<Vec<_>>();
        let mut tokens = Vec::new();
        lexer::lex(&source, &mut tokens);
        diagnose(&source, &tokens).unwrap_or_default()
    }
    #[test]
    fn missing_call_is_reported_at_each_reachable_specialization() {
        let source = "FUNCTION F:ANY_NUM VAR_INPUT x:ANY_NUM; END_VAR F:=Missing(x); END_FUNCTION
        VAR i:INT; r:REAL; END_VAR i:=F(2); r:=F(2.5); i:=F(5);";
        let errors = problems(source);
        assert_eq!(errors.len(), 2);
        assert!(errors[0].message.ends_with("ANY_NUM = INT)"));
        assert!(errors[1].message.ends_with("ANY_NUM = REAL)"));
        assert!(
            errors
                .iter()
                .all(|e| e.offset as usize == source.find("Missing").unwrap() && e.length == 7)
        );
        assert!(problems(&source.replace("ANY_NUM", "Unknown")).is_empty());
    }
    #[test]
    fn reference_errors_retain_source_width_and_offsets() {
        let source = "(* 🚚 *) TYPE X:STRING[5]; Y:X; END_TYPE VAR data:Y; r:REF_TO STRING[4]; END_VAR r:=REF(data);";
        let errors = problems(source);
        assert_eq!(errors.len(), 1);
        assert!(errors[0].message.contains("holds 5 characters"));
        assert_eq!(
            errors[0].offset as usize,
            source[..source.rfind("data").unwrap()]
                .encode_utf16()
                .count()
        );
        assert!(errors[0].message.contains("STRING[4]"));
        assert!(problems(&source.replace("STRING[4]", "STRING[5]")).is_empty());
    }
}

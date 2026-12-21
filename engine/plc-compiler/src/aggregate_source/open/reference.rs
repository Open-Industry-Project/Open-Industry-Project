//! A read-only reference to a separate scalar can travel with an open
//! array as a value and a presence bit. Keep dereferences inside the guard.
use super::*;

pub(crate) fn read(src: &str) -> Option<String> {
    let doc = Document::new(src)?;
    let d = &doc;
    let mut text = d.words.clone();
    let mut pins = HashMap::new();
    let mut owner = None;
    let mut ordinal = 0usize;
    let mut section = "";
    let mut guards = Vec::new();
    let mut pointer = None;
    let mut i = 0;
    while i + 1 < d.words.len() {
        let key = d.key(i);
        if key.starts_with("OIP_PRESENT_") {
            return None;
        }
        match key.as_str() {
            "FUNCTION" => {
                owner = Some(d.key(i + 1));
                ordinal = 0;
            }
            "END_FUNCTION" => {
                owner = None;
                pointer = None;
                guards.clear();
            }
            "VAR_INPUT" => section = "VAR_INPUT",
            "VAR_IN_OUT" => section = "VAR_IN_OUT",
            // A read through a global alias or another writable scalar
            // could see a different value after the function has started.
            "VAR_EXTERNAL" | "VAR_GLOBAL" => return None,
            "END_VAR" => section = "",
            "IF" if pointer.is_some() => {
                let checked = i + 4 < d.words.len()
                    && pointer
                        .as_ref()
                        .is_some_and(|name: &String| d.key(i + 1) == *name)
                    && d.words.get(i + 2)? == "<>"
                    && d.key(i + 3) == "NULL"
                    && d.key(i + 4) == "THEN";
                guards.push(checked);
                if checked {
                    text[i + 1] = format!("OIP_PRESENT_{}", d.key(i + 1));
                    text[i + 2..i + 4].fill(String::new());
                    i += 5;
                    continue;
                }
            }
            "ELSIF" | "ELSE" if pointer.is_some() => *guards.last_mut()? = false,
            "END_IF" if pointer.is_some() => {
                guards.pop()?;
            }
            "REF_TO" => {
                if section != "VAR_INPUT"
                    || pointer.is_some()
                    || i < 3
                    || d.words[i - 3] == ","
                    || d.words[i - 1] != ":"
                    || d.words.get(i + 2)? != ";"
                    || !matches!(
                        d.key(i + 1).as_str(),
                        "ANY_INT" | "ANY_SIGNED" | "ANY_UNSIGNED"
                    )
                {
                    return None;
                }
                let pin = d.key(i - 2);
                pointer = Some(pin.clone());
                if pins
                    .insert(owner.clone()?, (ordinal.checked_sub(1)?, pin.clone()))
                    .is_some()
                {
                    return None;
                }
                text[i].clear();
                text[i + 2] = format!("; OIP_PRESENT_{pin}:BOOL;");
            }
            ":" if owner.is_some() && !section.is_empty() => {
                if section == "VAR_IN_OUT" && d.key(i + 1) != "ARRAY" {
                    return None;
                }
                ordinal += 1;
                let mut name = i.checked_sub(1)?;
                while name >= 2 && d.words[name - 1] == "," {
                    name -= 2;
                    ordinal += 1;
                }
            }
            _ if pointer.as_deref() == Some(&key) => {
                if !guards.contains(&true)
                    || d.words.get(i + 1)? != "^"
                    || matches!(d.words.get(i + 2)?.as_str(), ":=" | "." | "[")
                    || matches!(d.words[i - 1].as_str(), "=>" | "(" | ",")
                    || (d.words[i - 1] == ":=" && matches!(d.words[i - 3].as_str(), "(" | ","))
                {
                    return None;
                }
                text[i + 1].clear();
            }
            _ if pins.contains_key(&key) && d.words.get(i + 1)? == "(" => {
                let (position, pin) = pins.get(&key)?;
                let (args, _) = arguments(d, i)?;
                let named = d.words.get(i + 3)? == ":=";
                let arg = if named {
                    args.iter().find(|a| d.key(a.start) == *pin)?
                } else {
                    args.get(*position)?
                };
                let at = arg.start + 2 * usize::from(named);
                let flag = if named {
                    format!(",OIP_PRESENT_{pin}:=")
                } else {
                    ",".into()
                };
                text[at] = if at + 1 == arg.end && d.key(at) == "NULL" {
                    format!("0{flag}FALSE")
                } else if at + 4 == arg.end
                    && d.key(at) == "REF"
                    && d.words[at + 1] == "("
                    && d.kinds[at + 2] == lexer::IDENT
                    && d.words[at + 3] == ")"
                {
                    text[at + 1..arg.end].fill(String::new());
                    format!("{}{flag}TRUE", d.words[at + 2])
                } else {
                    return None;
                };
            }
            _ => {}
        }
        i += 1;
    }
    if pins.is_empty() {
        return None;
    }
    let text = text.join(" ");
    (text.len() <= MAX_DOCUMENT).then_some(text)
}

#[test]
fn open_array_with_nullable_source_requires_a_guarded_read() {
    let text = "FUNCTION First : ANY_INT
        VAR_IN_OUT data : ARRAY[*] OF ANY_INT; END_VAR
        VAR_INPUT src : REF_TO ANY_INT; END_VAR
        IF src <> NULL THEN data[1] := src^; END_IF; First := data[1]; END_FUNCTION
        VAR a : ARRAY[1..2] OF DINT; n : DINT := 7; y : DINT; END_VAR
        y := First(a,NULL); y := First(a,REF(n));";
    assert!(
        crate::Compiler::default()
            .compile(&text.encode_utf16().collect::<Vec<_>>())
            .is_some()
    );
    assert!(read(&text.replace("src <> NULL", "TRUE")).is_none());
    assert!(read(&text.replace("data[1] := src^", "src^ := data[1]")).is_none());
    assert!(read(&text.replace("data[1] := src^", "data[1] := F(src^)")).is_none());
}

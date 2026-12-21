//! Bind an open pin to the shape supplied by this call. The resulting
//! concrete declarations use the same layout and transfer rules as fixed pins.
use super::*;

mod blocks;
pub(crate) mod reference;

#[derive(Clone)]
struct Shape {
    raw: String,
    element: String,
    dims: Vec<(i32, i32)>,
}

impl Shape {
    fn read(d: &Document, decl: Node<'_>, named: &HashMap<String, Self>) -> Option<Self> {
        let at = decl.token();
        let raw = d.key(at);
        if let Some(t) = named.get(&raw) {
            return Some(t.clone());
        }
        let mut dims = Vec::new();
        let elem = if raw == "ARRAY" {
            let arr = decl.child(2)?;
            for &[lo, hi] in arr.pairs() {
                if lo == 0 || hi == 0 {
                    return None;
                }
                dims.push((d.bound(arr.at(lo))?, d.bound(arr.at(hi))?));
            }
            arr.index(arr.r[arr.id + 2])
        } else {
            at
        };
        let end = if d
            .words
            .get(elem + 1)
            .is_some_and(|s| matches!(s.as_str(), "[" | "("))
        {
            elem + 4
        } else {
            elem + 1
        };
        Some(Self {
            raw: d.words.get(at..end)?.join(" "),
            element: d.words.get(elem..end)?.join(" ").to_ascii_uppercase(),
            dims,
        })
    }

    fn endpoint(&self, upper: bool, dim: usize) -> Option<i32> {
        let &(a, b) = self.dims.get(dim.checked_sub(1)?)?;
        Some(if upper { b } else { a })
    }
}

pub(super) fn arguments(d: &Document, at: usize) -> Option<(Vec<Range<usize>>, usize)> {
    if d.words.get(at + 1)? != "(" {
        return None;
    }
    let mut i = at + 2;
    let mut from = i;
    let mut depth = 0usize;
    let mut args = Vec::new();
    loop {
        match d.words.get(i)?.as_str() {
            ")" | "," if depth == 0 => {
                if i == from {
                    return None;
                }
                args.push(from..i);
                if d.words[i] == ")" {
                    return Some((args, i + 1));
                }
                from = i + 1;
            }
            "(" | "[" => depth += 1,
            ")" | "]" => depth = depth.checked_sub(1)?,
            _ => (),
        }
        i += 1;
    }
}

fn query(
    d: &Document,
    at: usize,
    numbers: &HashMap<String, usize>,
) -> Option<(String, bool, usize, usize)> {
    let (args, next) = arguments(d, at)?;
    let mut arr = None;
    let mut dimension = None;
    if args.len() != 2 {
        return None;
    }
    for (j, a) in args.iter().enumerate() {
        let formal = a.len() == 3 && d.words[a.start + 1] == ":=";
        if formal != (args[0].len() == 3) || (!formal && a.len() != 1) {
            return None;
        }
        let value = d.key(a.end - 1);
        if if formal {
            d.key(a.start) == "ARR"
        } else {
            j == 0
        } {
            arr = Some(value);
        } else if !formal || d.key(a.start) == "DIM" {
            dimension = Some(
                value
                    .parse::<usize>()
                    .ok()
                    .or_else(|| numbers.get(&value).copied())?,
            );
        } else {
            return None;
        }
    }
    Some((arr?, d.key(at) == "UPPER_BOUND", dimension?, next))
}

fn bound(
    d: &Document,
    at: usize,
    arrays: &HashMap<String, Shape>,
    numbers: &HashMap<String, usize>,
) -> Option<(String, usize)> {
    let (name, upper, dim, next) = query(d, at, numbers)?;
    let v = arrays.get(&name)?.endpoint(upper, dim)?;
    Some((format!("DINT#{v}"), next))
}

struct Pin {
    name: String,
    mode: String,
    ty: String,
}

struct Template {
    start: usize,
    end: usize,
    body: usize,
    pins: Vec<Pin>,
    local: String,
    suffix: String,
    dimensions: HashSet<String>,
}

impl Template {
    fn read(d: &Document, at: usize) -> Option<Self> {
        if d.words.get(at + 2)? != ":"
            || d.kinds[at + 1] != lexer::IDENT
            || crate::function_source::reserved(&d.key(at + 1))
        {
            return None;
        }
        let mut i = at + 4;
        let mut suffix = String::new();
        if matches!(d.key(at + 3).as_str(), "STRING" | "WSTRING" | "USTRING")
            && d.words.get(i)? == "["
        {
            if d.words.get(i + 2)? != "]" {
                return None;
            }
            suffix = d.words[i..i + 3].join(" ");
            i += 3;
        }
        let mut pins = Vec::new();
        let mut dimensions = HashSet::new();
        let mut budget = MAX_DOCUMENT;
        let mut local = String::new();
        let mut names = HashSet::from([d.key(at + 1)]);
        while matches!(
            d.words.get(i)?.to_ascii_uppercase().as_str(),
            "VAR_INPUT" | "VAR_IN_OUT" | "VAR_OUTPUT" | "VAR" | "VAR_TEMP"
        ) {
            let mode = d.key(i);
            let first = i;
            let param = matches!(mode.as_str(), "VAR_INPUT" | "VAR_IN_OUT" | "VAR_OUTPUT");
            i += 1;
            while !d.words.get(i)?.eq_ignore_ascii_case("END_VAR") {
                let decl = d.root(i, DECL)?;
                if !decl.is(Kind::Declaration) || (param && decl.child(1).is_some()) {
                    return None;
                }
                if d.key(decl.token()) == "ARRAY" {
                    let dims = decl.child(2)?.pairs();
                    if dims.iter().any(|&[a, b]| a == 0 || b == 0)
                        && (mode != "VAR_IN_OUT"
                            || dims.len() > 8
                            || dims.iter().any(|&[a, b]| a != 0 || b != 0))
                    {
                        return None;
                    }
                }
                let ty = d
                    .words
                    .get(decl.token()..decl.next() - 1)?
                    .join(" ")
                    .to_ascii_uppercase();
                for n in (i..decl.token()).step_by(2) {
                    let name = d.key(n);
                    if !names.insert(name.clone()) {
                        return None;
                    }
                    if param {
                        budget = budget.checked_sub(name.len() + ty.len() + 32)?;
                        pins.push(Pin {
                            name,
                            mode: mode.clone(),
                            ty: ty.clone(),
                        });
                    } else if d.key(decl.token()) == "INT" {
                        dimensions.insert(name);
                    }
                }
                i = decl.next();
            }
            i += 1;
            if !param {
                local.push_str(&d.words[first..i].join(" "));
                local.push(' ');
            }
        }
        let body = i;
        while !d.words.get(i)?.eq_ignore_ascii_case("END_FUNCTION") {
            let stmt = d.root(i, STMT)?;
            i = stmt.next();
        }
        Some(Self {
            start: at,
            end: i,
            body,
            pins,
            local,
            suffix,
            dimensions,
        })
    }

    fn bind(
        &self,
        d: &Document,
        call: usize,
        vars: &HashMap<String, Shape>,
        origins: &mut Vec<(usize, u32)>,
        base: usize,
    ) -> Option<(String, String, usize)> {
        let (ranges, next) = arguments(d, call)?;
        if ranges.len() != self.pins.len() {
            return None;
        }
        let mut actual = HashMap::new();
        let named =
            ranges[0].len() > 1 && matches!(d.words[ranges[0].start + 1].as_str(), ":=" | "=>");
        for (n, mut r) in ranges.into_iter().enumerate() {
            if named != (r.len() > 1 && matches!(d.words[r.start + 1].as_str(), ":=" | "=>")) {
                return None;
            }
            let key = if named {
                r.start += 2;
                d.key(r.start - 2)
            } else {
                self.pins[n].name.clone()
            };
            if r.is_empty() || actual.insert(key, r).is_some() {
                return None;
            }
        }
        let mut aliases = HashMap::new();
        let mut refs = HashMap::<String, (&str, String)>::new();
        let mut arrays = HashMap::new();
        let mut numbers = HashMap::new();
        let mut families = HashMap::new();
        let mut fields = String::new();
        let mut args = Vec::new();
        for pin in &self.pins {
            let r = actual.get(&pin.name)?;
            let output = pin.mode == "VAR_OUTPUT";
            if output != (named && d.words[r.start - 1] == "=>") {
                return None;
            }
            let name = d.key(r.start);
            let mut ty = pin.ty.clone();
            let shape = vars.get(&name).filter(|_| r.len() == 1);
            let element = if ty.starts_with("ARRAY [ *") {
                let (dims, element) = ty.split_once(" ] OF ")?;
                let Some(shape) = shape else {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("VAR_IN_OUT '{}' needs ARRAY", pin.name)
                    });
                    return None;
                };
                if pin.mode != "VAR_IN_OUT" || dims.matches('*').count() != shape.dims.len() {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("VAR_IN_OUT '{}' needs ARRAY", pin.name)
                    });
                    return None;
                }
                arrays.insert(pin.name.clone(), shape.clone());
                let key = element.to_owned();
                ty = shape.raw.clone();
                key
            } else {
                ty.clone()
            };
            if element.starts_with("ANY_") || element == "ANY" {
                if r.len() == 1
                    && d.words[r.start] == "0"
                    && pin.mode == "VAR_INPUT"
                    && let Some(raw) = families.get(&element)
                    && matches!(element.as_str(), "ANY_INT" | "ANY_SIGNED" | "ANY_UNSIGNED")
                {
                    fields.push_str(&format!("VAR_INPUT {}:{raw}; END_VAR ", pin.name));
                    args.push(if named {
                        format!("{}:=0", pin.name)
                    } else {
                        "0".to_string()
                    });
                    continue;
                }
                let shape = shape?;
                if !arrays.contains_key(&pin.name) && !shape.dims.is_empty() {
                    return None;
                }
                let base = shape.element.split_ascii_whitespace().next()?;
                let t = source::scalar(base)?;
                if crate::function_source::members(&element)? & (1 << t as u32) == 0 {
                    return None;
                }
                if families
                    .insert(element, shape.element.clone())
                    .is_some_and(|old| old != shape.element)
                {
                    return None;
                }
                if !arrays.contains_key(&pin.name) {
                    ty = shape.raw.clone();
                }
            } else if arrays.contains_key(&pin.name) && element != shape?.element {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!("VAR_IN_OUT '{}' needs ARRAY OF {element}", pin.name)
                });
                return None;
            }
            if pin.mode == "VAR_IN_OUT" {
                if r.len() != 1 || d.kinds[r.start] != lexer::IDENT {
                    return None;
                }
                if let Some((owner, prior)) = refs.get(&name) {
                    if *prior != ty {
                        return None;
                    }
                    aliases.insert(pin.name.clone(), owner.to_string());
                    continue;
                }
                refs.insert(name, (&pin.name, ty.clone()));
            } else if r.len() == 1
                && source::scalar(&pin.ty).is_some_and(|ty| {
                    ty.number() && !matches!(ty, crate::Scalar::Real | crate::Scalar::Lreal)
                })
                && let Ok(n) = name.parse::<usize>()
            {
                numbers.insert(pin.name.clone(), n);
            }
            fields.push_str(&format!("{} {} : {ty}; END_VAR ", pin.mode, pin.name));
            if fields.len() > MAX_DOCUMENT {
                return None;
            }
            let value = d.words[r.clone()].join(" ");
            args.push(if named {
                let op = if output { "=>" } else { ":=" };
                format!("{} {op} {value}", pin.name)
            } else {
                value
            });
        }
        let fname = format!("OIP_BOUND_{call}");
        let ret = d.key(self.start + 3);
        let ret = families.get(&ret).unwrap_or(&ret);
        let mut text = format!(
            "FUNCTION {fname} : {ret} {} {fields} {} ",
            self.suffix, self.local
        );
        let mut i = self.body;
        while i < self.end {
            if text.len() > MAX_DOCUMENT {
                return None;
            }
            let key = d.key(i);
            if matches!(key.as_str(), "LOWER_BOUND" | "UPPER_BOUND") {
                if i >= 2
                    && d.words.get(i - 1)? == ":="
                    && d.kinds[i - 2] == lexer::IDENT
                    && d.words.get(i + 1)? == "("
                    && d.words.get(i + 3)? == ","
                    && d.words.get(i + 5)? == ")"
                    && d.words.get(i + 6)? == ";"
                    && self.dimensions.contains(&d.key(i + 4))
                {
                    let arr = arrays.get(&d.key(i + 2))?;
                    let dim = &d.words[i + 4];
                    let upper = key == "UPPER_BOUND";
                    // Keep the dimension live. A bad dimension faults before
                    // the requested bound can be used by the caller.
                    let dst = if d.key(i - 2) == d.key(self.start + 1) {
                        &fname
                    } else {
                        &d.words[i - 2]
                    };
                    let suffix = format!("{dst} := ");
                    let before = text.strip_suffix(&suffix)?;
                    text.truncate(before.len());
                    for n in 1..=arr.dims.len() {
                        let branch = if n == 1 { "IF" } else { "ELSIF" };
                        let endpoint = arr.endpoint(upper, n)?;
                        text.push_str(&format!("{branch} {dim}={n} THEN {dst}:=DINT#{endpoint}; "));
                    }
                    text.push_str(&format!(
                        "ELSE OIP_FN_ARRAY_DIMENSION({dim},1,{}); END_IF; ",
                        arr.dims.len()
                    ));
                    i += 7;
                    continue;
                }
                let (v, end) = bound(d, i, &arrays, &numbers)?;
                text.push_str(&v);
                i = end;
            } else {
                let local = d.words[i - 1] != "."
                    && !(matches!(d.words[i - 1].as_str(), "(" | ",")
                        && matches!(d.words[i + 1].as_str(), ":=" | "=>"));
                if local
                    && numbers.contains_key(&key)
                    && (d.words[i + 1] == ":=" || d.words[i - 1] == "=>")
                {
                    return None;
                }
                let v = if !local {
                    &d.words[i]
                } else if key == d.key(self.start + 1) {
                    &fname
                } else {
                    aliases.get(&key).unwrap_or(&d.words[i])
                };
                if d.words[i + 1] == "[" && d.kinds[i] == lexer::IDENT {
                    origins.push((base + text.len(), d.offsets[i]));
                }
                text.push_str(v);
                i += 1;
            }
            text.push(' ');
        }
        text.push_str("END_FUNCTION ");
        Some((text, format!("{fname}({})", args.join(", ")), next))
    }
}
pub(super) fn specialize(d: Document) -> Option<Document> {
    let d = blocks::lower(d)?;
    if !d.words.iter().any(|s| {
        s.eq_ignore_ascii_case("LOWER_BOUND")
            || s.eq_ignore_ascii_case("UPPER_BOUND")
            || s.eq_ignore_ascii_case("VAR_IN_OUT")
            || s.eq_ignore_ascii_case("ANY_STRING")
    }) {
        return Some(d);
    }
    if d.words
        .iter()
        .any(|s| s.to_ascii_uppercase().starts_with("OIP_BOUND_"))
    {
        return None;
    }
    let mut i = 0;
    let mut types = HashMap::new();
    let mut functions = HashMap::new();
    let mut declarations = HashMap::new();
    let mut type_end = 0;
    while i + 1 < d.words.len() {
        if d.key(i) == "TYPE" {
            i += 1;
            while !d.words.get(i)?.eq_ignore_ascii_case("END_TYPE") {
                if let Some(decl) = d.root(i, DECL) {
                    if decl.is(Kind::Declaration) && d.key(decl.token()) == "ARRAY" {
                        let mut t = Shape::read(&d, decl, &types)?;
                        t.raw = d.words[i].clone();
                        types.insert(d.key(i), t);
                    }
                    i = decl.next();
                } else {
                    i += 1;
                }
            }
            type_end = i + 1;
        } else if d.key(i) == "FUNCTION" {
            let end = i + d.words[i..]
                .iter()
                .position(|s| s.eq_ignore_ascii_case("END_FUNCTION"))?;
            let wants = d.words[i..end]
                .windows(3)
                .any(|w| w[0].eq_ignore_ascii_case("ARRAY") && w[1] == "[" && w[2] == "*")
                || (i + 3 < end
                    && d.kinds[i + 3] == lexer::IDENT
                    && !d.key(i + 3).starts_with("ANY")
                    && d.words[i..end]
                        .iter()
                        .any(|s| s.eq_ignore_ascii_case("VAR_IN_OUT")));
            if wants {
                let f = Template::read(&d, i)?;
                if f.end != end || functions.insert(d.key(i + 1), f).is_some() {
                    return None;
                }
                declarations.insert(i, end + 1);
            }
            i = end;
        }
        i += 1;
    }
    if functions.is_empty()
        && !d
            .words
            .iter()
            .any(|s| s.eq_ignore_ascii_case("LOWER_BOUND") || s.eq_ignore_ascii_case("UPPER_BOUND"))
    {
        return Some(d);
    }
    let mut specialized = String::new();
    let mut origins = Vec::new();
    let mut text = String::new();
    let mut used = HashSet::new();
    let mut vars = HashMap::new();
    let mut budget = MAX_DOCUMENT;
    let mut split = 0;
    i = 0;
    while i + 1 < d.words.len() {
        if specialized.len() + text.len() > MAX_DOCUMENT {
            return None;
        }
        if i == type_end {
            split = text.len();
        }
        if let Some(&next) = declarations.get(&i) {
            i = next;
            continue;
        }
        let key = d.key(i);
        if matches!(
            key.as_str(),
            "END_FUNCTION" | "END_FUNCTION_BLOCK" | "END_PROGRAM"
        ) {
            vars.clear();
        }
        if i >= type_end
            && let Some(decl) = d.root(i, DECL)
            && decl.is(Kind::Declaration)
        {
            if let Some(t) = Shape::read(&d, decl, &types) {
                for n in (i..decl.token()).step_by(2) {
                    vars.insert(d.key(n), t.clone());
                }
            }
            text.push_str(&d.words[i..decl.next()].join(" "));
            i = decl.next();
        } else if i + 8 < d.words.len()
            && d.kinds[i] == lexer::IDENT
            && d.words[i + 1] == ":="
            && matches!(d.key(i + 2).as_str(), "LOWER_BOUND" | "UPPER_BOUND")
            && d.words[i + 3] == "("
            && d.words[i + 5] == ","
            && d.kinds[i + 6] == lexer::IDENT
            && d.words[i + 7] == ")"
            && d.words[i + 8] == ";"
            && (i == 0 || d.words[i - 1] != ".")
        {
            // The dimension is a live value, even if its declaration has
            // an initializer. Read it on the path that evaluates the query.
            let array = vars.get(&d.key(i + 4))?;
            let dimension = vars.get(&d.key(i + 6))?;
            let rank = array.dims.len();
            if !(1..=8).contains(&rank) || !dimension.dims.is_empty() || dimension.element != "INT"
            {
                return None;
            }
            let upper = d.key(i + 2) == "UPPER_BOUND";
            let dst = &d.words[i];
            let dim = &d.words[i + 6];
            for n in 1..=rank {
                let keyword = if n == 1 { "IF" } else { "ELSIF" };
                let endpoint = array.endpoint(upper, n)?;
                text.push_str(&format!(
                    "{keyword} {dim}={n} THEN {dst}:=DINT#{endpoint}; "
                ));
            }
            text.push_str(&format!(
                "ELSE OIP_FN_ARRAY_DIMENSION({dim},1,{rank}); END_IF; "
            ));
            i += 9;
        } else if let Some(f) = functions.get(&key) {
            budget = budget.checked_sub(f.end - f.start)?;
            let (body, invoke, next) = f.bind(&d, i, &vars, &mut origins, specialized.len())?;
            used.insert(key);
            specialized.push_str(&body);
            text.push_str(&invoke);
            i = next;
        } else if matches!(key.as_str(), "LOWER_BOUND" | "UPPER_BOUND") && d.words[i + 1] == "(" {
            let (number, next) = bound(&d, i, &vars, &HashMap::new())?;
            text.push_str(&number);
            i = next;
        } else {
            text.push_str(&d.words[i]);
            i += 1;
        }
        text.push(' ');
    }
    if used.len() != functions.len() || text.len() + specialized.len() > MAX_DOCUMENT {
        return None;
    }
    text.insert_str(split, &specialized);
    let mut result = Document::read(&text, Some(d.inline))?;
    // Multiple specialisations can share a fault site. Walk both texts
    // once to translate generated byte offsets to the user's UTF-16 offsets.
    let mut cursor = 0;
    let mut units = 0;
    let mut tokens = result.offsets.iter_mut();
    for (relative, original) in origins {
        let at = split + relative;
        units += text[cursor..at].encode_utf16().count() as u32;
        cursor = at;
        let token = tokens.find(|p| **p >= units)?;
        if *token != units {
            return None;
        }
        *token = original;
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    fn image(src: &str) -> Option<crate::Image> {
        crate::Compiler::default().compile(&src.encode_utf16().collect::<Vec<_>>())
    }
    #[test]
    fn open_pins_bind_rank_element_width_and_both_bounds() {
        let src = "FUNCTION Total:DINT VAR_IN_OUT data:ARRAY[*] OF DINT; END_VAR
            VAR k:DINT; END_VAR
            FOR k:=LOWER_BOUND(data,1) TO UPPER_BOUND(data,1) DO
            Total:=Total+data[k]; data[k]:=data[k]+1; END_FOR; END_FUNCTION
            VAR a:ARRAY[-2..0] OF DINT; b:ARRAY[4..5] OF DINT; x,y:DINT; END_VAR
            x:=Total(a); y:=Total(data:=b);";
        assert_eq!(image(src).unwrap().blocks.len(), 2);
        for bad in ["ARRAY[4..5] OF INT", "ARRAY[1..2,4..5] OF DINT"] {
            assert!(image(&src.replace("ARRAY[4..5] OF DINT", bad)).is_none());
        }
        assert!(image(&src.replace("LOWER_BOUND(data,1)", "LOWER_BOUND(data,0)")).is_none());
        assert!(image(&src.replace("VAR_IN_OUT", "VAR_INPUT")).is_none());
        assert!(image(&src.replace("ARRAY[*]", "ARRAY[*,1..2]")).is_none());
        assert!(image("VAR a:ARRAY[1..2] OF INT; x:INT; END_VAR x:=LOWER_BOUND(a,1);").is_none());
    }

    #[test]
    fn returned_records_preserve_inout_aliases() {
        let src = "TYPE Pair : STRUCT n : INT; m : INT; END_STRUCT END_TYPE
            FUNCTION Update : Pair
            VAR_IN_OUT a, b : Pair; data : ARRAY[1..2] OF INT; END_VAR
            a.n := a.n + 1; b.m := a.n + 5; data[2] := a.m; Update := a;
            END_FUNCTION
            VAR row, copy : Pair; table : ARRAY[1..2] OF INT; END_VAR
            copy := Update(row,row,table);";
        let block = &image(src).unwrap().blocks[0];
        assert_eq!(
            block
                .fields
                .iter()
                .filter(|f| f.section == crate::source::INOUT)
                .count(),
            4
        );
        assert!(image(&src.replace("row,row", "row,table")).is_none());
    }

    #[test]
    fn open_records_and_string_capacity_specialize_before_layout() {
        let src = "TYPE Item : STRUCT value:INT; END_STRUCT; END_TYPE
            FUNCTION Stamp : INT VAR_IN_OUT a:ARRAY[*,*] OF Item; END_VAR
            VAR_INPUT dim:INT; END_VAR
            a[LOWER_BOUND(a,dim),UPPER_BOUND(a,2)].value:=33; Stamp:=a[10,0].value;
            END_FUNCTION VAR m:ARRAY[10..11,-2..0] OF Item; n:INT; END_VAR n:=Stamp(m,1);";
        image(src).unwrap();
        assert!(image(&src.replace("Stamp(m,1)", "Stamp(m,3)")).is_none());
        image(
            "FUNCTION First:ANY_STRING VAR_IN_OUT x:ARRAY[*] OF ANY_STRING; END_VAR
            First:=x[LOWER_BOUND(x,1)]; END_FUNCTION
            VAR labels:ARRAY[2..3] OF STRING[100]; dest:STRING[100]; END_VAR
            dest:=First(labels);",
        )
        .unwrap();
    }
}

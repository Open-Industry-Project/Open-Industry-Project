//! A block instance has identity and cannot be copied through a scalar pin.
//! Bind stateless calls directly to the caller's array of block instances.
use super::*;

struct Forward {
    start: usize,
    end: usize,
    body: usize,
    pin: String,
    shape: String,
}

fn block_array(d: &Document, decl: Node) -> Option<String> {
    if d.key(decl.token()) != "ARRAY" || decl.child(1).is_some() {
        return None;
    }
    let array = decl.child(2)?;
    if !array.is(Kind::Array) || array.pairs().iter().any(|&[a, b]| a == 0 || b == 0) {
        return None;
    }
    let element = array.index(array.r[array.id + 2]);
    standard_records::kind(&d.key(element))?;
    Some(
        d.words[decl.token()..=element]
            .join(" ")
            .to_ascii_uppercase(),
    )
}

impl Forward {
    fn read(d: &Document, start: usize) -> Option<Self> {
        if d.key(start) != "FUNCTION_BLOCK"
            || !d.words.get(start + 2)?.eq_ignore_ascii_case("VAR_IN_OUT")
        {
            return None;
        }
        let first = start + 3;
        let decl = d.root(first, DECL)?;
        let shape = block_array(d, decl)?;
        if decl.token() != first + 2 || d.key(decl.next()) != "END_VAR" {
            return None;
        }
        let body = decl.next() + 1;
        let pin = d.key(first);
        let mut i = body;
        while let Some(stmt) = d.root(i, STMT) {
            if !stmt.is(Kind::Block) || d.key(i) != pin || d.words.get(i + 1)? != "[" {
                return None;
            }
            // No capture of variables from the calling scope. The only
            // names in this body are the borrowed array and formal pins.
            for at in i + 1..stmt.next() {
                if d.kinds[at] == lexer::IDENT && d.words.get(at + 1)? != ":=" {
                    return None;
                }
            }
            i = stmt.next();
        }
        if i == body || d.key(i) != "END_FUNCTION_BLOCK" {
            return None;
        }
        Some(Self {
            start,
            end: i,
            body,
            pin,
            shape,
        })
    }

    fn apply(&self, d: &Document) -> Option<Document> {
        let mut i = self.end + 1;
        let name = d.key(self.start + 1);
        let mut instances = HashSet::new();
        let mut arrays = HashMap::new();
        let mut count = 0;
        let mut text = d.words[..self.start + 2].join(" ");
        text.push_str(" END_FUNCTION_BLOCK ");
        if d.words.get(i)? == ";" {
            i += 1;
        }
        let mut declarations = false;
        while i + 1 < d.words.len() {
            if text.len() > MAX_DOCUMENT {
                return None;
            }
            let key = d.key(i);
            match key.as_str() {
                "VAR" => declarations = true,
                "END_VAR" => declarations = false,
                "CLASS" | "FUNCTION" | "FUNCTION_BLOCK" | "TYPE" | "CONFIGURATION" => return None,
                _ => {}
            }
            if declarations && let Some(decl) = d.root(i, DECL) {
                for var in (i..decl.token()).step_by(2) {
                    if d.key(decl.token()) == name {
                        instances.insert(d.key(var));
                    } else if let Some(shape) = block_array(d, decl) {
                        arrays.insert(d.key(var), shape);
                    }
                }
                text.push_str(&d.words[i..decl.next()].join(" "));
                text.push(' ');
                i = decl.next();
                continue;
            }
            if !declarations && instances.contains(&key) {
                let stmt = d.root(i, STMT)?;
                if !stmt.is(Kind::Block) || d.words.get(i + 1)? != "(" {
                    return None;
                }
                let (args, end) = open::arguments(d, i)?;
                let [arg] = args.as_slice() else {
                    return None;
                };
                if arg.len() != 3
                    || d.key(arg.start) != self.pin
                    || d.words[arg.start + 1] != ":="
                    || arrays.get(&d.key(arg.start + 2))? != &self.shape
                    || stmt.next() != end + 1
                {
                    return None;
                }
                for at in self.body..self.end {
                    if d.key(at) == self.pin && d.words[at + 1] == "[" {
                        text.push_str(&d.words[arg.start + 2]);
                    } else {
                        text.push_str(&d.words[at]);
                    }
                    text.push(' ');
                    if text.len() > MAX_DOCUMENT {
                        return None;
                    }
                }
                count += 1;
                i = stmt.next();
            } else {
                text.push_str(&d.words[i]);
                text.push(' ');
                i += 1;
            }
        }
        if count == 0 {
            // Validate a library block even without a caller. Its unbound
            // array can use local storage only if there is no instance.
            if d.words[self.end + 1..]
                .iter()
                .any(|s| s.eq_ignore_ascii_case(&name))
            {
                return None;
            }
            let mut words = d.words.clone();
            words[self.start + 2] = "VAR".into();
            return Document::read(&words.join(" "), Some(d.inline.clone()));
        }
        Document::read(&text, Some(d.inline.clone()))
    }
}

pub(super) fn bind(doc: Document) -> Option<Document> {
    for i in 0..doc.words.len() - 1 {
        if doc.words[i].eq_ignore_ascii_case("FUNCTION_BLOCK")
            && let Some(plan) = Forward::read(&doc, i)
        {
            return plan.apply(&doc);
        }
    }
    unbound(doc)
}

// A record pin never supplied by the caller starts bound to private
// storage. Keep that storage across scans, separately for each instance.
// A pin supplied on some calls needs a persistent reference instead.
fn unbound(d: Document) -> Option<Document> {
    if !d.words.iter().any(|s| s.eq_ignore_ascii_case("VAR_IN_OUT")) {
        return Some(d);
    }
    let structs = (0..d.words.len().saturating_sub(2))
        .filter(|&i| d.words[i + 1] == ":" && d.key(i + 2) == "STRUCT")
        .map(|i| d.key(i))
        .collect::<HashSet<_>>();
    if structs.is_empty() {
        return Some(d);
    }
    let mut blocks = HashMap::<String, Vec<(String, String)>>::new();
    let mut block = None;
    let mut mode = String::new();
    let mut vars = HashMap::<String, (usize, String)>::new();
    let mut reused = HashSet::new();
    let mut calls = HashMap::<String, Vec<usize>>::new();
    for i in 0..d.words.len() - 1 {
        let word = d.key(i);
        match word.as_str() {
            "FUNCTION_BLOCK" => block = Some(d.key(i + 1)),
            "END_FUNCTION_BLOCK" => block = None,
            "VAR_IN_OUT" | "VAR" => mode = word,
            "END_VAR" => mode.clear(),
            _ if mode == "VAR_IN_OUT" && block.is_some() => {
                if let Some(decl) = d.root(i, DECL)
                    && decl.is(Kind::Declaration)
                    && decl.token() == i + 2
                    && decl.child(1).is_none()
                    && structs.contains(&d.key(decl.token()))
                {
                    blocks
                        .entry(block.clone()?)
                        .or_default()
                        .push((word, d.key(decl.token())));
                }
            }
            _ if mode == "VAR" => {
                if let Some(decl) = d.root(i, DECL)
                    && decl.is(Kind::Declaration)
                    && decl.token() == i + 2
                    && blocks.contains_key(&d.key(decl.token()))
                    && vars
                        .insert(word.clone(), (decl.next() - 1, d.key(decl.token())))
                        .is_some()
                {
                    reused.insert(word);
                }
            }
            _ if vars.contains_key(&word)
                && d.words[i + 1] == "("
                && i > 0
                && d.words[i - 1] != "." =>
            {
                calls.entry(word).or_default().push(i);
            }
            _ => {}
        }
    }
    let mut out = d.words.clone();
    let mut changed = false;
    let mut budget = MAX_DOCUMENT;
    for (instance, uses) in calls {
        if reused.contains(&instance) {
            continue;
        }
        let (at, ty) = vars.get(&instance)?;
        for (pin, record) in blocks.get(ty)? {
            let mut supplied = false;
            for &call in &uses {
                if d.words.get(call + 2)? == ")" {
                    continue;
                }
                for arg in open::arguments(&d, call)?.0 {
                    budget = budget.checked_sub(arg.len())?;
                    if arg.len() < 3
                        || !matches!(d.words[arg.start + 1].as_str(), ":=" | "=>")
                        || d.key(arg.start) == *pin
                    {
                        supplied = true;
                        break;
                    }
                }
            }
            if supplied {
                continue;
            }
            let slot = format!("OIP_RESULT_Own{at}_{pin}");
            out[*at].push_str(&format!(" {slot}:{record};"));
            for &call in &uses {
                let comma = if d.words[call + 2] == ")" { "" } else { "," };
                let input = format!("{pin}:={slot}{comma}");
                budget = budget.checked_sub(input.len())?;
                out[call + 1].push_str(&input);
            }
            changed = true;
        }
    }
    if !changed {
        return Some(d);
    }
    let text = out.join(" ");
    if text.len() > MAX_DOCUMENT {
        return None;
    }
    Document::read(&text, Some(d.inline))
}

#[cfg(test)]
mod tests {
    #[test]
    fn borrowed_timer_arrays_are_the_callers_instances() {
        let src = "FUNCTION_BLOCK Tick VAR_IN_OUT ts:ARRAY[1..2] OF TON; END_VAR
            ts[1](IN:=TRUE, PT:=T#100ms); END_FUNCTION_BLOCK
            VAR k:Tick; mine:ARRAY[1..2] OF TON; END_VAR VAR_OUTPUT q:BOOL; END_VAR
            k(ts:=mine); q:=mine[1].Q;";
        let compile =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        assert!(compile(src).is_some());
        let library = src.split_once("VAR k:").unwrap().0;
        assert!(compile(library).is_some());
        assert!(compile(&library.replace("PT:=", "BadPin:=")).is_none());
        assert!(compile(&src.replace("mine:ARRAY[1..2]", "mine:ARRAY[1..3]")).is_none());
        assert!(compile(&src.replace("ts:=mine", "missing:=mine")).is_none());
    }
}

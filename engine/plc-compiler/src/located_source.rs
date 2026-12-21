//! Bind located scalar declarations and direct operands to ordinary typed
//! slots. A point without an AT declaration gets one shared global slot.
use crate::{
    Scalar,
    incremental::MAX_DOCUMENT,
    lexer::{self, ADDR, EOF, IDENT, STRIDE},
    parser::{self, FLAGS},
    source::{self, Ty},
    source_build::word,
};
use std::collections::{HashMap, HashSet};

mod issues;
pub(crate) use issues::diagnose;

pub(crate) struct Address {
    pub(crate) key: String,
    size: u8,
    index: u64,
    bit: u8,
}

impl Address {
    fn parts(raw: &str) -> Option<(char, u8, &str)> {
        let [b'%', area @ (b'I' | b'Q' | b'M'), tail @ ..] = raw.as_bytes() else {
            return None;
        };
        let (size, fields) = match tail {
            [size @ (b'X' | b'B' | b'W' | b'D' | b'L'), ..] => (*size, &raw[3..]),
            _ => (b'X', &raw[2..]),
        };
        Some((char::from(*area), size, fields))
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        let (area, size, fields) = Self::parts(raw)?;
        let number = |s: &str| {
            if !s.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let n = s.parse::<u64>().ok()?;
            (n < 1 << 53).then_some(n)
        };
        let (index, bit) = if size == b'X' {
            let (index, bit) = fields.split_once('.')?;
            let bit = number(bit)?;
            if bit > 7 {
                return None;
            }
            (number(index)?, bit as u8)
        } else {
            (number(fields)?, 0)
        };
        let mut key = format!("%{area}{size}{index}", size = char::from(size));
        if size == b'X' {
            key.push('.');
            key.push(char::from(b'0' + bit));
        }
        Some(Self {
            key,
            size,
            index,
            bit,
        })
    }

    pub(crate) fn fits(&self, ty: Scalar) -> bool {
        use Scalar::*;
        match self.size {
            b'X' => ty == Bool,
            b'B' => matches!(ty, Byte | Sint | Usint),
            b'W' => matches!(ty, Word | Int | Uint),
            b'D' => matches!(ty, Dword | Dint | Udint | Real),
            b'L' => matches!(ty, Lword | Lint | Ulint | Lreal),
            _ => false,
        }
    }

    fn default_type(&self) -> &'static str {
        match self.size {
            b'X' => "BOOL",
            b'B' => "BYTE",
            b'W' => "WORD",
            b'D' => "DWORD",
            _ => "LWORD",
        }
    }

    fn span(&self) -> (std::ops::Range<u64>, u8) {
        let (width, mask) = match self.size {
            b'X' => (1, 1 << self.bit),
            b'B' => (1, 255),
            b'W' => (2, 255),
            b'D' => (4, 255),
            _ => (8, 255),
        };
        let start = self.index * width;
        (start..start + width, mask)
    }

    // Only %M has overlapping sizes. Two different bits may share a byte.
    pub(crate) fn claim(&self, bytes: &mut HashMap<u64, u8>) -> Option<()> {
        if self.key.starts_with("%M") {
            let (range, mask) = self.span();
            for byte in range {
                let used = bytes.entry(byte).or_default();
                if *used & mask != 0 {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("'{}' shares memory with another direct address", self.key)
                    });
                    return None;
                }
                *used |= mask;
            }
        }
        Some(())
    }
}

struct Slot {
    name: String,
    owner: Option<usize>,
}

#[derive(Default)]
struct Bindings {
    points: HashMap<String, Slot>,
    bytes: HashMap<u64, u8>,
    inputs: HashSet<(Option<usize>, String)>,
    names: HashSet<String>,
    generated: Vec<(String, Address)>,
    counter: usize,
}

impl Bindings {
    fn implicit(&mut self, address: Address) -> Option<()> {
        address.claim(&mut self.bytes)?;
        let name = loop {
            self.counter += 1;
            let name = format!("OIP_IO_{}", self.counter);
            if !self.names.contains(&name) {
                break name;
            }
        };
        self.points.insert(
            address.key.clone(),
            Slot {
                name: name.clone(),
                owner: None,
            },
        );
        self.generated.push((name, address));
        Some(())
    }
}

fn blank(text: &mut [u16]) {
    for c in text {
        if *c != 10 && *c != 13 {
            *c = 32;
        }
    }
}

// An incomplete point stays an ordinary variable unless VAR_CONFIG
// supplies an address for its instance. Preserve all source positions.
pub(crate) fn unbound(source: &[u16], tokens: &[u32]) -> Option<Vec<u16>> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    let mut declarations = 0usize;
    let mut text = None;
    for (i, &[kind, _, end, ..]) in rows.iter().enumerate() {
        if kind == lexer::KW {
            match word(source, tokens, i)?.as_str() {
                "VAR" | "VAR_GLOBAL" | "VAR_INPUT" | "VAR_OUTPUT" | "STRUCT" => declarations += 1,
                "END_STRUCT" | "END_VAR" => declarations = declarations.saturating_sub(1),
                _ => {}
            }
        } else if kind == ADDR && source[end as usize - 1] == b'*' as u16 {
            if declarations == 0
                || i < 3
                || rows[i - 2][0] != IDENT
                || word(source, tokens, i - 1)? != "AT"
                || word(source, tokens, i + 1)? != ":"
                || !matches!(
                    word(source, tokens, i - 3)?.as_str(),
                    "VAR" | "VAR_GLOBAL" | "VAR_INPUT" | "VAR_OUTPUT" | "STRUCT" | ";"
                )
            {
                return None;
            }
            match word(source, tokens, i)?.as_bytes() {
                [b'%', b'I' | b'Q' | b'M', b'*']
                | [
                    b'%',
                    b'I' | b'Q' | b'M',
                    b'X' | b'B' | b'W' | b'D' | b'L',
                    b'*',
                ] => {}
                _ => return None,
            }
            let output = text.get_or_insert_with(|| source.to_vec());
            blank(&mut output[rows[i - 1][1] as usize..end as usize]);
        }
    }
    text
}

pub(crate) fn expand(source: &[u16], tokens: &[u32]) -> Option<(Vec<u16>, Vec<String>)> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    if rows.last()?[0] != EOF {
        return None;
    }
    // Keep every span stable while the ordinary parser resolves sections,
    // scopes and variable types. Remove only AT followed by an address.
    let mut stripped = source.to_vec();
    let mut clean = Vec::with_capacity(tokens.len());
    let mut declarations = HashMap::new();
    let mut io = Bindings::default();
    let mut i = 0;
    while i < rows.len() {
        let [kind, start, ..] = rows[i];
        if kind == IDENT {
            let name = word(source, tokens, i)?;
            if name.starts_with("OIP_IO_") {
                io.names.insert(name);
            } else if name == "AT" && rows.get(i + 1)?[0] == ADDR {
                if i < 2
                    || rows[i - 1][0] != IDENT
                    || !matches!(
                        word(source, tokens, i - 2)?.as_str(),
                        "VAR" | "VAR_GLOBAL" | "RETAIN" | "NON_RETAIN" | ";"
                    )
                    || word(source, tokens, i + 2)? != ":"
                {
                    return None;
                }
                let address = Address::parse(&word(source, tokens, i + 1)?)?;
                declarations.insert(clean.len() / STRIDE - 1, address);
                blank(&mut stripped[start as usize..rows[i + 1][2] as usize]);
                i += 2;
                continue;
            }
        }
        clean.extend(rows[i]);
        i += 1;
    }

    let rows = clean.as_chunks::<STRIDE>().0;
    let mut tree = Vec::new();
    parser::parse(&stripped, &clean, &mut tree, None);
    let Some(unit) = source::parse(&stripped, &clean, &tree) else {
        if declarations.values().any(|a| a.key.starts_with("%I")) {
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                "cannot pass read-only input to VAR_IN_OUT".into()
            });
        }
        return None;
    };
    let programs = || std::iter::once(&unit.main).chain(&unit.others);
    let groups = std::iter::once((None, &unit.globals))
        .chain(programs().enumerate().map(|(i, p)| (Some(i), &p.vars)));
    let mut locations = HashMap::new();
    for (owner, vars) in groups {
        for var in vars {
            let Some(address) = declarations.remove(&var.name) else {
                continue;
            };
            let Ty::Scalar(ty) = var.ty else { return None };
            if !address.fits(ty) {
                return None;
            }
            if let Some(index) = owner {
                if var.section != source::LOCAL
                    || unit.config.as_ref().is_some_and(|c| {
                        c.instances
                            .iter()
                            .filter(|p| p.program == index)
                            .nth(1)
                            .is_some()
                    })
                {
                    return None;
                }
            } else if !matches!(var.section, source::GLOBAL | source::TAG) {
                return None;
            }
            let name = word(source, &clean, var.name)?;
            if address.key.starts_with("%I") {
                io.inputs.insert((owner, name.clone()));
            }
            address.claim(&mut io.bytes)?;
            if io
                .points
                .insert(address.key.clone(), Slot { name, owner })
                .is_some()
            {
                return None;
            }
            locations.insert(var.name, address.key);
        }
    }
    // Includes AT declarations in a function block or a non-declaration.
    if !declarations.is_empty() {
        return None;
    }

    let mut replacements = HashMap::new();
    if let Some(config) = &unit.config {
        let triggers = config
            .tasks
            .iter()
            .filter_map(|t| t.trigger.as_ref().map(|p| (p, false, false)));
        let wires = config
            .instances
            .iter()
            .flat_map(|p| &p.connections)
            .map(|c| (&c.value, c.output, c.alias.is_some()));
        for (path, write, alias) in triggers.chain(wires) {
            let source::Endpoint::Path(at, None) = *path else {
                continue;
            };
            if rows[at][0] != ADDR {
                if (write || alias) && io.inputs.contains(&(None, word(source, &clean, at)?)) {
                    return None;
                }
                continue;
            }
            let address = Address::parse(&word(source, &clean, at)?)?;
            if alias || (write && address.key.starts_with("%I")) {
                crate::diagnostics::record_tok(&clean, at, true, || {
                    if alias {
                        "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                    } else {
                        format!("'{}' is read-only", address.key)
                    }
                });
                return None;
            }
            let key = address.key.clone();
            if !io.points.contains_key(&key) {
                io.implicit(address)?;
            }
            if io.points.get(&key)?.owner.is_some() {
                return None;
            }
            replacements.insert(at, key);
        }
    }
    // An IN_OUT actual is written through even though a named binding
    // uses :=. Check it before replacing a direct point with a global.
    let mut pins = HashMap::new();
    for block in &unit.blocks {
        let mut names = HashSet::new();
        let mut positions = HashSet::new();
        for (position, pin) in block
            .vars
            .iter()
            .filter(|v| matches!(v.section, 1 | source::INOUT))
            .enumerate()
        {
            if pin.section == source::INOUT {
                names.insert(word(source, &clean, pin.name)?);
                positions.insert(position);
            }
        }
        if !names.is_empty() {
            pins.insert(word(source, &clean, block.name?)?, (names, positions));
        }
    }
    let callers = |vars: &[source::Var]| {
        let mut out = HashMap::new();
        for v in vars {
            if let Ty::Block(at) = v.ty
                && let Some(signature) = pins.get(&word(source, &clean, at)?)
            {
                out.insert(word(source, &clean, v.name)?, signature);
            }
        }
        Some(out)
    };
    let global_calls = callers(&unit.globals)?;
    for (owner, pou) in programs().chain(&unit.blocks).enumerate() {
        let local: HashSet<_> = pou
            .vars
            .iter()
            .filter(|v| v.section != source::EXTERNAL)
            .map(|v| word(source, &clean, v.name))
            .collect::<Option<_>>()?;
        let calls = callers(&pou.vars)?;
        for &start in &pou.body {
            let end = tree[(tree[start] & !FLAGS) as usize] as usize;
            let mut arguments = Vec::new();
            let mut destination = None;
            for n in start..end {
                if rows[n][0] == lexer::OP {
                    let token = word(source, &clean, n)?;
                    match token.as_str() {
                        "(" => {
                            let signature = if n > start && rows[n - 1][0] == IDENT {
                                let caller = word(source, &clean, n - 1)?;
                                if local.contains(&caller) {
                                    calls.get(&caller)
                                } else {
                                    global_calls.get(&caller)
                                }
                            } else {
                                None
                            };
                            arguments.push(signature.map(|&pins| (pins, 0usize)));
                        }
                        "," => {
                            if let Some(Some((_, position))) = arguments.last_mut() {
                                *position += 1;
                            }
                        }
                        ")" => {
                            arguments.pop()?;
                        }
                        _ => {}
                    }
                    let mut actual = if token == "=>" {
                        Some(n + 1)
                    } else if matches!(token.as_str(), "(" | ",")
                        && let Some(Some(((names, positions), position))) = arguments.last()
                    {
                        if rows.get(n + 1)?[0] == IDENT && word(source, &clean, n + 2)? == ":=" {
                            names
                                .contains(&word(source, &clean, n + 1)?)
                                .then_some(n + 3)
                        } else {
                            positions.contains(position).then_some(n + 1)
                        }
                    } else {
                        None
                    };
                    if let Some(at) = &mut actual {
                        while word(source, &clean, *at)? == "(" {
                            *at += 1;
                        }
                        destination = Some(*at);
                    }
                }
                let writing = destination == Some(n);
                if writing && rows[n][0] == IDENT {
                    let name = word(source, &clean, n)?;
                    let key = local.contains(&name).then_some(owner);
                    if io.inputs.contains(&(key, name)) {
                        crate::diagnostics::record_tok(&clean, n, false, || {
                            "cannot pass read-only input to VAR_IN_OUT".into()
                        });
                        return None;
                    }
                }
                if rows[n][0] != ADDR {
                    continue;
                }
                let address = Address::parse(&word(source, &clean, n)?)?;
                let next = word(source, &clean, n + 1)?;
                let bit = next == "."
                    && ["OIP_FN_BIT_", "OIP_FN_SLICE_"]
                        .iter()
                        .any(|p| word(source, &clean, n + 2).is_some_and(|v| v.starts_with(p)));
                if (next == "."
                    && (!bit
                        || address.key.starts_with("%I") && word(source, &clean, n + 3)? == ":="))
                    || matches!(next.as_str(), "[" | "^" | "(")
                    || (address.key.starts_with("%I") && (writing || next == ":="))
                {
                    return None;
                }
                let key = address.key.clone();
                if !io.points.contains_key(&key) {
                    io.implicit(address)?;
                }
                let slot = io.points.get(&key)?;
                match slot.owner {
                    Some(scope) if scope != owner => return None,
                    None if local.contains(&slot.name) => return None,
                    _ => {}
                }
                replacements.insert(n, key);
            }
        }
    }

    let mut insert = 0;
    while word(source, &clean, insert)? == "VAR_GLOBAL" {
        while word(source, &clean, insert)? != "END_VAR" {
            insert += 1;
        }
        insert += 1;
    }
    let mut out = Vec::new();
    let mut metadata = Vec::new();
    let mut cursor = 0;
    for (n, &[kind, from, to, ..]) in rows.iter().enumerate() {
        let from = from as usize;
        if n == insert && !io.generated.is_empty() {
            out.extend_from_slice(&stripped[cursor..from]);
            cursor = from;
            out.extend("\nVAR_GLOBAL\n".encode_utf16());
            for (name, address) in &io.generated {
                metadata.push(format!("@{}:!{}", out.len(), address.key));
                out.extend(format!("{name} : {};\n", address.default_type()).encode_utf16());
            }
            out.extend("END_VAR\n".encode_utf16());
        }
        if let Some(location) = locations.get(&n) {
            metadata.push(format!("@{}:{location}", out.len() + from - cursor));
        }
        if kind == ADDR {
            let name = &io.points.get(replacements.get(&n)?)?.name;
            out.extend_from_slice(&stripped[cursor..from]);
            out.extend(format!(" {name} ").encode_utf16());
            cursor = to as usize;
        }
        if out.len() > MAX_DOCUMENT {
            return None;
        }
    }
    out.extend_from_slice(&stripped[cursor..]);
    (out.len() <= MAX_DOCUMENT).then_some((out, metadata))
}

// AT binds a single named scalar. Preserve its identity through named
// type resolution, then check the actual base type and overlaps once.
pub(crate) fn aggregates(source: &[u16], tokens: &[u32]) -> Option<(Vec<u16>, Vec<String>)> {
    let mut text = source.to_vec();
    let rows = tokens.as_chunks::<STRIDE>().0;
    let key = |i| word(source, tokens, i);
    let mut locations = HashMap::new();
    let mut owner = String::new();
    let mut section = String::new();
    for (i, r) in rows.iter().enumerate() {
        match key(i)?.as_str() {
            "PROGRAM" | "FUNCTION_BLOCK" if rows.get(i + 1)?[0] == IDENT => owner = key(i + 1)?,
            "END_PROGRAM" | "END_FUNCTION_BLOCK" => owner.clear(),
            "VAR" | "VAR_GLOBAL" => section = key(i)?,
            "END_VAR" => section.clear(),
            _ => {}
        }
        if r[0] != ADDR {
            continue;
        }
        if i < 3
            || key(i - 1)? != "AT"
            || key(i + 1)? != ":"
            || rows[i - 2][0] != IDENT
            || section.is_empty()
            || !matches!(
                key(i - 3)?.as_str(),
                "VAR" | "VAR_GLOBAL" | "RETAIN" | "NON_RETAIN" | ";"
            )
        {
            if i > 0 && matches!(key(i - 1).as_deref(), Some("=>" | ":=")) {
                crate::diagnostics::record_tok(tokens, i, true, || {
                    format!(
                        "direct address '{}' only accepts an elementary type",
                        key(i).unwrap_or_default()
                    )
                });
            }
            return None;
        }
        if locations
            .insert((owner.clone(), key(i - 2)?), key(i)?)
            .is_some()
        {
            return None;
        }
        blank(text.get_mut(rows[i - 1][1] as usize..r[2] as usize)?);
    }
    let (folded, mut metadata) = crate::aggregate_source::expand(&String::from_utf16(&text).ok()?)?;
    let source = folded.encode_utf16().collect::<Vec<_>>();
    let mut tokens = vec![];
    lexer::lex(&source, &mut tokens);
    let rows = tokens.as_chunks::<STRIDE>().0;
    let key = |i| word(&source, &tokens, i);
    let mut cursor = 0;
    text.clear();
    owner.clear();
    for (i, r) in rows.iter().enumerate() {
        let name = key(i)?;
        match name.as_str() {
            "PROGRAM" | "FUNCTION_BLOCK" if rows.get(i + 1)?[0] == IDENT => owner = key(i + 1)?,
            "END_PROGRAM" | "END_FUNCTION_BLOCK" => owner.clear(),
            _ => {}
        }
        if r[0] == IDENT
            && key(i + 1)? == ":"
            && let Some(addr) = locations.remove(&(owner.clone(), name))
        {
            text.extend_from_slice(&source[cursor..r[2] as usize]);
            text.extend(format!(" AT {addr} ").encode_utf16());
            cursor = r[2] as usize;
        }
    }
    if !locations.is_empty() {
        return None;
    }
    text.extend_from_slice(&source[cursor..]);
    lexer::lex(&text, &mut tokens);
    let (text, extra) = expand(&text, &tokens)?;
    metadata.extend(extra);
    Some((text, metadata))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prepared(text: &str) -> Option<(String, Vec<String>)> {
        let source: Vec<u16> = text.encode_utf16().collect();
        let mut tokens = Vec::new();
        lexer::lex(&source, &mut tokens);
        let (text, names) = expand(&source, &tokens)?;
        crate::Compiler::default().compile(&text)?;
        Some((String::from_utf16(&text).unwrap(), names))
    }

    #[test]
    fn incomplete_declarations_do_not_allocate_direct_points() {
        let text = "TYPE Pins : STRUCT Eye AT %I* : BOOL; END_STRUCT END_TYPE
            FUNCTION_BLOCK F VAR x AT %Q* : BOOL; END_VAR END_FUNCTION_BLOCK
            VAR start AT %iX* : BOOL; END_VAR";
        let source: Vec<_> = text.encode_utf16().collect();
        let mut tokens = Vec::new();
        lexer::lex(&source, &mut tokens);
        let stripped = unbound(&source, &tokens).unwrap();
        assert_eq!(stripped.len(), source.len());
        assert!(!stripped.contains(&(b'%' as u16)));
        lexer::lex(&stripped, &mut tokens);
        assert!(unbound(&stripped, &tokens).is_none());
    }

    #[test]
    fn compiles_named_and_implicit_points_in_the_source_pipeline() {
        for src in [
            "VAR Eye AT %IX0.0 : BOOL; Run AT %QX0.0 : BOOL; END_VAR Run := NOT Eye;",
            "VAR Count AT %IW2:INT; Shown AT %QW0:INT; Raw AT %IB1:USINT; Doubled AT %QB1:USINT;
                 Level AT %ID0:DINT; Sum AT %QD0:DINT; END_VAR
             Shown := Count * 2; Doubled := Raw * 2; Sum := Level + 1;",
            "%QX0.1 := %i00.0; %QX0.2 := NOT %IX0.0;",
            "VAR_GLOBAL Horn AT %QX1.0:BOOL; END_VAR VAR b:BOOL; END_VAR %q1.0 := b;",
        ] {
            let text: Vec<_> = src.encode_utf16().collect();
            assert!(crate::Compiler::default().compile(&text).is_some(), "{src}");
        }
    }

    #[test]
    fn preserves_declaration_spans_and_reuses_named_addresses() {
        let text =
            "(* named *) VAR Count AT %iw01 : INT; Shown AT %QW1 : INT; END_VAR %QW1 := %IW1*2;";
        let (lowered, aliases) = prepared(text).unwrap();
        assert_eq!(
            aliases,
            [
                format!("@{}:%IW1", text.find("Count").unwrap()),
                format!("@{}:%QW1", text.find("Shown").unwrap())
            ]
        );
        assert!(lowered.ends_with(" SHOWN  :=  COUNT *2;"));
        assert!(!lowered.contains("VAR_GLOBAL"));
    }

    #[test]
    fn allocates_one_global_per_implicit_point_across_pous() {
        let text = "FUNCTION_BLOCK Edge VAR r : R_TRIG; END_VAR r(CLK := %i00.0, Q => %QX1.2); END_FUNCTION_BLOCK
            VAR f : Edge; OIP_IO_1 : BOOL; END_VAR f(); OIP_IO_1 := %ix0.0;";
        let (st, names) = prepared(text).unwrap();
        assert_eq!(
            names,
            [
                format!("@{}:!%IX0.0", st.find("OIP_IO_2").unwrap()),
                format!("@{}:!%QX1.2", st.find("OIP_IO_3").unwrap())
            ]
        );
        assert_eq!(st.matches("OIP_IO_2").count(), 3);
    }

    #[test]
    fn canonicalizes_bit_and_memory_locations_and_preserves_initial_values() {
        let text = "VAR lamp AT %q01.03 : BOOL := TRUE; a AT %MX08.1 : BOOL; b AT %MX8.2 : BOOL;
            count AT %MW0 : INT; sum AT %MD1 : DINT; END_VAR
            a := lamp; b := a; count := count + 1; sum := sum + 10;";
        let (st, names) = prepared(text).unwrap();
        assert!(names[0].ends_with(":%QX1.3"));
        assert!(names[1].ends_with(":%MX8.1"));
        assert!(st.contains("BOOL := TRUE;"));
    }

    #[test]
    fn rejects_aliases_to_an_input_at_every_argument_position() {
        let prefix = "FUNCTION_BLOCK Gate VAR_INPUT enable:BOOL; END_VAR
            VAR_IN_OUT signal:BOOL; END_VAR signal:=enable; END_FUNCTION_BLOCK
            VAR gate1:Gate; inputBit AT %IX0.0:BOOL; END_VAR ";
        for actual in ["%IX0.0", "inputBit", "%IX0.1"] {
            for args in [
                format!("TRUE,{actual}"),
                format!("enable:=TRUE,signal:={actual}"),
                format!("signal:={actual},enable:=TRUE"),
            ] {
                assert!(
                    prepared(&format!("{prefix} gate1({args});")).is_none(),
                    "{args}"
                );
            }
        }
        assert!(prepared(&format!("{prefix} gate1(enable:=%IX0.0,signal:=%QX0.0);")).is_some());
    }

    #[test]
    fn refuses_conflicts_bad_types_read_only_writes_and_hidden_points() {
        for src in [
            "VAR a AT %IW0 : BOOL; END_VAR",
            "VAR a AT %QX0.0 : BOOL; b AT %q00.0 : BOOL; END_VAR",
            "VAR a, b AT %QX0.1 : BOOL; END_VAR",
            "VAR_INPUT a AT %IX0.0 : BOOL; END_VAR",
            "FUNCTION_BLOCK F VAR a AT %QX0.0 : BOOL; END_VAR END_FUNCTION_BLOCK",
            "VAR w AT %MW0 : INT; b AT %MX1.2 : BOOL; END_VAR",
            "VAR g AT %MD0 : REAL; END_VAR %MW1 := 1;",
            "VAR a AT %IX3 : BOOL; END_VAR",
            "VAR a AT %IX0.9 : BOOL; END_VAR",
            "VAR a AT %QD9007199254740992 : REAL; END_VAR",
            "VAR_GLOBAL a AT %IX0.1 : BOOL; END_VAR VAR a:BOOL; END_VAR a := %IX0.1;",
            "%IX0.0 := FALSE;",
            "VAR rise : R_TRIG; END_VAR rise(CLK := FALSE, Q => %IX0.1);",
            "VAR rise : R_TRIG; x AT %IX0.1 : BOOL; END_VAR rise(Q => x);",
        ] {
            assert!(prepared(src).is_none(), "{src}");
        }
    }
}

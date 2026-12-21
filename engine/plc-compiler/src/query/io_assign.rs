//! I/O address planning, CSV I/O list parsing, and ST located-variable rewriting.
use super::json::{JsonOut, JsonVal};
use super::structure::{
    CleanTokens, eq_str_ci, is_keyword_upper, is_valid_ident, line_start_u16, u16_str,
};
use crate::lexer::{ADDR, IDENT, KW, eq_ascii};
use std::collections::{HashMap, HashSet};

const FIRST_BIT: u64 = 0;
const FIRST_REGISTER: u64 = 0;
const FIRST_DOUBLE_REGISTER: u64 = 100;
const UNREADABLE: &str =
    "the program's declarations could not be read: fix the errors in the PLC panel first";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IoArea {
    I,
    Q,
    M,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IoSize {
    X,
    B,
    W,
    D,
    L,
}

impl IoArea {
    fn ch(self) -> char {
        match self {
            IoArea::I => 'I',
            IoArea::Q => 'Q',
            IoArea::M => 'M',
        }
    }
}

impl IoSize {
    fn ch(self) -> char {
        match self {
            IoSize::X => 'X',
            IoSize::B => 'B',
            IoSize::W => 'W',
            IoSize::D => 'D',
            IoSize::L => 'L',
        }
    }

    fn word(self) -> &'static str {
        match self {
            IoSize::X => "bit",
            IoSize::B => "byte",
            IoSize::W => "word",
            IoSize::D => "double-word",
            IoSize::L => "long-word",
        }
    }

    fn types(self) -> &'static [&'static str] {
        match self {
            IoSize::X => &["BOOL"],
            IoSize::B => &["BYTE", "SINT", "USINT"],
            IoSize::W => &["INT", "UINT", "WORD"],
            IoSize::D => &["DINT", "UDINT", "DWORD", "REAL"],
            IoSize::L => &["LINT", "ULINT", "LWORD", "LREAL"],
        }
    }
}

struct DirectAddr {
    area: IoArea,
    size: IoSize,
    fields: Vec<u64>,
    text: String,
}

fn parse_direct_address(raw: &str) -> Result<DirectAddr, String> {
    let s = raw.trim();
    let b = s.as_bytes();
    // Incomplete: %[IQM][XBWDL]?*
    if (b.len() == 3 || b.len() == 4)
        && b[0] == b'%'
        && matches!(b[1].to_ascii_uppercase(), b'I' | b'Q' | b'M')
        && *b.last().unwrap() == b'*'
        && (b.len() == 3 || matches!(b[2].to_ascii_uppercase(), b'X' | b'B' | b'W' | b'D' | b'L'))
    {
        return Err(format!(
            "{s} is an incomplete address, which only a VAR_CONFIG can complete. Write the full address here"
        ));
    }
    // Check S7 %DBn.DB...
    if b.len() >= 6 && b[0] == b'%' && b[1..3].eq_ignore_ascii_case(b"DB") {
        let rest = &s[3..];
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0
            && rest.as_bytes().get(digits..digits + 3).is_some_and(|x| x.eq_ignore_ascii_case(b".DB"))
        {
            return Err(format!(
                "'{s}' is a data block address, which is written without the %: {} (an S7 link carries it)",
                &s[1..]
            ));
        }
    }
    let bad_shape = || {
        Err(format!(
            "'{s}' is not a direct address; one reads like %IX0.0 (input bit), %QX0.0 (output bit) or %IW0 (input word)"
        ))
    };
    if b.len() < 3 || b[0] != b'%' {
        return bad_shape();
    }
    let area = match b[1].to_ascii_uppercase() {
        b'I' => IoArea::I,
        b'Q' => IoArea::Q,
        b'M' => IoArea::M,
        _ => return bad_shape(),
    };
    let mut pos = 2;
    let size = match b.get(pos).map(u8::to_ascii_uppercase) {
        Some(b'X') => {
            pos += 1;
            IoSize::X
        }
        Some(b'B') => {
            pos += 1;
            IoSize::B
        }
        Some(b'W') => {
            pos += 1;
            IoSize::W
        }
        Some(b'D') => {
            pos += 1;
            IoSize::D
        }
        Some(b'L') => {
            pos += 1;
            IoSize::L
        }
        _ => IoSize::X,
    };
    let num_part = &s[pos..];
    if num_part.is_empty() {
        return bad_shape();
    }
    let mut fields = Vec::new();
    for seg in num_part.split('.') {
        if seg.is_empty() || !seg.bytes().all(|c| c.is_ascii_digit()) {
            return bad_shape();
        }
        let Ok(v) = seg.parse::<u64>() else {
            return Err(format!("'{s}' has a number too large to address"));
        };
        if v > 9_007_199_254_740_991 {
            return Err(format!("'{s}' has a number too large to address"));
        }
        fields.push(v);
    }
    if size == IoSize::X {
        if fields.len() != 2 {
            let reason = if fields.len() == 1 {
                "no bit"
            } else {
                "more than two levels"
            };
            return Err(format!(
                "a bit address is byte.bit, like %{}X0.3; '{s}' has {reason}",
                area.ch()
            ));
        }
        if fields[1] > 7 {
            return Err(format!(
                "bit {} does not exist in a byte (0-7): '{s}'",
                fields[1]
            ));
        }
    } else if fields.len() != 1 {
        return Err(format!(
            "a {} address is one number, like %{}{}4; '{s}' has {}",
            size.word(),
            area.ch(),
            size.ch(),
            fields.len()
        ));
    }
    let text = if size == IoSize::X {
        format!("%{}X{}.{}", area.ch(), fields[0], fields[1])
    } else {
        format!("%{}{}{}", area.ch(), size.ch(), fields[0])
    };
    Ok(DirectAddr {
        area,
        size,
        fields,
        text,
    })
}

fn canonical_address(raw: &str) -> Option<String> {
    parse_direct_address(raw).ok().map(|a| a.text)
}

#[derive(Debug, Clone, Copy)]
enum IoTarget {
    ModbusServer,
    RegisterImage { input: u64, output: u64 },
}

impl IoTarget {
    fn from_json(v: Option<&JsonVal>) -> Self {
        if let Some(obj) = v
            && obj.get_str("kind") == Some("register-image")
        {
            let base = obj.get("base");
            let input = base
                .and_then(|b| b.get("input"))
                .and_then(JsonVal::as_f64)
                .unwrap_or(0.0) as u64;
            let output = base
                .and_then(|b| b.get("output"))
                .and_then(JsonVal::as_f64)
                .unwrap_or(0.0) as u64;
            return IoTarget::RegisterImage { input, output };
        }
        IoTarget::ModbusServer
    }
}

struct ModbusPoint {
    is_input: bool,
    is_bit: bool,
    address: u64,
    words: u64,
}

fn modbus_point_for(address: &str) -> Result<ModbusPoint, String> {
    let a = parse_direct_address(address)?;
    if a.area == IoArea::M {
        return Err(format!(
            "{} is a memory address; only inputs (%I) and outputs (%Q) travel over Modbus",
            a.text
        ));
    }
    let is_input = a.area == IoArea::I;
    match a.size {
        IoSize::X => {
            let bit = a.fields[0].saturating_mul(8).saturating_add(a.fields[1]);
            if bit > 65535 {
                return Err(format!(
                    "{} is bit {bit}, past the last Modbus bit (65535)",
                    a.text
                ));
            }
            Ok(ModbusPoint {
                is_input,
                is_bit: true,
                address: bit,
                words: 1,
            })
        }
        IoSize::W => {
            if a.fields[0] > 65535 {
                return Err(format!(
                    "{} is past the last Modbus register (65535)",
                    a.text
                ));
            }
            Ok(ModbusPoint {
                is_input,
                is_bit: false,
                address: a.fields[0],
                words: 1,
            })
        }
        IoSize::D => {
            let first = a.fields[0].saturating_mul(2);
            if first.saturating_add(1) > 65535 {
                return Err(format!(
                    "{} is past the last Modbus register (65535)",
                    a.text
                ));
            }
            Ok(ModbusPoint {
                is_input,
                is_bit: false,
                address: first,
                words: 2,
            })
        }
        _ => Err(format!(
            "{} is a {} address; bits (%IX), words (%IW) and double words (%ID) travel over Modbus, a {} does not",
            a.text,
            a.size.word(),
            a.size.word()
        )),
    }
}

struct RegImagePoint {
    is_input: bool,
    register: u64,
    bit: Option<u64>,
    words: u64,
}

fn register_image_point_for(
    address: &str,
    base_in: u64,
    base_out: u64,
) -> Result<RegImagePoint, String> {
    let a = parse_direct_address(address)?;
    if a.area == IoArea::M {
        return Err(format!(
            "{} is a memory address; only inputs (%I) and outputs (%Q) travel to a PLC",
            a.text
        ));
    }
    if !matches!(a.size, IoSize::X | IoSize::W | IoSize::D) {
        return Err(format!(
            "{} is a {} address; bits, words and double words travel this way, a {} does not",
            a.text,
            a.size.word(),
            a.size.word()
        ));
    }
    let is_input = a.area == IoArea::I;
    let word = match a.size {
        IoSize::X => a.fields[0] >> 1,
        IoSize::W => a.fields[0],
        IoSize::D => a.fields[0].saturating_mul(2),
        _ => 0,
    };
    let words = if a.size == IoSize::D { 2 } else { 1 };
    let first = if is_input { base_in } else { base_out };
    if word < first {
        return Err(format!(
            "{} is below the server device's first register (%{}W{first})",
            a.text,
            a.area.ch()
        ));
    }
    let register = word - first;
    if register + words - 1 > 65535 {
        return Err(format!(
            "{} is past the last Modbus register (65535)",
            a.text
        ));
    }
    let bit = if a.size == IoSize::X {
        Some((a.fields[0] & 1) * 8 + a.fields[1])
    } else {
        None
    };
    Ok(RegImagePoint {
        is_input,
        register,
        bit,
        words,
    })
}

fn address_problem(raw: &str, dir_in: bool, st_type: Option<&str>) -> Option<String> {
    let a = match parse_direct_address(raw) {
        Ok(a) => a,
        Err(e) => return Some(e),
    };
    if a.area == IoArea::M {
        return Some(format!(
            "{} is a memory address, and only inputs (%I) and outputs (%Q) are carried between the scene and the PLC",
            a.text
        ));
    }
    if a.size == IoSize::L {
        return Some(format!(
            "{} is a 64-bit address. Scene wiring carries bit, byte, word and double-word addresses only",
            a.text
        ));
    }
    if !dir_in && a.area != IoArea::I {
        let suggested = format!("%I{}", &a.text[2..]);
        return Some(format!(
            "this part publishes the value, so it is the PLC's input: an %I address ({suggested}), not {}",
            a.text
        ));
    }
    if dir_in && a.area != IoArea::Q {
        let suggested = format!("%Q{}", &a.text[2..]);
        return Some(format!(
            "this part is driven by the value, so it is the PLC's output: a %Q address ({suggested}), not {}",
            a.text
        ));
    }
    if let Some(st) = st_type {
        if st == "STRING" {
            return Some(format!(
                "the value is text, which has no direct address: wire it to a STRING variable by its name, not to {}",
                a.text
            ));
        }
        let ok = match st {
            "BOOL" => a.size == IoSize::X,
            "INT" => matches!(a.size, IoSize::B | IoSize::W | IoSize::D),
            "DINT" | "REAL" => a.size == IoSize::D,
            _ => true,
        };
        if !ok {
            let hint = match st {
                "BOOL" => "a bit, like %IX0.0",
                "REAL" | "DINT" => "a double word, like %ID0",
                _ => "a byte, word or double word, like %IW0",
            };
            return Some(format!(
                "the value is {st}, which does not travel in the {} address {} ({hint})",
                a.size.word(),
                a.text
            ));
        }
    }
    None
}

fn link_problem(address: &str, target: IoTarget) -> Option<String> {
    match target {
        IoTarget::ModbusServer => modbus_point_for(address).err(),
        IoTarget::RegisterImage { input, output } => {
            register_image_point_for(address, input, output).err()
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HolderFrom {
    Program,
    Scene,
    List,
}

#[derive(Clone)]
struct Holder {
    name: String,
    from: HolderFrom,
    line: Option<usize>,
}

/// Compact cell key: bit 62 = is_input, bit 61 = is_bit_kind, bits 0..60 = index.
fn cell_key(is_input: bool, is_bit_kind: bool, index: u64) -> u64 {
    ((is_input as u64) << 62) | ((is_bit_kind as u64) << 61) | index
}

struct PointSpace {
    target: IoTarget,
    held: HashMap<u64, Holder>,
}

impl PointSpace {
    fn new(target: IoTarget) -> Self {
        Self {
            target,
            held: HashMap::new(),
        }
    }

    fn cell_range(&self, address: &str) -> Option<(bool, bool, u64, u64)> {
        match self.target {
            IoTarget::RegisterImage { input, output } => {
                let p = register_image_point_for(address, input, output).ok()?;
                let first = p.register * 16 + p.bit.unwrap_or(0);
                let count = if p.bit.is_some() { 1 } else { p.words * 16 };
                Some((p.is_input, true, first, count))
            }
            IoTarget::ModbusServer => {
                let p = modbus_point_for(address).ok()?;
                Some((p.is_input, p.is_bit, p.address, p.words))
            }
        }
    }

    fn clash(&self, address: &str, self_name: Option<&str>) -> Option<&Holder> {
        let (is_input, is_bit, first, count) = self.cell_range(address)?;
        for i in 0..count {
            if let Some(h) = self.held.get(&cell_key(is_input, is_bit, first + i)) {
                if self_name.is_none_or(|s| !eq_str_ci(&h.name, s)) {
                    return Some(h);
                }
            }
        }
        None
    }

    fn take(&mut self, address: &str, holder: Holder) {
        let Some((is_input, is_bit, first, count)) = self.cell_range(address) else {
            return;
        };
        for i in 0..count {
            self.held
                .insert(cell_key(is_input, is_bit, first + i), holder.clone());
        }
    }

    fn taken(&self, is_input: bool, is_bit: bool, index: u64) -> bool {
        self.held.contains_key(&cell_key(is_input, is_bit, index))
    }
}

// ── Reading controller VAR blocks ──────────────────────────────────────────

#[derive(Clone)]
struct TokRef {
    offset: usize,
    end: usize,
    line: u32,
    text: String,
    canonical: String,
}

struct DeclLine {
    names: Vec<TokRef>,
    at: Option<TokRef>,
    colon_off: usize,
    semi_off: usize,
    ty: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VarKind {
    Var,
    VarGlobal,
    VarInput,
    VarOutput,
}

impl VarKind {
    fn as_str(self) -> &'static str {
        match self {
            VarKind::Var => "VAR",
            VarKind::VarGlobal => "VAR_GLOBAL",
            VarKind::VarInput => "VAR_INPUT",
            VarKind::VarOutput => "VAR_OUTPUT",
        }
    }
}

struct VarBlock {
    kind: VarKind,
    header: String,
    constant: bool,
    open_off: usize,
    open_line: u32,
    close_off: usize,
    end_offset: usize,
    decls: Vec<DeclLine>,
}

struct ControllerDecls {
    blocks: Vec<VarBlock>,
    /// uppercased name -> (block_idx, decl_idx, name_idx)
    tags: HashMap<String, (usize, usize, usize)>,
    tag_order: Vec<String>,
    has_program: bool,
    top_level_at: Option<usize>,
    located: Vec<(String, String)>,
}

fn read_var_block(source: &[u16], toks: &CleanTokens, start: usize) -> Option<(VarBlock, usize)> {
    let open_row = toks.rows[start];
    let open_upper = toks.upper(source, start);
    let kind = match open_upper.as_str() {
        "VAR" => VarKind::Var,
        "VAR_GLOBAL" => VarKind::VarGlobal,
        "VAR_INPUT" => VarKind::VarInput,
        "VAR_OUTPUT" => VarKind::VarOutput,
        _ => return None,
    };
    let mut j = start + 1;
    let mut words = vec![open_upper];
    let mut constant = false;
    while j < toks.len() {
        let w = toks.upper(source, j);
        if w == "CONSTANT" {
            constant = true;
            words.push(w);
            j += 1;
        } else if matches!(w.as_str(), "RETAIN" | "NON_RETAIN" | "PERSISTENT") {
            words.push(w);
            j += 1;
        } else {
            break;
        }
    }
    let mut decls = Vec::new();
    while j < toks.len() && !toks.is_word(source, j, b"END_VAR") {
        let mut names = Vec::new();
        loop {
            if j >= toks.len() || toks.rows[j][0] != IDENT {
                return None;
            }
            let r = toks.rows[j];
            let text = u16_str(source, r[1] as usize, r[2] as usize);
            names.push(TokRef {
                offset: r[1] as usize,
                end: r[2] as usize,
                line: r[3],
                canonical: text.clone(),
                text,
            });
            j += 1;
            if !toks.is_op(source, j, b',') {
                break;
            }
            j += 1;
        }
        let mut at = None;
        if j + 1 < toks.len() && toks.is_word(source, j, b"AT") && toks.rows[j + 1][0] == ADDR {
            let r = toks.rows[j + 1];
            let raw = u16_str(source, r[1] as usize, r[2] as usize);
            let canon = super::canonical_addr_token(&raw).unwrap_or_else(|| raw.to_ascii_uppercase());
            at = Some(TokRef {
                offset: r[1] as usize,
                end: r[2] as usize,
                line: r[3],
                text: raw,
                canonical: canon,
            });
            j += 2;
        }
        if j >= toks.len() || !toks.is_op(source, j, b':') {
            return None;
        }
        let colon_off = toks.rows[j][1] as usize;
        j += 1;
        let ty = if j < toks.len() && matches!(toks.rows[j][0], KW | IDENT) {
            toks.upper(source, j)
        } else {
            String::new()
        };
        let mut depth = 0i32;
        while !(depth == 0 && toks.is_op(source, j, b';')) {
            if j >= toks.len() || toks.is_word(source, j, b"END_VAR") {
                return None;
            }
            if toks.is_op(source, j, b'(') || toks.is_op(source, j, b'[') {
                depth += 1;
            } else if toks.is_op(source, j, b')') || toks.is_op(source, j, b']') {
                depth -= 1;
            }
            j += 1;
        }
        let semi_off = toks.rows[j][1] as usize;
        j += 1;
        decls.push(DeclLine {
            names,
            at,
            colon_off,
            semi_off,
            ty,
        });
    }
    if j >= toks.len() || !toks.is_word(source, j, b"END_VAR") {
        return None;
    }
    let close_row = toks.rows[j];
    let mut end_offset = close_row[2] as usize;
    j += 1;
    if j < toks.len() && toks.is_op(source, j, b';') {
        end_offset = toks.rows[j][1] as usize + 1;
        j += 1;
    }
    Some((
        VarBlock {
            kind,
            header: words.join(" "),
            constant,
            open_off: open_row[1] as usize,
            open_line: open_row[3],
            close_off: close_row[1] as usize,
            end_offset,
            decls,
        },
        j,
    ))
}

fn read_controller_decls(source: &[u16]) -> Option<ControllerDecls> {
    let toks = CleanTokens::lex(source)?;
    let n = toks.len();
    let mut blocks = Vec::new();
    let mut has_program = false;
    let mut top_level_at: Option<usize> = None;
    let mut in_configuration = false;
    let mut i = 0;

    while i < n {
        let [kind, start, ..] = toks.rows[i];
        let w = toks.word(source, i);
        let declares = i + 1 < n && toks.rows[i + 1][0] == IDENT;
        let is_var_global = matches!(kind, KW | IDENT) && eq_ascii(w, b"VAR_GLOBAL");
        let is_top_var = !in_configuration
            && matches!(kind, KW | IDENT)
            && (eq_ascii(w, b"VAR") || eq_ascii(w, b"VAR_INPUT") || eq_ascii(w, b"VAR_OUTPUT"));
        if is_var_global || is_top_var {
            let (block, next) = read_var_block(source, &toks, i)?;
            if !is_var_global && top_level_at.is_none() {
                top_level_at = Some(start as usize);
            }
            blocks.push(block);
            i = next;
            continue;
        }
        if in_configuration {
            if matches!(kind, KW | IDENT) && eq_ascii(w, b"END_CONFIGURATION") {
                in_configuration = false;
            }
            i += 1;
            continue;
        }
        if matches!(kind, KW | IDENT) && eq_ascii(w, b"CONFIGURATION") && declares {
            in_configuration = true;
            i += 1;
            continue;
        }
        let pou_end: Option<&[u8]> = if matches!(kind, KW | IDENT) && eq_ascii(w, b"PROGRAM") && declares {
            has_program = true;
            Some(b"END_PROGRAM")
        } else if kind == KW && eq_ascii(w, b"FUNCTION_BLOCK") {
            Some(b"END_FUNCTION_BLOCK")
        } else if kind == KW && eq_ascii(w, b"FUNCTION") {
            Some(b"END_FUNCTION")
        } else if kind == KW && eq_ascii(w, b"TYPE") {
            Some(b"END_TYPE")
        } else {
            None
        };
        if let Some(end_kw) = pou_end {
            while i < n && !toks.is_word(source, i, end_kw) {
                i += 1;
            }
            if i < n {
                i += 1;
            }
            if i < n && toks.is_op(source, i, b';') {
                i += 1;
            }
            continue;
        }
        if top_level_at.is_none() {
            top_level_at = Some(start as usize);
        }
        while i < n && !toks.is_op(source, i, b';') {
            i += 1;
        }
        if i < n {
            i += 1;
        }
    }

    let mut tags: HashMap<String, (usize, usize, usize)> = HashMap::new();
    let mut tag_order = Vec::new();
    for (bi, b) in blocks.iter().enumerate() {
        for (di, d) in b.decls.iter().enumerate() {
            for (ni, name) in d.names.iter().enumerate() {
                let k = name.text.to_ascii_uppercase();
                if !tags.contains_key(&k) {
                    tags.insert(k.clone(), (bi, di, ni));
                    tag_order.push(k);
                }
            }
        }
    }

    let mut located_seen = HashSet::new();
    let mut located = Vec::new();
    for idx in 0..n.saturating_sub(2) {
        if toks.rows[idx][0] == IDENT
            && toks.rows[idx + 1][0] == IDENT
            && toks.rows[idx + 2][0] == ADDR
            && eq_ascii(toks.word(source, idx + 1), b"AT")
        {
            let raw = toks.text(source, idx + 2);
            if let Some(canon) = super::canonical_addr_token(&raw)
                && located_seen.insert(canon.clone())
            {
                located.push((canon, toks.text(source, idx)));
            }
        }
    }
    for idx in 0..n {
        if toks.rows[idx][0] == ADDR {
            let raw = toks.text(source, idx);
            if let Some(canon) = canonical_address(&raw)
                && located_seen.insert(canon.clone())
            {
                located.push((canon.clone(), canon));
            }
        }
    }

    Some(ControllerDecls {
        blocks,
        tags,
        tag_order,
        has_program,
        top_level_at,
        located,
    })
}

// ── Planning ───────────────────────────────────────────────────────────────

#[derive(Clone)]
struct IoTagUse {
    name: String,
    dir_in: bool,
    length: Option<usize>,
    st_type: Option<String>,
}

struct NameUse {
    name: String,
    uses: Vec<IoTagUse>,
}

struct IoAssignment {
    name: String,
    address: String,
    ty: String,
}

struct IoSkip {
    name: String,
    reason: String,
}

fn read_uses(v: Option<&JsonVal>) -> Vec<IoTagUse> {
    let mut out = Vec::new();
    if let Some(arr) = v.and_then(JsonVal::as_arr) {
        for item in arr {
            let Some(name) = item.get_str("name") else {
                continue;
            };
            let dir_in = item.get_str("dir") == Some("in");
            let length = item.get("length").and_then(JsonVal::as_usize);
            let st_type = item.get_str("stType").map(str::to_owned);
            out.push(IoTagUse {
                name: name.to_owned(),
                dir_in,
                length,
                st_type,
            });
        }
    }
    out
}

fn group_uses(uses: &[IoTagUse]) -> (Vec<String>, HashMap<String, NameUse>, HashSet<String>) {
    let mut order = Vec::new();
    let mut by_name: HashMap<String, NameUse> = HashMap::new();
    let mut arrays = HashSet::new();
    for u in uses {
        let key = u.name.to_ascii_uppercase();
        if let Some(idx) = key.find('[') {
            arrays.insert(key[..idx].trim_end().to_owned());
        }
        if u.length.is_some_and(|l| l > 0) {
            arrays.insert(key.clone());
        }
        if let Some(entry) = by_name.get_mut(&key) {
            entry.uses.push(u.clone());
        } else {
            order.push(key.clone());
            by_name.insert(
                key,
                NameUse {
                    name: u.name.clone(),
                    uses: vec![u.clone()],
                },
            );
        }
    }
    (order, by_name, arrays)
}

fn array_problem(name: &str, arrays: &HashSet<String>) -> Option<String> {
    if name.contains('[') || name.contains(']') {
        return Some(format!(
            "{name} is an indexed PLC path. Keep it wired by name. AT requires a top-level scalar declaration"
        ));
    }
    if arrays.contains(&name.to_ascii_uppercase()) {
        return Some(format!(
            "{name} is an array binding. Wire the port to a matching PLC array by name"
        ));
    }
    None
}

fn type_fits_any_size(ty: &str) -> bool {
    [IoSize::X, IoSize::B, IoSize::W, IoSize::D, IoSize::L]
        .iter()
        .any(|s| s.types().contains(&ty))
}

fn unlocatable(
    name: &str,
    decls: &ControllerDecls,
    tag_ref: Option<(usize, usize, usize)>,
    uses: &[IoTagUse],
) -> Option<String> {
    if let Some(dot) = name.find('.') {
        return Some(format!(
            "{name} belongs to program {} or a nested value. Only top-level scalar variables can have an address",
            &name[..dot]
        ));
    }
    if tag_ref.is_none() && (!is_valid_ident(name) || is_keyword_upper(&name.to_ascii_uppercase()))
    {
        return Some(format!(
            "{name} cannot be declared as a scalar PLC identifier"
        ));
    }
    if let Some((bi, di, ni)) = tag_ref {
        let block = &decls.blocks[bi];
        let decl = &block.decls[di];
        let tname = &decl.names[ni].text;
        if block.constant {
            return Some(format!("{tname} is a constant, which cannot sit at an address"));
        }
        if !type_fits_any_size(&decl.ty) {
            let shown = if decl.ty.is_empty() {
                "not a plain type"
            } else {
                &decl.ty
            };
            return Some(format!(
                "{tname} is {shown}, and only a single bit or number can sit at an address"
            ));
        }
    }
    if let Some(first) = uses.first()
        && uses.iter().any(|u| u.dir_in != first.dir_in)
    {
        return Some(format!(
            "parts both publish and read {name}, and a PLC point carries a value one way: wire the reading part to an output of its own"
        ));
    }
    let first_type = uses.iter().find_map(|u| u.st_type.as_deref());
    if let Some(ft) = first_type
        && uses.iter().any(|u| u.st_type.as_deref().is_some_and(|t| t != ft))
    {
        let mut types = Vec::new();
        for u in uses {
            if let Some(t) = &u.st_type
                && !types.contains(t)
            {
                types.push(t.clone());
            }
        }
        return Some(format!(
            "the parts wired to {name} disagree on its type ({})",
            types.join(", ")
        ));
    }
    if let Some((bi, di, ni)) = tag_ref
        && let Some(st) = first_type
    {
        let decl = &decls.blocks[bi].decls[di];
        let tname = &decl.names[ni].text;
        if IoSize::D.types().contains(&decl.ty.as_str())
            && matches!(st, "DINT" | "INT" | "REAL")
            && (decl.ty == "REAL") != (st == "REAL")
        {
            return Some(format!(
                "{tname} is declared as {} and the part carries {st}. A double word must use the same integer or floating-point encoding on both sides",
                decl.ty
            ));
        }
    }
    None
}

fn part_problem(address: &str, uses: &[IoTagUse]) -> Option<String> {
    for u in uses {
        if let Some(why) = address_problem(address, u.dir_in, u.st_type.as_deref()) {
            return Some(why);
        }
    }
    None
}

fn type_for_size(size: IoSize, st_type: Option<&str>) -> &'static str {
    match size {
        IoSize::X => "BOOL",
        IoSize::W => "INT",
        IoSize::D => {
            if st_type == Some("REAL") {
                "REAL"
            } else {
                "DINT"
            }
        }
        _ => "SINT",
    }
}

fn write_plan_json(assignments: &[IoAssignment], skipped: &[IoSkip], out: &mut JsonOut) {
    out.raw("{\"assignments\":[");
    for (i, a) in assignments.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"name\":");
        out.str(&a.name);
        out.raw(",\"address\":");
        out.str(&a.address);
        out.raw(",\"type\":");
        out.str(&a.ty);
        out.ch('}');
    }
    out.raw("],\"skipped\":[");
    for (i, s) in skipped.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"name\":");
        out.str(&s.name);
        out.raw(",\"reason\":");
        out.str(&s.reason);
        out.ch('}');
    }
    out.raw("]}");
}

fn plan_assignment(source: &[u16], args: &JsonVal, out: &mut JsonOut) {
    let uses = read_uses(args.get("uses"));
    let target = IoTarget::from_json(args.get("target"));
    let (use_order, by_name, arrays) = group_uses(&uses);
    let Some(decls) = read_controller_decls(source) else {
        let skipped: Vec<IoSkip> = use_order
            .iter()
            .map(|k| IoSkip {
                name: by_name[k].name.clone(),
                reason: UNREADABLE.to_owned(),
            })
            .collect();
        write_plan_json(&[], &skipped, out);
        return;
    };
    let mut space = PointSpace::new(target);
    for (addr, name) in &decls.located {
        space.take(
            addr,
            Holder {
                name: name.clone(),
                from: HolderFrom::Program,
                line: None,
            },
        );
    }
    if let Some(arr) = args.get("sceneAddresses").and_then(JsonVal::as_arr) {
        for item in arr {
            if let Some(a) = item.as_str() {
                let addr = canonical_address(a).unwrap_or_else(|| a.to_owned());
                if space.clash(&addr, None).is_none() {
                    space.take(
                        &addr,
                        Holder {
                            name: addr.clone(),
                            from: HolderFrom::Scene,
                            line: None,
                        },
                    );
                }
            }
        }
    }

    // Declaration order first, then remaining scene uses.
    let mut order: Vec<(String, Vec<IoTagUse>)> = Vec::with_capacity(use_order.len());
    for key in &decls.tag_order {
        if let Some(u) = by_name.get(key) {
            let (bi, di, ni) = decls.tags[key];
            order.push((decls.blocks[bi].decls[di].names[ni].text.clone(), u.uses.clone()));
        }
    }
    for key in &use_order {
        if !decls.tags.contains_key(key) {
            let u = &by_name[key];
            order.push((u.name.clone(), u.uses.clone()));
        }
    }

    let mut cursors: HashMap<(bool, u8), u64> = HashMap::new();
    let allocate = |space: &PointSpace,
                    cursors: &mut HashMap<(bool, u8), u64>,
                    is_input: bool,
                    size: IoSize|
     -> String {
        let area_ch = if is_input { 'I' } else { 'Q' };
        let key = (is_input, size as u8);
        match target {
            IoTarget::RegisterImage { input, output } => {
                let first_word = if is_input { input } else { output };
                let step = if size == IoSize::D { 2 } else { 1 };
                let start = match size {
                    IoSize::X => first_word * 16,
                    IoSize::D => first_word + (first_word % 2),
                    _ => first_word,
                };
                let mut n = cursors.get(&key).copied().unwrap_or(start);
                loop {
                    let addr = match size {
                        IoSize::X => format!("%{area_ch}X{}.{}", n >> 3, n & 7),
                        IoSize::D => format!("%{area_ch}D{}", n / 2),
                        _ => format!("%{area_ch}W{n}"),
                    };
                    if space.clash(&addr, None).is_none() {
                        cursors.insert(key, n + step);
                        return addr;
                    }
                    n += step;
                }
            }
            IoTarget::ModbusServer => {
                let start = match size {
                    IoSize::X => FIRST_BIT,
                    IoSize::W => FIRST_REGISTER,
                    _ => FIRST_DOUBLE_REGISTER,
                };
                let step = if size == IoSize::D { 2 } else { 1 };
                let mut n = cursors.get(&key).copied().unwrap_or(start);
                loop {
                    if size == IoSize::X {
                        if !space.taken(is_input, true, n) {
                            cursors.insert(key, n + 1);
                            return format!("%{area_ch}X{}.{}", n / 8, n % 8);
                        }
                    } else if !space.taken(is_input, false, n)
                        && (size != IoSize::D || !space.taken(is_input, false, n + 1))
                    {
                        cursors.insert(key, n + step);
                        return if size == IoSize::D {
                            format!("%{area_ch}D{}", n / 2)
                        } else {
                            format!("%{area_ch}W{n}")
                        };
                    }
                    n += step;
                }
            }
        }
    };

    let mut assignments = Vec::new();
    let mut skipped = Vec::new();
    for (name, its) in order {
        let key = name.to_ascii_uppercase();
        let tag_ref = decls.tags.get(&key).copied();
        if let Some(reason) =
            array_problem(&name, &arrays).or_else(|| unlocatable(&name, &decls, tag_ref, &its))
        {
            skipped.push(IoSkip { name, reason });
            continue;
        }
        if let Some((bi, di, ni)) = tag_ref {
            let decl = &decls.blocks[bi].decls[di];
            let tname = &decl.names[ni].text;
            if let Some(at) = &decl.at {
                let addr = &at.canonical;
                if let Some(why) = part_problem(addr, &its).or_else(|| link_problem(addr, target)) {
                    let reason = format!("{name} is declared at {addr}, and {why}");
                    skipped.push(IoSkip { name, reason });
                } else {
                    assignments.push(IoAssignment {
                        name: tname.clone(),
                        address: addr.clone(),
                        ty: decl.ty.clone(),
                    });
                }
                continue;
            }
        }

        let (size, ty) = if let Some((bi, di, _)) = tag_ref {
            let t = &decls.blocks[bi].decls[di].ty;
            let sz = [IoSize::X, IoSize::W, IoSize::D]
                .into_iter()
                .find(|s| s.types().contains(&t.as_str()));
            let Some(sz) = sz else {
                skipped.push(IoSkip {
                    name: name.clone(),
                    reason: format!(
                        "{name} is {t}, which does not travel to an external PLC: a bit (BOOL), a word (INT, UINT, WORD) or a double word (DINT, UDINT, DWORD, REAL) does"
                    ),
                });
                continue;
            };
            (sz, t.clone())
        } else {
            let st_type = its.iter().find_map(|u| u.st_type.as_deref());
            let Some(st) = st_type else {
                skipped.push(IoSkip {
                    name: name.clone(),
                    reason: format!(
                        "no part wired to {name} says what type it carries: declare {name} in the PLC panel first"
                    ),
                });
                continue;
            };
            if st == "STRING" {
                skipped.push(IoSkip {
                    name: name.clone(),
                    reason: format!(
                        "{name} is text, which has no address and does not travel to an external PLC"
                    ),
                });
                continue;
            }
            let sz = match st {
                "BOOL" => IoSize::X,
                "INT" => IoSize::W,
                _ => IoSize::D,
            };
            (sz, type_for_size(sz, Some(st)).to_owned())
        };

        let is_input = !its[0].dir_in;
        let address = allocate(&space, &mut cursors, is_input, size);
        if let Some(why) = part_problem(&address, &its).or_else(|| link_problem(&address, target)) {
            skipped.push(IoSkip { name, reason: why });
            continue;
        }
        space.take(
            &address,
            Holder {
                name: name.clone(),
                from: HolderFrom::Program,
                line: None,
            },
        );
        let final_name = tag_ref
            .map(|(bi, di, ni)| decls.blocks[bi].decls[di].names[ni].text.clone())
            .unwrap_or(name);
        assignments.push(IoAssignment {
            name: final_name,
            address,
            ty,
        });
    }
    write_plan_json(&assignments, &skipped, out);
}

fn plan_import(source: &[u16], args: &JsonVal, out: &mut JsonOut) {
    let uses = read_uses(args.get("uses"));
    let target = IoTarget::from_json(args.get("target"));
    let (_, by_name, arrays) = group_uses(&uses);
    let mut rows: Vec<(String, String, usize)> = Vec::new();
    if let Some(arr) = args.get("rows").and_then(JsonVal::as_arr) {
        for item in arr {
            let name = item.get_str("name").unwrap_or("").to_owned();
            let address = item.get_str("address").unwrap_or("").to_owned();
            let line = item.get("line").and_then(JsonVal::as_usize).unwrap_or(1);
            rows.push((name, address, line));
        }
    }
    let Some(decls) = read_controller_decls(source) else {
        let skipped: Vec<IoSkip> = rows
            .into_iter()
            .map(|(name, _, _)| IoSkip {
                name,
                reason: UNREADABLE.to_owned(),
            })
            .collect();
        write_plan_json(&[], &skipped, out);
        return;
    };
    let mut space = PointSpace::new(target);
    for (addr, name) in &decls.located {
        space.take(
            addr,
            Holder {
                name: name.clone(),
                from: HolderFrom::Program,
                line: None,
            },
        );
    }
    if let Some(arr) = args.get("sceneAddresses").and_then(JsonVal::as_arr) {
        for item in arr {
            if let Some(a) = item.as_str() {
                let addr = canonical_address(a).unwrap_or_else(|| a.to_owned());
                if space.clash(&addr, None).is_none() {
                    space.take(
                        &addr,
                        Holder {
                            name: addr.clone(),
                            from: HolderFrom::Scene,
                            line: None,
                        },
                    );
                }
            }
        }
    }

    let mut assignments = Vec::new();
    let mut skipped = Vec::new();
    let mut line_of: HashMap<String, usize> = HashMap::new();
    for (rname, raddr, rline) in rows {
        let refuse = |skipped: &mut Vec<IoSkip>, reason: String| {
            skipped.push(IoSkip {
                name: rname.clone(),
                reason: format!("line {rline}: {reason}"),
            });
        };
        if let Some(blocked) = array_problem(&rname, &arrays) {
            refuse(&mut skipped, blocked);
            continue;
        }
        let parsed = match parse_direct_address(&raddr) {
            Ok(p) => p,
            Err(e) => {
                refuse(&mut skipped, e);
                continue;
            }
        };
        let address = parsed.text.clone();
        if let Some(problem) = link_problem(&address, target) {
            refuse(&mut skipped, problem);
            continue;
        }
        let key = rname.to_ascii_uppercase();
        let tag_ref = decls.tags.get(&key).copied();
        let its = by_name.get(&key).map_or(&[][..], |u| &u.uses[..]);
        let earlier = line_of.get(&key).copied();
        let held_by = space.clash(&address, Some(&rname)).map(|held| match held.from {
            HolderFrom::List => format!(
                "{address} is already given to {} on line {}",
                held.name,
                held.line.unwrap_or(0)
            ),
            HolderFrom::Scene => format!("a part is already wired to {} directly", held.name),
            HolderFrom::Program => format!("the program already declares {} there", held.name),
        });
        let why = if let Some(el) = earlier {
            Some(format!("{rname} is already given an address on line {el}"))
        } else if let Some(hb) = held_by {
            Some(hb)
        } else if tag_ref.is_none() && its.is_empty() {
            Some(format!(
                "neither the program nor any part in the scene uses {rname}"
            ))
        } else if let Some(u) = unlocatable(&rname, &decls, tag_ref, its) {
            Some(u)
        } else if let Some((bi, di, ni)) = tag_ref
            && !parsed.size.types().contains(&decls.blocks[bi].decls[di].ty.as_str())
        {
            let d = &decls.blocks[bi].decls[di];
            Some(format!(
                "{} is {}, which does not fit the {} address {address}",
                d.names[ni].text,
                d.ty,
                parsed.size.word()
            ))
        } else {
            part_problem(&address, its)
        };
        if let Some(why) = why {
            refuse(&mut skipped, why);
            continue;
        }
        line_of.insert(key, rline);
        let final_name = tag_ref
            .map(|(bi, di, ni)| decls.blocks[bi].decls[di].names[ni].text.clone())
            .unwrap_or_else(|| rname.clone());
        let final_ty = tag_ref
            .map(|(bi, di, _)| decls.blocks[bi].decls[di].ty.clone())
            .unwrap_or_else(|| {
                type_for_size(parsed.size, its.iter().find_map(|u| u.st_type.as_deref())).to_owned()
            });
        space.take(
            &address,
            Holder {
                name: final_name.clone(),
                from: HolderFrom::List,
                line: Some(rline),
            },
        );
        assignments.push(IoAssignment {
            name: final_name,
            address,
            ty: final_ty,
        });
    }
    write_plan_json(&assignments, &skipped, out);
}

// ── Rewriting the program ──────────────────────────────────────────────────

fn indent_at(source: &[u16], at: usize) -> String {
    let ls = line_start_u16(source, at);
    let mut j = ls;
    while j < source.len() && (source[j] == b' ' as u16 || source[j] == b'\t' as u16) {
        j += 1;
    }
    u16_str(source, ls, j)
}

fn line_end_u16(source: &[u16], at: usize) -> usize {
    source[at.min(source.len())..]
        .iter()
        .position(|&c| c == b'\n' as u16)
        .map_or(source.len(), |d| at + d + 1)
}

fn line_rest(source: &[u16], after: usize) -> Option<String> {
    let nl = source[after.min(source.len())..]
        .iter()
        .position(|&c| c == b'\n' as u16)
        .map_or(source.len(), |d| after + d);
    let rest = u16_str(source, after, nl).trim().to_owned();
    if rest.is_empty() {
        return Some(String::new());
    }
    if rest.starts_with("//")
        || (rest.starts_with("(*") && rest.find("*)") == Some(rest.len() - 2))
    {
        return Some(rest);
    }
    None
}

fn locate_tags(source: &[u16], args: &JsonVal) -> String {
    let mut assignments = Vec::new();
    if let Some(arr) = args.get("assignments").and_then(JsonVal::as_arr) {
        for item in arr {
            let name = item.get_str("name").unwrap_or("").to_owned();
            let address = item.get_str("address").unwrap_or("").to_owned();
            let ty = item.get_str("type").unwrap_or("").to_owned();
            assignments.push(IoAssignment { name, address, ty });
        }
    }
    let Some(decls) = read_controller_decls(source) else {
        return String::from_utf16_lossy(source);
    };
    if assignments.is_empty() {
        return String::from_utf16_lossy(source);
    }
    let mut by_name: HashMap<String, usize> = HashMap::new();
    for (idx, a) in assignments.iter().enumerate() {
        by_name.insert(a.name.to_ascii_uppercase(), idx);
    }
    let moving = |t: &TokRef| -> Option<&IoAssignment> {
        by_name
            .get(&t.text.to_ascii_uppercase())
            .map(|&i| &assignments[i])
    };
    let has_crlf = source
        .windows(2)
        .any(|w| w[0] == b'\r' as u16 && w[1] == b'\n' as u16);
    let eol = if has_crlf { "\r\n" } else { "\n" };
    let mut edits: Vec<(usize, usize, String)> = Vec::new();

    let located_line = |n: &TokRef, d: &DeclLine| -> String {
        let a = moving(n).unwrap();
        format!(
            "{} AT {} {}",
            n.text,
            a.address,
            u16_str(source, d.colon_off, d.semi_off + 1)
        )
    };
    let inner_indent = |b: &VarBlock| -> String {
        if let Some(first) = b.decls.first().and_then(|d| d.names.first())
            && first.line != b.open_line
        {
            return indent_at(source, first.offset);
        }
        format!("{}  ", indent_at(source, b.open_off))
    };
    let all_located = |b: &VarBlock| -> bool {
        matches!(b.kind, VarKind::Var | VarKind::VarGlobal)
            && !b.constant
            && !b.decls.is_empty()
            && b.decls
                .iter()
                .all(|d| d.at.is_some() || d.names.iter().all(|n| moving(n).is_some()))
    };

    let mut left_io: Vec<String> = Vec::new();
    let mut appended: HashMap<usize, Vec<String>> = HashMap::new();
    let mut appended_order: Vec<usize> = Vec::new();
    let mut created: HashMap<usize, Vec<String>> = HashMap::new();
    let mut created_order: Vec<usize> = Vec::new();

    let push_appended = |map: &mut HashMap<usize, Vec<String>>,
                         order: &mut Vec<usize>,
                         bi: usize,
                         lines: Vec<String>| {
        if !map.contains_key(&bi) {
            order.push(bi);
        }
        map.entry(bi).or_default().extend(lines);
    };

    for (bi, block) in decls.blocks.iter().enumerate() {
        if block.constant
            || block
                .decls
                .iter()
                .all(|d| d.names.iter().all(|n| moving(n).is_none()))
        {
            continue;
        }
        if all_located(block) {
            for d in &block.decls {
                let first = &d.names[0];
                let Some(a) = moving(first) else {
                    continue;
                };
                if let Some(at) = &d.at {
                    if at.canonical != a.address {
                        edits.push((at.offset, at.end, a.address.clone()));
                    }
                } else if d.names.len() == 1 {
                    edits.push((first.end, first.end, format!(" AT {}", a.address)));
                } else {
                    let indent = indent_at(source, first.offset);
                    let joined: Vec<String> =
                        d.names.iter().map(|n| located_line(n, d)).collect();
                    edits.push((
                        first.offset,
                        d.semi_off + 1,
                        joined.join(&format!("{eol}{indent}")),
                    ));
                }
            }
            continue;
        }

        let io = matches!(block.kind, VarKind::VarInput | VarKind::VarOutput);
        let emptied = io
            && block
                .decls
                .iter()
                .all(|d| d.names.iter().all(|n| moving(n).is_some()));
        if emptied {
            let start = block.open_off;
            let ls = line_start_u16(source, start);
            let whole = u16_str(source, ls, start).trim().is_empty()
                && line_rest(source, block.end_offset).as_deref() == Some("");
            if whole {
                edits.push((ls, line_end_u16(source, block.end_offset), String::new()));
            } else {
                edits.push((start, block.end_offset, String::new()));
            }
        }
        let mut lines = Vec::new();
        for d in &block.decls {
            let names: Vec<&TokRef> = d.names.iter().filter(|n| moving(n).is_some()).collect();
            if names.is_empty() {
                continue;
            }
            let kept: Vec<&TokRef> = d.names.iter().filter(|n| moving(n).is_none()).collect();
            if !kept.is_empty() {
                for n in names {
                    lines.push(located_line(n, d));
                }
                let last = d.names.last().unwrap();
                let gap = u16_str(source, last.end, d.colon_off);
                let kept_names: Vec<&str> = kept.iter().map(|n| n.text.as_str()).collect();
                edits.push((
                    d.names[0].offset,
                    d.colon_off,
                    format!("{}{gap}", kept_names.join(", ")),
                ));
                continue;
            }
            let start = d.names[0].offset;
            let end = d.semi_off + 1;
            let rest = line_rest(source, end);
            let mut moved: Vec<String> = names.iter().map(|n| located_line(n, d)).collect();
            if let Some(r) = rest.as_deref().filter(|s| !s.is_empty()) {
                if let Some(last) = moved.last_mut() {
                    last.push(' ');
                    last.push_str(r);
                }
            }
            lines.extend(moved);
            if emptied {
                continue;
            }
            let ls = line_start_u16(source, start);
            let alone = u16_str(source, ls, start).trim().is_empty();
            if alone && rest.is_some() {
                edits.push((ls, line_end_u16(source, end), String::new()));
            } else {
                let to = if let Some(r) = rest.as_deref().filter(|s| !s.is_empty()) {
                    let r_u16: Vec<u16> = r.encode_utf16().collect();
                    let found = source[end..]
                        .windows(r_u16.len())
                        .position(|w| w == r_u16.as_slice());
                    found.map_or(end, |pos| end + pos + r_u16.len())
                } else {
                    end
                };
                edits.push((start, to, String::new()));
            }
        }
        if io {
            left_io.extend(lines);
            continue;
        }
        let next_adj = decls.blocks.get(bi + 1).is_some_and(|next| {
            next.kind == block.kind
                && next.header == block.header
                && u16_str(source, block.end_offset, next.open_off)
                    .trim()
                    .is_empty()
                && all_located(next)
        });
        if next_adj {
            push_appended(&mut appended, &mut appended_order, bi + 1, lines);
        } else {
            if !created.contains_key(&bi) {
                created_order.push(bi);
            }
            created.entry(bi).or_default().extend(lines);
        }
    }

    let fresh: Vec<&IoAssignment> = assignments
        .iter()
        .filter(|a| !decls.tags.contains_key(&a.name.to_ascii_uppercase()))
        .collect();
    if !fresh.is_empty() || !left_io.is_empty() {
        let kind = if decls.has_program {
            VarKind::VarGlobal
        } else {
            VarKind::Var
        };
        let kind_str = kind.as_str();
        let mut lines = left_io;
        for a in fresh {
            lines.push(format!("{} AT {} : {};", a.name, a.address, a.ty));
        }
        let home = decls
            .blocks
            .iter()
            .position(|b| b.kind == kind && b.header == kind_str && all_located(b));
        let new_home = if home.is_some() {
            None
        } else {
            created_order
                .iter()
                .copied()
                .find(|&bi| decls.blocks[bi].header == kind_str)
        };
        if let Some(h) = home {
            push_appended(&mut appended, &mut appended_order, h, lines);
        } else if let Some(nh) = new_home {
            created.entry(nh).or_default().extend(lines);
        } else {
            let body: Vec<String> = lines.iter().map(|l| format!("  {l}")).collect();
            let text = format!("{kind_str}{eol}{}{eol}END_VAR{eol}", body.join(eol));
            let first = if decls.has_program {
                Some(0)
            } else {
                decls.top_level_at
            };
            if let Some(f) = first {
                let ls = line_start_u16(source, f);
                let at = if !u16_str(source, ls, f).trim().is_empty() {
                    f
                } else {
                    ls
                };
                let ins = if decls.has_program {
                    format!("{text}{eol}")
                } else {
                    text
                };
                edits.push((at, at, ins));
            } else {
                let mut end = source.len();
                while end > 0 && matches!(source[end - 1], 9 | 10 | 11 | 12 | 13 | 32) {
                    end -= 1;
                }
                let ins = if end == 0 {
                    text
                } else {
                    format!("{eol}{eol}{text}")
                };
                edits.push((end, source.len(), ins));
            }
        }
    }

    for bi in appended_order {
        let block = &decls.blocks[bi];
        let lines = &appended[&bi];
        let close = block.close_off;
        let ls = line_start_u16(source, close);
        let before_raw = u16_str(source, ls, close);
        let before_trimmed = before_raw.trim_end();
        let indent = inner_indent(block);
        let text: String = lines.iter().map(|l| format!("{indent}{l}{eol}")).collect();
        if !before_trimmed.is_empty() {
            let before_len_u16: usize = before_trimmed.encode_utf16().count();
            edits.push((
                ls + before_len_u16,
                close,
                format!("{eol}{text}{}", indent_at(source, block.open_off)),
            ));
        } else {
            edits.push((ls, ls, text));
        }
    }
    for bi in created_order {
        let block = &decls.blocks[bi];
        let lines = &created[&bi];
        let outer = indent_at(source, block.open_off);
        let indent = inner_indent(block);
        let body: String = lines.iter().map(|l| format!("{indent}{l}{eol}")).collect();
        edits.push((
            block.end_offset,
            block.end_offset,
            format!("{eol}{outer}{}{eol}{body}{outer}END_VAR", block.header),
        ));
    }

    if edits.is_empty() {
        return String::from_utf16_lossy(source);
    }
    edits.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    let mut out = String::with_capacity(source.len() + 256);
    let mut cursor = 0usize;
    for (from, to, text) in edits {
        out.push_str(&u16_str(source, cursor, from));
        out.push_str(&text);
        cursor = to;
    }
    out.push_str(&u16_str(source, cursor, source.len()));
    out
}

// ── CSV I/O list parsing ───────────────────────────────────────────────────

fn is_tag_name(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    if b.is_empty() || !(b[0].is_ascii_alphabetic() || b[0] == b'_') {
        return false;
    }
    i += 1;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
        i += 1;
    }
    while i < b.len() {
        if b[i] == b'.' {
            i += 1;
            if i >= b.len() || !(b[i].is_ascii_alphabetic() || b[i] == b'_') {
                return false;
            }
            i += 1;
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                i += 1;
            }
        } else if b[i] == b'[' {
            i += 1;
            if i < b.len() && b[i] == b'-' {
                i += 1;
            }
            let dstart = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            if i == dstart || i >= b.len() || b[i] != b']' {
                return false;
            }
            i += 1;
        } else {
            return false;
        }
    }
    true
}

fn looks_like_indexed_tag(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || !(b[0].is_ascii_alphabetic() || b[0] == b'_') {
        return false;
    }
    let mut i = 1;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'.') {
        i += 1;
    }
    i < b.len() && b[i] == b'['
}

fn parse_io_list(source: &[u16], args: &JsonVal, out: &mut JsonOut) {
    let text = String::from_utf16_lossy(source);
    let mut unnamed: HashSet<String> = HashSet::new();
    if let Some(arr) = args.get("unnamedPoints").and_then(JsonVal::as_arr) {
        for item in arr {
            if let Some(s) = item.as_str() {
                unnamed.insert(s.to_owned());
            }
        }
    }

    let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut sep: Option<char> = None;
    let mut rows: Vec<(String, String, usize)> = Vec::new();
    let mut problems: Vec<String> = Vec::new();
    let mut header = true;
    let mut tag_col: Option<usize> = None;
    let mut addr_col: Option<usize> = None;

    let mut i = 0;
    while i < lines.len() {
        let mut raw = lines[i];
        let trimmed = raw.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}');
        if trimmed.is_empty() || trimmed.starts_with('#') {
            i += 1;
            continue;
        }
        let line = i + 1;
        let mut row: Vec<String> = Vec::new();
        let mut cur = String::new();
        let mut quoted = false;
        loop {
            let chars: Vec<char> = raw.chars().collect();
            let mut j = 0;
            while j < chars.len() {
                let c = chars[j];
                if quoted {
                    if c == '"' && chars.get(j + 1) == Some(&'"') {
                        cur.push('"');
                        j += 2;
                        continue;
                    } else if c == '"' {
                        quoted = false;
                    } else {
                        cur.push(c);
                    }
                } else if c == '"' && cur.trim().is_empty() {
                    quoted = true;
                } else if sep == Some(c) || (sep.is_none() && matches!(c, ',' | ';' | '\t')) {
                    sep = Some(c);
                    row.push(cur.trim().to_owned());
                    cur.clear();
                } else {
                    cur.push(c);
                }
                j += 1;
            }
            if !quoted || i + 1 == lines.len() {
                break;
            }
            cur.push('\n');
            i += 1;
            raw = lines[i];
        }
        row.push(cur.trim().to_owned());
        i += 1;

        if quoted {
            problems.push(format!("line {line}: unterminated quoted cell"));
            continue;
        }
        let first = header;
        header = false;
        let address = match addr_col {
            None => row.iter().find(|c| c.starts_with('%')).map(String::as_str),
            Some(idx) => row.get(idx).map(String::as_str),
        };
        let Some(addr) = address.filter(|a| a.starts_with('%')) else {
            if first {
                tag_col = row.iter().position(|c| c.eq_ignore_ascii_case("tag"));
                addr_col = row.iter().position(|c| c.eq_ignore_ascii_case("address"));
            } else {
                problems.push(format!("line {line}: no IEC address (like %IX100.0) on this row"));
            }
            continue;
        };
        let name = match tag_col {
            None => row
                .iter()
                .find(|c| is_tag_name(c) || looks_like_indexed_tag(c))
                .map(String::as_str),
            Some(idx) => row.get(idx).map(String::as_str),
        };
        if name == Some("") {
            if let Some(c) = canonical_address(addr)
                && unnamed.contains(&c)
            {
                continue;
            }
        }
        match name {
            Some(n) if is_tag_name(n) => rows.push((n.to_owned(), addr.to_owned(), line)),
            _ => problems.push(format!("line {line}: no tag name beside {addr}")),
        }
    }

    out.raw("{\"rows\":[");
    for (idx, (name, addr, line)) in rows.iter().enumerate() {
        if idx > 0 {
            out.ch(',');
        }
        out.raw("{\"name\":");
        out.str(name);
        out.raw(",\"address\":");
        out.str(addr);
        out.raw(",\"line\":");
        out.usize(*line);
        out.ch('}');
    }
    out.raw("],\"problems\":");
    out.str_list(&problems);
    out.ch('}');
}

pub fn query_io_assign(source: &[u16], args: &JsonVal) -> Vec<u8> {
    let kind = args.get_str("kind").unwrap_or("");
    let mut out = JsonOut::with_capacity(512);
    match kind {
        "planAssign" => plan_assignment(source, args, &mut out),
        "planImport" => plan_import(source, args, &mut out),
        "locate" => {
            let next = locate_tags(source, args);
            out.raw("{\"source\":");
            out.str(&next);
            out.ch('}');
        }
        "parseList" => parse_io_list(source, args, &mut out),
        _ => out.null(),
    }
    out.into_bytes()
}

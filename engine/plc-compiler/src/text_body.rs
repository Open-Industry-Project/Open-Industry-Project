//! String operations on the direct path. A slice retains a source address
//! until the assignment, so nested CONCAT needs no temporary string.
use super::*;
use crate::source::{character, quoted, quoted_as};
use Scalar::{String as Narrow, Ustring as Unicode, Wstring as Wide};
#[path = "byte_body.rs"]
mod byte_body;
#[path = "text_eval.rs"]
mod text_eval;

#[derive(Clone)]
enum Piece {
    Data(Vec<u16>),
    Slice(Slot, u16, u16, bool),
}

struct Text {
    ty: Scalar,
    pieces: Vec<Piece>,
}

fn place(out: &mut Vec<u8>, slot: Slot) {
    out.push(slot.base);
    emit::uint(out, slot.offset as usize);
    emit::uint(out, slot.capacity as usize);
}

impl Piece {
    fn encode(&self, out: &mut Vec<u8>) -> Option<()> {
        match self {
            Self::Data(s) => {
                // Embedded constants occupy instructions in the module.
                if s.len() > 4096 {
                    return None;
                }
                out.push(0);
                emit::uint(out, s.len() * 2);
                for c in s {
                    out.extend(c.to_le_bytes());
                }
            }
            Self::Slice(slot, from, count, right) => {
                out.push(if *right { 2 } else { 1 });
                place(out, *slot);
                emit::uint(out, *from as usize);
                emit::uint(out, *count as usize);
            }
        }
        Some(())
    }
}

fn empty_text(ty: Scalar) -> Text {
    Text::data(ty, if character(ty) { vec![0] } else { vec![] })
}

impl Text {
    fn data(ty: Scalar, data: Vec<u16>) -> Self {
        Self {
            ty,
            pieces: vec![Piece::Data(data)],
        }
    }

    fn whole(self) -> Option<Piece> {
        let mut items = self.pieces.into_iter();
        let value = items.next()?;
        if items.next().is_some()
            || !matches!(value, Piece::Data(_) | Piece::Slice(_, 0, u16::MAX, false))
        {
            return None;
        }
        Some(value)
    }

    fn literal(self) -> Option<Vec<u16>> {
        let Piece::Data(data) = self.whole()? else {
            return None;
        };
        Some(data)
    }

    fn slice(self, from: u16, count: u16, right: bool) -> Option<Piece> {
        let ty = self.ty;
        match self.whole()? {
            Piece::Data(data) if ty == Unicode => {
                let text = String::from_utf16(&data).ok()?;
                let start = if right {
                    text.chars().count().saturating_sub(count as usize)
                } else {
                    from as usize
                };
                let result = text
                    .chars()
                    .skip(start)
                    .take(count as usize)
                    .collect::<String>();
                Some(Piece::Data(result.encode_utf16().collect()))
            }
            Piece::Data(data) => {
                let start = if right {
                    data.len().saturating_sub(count as usize)
                } else {
                    (from as usize).min(data.len())
                };
                let end = (start + count as usize).min(data.len());
                Some(Piece::Data(data[start..end].to_vec()))
            }
            Piece::Slice(slot, ..) => Some(Piece::Slice(slot, from, count, right)),
        }
    }
}

impl Body<'_> {
    fn text_arguments(&self, record: &[u32], id: u32) -> Option<Vec<u32>> {
        let i = id as usize;
        let args = list(record, record[i + 1])?.as_chunks::<2>().0;
        if record[i + 2] == 0 {
            return Some(args.iter().map(|x| x[1]).collect());
        }
        let names: &[&str] = match self.word(node(record, id)?.1)?.as_str() {
            "LEN" | "LEN_MAX" | "LEN_CODE_UNIT" | "MOVE" => &["IN"],
            "LEFT" | "RIGHT" => &["IN", "L"],
            "MID" | "DELETE" => &["IN", "L", "P"],
            "INSERT" => &["IN1", "IN2", "P"],
            "REPLACE" => &["IN1", "IN2", "L", "P"],
            "FIND" => &["IN1", "IN2"],
            "SEL" => &["G", "IN0", "IN1"],
            "LIMIT" => &["MN", "IN", "MX"],
            name if name.contains("_TO_") || name.starts_with("TO_") => &["IN"],
            name => {
                let op = match name {
                    "MUX" => builtin::MUX,
                    "MIN" | "MAX" | "CONCAT" | "EQ" | "GT" | "LT" | "GE" | "LE" => builtin::MIN,
                    "NE" => builtin::DIFFERENT,
                    _ => return None,
                };
                return self
                    .formal(op, record[2], args)?
                    .into_iter()
                    .map(|[_, id]| (id != 0 || matches!(name, "MUX" | "CONCAT")).then_some(id))
                    .collect();
            }
        };
        let mut ordered = vec![None; names.len()];
        for &[arg, id] in args {
            if arg >> 31 != 0 {
                return None;
            }
            let key = self.word((record[2] + arg) as usize)?;
            if ordered[names.iter().position(|&n| n == key)?]
                .replace(id)
                .is_some()
            {
                return None;
            }
        }
        if matches!(
            self.word(node(record, id)?.1)?.as_str(),
            "INSERT" | "REPLACE" | "SEL"
        ) {
            return Some(ordered.into_iter().map(Option::unwrap_or_default).collect());
        }
        ordered.into_iter().collect()
    }
}

fn decimal_prefix(text: &str) -> Option<f64> {
    let s = text.trim().replace('_', "");
    let negative = s.starts_with('-');
    let unsigned = s.strip_prefix(['+', '-']).unwrap_or(&s);
    if let Some((base, digits)) = unsigned.split_once('#')
        && matches!(base, "2" | "8" | "16")
        && !digits.is_empty()
        && digits.bytes().all(|c| c.is_ascii_hexdigit())
    {
        let radix = base.parse::<u32>().ok()?;
        let n = digits
            .chars()
            .map_while(|d| d.to_digit(radix))
            .fold(0., |v, d| v * f64::from(radix) + f64::from(d));
        return Some(if negative { -n } else { n });
    }
    let bytes = unsigned.as_bytes();
    let mut i = 0;
    while bytes.get(i).is_some_and(u8::is_ascii_digit) {
        i += 1;
    }
    if bytes.get(i) == Some(&b'.') {
        i += 1;
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    if i == 0 || &unsigned[..i] == "." {
        return Some(0.);
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        let begin = i;
        i += 1;
        if matches!(bytes.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        let first = i;
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        if i == first {
            i = begin;
        }
    }
    let n = unsigned[..i].parse::<f64>().ok()?;
    Some(if negative { -n } else { n })
}

fn integer_text(value: &str) -> Option<u64> {
    let text = value.trim().replace('_', "");
    let unsigned = text.strip_prefix(['-', '+']).unwrap_or(&text);
    let negative = text.starts_with('-');
    if unsigned.is_empty() {
        return Some(0);
    }
    let (base, digits) = match unsigned.split_once('#') {
        Some(("16", digits)) => (16, digits),
        Some(("8", digits)) => (8, digits),
        Some(("2", digits)) => (2, digits),
        _ => (10, unsigned),
    };
    let whole = digits.chars().try_fold(0u64, |n, c| {
        Some(
            n.wrapping_mul(base as u64)
                .wrapping_add(c.to_digit(base)? as u64),
        )
    });
    let n = if let Some(n) = whole {
        n
    } else if base != 10 && digits.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Some(0);
    } else {
        // Match the decimal conversion's numeric prefix, including an
        // optional exponent. Rust and the scan both round ties to even.
        let f = decimal_prefix(unsigned)?;
        (f.round_ties_even() % 18_446_744_073_709_551_616.) as u64
    };
    Some(if negative { n.wrapping_neg() } else { n })
}

fn duration_text(ms: f64) -> Option<String> {
    if ms.fract() != 0.0 || ms.abs() > (1u64 << 52) as f64 {
        return None;
    }
    let mut n = ms.abs() as u64;
    let mut result = if ms < 0. {
        "T#-".to_owned()
    } else {
        "T#".to_owned()
    };
    for (unit, name) in [
        (86400000, "d"),
        (3600000, "h"),
        (60000, "m"),
        (1000, "s"),
        (1, "ms"),
    ] {
        let count = n / unit;
        if count != 0 || (ms == 0. && unit == 1) {
            result.push_str(&format!("{count}{name}"));
        }
        n %= unit;
    }
    Some(result)
}

impl Body<'_> {
    fn text_condition(&mut self, op: u8, pairs: &[(&Piece, &Piece)]) -> Option<()> {
        let mut data = Vec::new();
        for (i, (a, b)) in pairs.iter().enumerate() {
            let mut pair = vec![op];
            a.encode(&mut pair)?;
            b.encode(&mut pair)?;
            if i + 1 < pairs.len() {
                data.extend([10, Scalar::Bool as u8]);
            }
            data.extend([emit::TEXT_VALUE, Scalar::Bool as u8]);
            emit::uint(&mut data, pair.len());
            data.extend(pair);
        }
        // Prefix each remaining pair with AND. These operands are
        // immutable slices and comparing them has no side effects.
        self.packet.extend(data);
        Some(())
    }

    fn text_select(&mut self, target: Slot, record: &[u32], id: u32, name: &str) -> Option<()> {
        let args = self.text_arguments(record, id)?;
        let (key, items) = if name == "MUX" {
            let (&k, items) = args.split_first()?;
            (Some(k), items)
        } else {
            (None, &args[..])
        };
        let first = items.iter().copied().find(|&a| a != 0)?;
        let ty = self.text(record, first)?.ty;
        let values = items
            .iter()
            .map(|&a| {
                if a == 0 {
                    Some(empty_text(ty))
                } else {
                    self.text(record, a)
                }
            })
            .collect::<Option<Vec<_>>>()?;
        let ty = values.first()?.ty;
        if values.iter().any(|v| v.ty != ty) {
            return None;
        }
        let arm = |this: &mut Self, value: &Text| {
            this.packet.push(1);
            this.put_text(target, value)
        };
        if let Some(key) = key {
            let zero = Text::data(ty, vec![b'0' as u16]);
            if let Some(k) = self.text_index(record, key) {
                return self.put_text(target, values.get(k as usize).unwrap_or(&zero));
            }
            let slot = self.read_slot(record, key)?;
            if !integer(slot.ty) || items.len() > 64 {
                return None;
            }
            self.packet.push(emit::IF);
            emit::uint(&mut self.packet, values.len());
            for (i, v) in values.iter().enumerate() {
                self.case_compare(slot, 13, i as i128);
                arm(self, v)?;
            }
            return arm(self, &zero);
        }
        let mut pieces = Vec::new();
        for text in &values {
            let [p] = &text.pieces[..] else {
                return None;
            };
            if !matches!(p, Piece::Data(_) | Piece::Slice(_, 0, u16::MAX, false)) {
                return None;
            }
            pieces.push(p);
        }
        if name == "LIMIT" {
            let [lo, v, hi] = pieces[..] else {
                return None;
            };
            self.packet.extend([emit::IF, 2]);
            self.text_condition(4, &[(v, lo)])?;
            arm(self, &values[0])?;
            self.text_condition(5, &[(v, hi)])?;
            arm(self, &values[2])?;
            return arm(self, &values[1]);
        }
        if !(2..=8).contains(&pieces.len()) {
            return None;
        }
        self.packet.extend([emit::IF, (pieces.len() - 1) as u8]);
        for i in 0..pieces.len() - 1 {
            let tests = pieces[i + 1..]
                .iter()
                .map(|&other| (pieces[i], other))
                .collect::<Vec<_>>();
            self.text_condition(if name == "MIN" { 6 } else { 7 }, &tests)?;
            arm(self, &values[i])?;
        }
        arm(self, values.last()?)
    }

    fn text_index(&self, record: &[u32], id: u32) -> Option<i32> {
        if id == 0 {
            return Some(0);
        }
        let (kind, token) = node(record, id)?;
        let negative = kind == Kind::Unary as u32 && self.word(token)? == "-";
        let (kind, token) = if negative {
            node(record, record[id as usize + 1])?
        } else {
            (kind, token)
        };
        if kind != Kind::Atom as u32 || self.kind(token)? != lexer::NUM {
            return None;
        }
        let (n, false) = number(&self.word(token)?)? else {
            return None;
        };
        let signed = if negative { -n } else { n };
        (signed.abs() <= i32::MAX as f64).then_some(signed as i32)
    }

    fn live_slice(&self, target: Slot, record: &[u32], id: u32, name: &str) -> Option<Vec<u8>> {
        use Scalar::{Dint, Int, Sint, Uint, Usint};
        let args = self.text_arguments(record, id)?;
        let (op, count, pos) = match (name, args.as_slice()) {
            ("LEFT", [_, n]) => (0, *n, 0),
            ("RIGHT", [_, n]) => (1, *n, 0),
            ("MID", [_, n, p]) => (2, *n, *p),
            ("DELETE", [_, n, p]) => (3, *n, *p),
            ("INSERT", [_, _, p]) => (4, 0, *p),
            ("REPLACE", [_, _, n, p]) => (5, *n, *p),
            _ => return None,
        };
        if self.text_index(record, count).is_some() && self.text_index(record, pos).is_some() {
            return None;
        }
        let src = self.read_slot(record, args[0])?;
        if src.ty != target.ty || (op >= 4 && src == target) {
            return None;
        }
        let mut data = vec![23, op];
        place(&mut data, target);
        place(&mut data, src);
        for index in [count, pos] {
            if let Some(n) = self.text_index(record, index) {
                data.push(0);
                emit::uint(&mut data, n.max(0) as usize);
            } else {
                let slot = self.read_slot(record, index)?;
                if !matches!(slot.ty, Sint | Int | Dint | Usint | Uint) {
                    return None;
                }
                data.push(1);
                data.push(slot.ty as u8);
                data.push(slot.base);
                emit::uint(&mut data, slot.offset as usize);
            }
        }
        if op >= 4 {
            let other = self.text(record, args[1])?;
            if other.ty != src.ty {
                return None;
            }
            let piece = other.whole()?;
            if matches!(piece, Piece::Slice(slot,..) if slot == target) {
                return None;
            }
            piece.encode(&mut data)?;
        }
        Some(data)
    }

    fn text(&self, record: &[u32], id: u32) -> Option<Text> {
        if let Some(&slot) = self.temporaries.get(&id) {
            return (slot.capacity != 0).then(|| Text {
                ty: slot.ty,
                pieces: vec![Piece::Slice(slot, 0, u16::MAX, false)],
            });
        }
        if id == 0 {
            return None;
        }
        let (kind, at) = node(record, id)?;
        if kind == Kind::Atom as u32 && self.kind(at)? == lexer::STR {
            let (ty, data) = quoted(self.ctx.source, self.ctx.tokens, at)?;
            return Some(Text::data(ty, data));
        }
        if kind != Kind::Call as u32 {
            let slot = self.read_slot(record, id)?;
            if slot.capacity == 0 {
                return None;
            }
            return Some(Text {
                ty: slot.ty,
                pieces: vec![Piece::Slice(slot, 0, u16::MAX, false)],
            });
        }
        let args = self.text_arguments(record, id)?;
        let name = self.word(at)?;
        let count = |a| Some(self.text_index(record, a)?.clamp(0, 65535) as u16);
        let txt = |a| self.text(record, a);
        let literal = |ty, value: String| Some(Text::data(ty, value.encode_utf16().collect()));
        match (name.as_str(), args.as_slice()) {
            ("INT_TO_STRING" | "INT_TO_WSTRING", [arg]) => {
                let n = i16::try_from(self.text_index(record, *arg)?).ok()?;
                return literal(
                    if name.ends_with("WSTRING") {
                        Wide
                    } else {
                        Narrow
                    },
                    n.to_string(),
                );
            }
            (
                "REAL_TO_STRING" | "TIME_TO_STRING" | "TIME_TO_WSTRING" | "REAL_TO_WSTRING",
                [arg],
            ) => {
                let (k, t) = node(record, *arg)?;
                if k != Kind::Atom as u32 || self.kind(t)? != lexer::NUM {
                    return None;
                }
                let raw = self.word(t)?;
                let dst = if name.ends_with("WSTRING") {
                    Wide
                } else {
                    Narrow
                };
                if name.starts_with("TIME_TO_") {
                    return literal(dst, duration_text(duration(&raw)?)?);
                }
                let (n, true) = number(&raw)? else {
                    return None;
                };
                if n as f32 as f64 != n || !(1e-6..1e21).contains(&n) {
                    return None;
                }
                return literal(dst, n.to_string());
            }
            _ => {}
        }
        let first =
            if *args.first()? == 0 && matches!(name.as_str(), "INSERT" | "REPLACE" | "CONCAT") {
                let id = *args.iter().find(|&&a| a != 0)?;
                empty_text(txt(id)?.ty)
            } else {
                txt(args[0])?
            };
        let ty = first.ty;
        let same = |a| {
            if a == 0 {
                return Some(empty_text(ty));
            }
            let other = txt(a)?;
            (other.ty == ty).then_some(other)
        };
        if args.len() == 1
            && let Some((from, to)) = name.split_once("_TO_")
            && crate::source::scalar(from) == Some(ty)
            && (character(ty) || matches!(ty, Narrow | Wide | Unicode))
            && matches!(to, "STRING" | "WSTRING" | "USTRING")
        {
            return Some(Text {
                ty: crate::source::scalar(to)?,
                ..first
            });
        }
        if character(ty) && name != "MOVE" {
            return None;
        }
        if ty == Unicode && matches!(name.as_str(), "TO_STRING" | "TO_WSTRING") {
            return None;
        }
        let pieces = match (name.as_str(), args.as_slice()) {
            ("MOVE", [_]) => return Some(first),
            ("TO_STRING", [_]) => {
                return Some(Text {
                    ty: Narrow,
                    ..first
                });
            }
            ("TO_WSTRING", [_]) => return Some(Text { ty: Wide, ..first }),
            ("WSTRING_TO_STRING", [_]) if ty == Wide => {
                return Some(Text {
                    ty: Narrow,
                    ..first
                });
            }
            ("STRING_TO_WSTRING", [_]) if ty == Narrow => return Some(Text { ty: Wide, ..first }),
            ("LEFT" | "RIGHT", [_, len]) => vec![first.slice(0, count(*len)?, name == "RIGHT")?],
            ("MID", [_, len, pos]) => {
                vec![first.slice(count(*pos)?.saturating_sub(1), count(*len)?, false)?]
            }
            ("CONCAT", [_, rest @ ..]) if !rest.is_empty() => {
                let mut parts = first.pieces;
                for &a in rest {
                    parts.extend(same(a)?.pieces);
                }
                parts
            }
            ("MIN" | "MAX", [_, rest @ ..]) if !rest.is_empty() => {
                let mut best = first.literal()?;
                for &a in rest {
                    let next = same(a)?.literal()?;
                    if (next < best) == (name == "MIN") {
                        best = next;
                    }
                }
                vec![Piece::Data(best)]
            }
            ("INSERT", [_, _, _]) | ("DELETE", [_, _, _]) | ("REPLACE", [_, _, _, _]) => {
                let pos = count(*args.last()?)?;
                let from = if name == "INSERT" {
                    pos
                } else {
                    pos.saturating_sub(1)
                };
                let delete = if name == "INSERT" {
                    0
                } else {
                    count(args[args.len() - 2])?
                };
                let left = Text {
                    ty,
                    pieces: first.pieces.clone(),
                }
                .slice(0, from, false)?;
                let mut parts = vec![left];
                if name != "DELETE" {
                    parts.extend(same(args[1])?.pieces);
                }
                parts.push(first.slice(from.saturating_add(delete), u16::MAX, false)?);
                parts
            }
            _ => return None,
        };
        Some(Text { ty, pieces })
    }

    fn text_packet(&mut self, tag: u8, ty: Option<Scalar>, payload: &[u8]) {
        self.packet.push(tag);
        if let Some(t) = ty {
            self.packet.push(t as u8);
            self.code.push(t as u32);
        }
        emit::uint(&mut self.packet, payload.len());
        self.packet.extend(payload);
    }

    pub(super) fn text_calendar(&mut self, target: Scalar, record: &[u32], id: u32) -> Option<()> {
        let (kind, at) = node(record, id)?;
        if kind != Kind::Call as u32 {
            return None;
        }
        let name = self.word(at)?;
        let (from, to) = name
            .split_once("_TO_")
            .or_else(|| name.strip_prefix("TO_").map(|dst| ("", dst)))?;
        if calendar::type_name(to).or_else(|| crate::source::scalar(to))? != target
            || !matches!(from, "" | "STRING" | "WSTRING" | "USTRING")
        {
            return None;
        }
        let [arg] = self.text_arguments(record, id)?[..] else {
            return None;
        };
        let text = self.text(record, arg)?;
        if !matches!(text.ty, Narrow | Wide | Unicode)
            || !from.is_empty() && crate::source::scalar(from)? != text.ty
        {
            return None;
        }
        let kind = calendar::TEXT_TYPES.iter().position(|&t| t == target)? as u8;
        match text.whole()? {
            Piece::Data(data) => {
                let bits = calendar::parse_time_text(kind, &String::from_utf16_lossy(&data));
                if !long_calendar::long(target) && !f64::from_bits(bits as u64).is_finite() {
                    return None;
                }
                self.packet.extend([
                    if long_calendar::long(target) {
                        emit::EXACT
                    } else {
                        emit::INTEGER
                    },
                    target as u8,
                ]);
                self.packet.extend(bits.to_le_bytes());
            }
            Piece::Slice(slot, ..) => {
                let mut data = vec![kind];
                place(&mut data, slot);
                self.packet.extend([emit::PARSE_TIME, target as u8]);
                emit::uint(&mut self.packet, data.len());
                self.packet.extend(data);
            }
        }
        Some(())
    }

    fn contextual_text(&self, record: &[u32], id: u32, ty: Scalar) -> Option<Text> {
        let (kind, at) = node(record, id)?;
        if character(ty) && kind == Kind::Atom as u32 && self.kind(at)? == lexer::STR {
            let (ty, data) = quoted_as(self.ctx.source, self.ctx.tokens, at, ty)?;
            return Some(Text::data(ty, data));
        }
        self.text(record, id)
    }

    pub(super) fn text_store(
        &mut self,
        target: Slot,
        record: &[u32],
        id: u32,
        depth: usize,
    ) -> Option<()> {
        let (kind, at) = node(record, id)?;
        if kind == Kind::Call as u32 {
            let name = self.word(at)?;
            if name.starts_with("OIP_FN_BYTES_") {
                return self.decoded_bytes(record, id, Some(target), None);
            }
            if name == "CONCAT" && matches!(target.ty, Narrow | Wide) {
                return self.concat_store(target, record, id);
            }
            if matches!(target.ty, Narrow | Wide)
                && matches!(
                    name.as_str(),
                    "LEFT" | "RIGHT" | "MID" | "INSERT" | "DELETE" | "REPLACE"
                )
                && let Some(data) = self.live_slice(target, record, id, &name)
            {
                self.text_packet(emit::TEXT_STORE, None, &data);
                return Some(());
            }
            if character(target.ty)
                && let Some((from, to)) = name
                    .split_once("_TO_")
                    .or_else(|| name.strip_prefix("TO_").map(|ty| ("", ty)))
                && crate::source::scalar(to) == Some(target.ty)
                && let [arg] = self.text_arguments(record, id)?[..]
                && let Some(src) = self.read_slot(record, arg)
            {
                let from = if from.is_empty() {
                    src.ty
                } else {
                    crate::source::scalar(from)?
                };
                if crate::standard::plan(&[2, 28, from as u32, target.ty as u32, 0, src.ty as u32])
                    .is_empty()
                {
                    return None;
                }
                // The argument can have a narrower signed type than the
                // conversion name. Load it at its actual arena width.
                let width = match src.ty {
                    Scalar::Byte | Scalar::Usint => 1,
                    Scalar::Word | Scalar::Uint => 2,
                    Scalar::Dword | Scalar::Udint | Scalar::Dint => 4,
                    Scalar::Sint => 5,
                    Scalar::Int => 6,
                    _ if src.capacity > 0 && src.ty == from && target.ty != Scalar::Uchar => 8,
                    _ if src.capacity > 0 && src.ty == from => 9,
                    _ => return None,
                };
                let mut data = vec![13];
                place(&mut data, target);
                place(
                    &mut data,
                    Slot {
                        capacity: width,
                        ..src
                    },
                );
                data.push(match target.ty {
                    Scalar::Char => 1,
                    Scalar::Wchar => 2,
                    _ => 4,
                });
                if (2..=6).contains(&width) {
                    let position = self.ctx.tokens.get(at * lexer::STRIDE + 1)?;
                    emit::uint(&mut data, self.ctx.slot as usize);
                    emit::uint(&mut data, position.checked_sub(self.ctx.origin)? as usize);
                }
                self.text_packet(emit::TEXT_STORE, None, &data);
                return Some(());
            }
            let short = name == "TO_STRING" || name == "TO_WSTRING";
            let unicode = name.ends_with("_TO_USTRING");
            if unicode && target.ty != Unicode {
                return None;
            }
            if let Some((from, to)) = name.split_once("_TO_")
                && matches!(to, "STRING" | "WSTRING" | "USTRING")
                && let Some(from @ (Scalar::Time | Scalar::Date | Scalar::Dt | Scalar::Tod)) =
                    crate::source::scalar(from).or_else(|| calendar::type_name(from))
                && let [arg] = self.text_arguments(record, id)?[..]
                && let Some(src) = self.read_slot(record, arg)
                && matches!(
                    src.ty,
                    Scalar::Int
                        | Scalar::Sint
                        | Scalar::Usint
                        | Scalar::Uint
                        | Scalar::Dint
                        | Scalar::Udint
                )
            {
                let dest = crate::source::scalar(to)?;
                if !dest.assignable(target.ty)
                    || crate::standard::plan(&[2, 28, from as u32, dest as u32, 0, src.ty as u32])
                        .is_empty()
                {
                    return None;
                }
                let mut data = vec![match from {
                    Scalar::Time => 20,
                    Scalar::Date => 5,
                    Scalar::Dt => 6,
                    _ => 7,
                }];
                place(&mut data, target);
                self.text_packet(emit::TEXT_FORMAT, None, &data);
                self.packet.extend([emit::LOAD, src.ty as u8, src.base]);
                emit::uint(&mut self.packet, src.offset as usize);
                return Some(());
            }
            if (short || unicode || name.ends_with("_TO_STRING") || name.ends_with("_TO_WSTRING"))
                && (matches!(target.ty, Narrow | Wide) || unicode)
                && let [arg] = self.text_arguments(record, id)?[..]
                && let Some(value) = long_calendar::expression(self, record, arg, depth + 1)
                && (long_calendar::long(value.ty) || value.ty == Scalar::Time)
            {
                if (name.ends_with("WSTRING") && target.ty != Wide)
                    || (!short && crate::source::scalar(name.split_once("_TO_")?.0)? != value.ty)
                {
                    return None;
                }
                let mut data = vec![match value.ty {
                    Scalar::Ltime => 16,
                    Scalar::Ldate => 17,
                    Scalar::Ldt => 18,
                    Scalar::Ltod => 19,
                    Scalar::Time => 20,
                    _ => return None,
                }];
                place(&mut data, target);
                self.text_packet(emit::TEXT_FORMAT, None, &data);
                self.packet.extend(value.packet);
                return Some(());
            }
            if let Some(("TIME", to)) = name.split_once("_TO_")
                && matches!(to, "STRING" | "WSTRING" | "USTRING")
                && crate::source::scalar(to)?.assignable(target.ty)
                && let [arg] = self.text_arguments(record, id)?[..]
            {
                let mut data = vec![20];
                place(&mut data, target);
                self.text_packet(emit::TEXT_FORMAT, None, &data);
                return self.argument(Scalar::Time, record, arg, depth + 1);
            }
            let source = name.split_once("_TO_").and_then(|(from, to)| {
                let ty = crate::source::scalar(from)?;
                if matches!(ty, Narrow | Wide | Unicode)
                    && matches!(to, "STRING" | "WSTRING" | "USTRING")
                {
                    let [arg] = self.text_arguments(record, id)?[..] else {
                        return None;
                    };
                    let actual = self.read_slot(record, arg)?.ty;
                    return integer(actual).then_some(actual);
                }
                (matches!(to, "STRING" | "WSTRING" | "USTRING")
                    && (integer(ty) || ty.real() || ty == Scalar::Bool))
                    .then_some(ty)
            });
            if short || source.is_some() {
                if !matches!(target.ty, Narrow | Wide) && !unicode {
                    return None;
                }
                let [arg] = self.text_arguments(record, id)?[..] else {
                    return None;
                };
                if name.ends_with("WSTRING") && target.ty != Wide {
                    return None;
                }
                if short && let Some(text) = self.text(record, id) {
                    return self.put_text(target, &text);
                }
                let mut dst = Vec::new();
                place(&mut dst, target);
                self.text_packet(emit::TEXT_FORMAT, None, &dst);
                if source == Some(Scalar::Bool) {
                    self.packet.extend([
                        emit::CALL_BUILTIN,
                        Scalar::Bool as u8,
                        builtin::CONVERT,
                        1,
                    ]);
                }
                let first = self.patches.len();
                let start = self.code.len();
                self.expression(record, arg, depth + 1)?;
                let types = check::value(&self.code[start..])?;
                let ty = crate::rules::TYPES[*types.last()? as usize];
                if !(integer(ty) || ty.real() || ty == Scalar::Bool)
                    || source.is_some_and(|s| !s.real() && s != Scalar::Bool && ty.real())
                {
                    return None;
                }
                self.patch(first, start, &types)?;
                self.code.truncate(start);
                return Some(());
            }
        }
        if kind == Kind::Call as u32 {
            let name = self.word(at)?;
            if matches!(name.as_str(), "MUX" | "LIMIT" | "MIN" | "MAX") {
                if let Some(value) = self.text(record, id) {
                    return self.put_text(target, &value);
                }
                return self.text_select(target, record, id, &name);
            }
        }
        if kind == Kind::Call as u32
            && let Some((from, to)) = self.word(at)?.split_once("_TO_")
            && matches!(to, "STRING" | "WSTRING" | "USTRING")
            && matches!(
                from,
                "DATE" | "DT" | "TOD" | "TIME_OF_DAY" | "DATE_AND_TIME"
            )
        {
            let [arg] = self.text_arguments(record, id)?[..] else {
                return None;
            };
            let src = self.read_slot(record, arg)?;
            if !matches!(target.ty, Narrow | Wide | Unicode)
                || (to == "USTRING") != (target.ty == Unicode)
                || to == "WSTRING" && target.ty != Wide
                || crate::source::scalar(from).or_else(|| calendar::type_name(from))? != src.ty
            {
                return None;
            }
            let mut data = vec![match src.ty {
                Scalar::Date => 5,
                Scalar::Dt => 6,
                Scalar::Tod => 7,
                _ => return None,
            }];
            place(&mut data, target);
            data.push(src.base);
            emit::uint(&mut data, src.offset as usize);
            self.text_packet(emit::TEXT_STORE, None, &data);
            return Some(());
        }
        if kind == Kind::Call as u32 && self.word(at)? == "SEL" {
            let [gate, no, yes] = self.text_arguments(record, id)?[..] else {
                return None;
            };
            let ty = self.text(record, if no != 0 { no } else { yes })?.ty;
            let branch = |v| {
                if v == 0 {
                    Some(empty_text(ty))
                } else {
                    self.text(record, v)
                }
            };
            let mut values = [branch(yes)?, branch(no)?];
            if values[0].ty != values[1].ty {
                return None;
            }
            self.packet.extend([emit::IF, 1]);
            if gate == 0 {
                self.packet.extend([BOOLEAN, Scalar::Bool as u8, 0]);
                self.code.push(Scalar::Bool as u32);
            } else {
                self.expression(record, gate, depth + 1)?;
            }
            self.code.push(check::CONDITION);
            for text in &mut values {
                self.packet.push(1);
                self.put_text(target, text)?;
            }
            return Some(());
        }
        let value = self.contextual_text(record, id, target.ty)?;
        self.put_text(target, &value)
    }

    pub(super) fn copy_text(&mut self, target: Slot, source: Slot) -> Option<()> {
        if target.capacity == 0 || source.capacity == 0 {
            return None;
        }
        self.put_text(
            target,
            &Text {
                ty: source.ty,
                pieces: vec![Piece::Slice(source, 0, u16::MAX, false)],
            },
        )
    }

    // A number embedded in a concatenation is formatted at the current
    // cursor. No scratch string or intermediate truncation is needed.
    fn concat_store(&mut self, target: Slot, record: &[u32], id: u32) -> Option<()> {
        let args = self.text_arguments(record, id)?;
        if args.len() < 2 {
            return None;
        }
        if let &[first, last] = args.as_slice()
            && first != 0
            && last != 0
            && target.base <= 1
            && self.read_slot(record, last) == Some(target)
            && let Some(prefix) = self.text(record, first)
            && prefix.ty == target.ty
            && let [Piece::Data(value)] = prefix.pieces.as_slice()
            && value.len() <= 4096
        {
            let mut data = vec![24];
            place(&mut data, target);
            let units = &value[..value.len().min(target.capacity as usize)];
            emit::uint(&mut data, units.len() * 2);
            for unit in units {
                data.extend(unit.to_le_bytes());
            }
            self.text_packet(emit::TEXT_STORE, None, &data);
            return Some(());
        }
        if let &[first, last] = args.as_slice()
            && first != 0
            && last != 0
            && self.read_slot(record, last) == Some(target)
            && let Some(prefix) = self.read_slot(record, first)
            && prefix.ty == target.ty
            && prefix.base <= 1
            && target.base <= 1
        {
            let mut data = vec![22];
            place(&mut data, target);
            place(&mut data, prefix);
            self.text_packet(emit::TEXT_STORE, None, &data);
            return Some(());
        }
        let mut ty = None;
        let mut pieces = Vec::new();
        let mut count = 0usize;
        for arg in args.into_iter().filter(|&a| a != 0) {
            let (kind, at) = node(record, arg)?;
            let t = if let Some(text) = self.text(record, arg) {
                for p in text.pieces {
                    if count != 0 && matches!(p,Piece::Slice(s,..) if s==target) {
                        return None;
                    }
                    p.encode(&mut pieces)?;
                    count += 1;
                }
                text.ty
            } else {
                if kind != Kind::Call as u32 {
                    return None;
                }
                let name = self.word(at)?;
                let (from, to) = name.split_once("_TO_")?;
                let [v] = self.text_arguments(record, arg)?[..] else {
                    return None;
                };
                let src = self.read_slot(record, v)?;
                if crate::source::scalar(from)? != src.ty || !integer(src.ty) || src.base > 1 {
                    return None;
                }
                pieces.extend([3, src.ty as u8, src.base]);
                emit::uint(&mut pieces, src.offset as usize);
                count += 1;
                crate::source::scalar(to)?
            };
            if !matches!(t, Narrow | Wide) || ty.replace(t).is_some_and(|x| x != t) {
                return None;
            }
        }
        if !ty?.assignable(target.ty) {
            return None;
        }
        let mut payload = Vec::new();
        place(&mut payload, target);
        emit::uint(&mut payload, count);
        payload.extend(pieces);
        self.text_packet(emit::TEXT_STORE, None, &payload);
        Some(())
    }

    fn put_text(&mut self, target: Slot, text: &Text) -> Option<()> {
        if !text.ty.assignable(target.ty) {
            return None;
        }
        let mut data = Vec::new();
        if matches!(target.ty, Unicode | Scalar::Uchar) {
            data.push(12);
        }
        place(&mut data, target);
        emit::uint(&mut data, text.pieces.len());
        for (i, piece) in text.pieces.iter().enumerate() {
            // memory.copy tolerates overlap within a single slice. Later
            // slices cannot observe a source overwritten by earlier ones.
            if i > 0 && matches!(piece,Piece::Slice(s,..) if *s==target) {
                return None;
            }
            piece.encode(&mut data)?;
        }
        self.text_packet(emit::TEXT_STORE, None, &data);
        Some(())
    }

    pub(super) fn text_value(
        &mut self,
        record: &[u32],
        id: u32,
        kind: u32,
        name: &str,
    ) -> Option<()> {
        let mut args = if kind == Kind::Call as u32 {
            self.text_arguments(record, id)?
        } else {
            vec![record[id as usize + 1], record[id as usize + 2]]
        };
        let first = *args.first()?;
        if matches!(name, "LEN" | "LEN_CODE_UNIT")
            && args.len() == 1
            && let Some((kind, at)) = node(record, first)
            && kind == Kind::Call as u32
            && self.word(at)?.starts_with("OIP_FN_BYTES_")
        {
            return self.decoded_bytes(record, first, None, Some(name));
        }
        let mut lhs = self.text(record, first)?;
        if let [_, b] = args.as_slice()
            && !character(lhs.ty)
            && name != "FIND"
        {
            let rhs = self.text(record, *b)?;
            if character(rhs.ty) {
                lhs = self.contextual_text(record, first, rhs.ty)?;
            }
        }
        let ty = lhs.ty;
        if character(ty) && matches!(name, "FIND" | "LEN" | "LEN_CODE_UNIT" | "LEN_MAX") {
            return None;
        }
        if name == "LEN_CODE_UNIT" && args.len() == 1 && lhs.pieces.len() > 1 {
            let mut encoded = Vec::new();
            let mut size = 0usize;
            for piece in lhs.pieces {
                let mut data = Vec::new();
                match piece {
                    Piece::Data(s) => {
                        let n = if ty == Unicode {
                            String::from_utf16(&s).ok()?.len()
                        } else {
                            s.len()
                        };
                        data.push(0);
                        data.extend(i32::try_from(n).ok()?.to_le_bytes());
                        size += n;
                    }
                    Piece::Slice(slot, 0, u16::MAX, false) if ty == Unicode => {
                        data.push(13);
                        place(&mut data, slot);
                        size += usize::from(slot.capacity);
                    }
                    _ => return None,
                }
                encoded.push(data);
            }
            if size > 32767 || encoded.len() > 32 {
                return None;
            }
            for _ in 1..encoded.len() {
                self.packet.extend([19, Scalar::Int as u8]);
            }
            for value in encoded {
                self.packet.extend([emit::TEXT_VALUE, Scalar::Int as u8]);
                emit::uint(&mut self.packet, value.len());
                self.packet.extend(value);
            }
            self.code.push(Scalar::Int as u32);
            return Some(());
        }
        let left = lhs.whole()?;
        if (3..=32).contains(&args.len()) {
            let op = match name {
                "EQ" => 2,
                "LT" => 4,
                "GT" => 5,
                "LE" => 6,
                "GE" => 7,
                _ => return None,
            };
            let mut pieces = vec![left];
            for &id in &args[1..] {
                let v = self.text(record, id)?;
                if v.ty != ty {
                    return None;
                }
                pieces.push(v.whole()?);
            }
            let pairs = pieces
                .windows(2)
                .map(|p| (&p[0], &p[1]))
                .collect::<Vec<_>>();
            self.text_condition(op, &pairs)?;
            self.code.push(Scalar::Bool as u32);
            return Some(());
        }
        let mut data = Vec::new();
        let constant = |n: i32| {
            let mut bytes = vec![0];
            bytes.extend(n.to_le_bytes());
            bytes
        };
        let result = match (name, args.as_mut_slice()) {
            (_, [_]) if character(ty) && name.contains("_TO_") => {
                let (from, to) = name.split_once("_TO_")?;
                if crate::source::scalar(from)? != ty {
                    return None;
                }
                match left {
                    Piece::Data(s) => {
                        data = constant(char::decode_utf16(s).next()?.ok()? as i32);
                    }
                    Piece::Slice(slot, ..) => {
                        data.push(15);
                        place(&mut data, slot);
                    }
                }
                let dst = crate::source::scalar(to)?;
                if !matches!(
                    dst,
                    Scalar::Byte
                        | Scalar::Word
                        | Scalar::Dword
                        | Scalar::Usint
                        | Scalar::Uint
                        | Scalar::Udint
                ) {
                    return None;
                }
                self.packet
                    .extend([emit::CALL_BUILTIN, dst as u8, builtin::CONVERT, 1]);
                self.text_packet(emit::TEXT_VALUE, Some(Scalar::Udint), &data);
                *self.code.last_mut()? = dst as u32;
                return Some(());
            }
            ("LEN" | "LEN_CODE_UNIT", [_]) if ty == Unicode => {
                let bytes = name == "LEN_CODE_UNIT";
                let size = match left {
                    Piece::Data(s) => {
                        let value = String::from_utf16(&s).ok()?;
                        let n = if bytes {
                            value.len()
                        } else {
                            value.chars().count()
                        };
                        data = constant(if bytes { n as i32 } else { n as i16 as i32 });
                        n
                    }
                    Piece::Slice(slot, ..) => {
                        data.push(if bytes { 13 } else { 12 });
                        place(&mut data, slot);
                        slot.capacity as usize
                    }
                };
                if bytes && size > 32767 {
                    Scalar::Dint
                } else {
                    Scalar::Int
                }
            }
            ("LEN" | "LEN_MAX" | "LEN_CODE_UNIT", [_]) => {
                match left {
                    Piece::Data(s) if name != "LEN_MAX" && s.len() <= 32767 => {
                        data = constant(s.len() as i16 as i32)
                    }
                    Piece::Slice(slot, ..) if name == "LEN_MAX" => {
                        data = constant(slot.capacity as i32);
                        if slot.capacity > 32767 {
                            self.text_packet(emit::TEXT_VALUE, Some(Scalar::Dint), &data);
                            return Some(());
                        }
                    }
                    Piece::Slice(slot, ..) => {
                        if name == "LEN_CODE_UNIT" && slot.capacity > 32767 {
                            return None;
                        }
                        self.address(
                            emit::LOAD,
                            Slot {
                                ty: Scalar::Int,
                                capacity: 0,
                                ..slot
                            },
                        );
                        self.code.push(Scalar::Int as u32);
                        return Some(());
                    }
                    _ => return None,
                }
                Scalar::Int
            }
            (name, [_])
                if name.starts_with("STRING_TO_")
                    || name.starts_with("WSTRING_TO_")
                    || name.starts_with("USTRING_TO_") =>
            {
                if !matches!(ty, Narrow | Wide | Unicode)
                    || crate::source::scalar(name.split_once("_TO_")?.0)? != ty
                {
                    return None;
                }
                let result = crate::source::scalar(name.split_once("_TO_")?.1)?;
                if !(result.number() || result.bits() || result == Scalar::Bool) {
                    return None;
                }
                let wide = matches!(result, Scalar::Lint | Scalar::Ulint | Scalar::Lword);
                if !wide {
                    let mut arg = Vec::new();
                    match left {
                        Piece::Data(s) => {
                            let text = String::from_utf16(&s).ok()?;
                            let n = if result == Scalar::Bool
                                && text.trim().eq_ignore_ascii_case("TRUE")
                            {
                                1.
                            } else {
                                decimal_prefix(&text)?
                            };
                            arg.extend([emit::INTEGER, Scalar::Lreal as u8]);
                            arg.extend(n.to_le_bytes());
                        }
                        Piece::Slice(slot, ..) => {
                            data.push(if result == Scalar::Bool { 11 } else { 10 });
                            place(&mut data, slot);
                            arg.extend([emit::TEXT_VALUE, Scalar::Lreal as u8]);
                            emit::uint(&mut arg, data.len());
                            arg.extend(data);
                        }
                    }
                    self.packet
                        .extend([emit::CALL_BUILTIN, result as u8, builtin::ROUND, 1]);
                    self.packet.extend(arg);
                    self.code.push(result as u32);
                    return Some(());
                }
                match left {
                    Piece::Slice(slot, ..) => {
                        data.push(8);
                        place(&mut data, slot);
                    }
                    Piece::Data(s) => {
                        let n = integer_text(&String::from_utf16(&s).ok()?)?;
                        self.packet.extend([emit::EXACT, result as u8]);
                        self.packet.extend(n.to_le_bytes());
                        self.code.push(result as u32);
                        return Some(());
                    }
                }
                result
            }
            (_, [_, b]) => {
                let rhs = self.contextual_text(record, *b, ty)?;
                if rhs.ty != ty {
                    return None;
                }
                let right = rhs.whole()?;
                if name == "FIND" && matches!((&left, &right), (Piece::Data(_), Piece::Slice(..))) {
                    // The nested form gives the literal a slot to search.
                    return None;
                }
                let op = match name {
                    "FIND" => 1,
                    "=" | "EQ" => 2,
                    "<>" | "NE" => 3,
                    "<" | "LT" => 4,
                    ">" | "GT" => 5,
                    "<=" | "LE" => 6,
                    ">=" | "GE" => 7,
                    _ => return None,
                };
                if op == 1 && ty == Unicode {
                    let Piece::Data(needle) = right else {
                        return None;
                    };
                    match left {
                        Piece::Data(haystack) => {
                            let a = String::from_utf16(&haystack).ok()?;
                            let b = String::from_utf16(&needle).ok()?;
                            data = constant(
                                a.find(&b)
                                    .map_or(0, |at| (a[..at].chars().count() + 1) as i16 as i32),
                            );
                        }
                        Piece::Slice(slot, ..) => {
                            data.push(14);
                            place(&mut data, slot);
                            Piece::Data(needle).encode(&mut data)?;
                        }
                    }
                } else {
                    data.push(op);
                    left.encode(&mut data)?;
                    right.encode(&mut data)?;
                }
                if op == 1 { Scalar::Int } else { Scalar::Bool }
            }
            _ => return None,
        };
        self.text_packet(emit::TEXT_VALUE, Some(result), &data);
        Some(())
    }
}

#[cfg(test)]
mod tests {
    fn compile(src: &str) -> Option<crate::Image> {
        crate::Compiler::default().compile(&src.encode_utf16().collect::<Vec<_>>())
    }

    #[test]
    fn live_ranges_and_search_respect_width_and_aliases() {
        compile(
            "VAR a,b:STRING; d:STRING[2]; n:INT; p:DINT; w,v:WSTRING; END_VAR
            d:=RIGHT(a,n); d:=LEFT(a,p); d:=MID(P:=p,IN:=a,L:=n);
            d:=INSERT(a,b,p); d:=REPLACE(a,'X',n,p); a:=DELETE(a,n,p);
            n:=FIND(a,b); w:=MID(w,2,p); n:=FIND(w,v);",
        )
        .unwrap();
        for stmt in [
            "d:=MID(a,n,TRUE);",
            "d:=INSERT(a,w,n);",
            "a:=REPLACE(a,b,n,p);",
        ] {
            assert!(
                compile(&format!(
                    "VAR a,b,d:STRING; w:WSTRING; n,p:INT; END_VAR {stmt}"
                ))
                .is_none()
            );
        }
    }

    #[test]
    fn unicode_capacities_use_utf8_bytes_and_keep_complete_scalars() {
        let image = compile(
            "VAR a:USTRING[3]:=USTRING#'$01F600x';
            b:USTRING[4]:=USTRING#'$01F600x'; c:USTRING[6]:=USTRING#'$01F600$0000E9x';
            letter:UCHAR:='$41'; empty:WCHAR; END_VAR",
        )
        .unwrap();
        for (slot, value) in image.main.fields.iter().zip(["", "😀", "😀é", "A", "\0"]) {
            let data = value.encode_utf16().collect::<Vec<_>>();
            assert_eq!(slot.text.as_deref(), Some(data.as_slice()));
        }
        compile(
            "VAR s:USTRING:=USTRING#'$0000E9$01F600$0003B1'; n,p,bytes:INT;
            a,b,c,d,e,f:USTRING; END_VAR
            n:=LEN(s); bytes:=LEN_CODE_UNIT(s); p:=FIND(s,USTRING#'$0003B1');
            a:=LEFT(s,2); b:=RIGHT(s,2); c:=MID(s,1,2); d:=INSERT(s,USTRING#'!',2);
            e:=DELETE(s,1,2); f:=REPLACE(s,USTRING#'z',1,2);",
        )
        .unwrap();
        compile(
            "FUNCTION Mark:USTRING[8] VAR_IN_OUT label:USTRING[8]; id:LINT; END_VAR
            label:=CONCAT(label,USTRING#'$0000B5'); id:=id+1; Mark:=label; END_FUNCTION
            VAR text,copy:USTRING[8]; num:LINT:=LINT#9007199254740992; END_VAR
            copy:=Mark(text,num);",
        )
        .unwrap();
    }

    #[test]
    fn character_literals_conversions_and_context() {
        compile(
            r#"VAR a:CHAR:=CHAR#'A'; w:WCHAR:=WCHAR#"$03A9"; u:UCHAR:=UCHAR#'$01F600';
            x:BYTE; y:WORD; z:DWORD; same:BOOL; s:USTRING[8]; END_VAR
            x:=CHAR_TO_BYTE(a); y:=WCHAR_TO_WORD(w); z:=UCHAR_TO_DWORD(u);
            a:=BYTE_TO_CHAR(x); w:=WORD_TO_WCHAR(y); u:=DWORD_TO_UCHAR(z);
            s:=CONCAT(UCHAR_TO_USTRING(u),USTRING#'$0000E9abc');
            same:=a='A' AND '😀'=u;"#,
        )
        .unwrap();
        for bad in [
            "CHAR[1]",
            "UCHAR[4]",
            "CHAR:='ab'",
            "CHAR:=CHAR#'Ω'",
            "UCHAR:=UCHAR#''",
            "UCHAR:=UCHAR#'$110000'",
            "UCHAR:=UCHAR#'$00D800'",
            "UCHAR:=UCHAR#'$0012'",
            "USTRING:=USTRING#'$00DE00'",
            "WCHAR:=\"$D800\"",
            "WCHAR:=WCHAR#\"😀\"",
            "CHAR:=STRING#'a'",
        ] {
            assert!(compile(&format!("VAR c:{bad}; END_VAR")).is_none(), "{bad}");
        }
        for stmt in [
            "a:=s;",
            "a:=STRING#'A';",
            "ok:=a='ab';",
            "a:=CONCAT('a','b');",
            "a:=TO_STRING(9);",
            "n:=LEN(a);",
        ] {
            assert!(
                compile(&format!(
                    "VAR a:CHAR; s:STRING; ok:BOOL; n:INT; END_VAR {stmt}"
                ))
                .is_none(),
                "{stmt}"
            );
        }
    }

    #[test]
    fn stores_both_widths_and_preserves_utf16_initializers() {
        let img = compile(
            r#"VAR s:STRING[3] := 'Ab$43d'; w:WSTRING[8] := "$00E9t$00E9"; END_VAR
            VAR_OUTPUT n:INT; v:WSTRING; ok:BOOL; END_VAR
            v := STRING_TO_WSTRING(CONCAT(s,'1'));
            n := FIND(w,"t"); ok := w < v; s := MID(P:=2, IN:=s, L:=3);"#,
        )
        .unwrap();
        let fields = img.main.fields;
        assert_eq!((fields[0].capacity, fields[1].capacity), (3, 8));
        assert_eq!(fields[1].text.as_deref(), Some(&[233, 116, 233][..]));
        let i = (img.base + fields[0].offset) as usize;
        assert_eq!(&img.initial[i..i + 8], &[3, 0, 65, 0, 98, 0, 67, 0]);
        assert!(img.main.module.starts_with(b"\0asm"));
    }

    #[test]
    fn retains_field_and_array_capacities() {
        let img = compile(r#"TYPE Label : STRUCT name : WSTRING[8]; id : INT; END_STRUCT; END_TYPE
            VAR t : Label; u : Label; a : ARRAY [0..2] OF WSTRING[4]; b : ARRAY [0..2] OF WSTRING[4]; END_VAR
            VAR_OUTPUT x : WSTRING; y : WSTRING; n : INT; id : INT; END_VAR
            t.name := "conveyor-long"; t.id := 7; u := t;
            a[1] := "abcdef"; b := a;
            x := u.name; y := b[1]; n := LEN(b[0]); id := u.id;"#).unwrap();
        assert_eq!(img.main.fields[0].capacity, 8);
        assert_eq!(img.main.fields[4].capacity, 4);
        assert_eq!(img.main.fields[5].offset - img.main.fields[4].offset, 10);
    }

    #[test]
    fn function_and_inout_strings() {
        compile(
            r#"FUNCTION Wrap : WSTRING
            VAR_INPUT s : WSTRING; END_VAR
            Wrap := CONCAT("[", s, "]");
            END_FUNCTION
            FUNCTION_BLOCK Stamp
            VAR_IN_OUT text : WSTRING; END_VAR
            VAR_OUTPUT len : INT; last : WSTRING; END_VAR
            text := CONCAT(text, "!"); len := LEN(text); last := RIGHT(text, 1);
            END_FUNCTION_BLOCK
            VAR st : Stamp; w : WSTRING := "go"; END_VAR
            VAR_OUTPUT out : WSTRING; n : INT; l : WSTRING; END_VAR
            st(text := w); out := Wrap(w); n := st.len; l := st.last;"#,
        )
        .unwrap();
    }

    #[test]
    fn calendar_conversions_share_the_literal_parser() {
        compile("VAR d:DATE := D#2024-02-29; t:TOD := TOD#07:05:09.5; x:DT := DT#2024-02-29-07:05:09; s:STRING; END_VAR
            s:=DATE_TO_STRING(d); s:=DT_TO_STRING(x); s:=TOD_TO_STRING(t); t := STRING_TO_TOD(s);
            d:= STRING_TO_DATE('D#2024-02-29'); x:=STRING_TO_DT('2024-02-29-00:00:01'); d:=STRING_TO_DATE('tomorrow');").unwrap();
    }

    #[test]
    fn decimal_text_rounds_after_scaling_and_preserves_whole_numbers() {
        for (text, want) in [
            ("2.5", 2),
            ("3.5", 4),
            ("-3.5", -4),
            ("2.55e+1", 26),
            ("15e-1", 2),
            ("-1.23E3", -1230),
            ("1_2.5", 12),
            (".75", 1),
            ("1e500", 0),
            ("1e-500", 0),
            ("9007199254740993", 9007199254740993i64),
            ("16#FFFF_FFFF_FFFF_FFFF", -1),
            ("18446744073709551616", 0),
            ("42x", 42),
            ("no digits", 0),
        ] {
            assert_eq!(super::integer_text(text), Some(want as u64), "{text}");
            compile(&format!(
                "VAR s:STRING:='{text}'; a,b:LINT; c:ULINT; END_VAR
               a:=STRING_TO_LINT(s); b:=STRING_TO_LINT('{text}'); c:=STRING_TO_ULINT(s);"
            ))
            .unwrap();
        }
    }

    #[test]
    fn integer_boolean_and_decimal_text_roundtrip() {
        for (value, n) in [
            ("  +1_2.5e1", 125.),
            ("-2.5ms", -2.5),
            ("16#FF", 255.),
            ("x", 0.),
        ] {
            assert_eq!(super::decimal_prefix(value), Some(n));
        }
        compile(
            r#"VAR s:STRING; w:WSTRING; n:DINT; b:BOOL; f:LREAL; x:LWORD; END_VAR
            s:=TO_STRING(n+1); n:=STRING_TO_DINT(s); s:=BOOL_TO_STRING(b);
            b:=STRING_TO_BOOL(s); w:="3.25"; f:=WSTRING_TO_LREAL(w);
            x:=STRING_TO_LWORD('16#ffff_ffff_ffff_ffff'); s:=LWORD_TO_STRING(x);"#,
        )
        .unwrap();
        for stmt in [
            "x:=WSTRING_TO_WORD(s);",
            "x:=STRING_TO_WORD(w);",
            "s:=TO_WSTRING(x);",
        ] {
            assert!(
                compile(&format!("VAR x:WORD; s:STRING; w:WSTRING; END_VAR {stmt}")).is_none(),
                "{stmt}"
            );
        }
    }

    #[test]
    fn exact_integer_strings() {
        compile("VAR big : LINT := 9007199254740993; digits : STRING := '9007199254740993'; s : STRING; back : LINT; END_VAR
            s := LINT_TO_STRING(big); back := STRING_TO_LINT(digits);").unwrap();
    }

    #[test]
    fn reject_unbound_and_aliasing_inouts() {
        compile(
            "FUNCTION_BLOCK B VAR_IN_OUT a,b:INT; END_VAR
                VAR_OUTPUT c:INT; END_VAR a := b; c:=9; END_FUNCTION_BLOCK
                VAR obj:B; x,y:INT; END_VAR obj(a:=x,b:=y,c=>x);",
        )
        .unwrap();
        for args in ["", "a:=x", "a:=x,b:=x", "a:=x,b:=1"] {
            assert!(
                compile(&format!(
                    "FUNCTION_BLOCK B VAR_IN_OUT a,b:INT; END_VAR
                VAR_OUTPUT c:INT; END_VAR a := b; END_FUNCTION_BLOCK
                VAR obj:B; x,y:INT; END_VAR obj({args});"
                ))
                .is_none(),
                "{args}"
            );
        }
    }

    #[test]
    fn mixed_types_and_invalid_formals_rejected() {
        for stmt in [
            "s:=w;",
            "s:=42;",
            "n:=s;",
            "n:=LEN(1);",
            "w:=CONCAT(w,s);",
            "n:=STRING_TO_INT(w);",
            "s:=MID(IN:=s,L:=1,L:=2);",
            "s:=MID(IN:=s,P:=2);",
            "s:=s+s;",
        ] {
            assert!(
                compile(&format!("VAR w:WSTRING; s:STRING; n:INT; END_VAR {stmt}")).is_none(),
                "{stmt}"
            );
        }
    }
}

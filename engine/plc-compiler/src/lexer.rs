//! Structured Text spans use the editor's UTF-16 offsets. Token indices must
//! stay the same for the parser and the editor, so pragmas follow the EOF.

pub const STRIDE: usize = 5; // kind, start, end (exclusive), line, column
pub const EOF: u32 = 0;
pub const IDENT: u32 = 1;
pub const KW: u32 = 2;
pub const OP: u32 = 3;
pub const NUM: u32 = 4;
pub const STR: u32 = 5;
pub const ADDR: u32 = 6;
pub const QUALIFIED: u32 = 7;
pub const PRAGMA: u32 = 8;
pub const ERROR: u32 = 9;

pub fn eq_ascii(text: &[u16], upper: &[u8]) -> bool {
    text.len() == upper.len()
        && text
            .iter()
            .zip(upper)
            .all(|(&ch, &expected)| ch < 128 && (ch as u8).to_ascii_uppercase() == expected)
}

/// Whether the token after `i` is a keyword that only follows a complete operand.
/// The word at `i` is then a variable: STEP, LADDER, EXTENDS and other words that open a
/// declaration or a diagram are not reserved, and `CASE Step OF` reads one.
pub(crate) fn before_operator(source: &[u16], rows: &[[u32; STRIDE]], i: usize) -> bool {
    rows.get(i + 1).is_some_and(|r| {
        r[0] == KW
            && [
                b"OF".as_slice(),
                b"TO",
                b"BY",
                b"DO",
                b"THEN",
                b"AND",
                b"OR",
                b"XOR",
                b"MOD",
                b"END_REPEAT",
            ]
            .iter()
            .any(|key| eq_ascii(&source[r[1] as usize..r[2] as usize], key))
    })
}

/// Whether LADDER or FBD at `i` can open a diagram, rather than name a variable or a POU.
pub(crate) fn opens_sheet(source: &[u16], rows: &[[u32; STRIDE]], i: usize) -> bool {
    let is = |r: &[u32; STRIDE], keys: &[&[u8]]| {
        keys.iter()
            .any(|key| eq_ascii(&source[r[1] as usize..r[2] as usize], key))
    };
    if before_operator(source, rows, i)
        || rows
            .get(i + 1)
            .is_some_and(|r| r[0] == OP && !is(r, &[b"|", b"(", b"[", b";"]))
    {
        return false;
    }
    let Some(previous) = i.checked_sub(1).map(|p| &rows[p]) else {
        return true;
    };
    match previous[0] {
        OP => is(previous, &[b";"]),
        IDENT => !is(previous, &[b"PROGRAM"]),
        KW => !is(
            previous,
            &[
                b"CASE", b"IF", b"ELSIF", b"WHILE", b"UNTIL", b"FOR", b"TO", b"BY", b"NOT", b"AND",
                b"OR", b"XOR", b"MOD", b"FUNCTION", b"FUNCTION_BLOCK",
            ],
        ),
        _ => true,
    }
}

#[derive(Clone, Copy)]
enum Word {
    Identifier,
    Keyword,
    Numeric,
    String,
    Calendar,
    Duration,
}

pub fn scalar_keyword(text: &[u16]) -> bool {
    eq_ascii(text, b"BOOL")
        || matches!(
            word(text, false),
            Word::Numeric | Word::Duration | Word::String
        )
}

// Calendar types and the short duration prefixes can also be variable names.
// PROGRAM, TASK and related contextual keywords are read by the parser.
fn word(letters: &[u16], prefix: bool) -> Word {
    let mut upper = [0u8; b"END_FUNCTION_BLOCK".len()];
    if letters.len() > upper.len() {
        return Word::Identifier;
    }
    for (out, &ch) in upper.iter_mut().zip(letters) {
        *out = (ch as u8).to_ascii_uppercase();
    }
    match &upper[..letters.len()] {
        b"SINT" | b"INT" | b"DINT" | b"LINT" | b"USINT" | b"UINT" | b"UDINT" | b"ULINT"
        | b"BYTE" | b"WORD" | b"DWORD" | b"LWORD" | b"REAL" | b"LREAL" => Word::Numeric,
        b"STRING" | b"WSTRING" | b"USTRING" | b"CHAR" | b"WCHAR" | b"UCHAR" => Word::String,
        b"TIME" | b"LTIME" => Word::Duration,
        b"T" | b"LT" if prefix => Word::Duration,
        b"D" | b"LD" | b"DATE" | b"LDATE" | b"TOD" | b"LTOD" | b"TIME_OF_DAY" | b"LTIME_OF_DAY"
        | b"DT" | b"LDT" | b"DATE_AND_TIME" | b"LDATE_AND_TIME"
            if prefix =>
        {
            Word::Calendar
        }
        b"BOOL"
        | b"VAR"
        | b"VAR_INPUT"
        | b"VAR_OUTPUT"
        | b"VAR_TEMP"
        | b"VAR_GLOBAL"
        | b"VAR_IN_OUT"
        | b"VAR_EXTERNAL"
        | b"END_VAR"
        | b"CONSTANT"
        | b"IF"
        | b"THEN"
        | b"ELSIF"
        | b"ELSE"
        | b"END_IF"
        | b"CASE"
        | b"OF"
        | b"END_CASE"
        | b"FOR"
        | b"TO"
        | b"BY"
        | b"DO"
        | b"END_FOR"
        | b"WHILE"
        | b"END_WHILE"
        | b"REPEAT"
        | b"UNTIL"
        | b"END_REPEAT"
        | b"EXIT"
        | b"CONTINUE"
        | b"RETURN"
        | b"FUNCTION_BLOCK"
        | b"END_FUNCTION_BLOCK"
        | b"FUNCTION"
        | b"END_FUNCTION"
        | b"ARRAY"
        | b"TYPE"
        | b"END_TYPE"
        | b"STRUCT"
        | b"END_STRUCT"
        | b"AND"
        | b"OR"
        | b"XOR"
        | b"NOT"
        | b"MOD"
        | b"TRUE"
        | b"FALSE" => Word::Keyword,
        _ => Word::Identifier,
    }
}

struct Cursor<'a> {
    source: &'a [u16],
    i: usize,
    line: u32,
    line_start: usize,
}

impl Cursor<'_> {
    // Non-ASCII input must never alias a delimiter in the low byte.
    fn look(&self, n: usize) -> u8 {
        match self.source.get(self.i + n) {
            Some(&c) if c < 128 => c as u8,
            _ => 255,
        }
    }

    fn ch(&self) -> u8 {
        self.look(0)
    }

    fn take(&mut self, c: u8) -> bool {
        if self.ch() == c {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn advance_line(&mut self) {
        self.line += 1;
        self.i += 1;
        self.line_start = self.i;
    }

    fn digits(&mut self) {
        while self.ch().is_ascii_digit() || self.ch() == b'_' {
            self.i += 1;
        }
    }

    fn number(&mut self) -> u32 {
        self.digits();
        if self.take(b'#') {
            // Include invalid digits so the value reader can underline one.
            while self.ch().is_ascii_alphanumeric() || self.ch() == b'_' {
                self.i += 1;
            }
            return NUM;
        }
        if self.ch() == b'.' && self.look(1).is_ascii_digit() {
            self.i += 1;
            self.digits();
        }
        if matches!(self.ch(), b'e' | b'E') && matches!(self.look(1), b'0'..=b'9' | b'+' | b'-') {
            self.i += 1;
            self.sign();
            self.digits();
        }
        NUM
    }

    fn sign(&mut self) {
        if matches!(self.ch(), b'+' | b'-') {
            self.i += 1;
        }
    }

    fn quoted(&mut self) -> u32 {
        let quote = self.ch();
        self.i += 1;
        while self.i < self.source.len() && self.ch() != b'\n' {
            if self.take(quote) {
                return STR;
            }
            if self.take(b'$') && (self.i == self.source.len() || self.ch() == b'\n') {
                return ERROR;
            }
            self.i += 1;
        }
        ERROR
    }

    fn identifier(&mut self) -> u32 {
        let start = self.i;
        while self.ch().is_ascii_alphanumeric() || self.ch() == b'_' {
            self.i += 1;
        }
        let class = word(&self.source[start..self.i], self.ch() == b'#');
        if !self.take(b'#') {
            return if matches!(class, Word::Identifier) {
                IDENT
            } else {
                KW
            };
        }
        match class {
            Word::String if matches!(self.ch(), b'\'' | b'"') => self.quoted(),
            Word::Numeric => {
                self.sign();
                self.number()
            }
            Word::Duration => {
                self.sign();
                while self.ch().is_ascii_alphanumeric() || matches!(self.ch(), b'_' | b'.') {
                    self.i += 1;
                }
                NUM
            }
            Word::Calendar => {
                while matches!(self.ch(), b'0'..=b'9' | b':' | b'.' | b'-') {
                    self.i += 1;
                }
                // D#2024-01-02-D#2024-01-01 has a subtraction between the dates.
                while self.source[self.i - 1] == u16::from(b'-') {
                    self.i -= 1;
                }
                NUM
            }
            _ if self.ch().is_ascii_alphabetic() || self.ch() == b'_' => {
                while self.ch().is_ascii_alphanumeric() || self.ch() == b'_' {
                    self.i += 1;
                }
                QUALIFIED
            }
            _ => ERROR,
        }
    }

    fn address(&mut self, after_dot: bool) -> u32 {
        let start = self.i;
        self.i += 1;
        while self.ch().is_ascii_alphabetic() {
            self.i += 1;
        }
        let partial = after_dot
            && self.i == start + 2
            && matches!(
                (self.source[start + 1] as u8).to_ascii_uppercase(),
                b'X' | b'B' | b'W' | b'D'
            );
        let star = self.take(b'*');
        let digits = self.i;
        let mut dotted = false;
        while self.ch().is_ascii_digit() || self.ch() == b'.' {
            if self.ch() == b'.' {
                if matches!(self.look(1), b'.' | b'%') {
                    break;
                }
                dotted = true;
            }
            self.i += 1;
        }
        if partial && !star && !dotted && self.i > digits {
            NUM
        } else {
            ADDR
        }
    }
}

pub fn lex(source: &[u16], out: &mut Vec<u32>) {
    lex_from(source, out, 0, 1, 1, false);
}

/// Resume at a known token boundary. A dot before the boundary changes %X3
/// from a direct address to a bit selection, even across whitespace.
pub fn lex_from(
    source: &[u16],
    out: &mut Vec<u32>,
    start: usize,
    line: u32,
    col: u32,
    mut after_dot: bool,
) {
    out.clear();
    let mut pragmas = Vec::new();
    let mut cur = Cursor {
        source,
        i: start,
        line,
        line_start: start.saturating_sub(col.saturating_sub(1) as usize),
    };
    loop {
        let i = cur.i;
        let line = cur.line;
        let col = (i - cur.line_start + 1) as u32;
        let kind = match cur.ch() {
            _ if i == source.len() => EOF,
            b' ' | b'\t' | b'\r' => {
                cur.i += 1;
                continue;
            }
            b'\n' => {
                cur.advance_line();
                continue;
            }
            b'/' if cur.look(1) == b'/' => {
                cur.i += 2;
                while cur.i < source.len() && cur.ch() != b'\n' {
                    cur.i += 1;
                }
                continue;
            }
            b'{' | b'(' if cur.ch() == b'{' || cur.look(1) == b'*' => {
                let pragma = cur.ch() == b'{';
                cur.i += if pragma { 1 } else { 2 };
                while cur.i < source.len()
                    && !(if pragma {
                        cur.ch() == b'}'
                    } else {
                        cur.ch() == b'*' && cur.look(1) == b')'
                    })
                {
                    if cur.ch() == b'\n' {
                        cur.advance_line();
                    } else {
                        cur.i += 1;
                    }
                }
                if cur.i < source.len() {
                    if pragma {
                        cur.i += 1;
                        pragmas.extend_from_slice(&[PRAGMA, i as u32, cur.i as u32, line, col]);
                    } else {
                        cur.i += 2;
                    }
                    continue;
                }
                ERROR
            }
            b'\'' | b'"' => cur.quoted(),
            b'0'..=b'9' => cur.number(),
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => cur.identifier(),
            b'%' => cur.address(after_dot),
            b'&' => {
                cur.i += 1;
                KW
            }
            b'+' | b'-' | b'*' | b'/' | b'(' | b')' | b'[' | b']' | b'<' | b'>' | b'=' | b','
            | b';' | b':' | b'.' | b'|' | b'?' | b'^' => {
                cur.i += match (cur.ch(), cur.look(1)) {
                    (b':' | b'<' | b'>', b'=')
                    | (b'=' | b'<', b'>')
                    | (b'.', b'.')
                    | (b'*', b'*') => 2,
                    _ => 1,
                };
                OP
            }
            _ => {
                cur.i += 1;
                ERROR
            }
        };
        out.extend_from_slice(&[kind, i as u32, cur.i as u32, line, col]);
        if kind == ERROR {
            return;
        }
        if kind == EOF {
            out.extend_from_slice(&pragmas);
            return;
        }
        after_dot = kind == OP && cur.i == i + 1 && source[i] == u16::from(b'.');
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans(text: &str) -> Vec<[u32; STRIDE]> {
        let mut words = Vec::new();
        lex(&text.encode_utf16().collect::<Vec<_>>(), &mut words);
        words.as_chunks::<STRIDE>().0.to_vec()
    }

    #[test]
    fn positions_count_utf16_units_and_pragmas_are_out_of_band() {
        assert_eq!(
            spans("(*🐝*) A\r\n{one\n two} &x"),
            [
                [IDENT, 7, 8, 1, 8],
                [KW, 21, 22, 3, 7],
                [IDENT, 22, 23, 3, 8],
                [EOF, 23, 23, 3, 9],
                [PRAGMA, 10, 20, 2, 1],
            ]
        );
    }

    #[test]
    fn separates_addresses_ranges_and_exponents() {
        let text = "%MW2.%X3:=a[1..2]**3.4E-5;";
        assert_eq!(
            spans(text).iter().map(|t| t[0]).collect::<Vec<_>>(),
            [
                ADDR, OP, NUM, OP, IDENT, OP, NUM, OP, NUM, OP, OP, NUM, OP, EOF
            ]
        );
        assert_eq!(spans("MODE#On")[0][0], QUALIFIED);
        assert_eq!(spans("LTIME#-1ns")[0][0], NUM);
        assert_eq!(spans("USTRING#'a$'b'")[0], [STR, 0, 14, 1, 1]);
    }

    #[test]
    fn truncated_input_never_consumes_the_next_line() {
        assert_eq!(spans("x 'str\nend'")[1], [ERROR, 2, 6, 1, 3]);
        assert_eq!(spans("// ok\n(*")[0], [ERROR, 6, 8, 2, 1]);
        assert_eq!(spans("{")[0], [ERROR, 0, 1, 1, 1]);
        assert_eq!(spans("'$")[0], [ERROR, 0, 2, 1, 1]);
        // The low byte of U+0128 is the opening parenthesis.
        assert_eq!(spans("\u{128}*")[0][0], ERROR);
    }
}

//! Recover syntax errors after a failed build. Complete parser records
//! are skipped, so only malformed declarations and statements need a walk.
use super::{Doc, section};
use crate::{
    lexer::{ADDR, EOF, IDENT, KW, NUM, QUALIFIED, STR},
    parser::{DECL, FLAGS, STMT},
};

enum Stop {
    Broken,
    Defer,
}
type Check = Result<(), Stop>;
struct Cursor<'a, 'b> {
    doc: &'a mut Doc<'b>,
    tree: &'a [u32],
    i: usize,
}

pub(super) fn recover(doc: &mut Doc, tree: &[u32]) -> bool {
    let mut cursor = Cursor { doc, tree, i: 0 };
    if matches!(cursor.file(), Err(Stop::Defer)) {
        doc.errors.clear();
    }
    !doc.errors.is_empty()
}

impl Cursor<'_, '_> {
    fn key(&self) -> &str {
        self.doc.key(self.i)
    }
    fn kind(&self) -> u32 {
        self.doc.kind(self.i)
    }
    fn next_is(&self, value: &str) -> bool {
        self.doc.key(self.i + 1) == value
    }
    fn take(&mut self, value: &str) -> bool {
        if self.key() != value {
            return false;
        }
        self.i += 1;
        true
    }
    fn fail(&mut self, msg: impl Into<String>) -> Check {
        let message = msg.into();
        let offset = self.doc.rows[self.i][1];
        if !self
            .doc
            .errors
            .iter()
            .rev()
            .take_while(|d| d.offset == offset)
            .any(|d| d.message == message)
        {
            self.doc.report(self.i, 1, message);
        }
        Err(Stop::Broken)
    }
    fn expect(&mut self, value: &str) -> Check {
        if self.take(value) {
            return Ok(());
        }
        if value.as_bytes()[0].is_ascii_uppercase() {
            self.fail(format!("expected {value}"))
        } else {
            self.fail(format!("expected '{value}'"))
        }
    }
    fn name(&mut self, what: &str) -> Check {
        if self.kind() != IDENT {
            return self.fail(format!("expected {what}"));
        }
        self.i += 1;
        Ok(())
    }
    fn token_name(&self) -> &str {
        match self.kind() {
            KW => self.key(),
            EOF => "eof",
            _ => self.doc.spelling(self.i),
        }
    }
    fn skip(&mut self, flag: u32) -> bool {
        let Some(&entry) = self.tree.get(self.i) else {
            return false;
        };
        if entry & FLAGS != flag || entry == 0 {
            return false;
        }
        self.i = self.tree[(entry & !FLAGS) as usize] as usize;
        true
    }
    fn synchronise(&mut self, before: usize, end: &[&str]) {
        if self.i == before && self.kind() != EOF {
            self.i += 1;
        }
        while !self.at_end(end) {
            if self.take(";")
                || matches!(
                    self.key(),
                    "IF" | "CASE"
                        | "FOR"
                        | "WHILE"
                        | "REPEAT"
                        | "EXIT"
                        | "CONTINUE"
                        | "RETURN"
                        | "END_IF"
                        | "ELSIF"
                        | "ELSE"
                        | "END_CASE"
                        | "END_FOR"
                        | "END_WHILE"
                        | "UNTIL"
                        | "END_REPEAT"
                        | "END_VAR"
                        | "END_TYPE"
                        | "END_STRUCT"
                        | "END_FUNCTION"
                        | "END_FUNCTION_BLOCK"
                )
            {
                break;
            }
            self.i += 1;
        }
    }

    fn file(&mut self) -> Check {
        loop {
            if self.take("TYPE") {
                while !self.take("END_TYPE") {
                    if self.kind() == EOF {
                        return self.fail("expected END_TYPE");
                    }
                    if self.skip(DECL) {
                        continue;
                    }
                    self.name("a type name")?;
                    if self.key() == "EXTENDS" && self.doc.kind(self.i + 1) == IDENT {
                        self.doc.report(self.i,0,"a STRUCT cannot EXTEND another: IEC 61131-3 derives only function blocks and interfaces. Declare the base's fields in the struct, or hold the base as one field");
                        return Err(Stop::Broken);
                    }
                    self.expect(":")?;
                    if self.take("STRUCT") {
                        if self.key() == "EXTENDS" && self.doc.kind(self.i + 1) == IDENT {
                            return Err(Stop::Defer);
                        }
                        while !self.take("END_STRUCT") {
                            if self.kind() == EOF {
                                return self.fail("expected END_STRUCT");
                            }
                            if self.skip(DECL) {
                                continue;
                            }
                            self.name("a field name")?;
                            self.typed()?;
                        }
                    } else {
                        self.ty(false)?;
                        if self.key() == "(" {
                            return Err(Stop::Defer);
                        }
                        self.initializer(false)?;
                    }
                    if self.key() != "END_TYPE" {
                        self.expect(";")?;
                    }
                }
                self.take(";");
                continue;
            }
            if self.key() == "VAR_GLOBAL" {
                self.variables(false)?;
                continue;
            }
            let terminator = if self.take("FUNCTION") {
                self.name("a function name")?;
                self.expect(":")?;
                self.ty(false)?;
                "END_FUNCTION"
            } else if self.take("FUNCTION_BLOCK") {
                while matches!(self.key(), "ABSTRACT" | "FINAL" | "PUBLIC" | "INTERNAL")
                    && self.doc.kind(self.i + 1) == IDENT
                {
                    self.i += 1;
                }
                self.name("a FUNCTION_BLOCK name")?;
                if matches!(self.key(), "EXTENDS" | "IMPLEMENTS") {
                    return Err(Stop::Defer);
                }
                "END_FUNCTION_BLOCK"
            } else if self.key() == "PROGRAM" && self.doc.kind(self.i + 1) == IDENT {
                self.i += 2;
                "END_PROGRAM"
            } else {
                break;
            };
            self.declarations(terminator == "END_FUNCTION_BLOCK")?;
            self.statements(&[terminator], 0)?;
            self.expect(terminator)?;
            self.take(";");
        }
        self.declarations(false)?;
        self.statements(&[], 0)
    }
    fn declarations(&mut self, block: bool) -> Check {
        while section(self.key()) && self.key() != "VAR_GLOBAL" {
            self.variables(block)?;
        }
        Ok(())
    }
    fn variables(&mut self, block: bool) -> Check {
        let global = self.key() == "VAR_GLOBAL";
        self.i += 1;
        if block
            && matches!(self.key(), "PUBLIC" | "PRIVATE" | "PROTECTED" | "INTERNAL")
            && self.doc.kind(self.i + 1) == IDENT
        {
            self.i += 1;
        }
        let mut retention = None;
        loop {
            if self.take("CONSTANT") {
                continue;
            }
            if !matches!(self.key(), "RETAIN" | "NON_RETAIN" | "PERSISTENT")
                || !matches!(self.doc.kind(self.i + 1), IDENT | KW)
            {
                break;
            }
            let retain = self.key() != "NON_RETAIN";
            self.i += 1;
            if retention
                .replace(retain)
                .is_some_and(|prior| prior != retain)
            {
                return self.fail("RETAIN and NON_RETAIN cannot be combined");
            }
        }
        while !self.take("END_VAR") {
            if self.kind() == EOF {
                return self.fail("expected END_VAR");
            }
            if self.skip(DECL) {
                continue;
            }
            let before = self.i;
            if let Err(error) = self.declaration() {
                if global || matches!(error, Stop::Defer) {
                    return Err(error);
                }
                self.synchronise(before, &["END_VAR"]);
            }
        }
        self.take(";");
        Ok(())
    }
    fn declaration(&mut self) -> Check {
        loop {
            self.name("variable name")?;
            if !self.take(",") {
                break;
            }
        }
        self.typed()
    }
    fn typed(&mut self) -> Check {
        if self.key() == "AT" && self.doc.kind(self.i + 1) == ADDR {
            self.i += 2;
        }
        self.expect(":")?;
        let array = self.key() == "ARRAY";
        self.ty(false)?;
        if matches!(self.key(), "R_EDGE" | "F_EDGE") {
            self.i += 1;
        }
        self.initializer(array)?;
        self.expect(";")
    }
    fn initializer(&mut self, array: bool) -> Check {
        if self.take(":=") {
            if array && self.key() != "[" {
                return self.fail("expected '['");
            }
            self.initial_value(0)?;
        }
        Ok(())
    }
    fn initial_value(&mut self, depth: usize) -> Check {
        if depth > 48 {
            return Err(Stop::Defer);
        }
        let array = self.take("[");
        if !array {
            if self.key() != "(" || self.doc.key(self.i + 2) != ":=" {
                return self.expression(depth);
            }
            self.i += 1;
        }
        let end = if array { "]" } else { ")" };
        while self.key() != end {
            let repeated = array && self.kind() == NUM && self.next_is("(");
            if repeated {
                self.i += 2;
            } else if !array {
                self.name("a field name")?;
                self.expect(":=")?;
            }
            self.initial_value(depth + 1)?;
            if repeated {
                self.expect(")")?;
            }
            if !self.take(",") {
                break;
            }
        }
        self.expect(end)
    }
    fn ty(&mut self, element: bool) -> Check {
        if !element && self.take("ARRAY") {
            self.expect("[")?;
            loop {
                if !self.take("*") {
                    self.expression(0)?;
                    self.expect("..")?;
                    self.expression(0)?;
                }
                if !self.take(",") {
                    break;
                }
            }
            self.expect("]")?;
            self.expect("OF")?;
            return self.ty(true);
        }
        if matches!(self.key(), "(" | "REFERENCE" | "POINTER") {
            return Err(Stop::Defer);
        }
        let reference = self.take("REF_TO");
        if reference {
            while self.take("REF_TO") {}
        }
        if self.kind() == IDENT {
            self.i += 1;
            while self.key() == "." && self.doc.kind(self.i + 1) == IDENT {
                self.i += 2;
            }
            return Ok(());
        }
        if self.kind() == KW && crate::source::scalar(self.key()).is_some() {
            let text = matches!(self.key(), "STRING" | "WSTRING" | "USTRING");
            if matches!(self.key(), "CHAR" | "WCHAR" | "UCHAR")
                && (self.next_is("[") || self.next_is("("))
            {
                return Err(Stop::Defer);
            }
            let integer =
                crate::source::scalar(self.key()).is_some_and(|ty| ty.number() && !ty.real());
            self.i += 1;
            if integer && self.take("(") {
                self.expression(0)?;
                self.expect("..")?;
                self.expression(0)?;
                self.expect(")")?;
            }
            if text && matches!(self.key(), "[" | "(") {
                let end = if self.key() == "[" { "]" } else { ")" };
                self.i += 1;
                self.expression(0)?;
                self.expect(end)?;
            }
            return Ok(());
        }
        self.fail(if reference {
            "expected the type a REF_TO refers to"
        } else if element {
            "array element type must be a scalar, a struct, an enumeration or a function block"
        } else {
            "expected a type"
        })
    }

    fn at_end(&self, end: &[&str]) -> bool {
        if self.kind() == EOF || end.contains(&self.key()) {
            return true;
        }
        if end != ["ELSE", "END_CASE"] {
            return false;
        }
        if matches!(self.key(), "+" | "-") || self.kind() == NUM {
            return true;
        }
        if !matches!(self.kind(), IDENT | QUALIFIED) {
            return false;
        }
        let mut after = self.i + 1;
        while self.doc.key(after) == "." && self.doc.kind(after + 1) == IDENT {
            after += 2;
        }
        matches!(self.doc.key(after), ":" | "," | "..")
    }
    fn case_integer(&mut self) -> Check {
        if matches!(self.key(), "+" | "-") {
            self.i += 1;
        }
        if self.kind() != NUM {
            return self.fail("expected an integer CASE label");
        }
        self.i += 1;
        Ok(())
    }
    fn cases(&mut self, depth: usize) -> Check {
        while !matches!(self.key(), "ELSE" | "END_CASE") {
            if self.kind() == EOF {
                return self.fail("expected END_CASE");
            }
            loop {
                if matches!(self.kind(), IDENT | QUALIFIED) {
                    self.i += 1;
                    while self.key() == "." && self.doc.kind(self.i + 1) == IDENT {
                        self.i += 2;
                    }
                } else {
                    self.case_integer()?;
                }
                if self.take("..") {
                    if self.kind() == IDENT {
                        self.i += 1;
                    } else {
                        self.case_integer()?;
                    }
                }
                if !self.take(",") {
                    break;
                }
            }
            self.expect(":")?;
            self.statements(&["ELSE", "END_CASE"], depth)?;
        }
        if self.take("ELSE") {
            self.statements(&["END_CASE"], depth)?;
        }
        self.expect("END_CASE")
    }
    fn statements(&mut self, end: &[&str], depth: usize) -> Check {
        if depth > 48 {
            return Err(Stop::Defer);
        }
        while !self.at_end(end) {
            if self.take(";") || self.skip(STMT) {
                continue;
            }
            let before = self.i;
            match self.statement(depth + 1) {
                Err(Stop::Broken) => self.synchronise(before, end),
                other => other?,
            }
        }
        Ok(())
    }
    fn statement(&mut self, depth: usize) -> Check {
        if self.take("IF") {
            let end = &["ELSIF", "ELSE", "END_IF"];
            loop {
                self.expression(0)?;
                self.expect("THEN")?;
                self.statements(end, depth)?;
                if !self.take("ELSIF") {
                    break;
                }
            }
            if self.take("ELSE") {
                self.statements(end, depth)?;
            }
            self.expect("END_IF")
        } else if self.take("FOR") {
            self.name("a loop variable")?;
            self.expect(":=")?;
            self.expression(0)?;
            self.expect("TO")?;
            self.expression(0)?;
            if self.take("BY") {
                self.expression(0)?;
            }
            self.expect("DO")?;
            self.statements(&["END_FOR"], depth)?;
            self.expect("END_FOR")
        } else if self.take("WHILE") {
            self.expression(0)?;
            self.expect("DO")?;
            self.statements(&["END_WHILE"], depth)?;
            self.expect("END_WHILE")
        } else if self.take("REPEAT") {
            self.statements(&["UNTIL"], depth)?;
            self.expect("UNTIL")?;
            self.expression(0)?;
            self.expect("END_REPEAT")
        } else if self.take("CASE") {
            self.expression(0)?;
            self.expect("OF")?;
            self.cases(depth)
        } else if matches!(self.key(), "EXIT" | "RETURN" | "CONTINUE") {
            self.i += 1;
            self.expect(";")
        } else if matches!(self.kind(), IDENT | ADDR) {
            if self.key() == "CONFIGURATION"
                && self.doc.kind(self.i + 1) == IDENT
                && self.doc.kind(self.i + 2) == EOF
            {
                self.i += 2;
                return self.fail("expected END_CONFIGURATION");
            }
            if matches!(
                self.key(),
                "LADDER"
                    | "FBD"
                    | "INITIAL_STEP"
                    | "METHOD"
                    | "PROPERTY"
                    | "PROPERTY_GET"
                    | "PROPERTY_SET"
                    | "VAR_STAT"
                    | "VAR_INST"
                    | "VAR_CONFIG"
                    | "VAR_ACCESS"
                    | "INTERFACE"
                    | "CLASS"
                    | "NAMESPACE"
                    | "USING"
                    | "TASK"
                    | "RESOURCE"
                    | "CONFIGURATION"
                    | "EXTENDS"
                    | "IMPLEMENTS"
                    | "ABSTRACT"
            ) && self.doc.kind(self.i + 1) != EOF
                || self.key() == "PROGRAM" && self.doc.kind(self.i + 1) == IDENT
            {
                return Err(Stop::Defer);
            }
            self.i += 1;
            self.access(0)?;
            if self.take("(") {
                self.arguments(true, 0)?;
            } else {
                if self.key() == "REF" && self.next_is("=") {
                    return Err(Stop::Defer);
                }
                self.expect(":=")?;
                self.expression(0)?;
            }
            self.expect(";")
        } else {
            self.fail(format!(
                "unsupported statement near '{}'",
                self.token_name()
            ))
        }
    }

    // On a malformed record only operand boundaries matter. Precedence
    // and value types remain the responsibility of the ordinary parser.
    fn expression(&mut self, depth: usize) -> Check {
        if depth > 48 {
            return Err(Stop::Defer);
        }
        if self.skip(0) {
            return Ok(());
        }
        let mut logical = true;
        loop {
            if logical {
                while self.take("NOT") {}
            }
            while matches!(self.key(), "+" | "-") {
                self.i += 1;
            }
            if self.take("(") {
                self.expression(depth + 1)?;
                self.expect(")")?;
            } else if matches!(self.kind(), IDENT | ADDR) {
                self.i += 1;
                let method = self.key() != "(";
                self.access(depth)?;
                if self.take("(") {
                    self.arguments(method, depth)?;
                }
            } else if matches!(self.kind(), NUM | STR | QUALIFIED)
                || matches!(self.key(), "TRUE" | "FALSE")
            {
                self.i += 1;
            } else {
                return self.fail(format!("unexpected '{}' in expression", self.token_name()));
            }
            if matches!(self.key(), "AND_THEN" | "OR_ELSE") {
                return Err(Stop::Defer);
            }
            logical = matches!(self.key(), "AND" | "&" | "OR" | "XOR");
            if !matches!(
                self.key(),
                "+" | "-"
                    | "*"
                    | "/"
                    | "**"
                    | "MOD"
                    | "="
                    | "<>"
                    | "<"
                    | ">"
                    | "<="
                    | ">="
                    | "AND"
                    | "&"
                    | "OR"
                    | "XOR"
            ) {
                return Ok(());
            }
            self.i += 1;
        }
    }
    fn access(&mut self, depth: usize) -> Check {
        while matches!(self.key(), "." | "[" | "^") {
            if self.take(".") {
                if !matches!(self.kind(), IDENT | NUM | KW | QUALIFIED) {
                    return self.fail("expected a field name");
                }
                self.i += 1;
            } else if self.take("[") {
                loop {
                    self.expression(depth + 1)?;
                    if !self.take(",") {
                        break;
                    }
                }
                self.expect("]")?;
            } else {
                self.i += 1;
            }
        }
        Ok(())
    }
    fn arguments(&mut self, block: bool, depth: usize) -> Check {
        let named = |c: &Self| c.kind() == IDENT && (c.next_is(":=") || c.next_is("=>"));
        let formal = named(self);
        while self.key() != ")" {
            if formal {
                if !block && !named(self) {
                    return self.fail("a call is either all-positional or all-named, not a mix");
                }
                self.name("parameter name")?;
                let output = self.take("=>");
                if !output {
                    self.expect(":=")?;
                }
                if self.take(",") {
                    continue;
                }
                if self.key() == ")" {
                    break;
                }
                if output && block && !matches!(self.kind(), IDENT | ADDR) {
                    return self.fail("expected a variable to receive the output");
                }
            } else if !block && named(self) {
                return self.fail("a call is either all-positional or all-named, not a mix");
            }
            self.expression(depth + 1)?;
            if !self.take(",") {
                break;
            }
        }
        if !formal && matches!(self.key(), ":=" | "=>") {
            return Err(Stop::Defer);
        }
        self.expect(")")
    }
}

#[cfg(test)]
mod tests {
    fn check(source: &str) -> Vec<crate::Diagnostic> {
        crate::diagnose(&source.encode_utf16().collect::<Vec<_>>())
    }
    fn messages(source: &str) -> Vec<String> {
        check(source).into_iter().map(|d| d.message).collect()
    }

    #[test]
    fn recovers_in_nested_initializers_and_case_arms() {
        assert_eq!(
            messages("VAR a:ARRAY[0..1] OF INT:=[1,2; b:INT; END_VAR"),
            ["expected ']'"]
        );
        assert_eq!(
            messages("VAR pair:Row:=(x:=1,y:=); END_VAR"),
            ["unexpected ')' in expression"]
        );
        assert_eq!(
            messages("CASE n OF 0: value:=; 1..3: value:=7"),
            [
                "unexpected ';' in expression",
                "expected ';'",
                "expected END_CASE"
            ]
        );
    }

    #[test]
    fn every_open_block_owns_its_end_marker() {
        assert_eq!(
            messages("PROGRAM Cell VAR start:BOOL; END_VAR IF start THEN start:="),
            [
                "unexpected 'eof' in expression",
                "expected END_IF",
                "expected END_PROGRAM"
            ]
        );
        assert_eq!(
            messages("FUNCTION_BLOCK Counter VAR n:"),
            ["expected a type", "expected END_VAR"]
        );
        assert_eq!(messages("FUNCTION Gain:"), ["expected a type"]);
        assert_eq!(
            messages("VAR a:ARRAY[-1.."),
            ["unexpected 'eof' in expression", "expected END_VAR"]
        );
        assert_eq!(
            messages("FOR i:=1 TO 10 DO WHILE ready DO"),
            ["expected END_WHILE", "expected END_FOR"]
        );
    }

    #[test]
    fn recovery_keeps_source_coordinates_and_skips_semantic_cascades() {
        let source = "(* 🚧 *)\r\nVAR missing INT; ok:BOOL; END_VAR\nmissing:=7;\nok:=;\nIF ok THEN\n ok:=TRUE";
        let issues = check(source);
        let messages = issues
            .iter()
            .map(|d| d.message.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            messages,
            [
                "expected ':'",
                "unexpected ';' in expression",
                "expected ';'",
                "expected END_IF"
            ]
        );
        let first = &issues[0];
        assert_eq!((first.line, first.column, first.length), (2, 13, 1));
        assert_eq!(
            first.offset,
            source.split("INT").next().unwrap().encode_utf16().count() as u32
        );
        let last = issues.last().unwrap();
        assert_eq!(last.offset, source.encode_utf16().count() as u32);
        assert_eq!((last.line, last.column, last.length), (6, 10, 1));
    }

    #[test]
    fn malformed_calls_and_control_heads_pinpoint_the_missing_token() {
        for (src, want) in [
            ("t(IN:=TRUE,PT:=", "unexpected 'eof' in expression"),
            ("t(IN:=TRUE,PT:=T#2s", "expected ')'"),
            ("a:=items[i;", "expected ']'"),
            ("IF TRUE", "expected THEN"),
            ("FOR i:=0 TO 1", "expected DO"),
            ("VAR a : INT; END_VAR a:=@bad;", "unexpected character '@'"),
        ] {
            assert_eq!(messages(src), [want], "{src}");
        }
    }

    #[test]
    fn incomplete_arrays_references_and_call_heads_keep_context() {
        assert_eq!(
            messages("FUNCTION_BLOCK Relay VAR r:REF_TO REF_TO INT; END_VAR r:=r;"),
            ["expected END_FUNCTION_BLOCK"]
        );
        assert_eq!(
            messages("VAR c:CHAR[5]; END_VAR"),
            ["CHAR holds one character and has no length parameter"]
        );
        assert_eq!(
            messages("gate(IN:=TRUE,PT:=T#"),
            ["T#: a duration needs a value and a unit, such as T#500ms"]
        );
        assert_eq!(
            messages("CONFIGURATION Cell"),
            ["expected END_CONFIGURATION"]
        );
        assert_eq!(
            messages("FOR index:=1 TO 3 DO value:=index; END_FOR;"),
            ["undeclared loop variable 'index'"]
        );
        assert_eq!(
            messages("a:=x+NOT y; b:=(5; c:=;"),
            [
                "unexpected 'NOT' in expression",
                "expected ')'",
                "unexpected ';' in expression"
            ]
        );
    }
    #[test]
    fn caps_invalid_pastes_and_skips_complete_records() {
        assert_eq!(check(&"x:=;\n".repeat(500)).len(), 100);
        assert_eq!(
            messages("VAR x : INT; END_VAR x:=1 x:=2; FOR x:=0 TO 3 DO EXIT; END_FOR; x:=3 x:=4;"),
            ["expected ';'", "expected ';'"]
        );
        assert!(check("VAR x : INT; END_VAR x:=1; FOR x:=0 TO 3 DO EXIT; END_FOR;").is_empty());
    }
}

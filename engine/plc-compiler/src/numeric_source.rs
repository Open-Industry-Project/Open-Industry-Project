//! Explicit numeric prefixes fix the precision before a surrounding
//! expression or assignment chooses its own width.
use super::{Scalar, integer_fits};
use crate::source::{scalar, whole};

/// The fourth word selects the input constraint of standard::UNARY.
/// Fully spelled names fix the input width, while TO_* infers it.
pub(crate) fn unary(name: &str) -> Option<(u8, Option<Scalar>, Scalar, u32)> {
    use super::builtin::*;
    use Scalar::*;
    let unsigned = |name: &str| scalar(name).filter(|t| matches!(t, Usint | Uint | Udint | Ulint));
    let bits = |name: &str| scalar(name).filter(|t| t.bits());
    if let Some(suffix) = name.strip_prefix("TO_") {
        let to = scalar(suffix)?;
        return (to.number() || to.bits() || matches!(to, Time | Bool))
            .then_some((CONVERT, None, to, 3));
    }
    if let Some((prefix, suffix)) = name.split_once("TRUNC_") {
        let from = match prefix {
            "REAL_" => Some(Real),
            "LREAL_" => Some(Lreal),
            "" => None,
            _ => return None,
        };
        let to = scalar(suffix)?;
        return (to.number() && !matches!(to, Real | Lreal)).then_some((
            TRUNC,
            from,
            to,
            u32::from(from.is_none()),
        ));
    }
    if let Some((prefix, suffix)) = name.split_once("BCD_TO_") {
        let from = if prefix.is_empty() {
            None
        } else {
            Some(bits(prefix.strip_suffix('_')?)?)
        };
        return Some((
            UNPACK,
            from,
            unsigned(suffix)?,
            if from.is_none() { 2 } else { 0 },
        ));
    }
    if let Some((prefix, suffix)) = name.split_once("_TO_BCD") {
        let from = unsigned(prefix)?;
        let to = if suffix.is_empty() {
            match from {
                Usint => Byte,
                Uint => Word,
                Udint => Dword,
                Ulint => Lword,
                _ => return None,
            }
        } else {
            bits(suffix.strip_prefix('_')?)?
        };
        return Some((PACK, Some(from), to, 0));
    }
    Some(match name {
        "IS_VALID" => (VALID, None, Bool, 1),
        "IS_VALID_BCD" => (VALID_BCD, None, Bool, 2),
        "DAY_OF_WEEK" => (WEEKDAY, Some(Date), Sint, 0),
        _ => return None,
    })
}

// CASE labels have their own width. A signed selector can legally see
// a label above its range and a negative label never wraps to unsigned.
pub(crate) fn case_label(text: &str, negative: bool) -> Option<i128> {
    let raw = if let Some(n) = whole(text) {
        i128::from(n)
    } else {
        let (ty, bytes) = typed(text)?;
        match ty {
            Scalar::Lint => i128::from(i64::from_le_bytes(bytes)),
            Scalar::Ulint | Scalar::Lword => i128::from(u64::from_le_bytes(bytes)),
            Scalar::Real | Scalar::Lreal => return None,
            _ => f64::from_le_bytes(bytes) as i128,
        }
    };
    let value = if negative { -raw } else { raw };
    if !(i128::from(i64::MIN)..=i128::from(u64::MAX)).contains(&value) {
        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
            "CASE label is outside the 64-bit integer range".into()
        });
        return None;
    }
    Some(value)
}

/// Return the scalar packet payload. The wide integer forms use all 64
/// bits. Other forms carry their already-checked value as an f64.
pub(crate) fn typed(text: &str) -> Option<(Scalar, [u8; 8])> {
    let (prefix, value) = text.split_once('#')?;
    let ty = scalar(prefix)?;
    if !ty.number() && !ty.bits() {
        return None;
    }
    let negative = value.starts_with('-');
    let digits = value.strip_prefix(['-', '+']).unwrap_or(value);
    if !digits.as_bytes().first()?.is_ascii_digit() {
        return None;
    }
    if matches!(ty, Scalar::Real | Scalar::Lreal) {
        let magnitude = if digits.contains('#') {
            whole(digits)? as f64
        } else {
            digits.replace('_', "").parse::<f64>().ok()?
        };
        let n = if negative { -magnitude } else { magnitude };
        let rounded = if ty == Scalar::Real {
            f64::from(n as f32)
        } else {
            n
        };
        return rounded.is_finite().then_some((ty, rounded.to_le_bytes()));
    }
    let magnitude = i128::from(whole(digits)?);
    let n = if negative { -magnitude } else { magnitude };
    if !integer_fits(n, ty) {
        return None;
    }
    let bytes = if matches!(ty, Scalar::Lint | Scalar::Ulint | Scalar::Lword) {
        (n as u64).to_le_bytes()
    } else {
        (n as f64).to_le_bytes()
    };
    Some((ty, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Compiler;

    fn compiles(source: &str) -> bool {
        Compiler::default()
            .compile(&source.encode_utf16().collect::<Vec<_>>())
            .is_some()
    }

    #[test]
    fn mixed_signed_selection_in_real_arithmetic() {
        let decls = "VAR_INPUT x,y:LREAL; pick:BOOL; END_VAR VAR n:DINT:=-1; u:UDINT:=4294967295; l:LINT:=-1; big:ULINT:=18446744073709551615; END_VAR VAR_OUTPUT a:BOOL; chosen:LREAL; END_VAR ";
        for s in [
            "a:=EQ(x,y);",
            "a:=GT(x,y);",
            "a:=NE(x,u);",
            "a:=GT(u,n);",
            "a:=LT(l,big);",
            "a:=EQ(l,x);",
            "a:=SEL(pick,EQ(x,n),NE(y,u));",
            "chosen:=SEL(pick,n,u)*0.5;",
        ] {
            assert!(compiles(&format!("{decls}{s}")), "{s}");
        }
    }

    #[test]
    fn explicit_width_is_applied_before_widening() {
        assert_eq!(
            f64::from_le_bytes(typed("REAL#0.1").unwrap().1),
            f64::from(0.1f32)
        );
        assert_eq!(f64::from_le_bytes(typed("LREAL#0.1").unwrap().1), 0.1f64);
        assert_eq!(
            u64::from_le_bytes(typed("ULINT#16#FFFF_FFFF_FFFF_FFFF").unwrap().1),
            u64::MAX
        );
        assert_eq!(
            i64::from_le_bytes(typed("LINT#-9223372036854775808").unwrap().1),
            i64::MIN
        );
        assert!(compiles(
            "VAR a,b:LREAL; i:DINT; w:WORD; END_VAR
          a:=Real#0.1; b:=LREAL#1.0E-1; i:=DINT#100000+INT#-2; w:=WORD#16#FF;"
        ));
    }

    #[test]
    fn upper_half_of_a_word_keeps_its_high_bit() {
        assert!(compiles(
            "VAR d:DWORD; u:UDINT; hi:ULINT; low:LINT; END_VAR
          d:=16#80000000; u:=4294967295; d:=DWORD#16#FFFF_FFFF;
          hi:=ULINT#18446744073709551615; low:=LINT#-9223372036854775808;"
        ));
    }

    #[test]
    fn wide_case_labels_and_bits_preserve_integer_values() {
        for source in [
            "VAR w:LWORD; top,low:BOOL; l:LINT; END_VAR w.63:=TRUE; w.%X0:=TRUE; top:=w.63; low:=w.1; l.63:=TRUE;",
            "VAR hi:ULINT:=ULINT#16#FFFF_FFFF_FFFF_FFFF; lo:LINT:=LINT#-9223372036854775808; a,b:INT; END_VAR
              CASE hi OF -1:a:=1; ULINT#18446744073709551615:a:=2; END_CASE;
              CASE lo OF ULINT#9223372036854775808:b:=1; -9223372036854775808..-9223372036854775807:b:=2; END_CASE;",
            "VAR low:DINT:=-1; high:UDINT:=4294967295; a,b:INT; END_VAR
              CASE low OF 4294967295:a:=1; -9223372036854775808..+1:a:=2; END_CASE;
              CASE high OF -1:b:=1; -3..18446744073709551615:b:=2; END_CASE;",
            "VAR n:INT:=3; a,b:INT; END_VAR CASE LIMIT(-5,n,9) OF 3:a:=1; END_CASE; CASE ABS(n) OF 2..4:b:=1; END_CASE;",
            "VAR a:LINT:=9007199254740993; ok:BOOL; END_VAR ok:=GT(a,9007199254740992,5); ok:=NE(a,9007199254740992);"
        ] {assert!(compiles(source),"{source}");}
        for invalid in [
            "-9223372036854775809",
            "ULINT#-1",
            "LINT#9223372036854775808",
            "4..3",
            "REAL#1.0",
        ] {
            assert!(
                !compiles(&format!(
                    "VAR x:LINT; END_VAR CASE x OF {invalid}:x:=1; END_CASE;"
                )),
                "{invalid}"
            );
        }
    }

    #[test]
    fn wide_selectors_are_integer_operations() {
        assert!(compiles(
            "VAR a,b,c:LINT; key:INT; END_VAR
            a:=LINT#-9007199254740993;
            b:=ABS(a); c:=MAX(a,b,LINT#9007199254740992);
            c:=MIN(a,b); c:=LIMIT(a,c,b); c:=SEL(TRUE,a,b); c:=MUX(key,a,b,c);"
        ));
    }

    #[test]
    fn checked_unary_families_keep_their_declared_widths() {
        assert!(compiles(
            "VAR good:BOOL; packed:LWORD; digits:ULINT; day:SINT; t:TIME; END_VAR
            good:=IS_VALID(IN:=0.0 / 0.0);
            packed:=ULINT_TO_BCD(ULINT#9999999999999999);
            good:=IS_VALID_BCD(packed);
            digits:=LWORD_BCD_TO_ULINT(packed);
            day:=DAY_OF_WEEK(D#2024-02-29);
            t:=LINT_TO_TIME(1500);
            digits:=TIME_TO_ULINT(t);
            digits:=UDINT_TO_ULINT(4000000000);
            digits:=TRUNC_ULINT(LREAL#4294967297.75);
            digits:=TO_ULINT(-3.9);"
        ));
        for stmt in [
            "b:=IS_VALID(1);",
            "b:=IS_VALID_BCD(1234);",
            "b:=IS_VALID_BCD(WORD#1,WORD#2);",
            "i:=TRUNC_INT(TRUE);",
            "i:=LREAL_TRUNC_INT(REAL#1.25);",
            "w:=UINT_TO_BCD(INT#10);",
            "w:=UINT_TO_BCD(-1);",
            "i:=TO_INT(D#2024-01-01);",
            "i:=TO_INT(WORD#1);",
            "i:=DAY_OF_WEEK(T#2h);",
        ] {
            assert!(
                !compiles(&format!("VAR b:BOOL; i:INT; w:WORD; END_VAR {stmt}")),
                "{stmt}"
            );
        }
    }

    #[test]
    fn neither_a_bad_prefix_nor_overflow_is_silently_retyped() {
        for stmt in [
            "w:=WORD#65536;",
            "w:=BYTE#256;",
            "w:=WORD#-1;",
            "w:=WORD#2#102;",
            "d:=16#1_0000_0000;",
            "d:=DWORD#4294967296;",
            "d:=UDINT#5;",
            "i:=SINT#128;",
            "i:=INT#-32769;",
            "i:=DINT#2147483648;",
            "i:=DINT#;",
            "a:=REAL#1.2e+;",
            "a:=REAL#1.0E100;",
            "a:=REAL#1.0E1000;",
            "n:=LINT#9223372036854775808;",
            "n:=LINT#-9223372036854775809;",
        ] {
            assert!(
                !compiles(&format!(
                    "VAR a:LREAL; w:WORD; d:DWORD; i:DINT; n:LINT; END_VAR {stmt}"
                )),
                "{stmt}"
            );
        }
    }
}

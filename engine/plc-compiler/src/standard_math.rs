//! Standard function operations in the general body stream. A REAL result
//! rounds after each fold step and remains on the f64 stack.
use super::{temporaries::Stream, uint};

pub(super) fn real(p: &mut Stream, out: &mut Vec<u8>) -> Option<()> {
    let op = p.uint()?;
    let single = p.uint()?;
    match op {
        // ADD, SUB, MUL, DIV, MIN and MAX in scanWasmMath.ts order.
        0..=5 => out.push(0xa0 + op as u8),
        6 => out.push(0x9f), // SQRT
        7 => out.push(0x99), // ABS
        8 => {}              // conversion or a one-argument fold
        9 => {
            out.push(0x10);
            uint(out, p.uint()?);
        }
        _ => return None,
    }
    match single {
        0 => {}
        1 => out.extend([0xb6, 0xbb]),
        _ => return None,
    }
    Some(())
}

pub(super) fn select(p: &mut Stream, out: &mut Vec<u8>) -> Option<()> {
    let stage = p.uint()?;
    let gate = p.local()?;
    match stage {
        0 => {
            out.push(0x21);
            uint(out, gate);
        }
        1 => {
            // Both arguments have already executed in source order. The
            // first one is selected when the original gate is false.
            out.push(0x20);
            uint(out, gate);
            out.extend([0x45, 0x1b]);
        }
        _ => return None,
    }
    Some(())
}

pub(super) fn integer(p: &mut Stream, out: &mut Vec<u8>) -> Option<()> {
    let round = match p.uint()? {
        0 => false,
        1 => true,
        _ => return None,
    };
    from_real(out, p.local()?, round);
    Some(())
}

pub(super) fn from_real(out: &mut Vec<u8>, v: usize, round: bool) {
    if round {
        out.push(0x9e); // ties to even
    }
    out.push(0x22);
    uint(out, v);
    out.push(0x20);
    uint(out, v);
    // Keep the remainder modulo 2^32 before the saturating conversion.
    // Scaling by powers of two preserves the low bits even beyond i64.
    const MODULUS: f64 = 4294967296.0;
    out.push(0x44);
    out.extend((1.0 / MODULUS).to_le_bytes());
    out.extend([0xa2, 0x9d, 0x44]);
    out.extend(MODULUS.to_le_bytes());
    out.extend([0xa2, 0xa1, 0xfc, 6, 0xa7]);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_missing_operands_and_unknown_operations() {
        let out = &mut Vec::new();
        assert!(real(&mut Stream::new(&[9, 1]), out).is_none());
        assert!(real(&mut Stream::new(&[10, 0]), out).is_none());
        assert!(select(&mut Stream::new(&[2, 0]), out).is_none());
        assert!(integer(&mut Stream::new(&[1, 128]), out).is_none());
    }
}

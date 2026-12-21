//! Locks operate on the instance in the ordinary arena. Scans cannot
//! block waiting for a different task, so a contested lock faults or
//! returns false before touching owner or count.
use super::*;

pub(super) fn lower(input: &mut Packet<'_>, out: &mut Vec<u8>, result: bool) -> Option<()> {
    let op = input.byte()?;
    if op > 5 || result && !matches!(op, 1 | 4) {
        return None;
    }
    out.extend([SYNC, op, u8::from(result)]);
    for _ in 0..3 {
        uint(out, input.uint()?);
    }
    Some(())
}

pub(super) fn emit(part: &mut Part, input: &mut Packet<'_>) -> Option<()> {
    let op = input.byte()?;
    let result = input.byte()? != 0;
    if op > 5 || result && !matches!(op, 1 | 4) {
        return None;
    }
    let address = input.uint()?;
    let slot = u16::try_from(input.uint()?).ok()?;
    let delta = input.uint()?;
    let local = part.scratch(I32, 0);
    part.instance_address(address);
    let out = &mut part.code;
    out.push(0x21);
    uint(out, local);
    let base = |out: &mut Vec<u8>| {
        out.push(0x20);
        uint(out, local);
    };
    let count = |out: &mut Vec<u8>| {
        base(out);
        out.extend([0x28, 2, 4]);
    };
    let owner = |out: &mut Vec<u8>| {
        base(out);
        out.extend([0x28, 2, 0]);
    };
    let task = |out: &mut Vec<u8>| out.extend([0x20, 2, 0x41, 1, 0x6a]);
    let guard = |out: &mut Vec<u8>, tag| {
        out.extend([0x04, 0x40]);
        loop_emit::fault(out, tag, slot, delta);
        out.push(0x0b);
    };
    if op == 2 {
        owner(out);
        task(out);
        out.push(0x47);
        count(out);
        out.extend([0x45, 0x72]);
        guard(out, 20);
        base(out);
        count(out);
        out.extend([0x41, 1, 0x6b, 0x36, 2, 4]);
        count(out);
        out.extend([0x45, 0x04, 0x40]);
        base(out);
        out.extend([0x41, 0, 0x36, 2, 0, 0x0b]);
        return Some(());
    }
    if op == 5 {
        base(out);
        out.extend([0x41, 0, 0x3a, 0, 0]);
        return Some(());
    }
    if op < 2 {
        owner(out);
        out.extend([0x41, 0, 0x47]);
        owner(out);
        task(out);
        out.extend([0x47, 0x71]);
    } else {
        base(out);
        out.extend([0x2d, 0, 0]);
    }
    let attempt = matches!(op, 1 | 4);
    if attempt {
        out.extend([0x04, I32, 0x41, 0, 0x05]);
    } else {
        guard(out, if op == 0 { 21 } else { 23 });
    }
    if op < 2 {
        count(out);
        out.extend([0x41, 0x7f, 0x46]);
        guard(out, 22);
        base(out);
        task(out);
        out.extend([0x36, 2, 0]);
        base(out);
        count(out);
        out.extend([0x41, 1, 0x6a, 0x36, 2, 4]);
    } else {
        base(out);
        out.extend([0x41, 1, 0x3a, 0, 0]);
    }
    if attempt {
        out.extend([0x41, 1, 0x0b]);
        if !result {
            out.push(0x1a);
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use crate::Compiler;

    #[test]
    fn checks_the_instance_and_operation_before_emitting_a_lock() {
        let compile = |src: &str| {
            let src = format!("VAR g:MUTEX; s:SEMA; ok:BOOL; END_VAR {src}");
            Compiler::default()
                .compile(&src.encode_utf16().collect::<Vec<_>>())
                .is_some()
        };
        for src in [
            "g.LOCK(); ok:=g.TRYLOCK(); MUTEX_UNLOCK(g);",
            "SEMA_ACQUIRE(s); s.RELEASE(); ok:=SEMA_TRY_ACQUIRE(IN := s);",
        ] {
            assert!(compile(src), "{src}");
        }
        for src in [
            "g();",
            "g.LOCK(TRUE);",
            "SEMA_RELEASE(g);",
            "MUTEX_UNLOCK();",
            "s.UNLOCK();",
            "MUTEX_LOCK(s);",
            "ok:=g.UNLOCK();",
            "ok:=SEMA_ACQUIRE(s);",
            "g.OWNER:=4;",
        ] {
            assert!(!compile(src), "{src}");
        }
    }
}

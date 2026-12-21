//! Lower an FBD assignment or instance call into a box and ordered pin ranges.
//! A token carries only punctuation and its position relative to the box.
//! Strings, identifiers and comments never become generated code.
const OPEN: u32 = 1;
const CLOSE: u32 = 2;
const COMMA: u32 = 3;
const INPUT: u32 = 4;
const OUTPUT: u32 = 5;
const DOT: u32 = 6;
const SUBSCRIPT: u32 = 7;
const END_SUBSCRIPT: u32 = 8;

fn boundary(tokens: &[u32], start: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (i, t) in tokens.iter().enumerate().skip(start) {
        match *t {
            CLOSE | COMMA if depth == 0 => return Some(i),
            OPEN | SUBSCRIPT => depth += 1,
            CLOSE | END_SUBSCRIPT => depth = depth.checked_sub(1)?,
            _ => {}
        }
    }
    None
}

// First word of the result is the operation. Each pin then names its
// direction, optional name token (one based) and half-open operand range.
pub(crate) fn lower(packet: &[u32]) -> Vec<u32> {
    pins(packet).unwrap_or_default()
}

fn pins(packet: &[u32]) -> Option<Vec<u32>> {
    let &[kind, root, ref tokens @ ..] = packet else {
        return None;
    };
    let mut first = 0;
    let mut end = tokens.len();
    if end == 0 {
        return None;
    }
    // Pair the outer delimiters in one pass, even on deeply nested input.
    if tokens[0] == OPEN {
        let mut depth = 0;
        let mut outer = 0;
        for (i, &t) in tokens.iter().enumerate() {
            if t == OPEN {
                if i == outer {
                    outer += 1;
                }
                depth += 1;
            } else if t == CLOSE {
                if depth == 0 {
                    return None;
                }
                depth -= 1;
                if depth < outer && i + depth + 1 != end {
                    outer = depth;
                }
            }
        }
        if depth != 0 || outer * 2 >= end {
            return None;
        }
        first = outer;
        end -= outer;
    }
    let root = root as usize;
    if kind == 1 || (kind == 2 && root != first) {
        // Exponentiation has a call node positioned on the infix operator.
        if root <= first || root + 1 >= end {
            return None;
        }
        return Some(vec![
            kind,
            0,
            0,
            first as u32,
            root as u32,
            0,
            0,
            (root + 1) as u32,
            end as u32,
        ]);
    }
    if kind == 0 || kind == 3 {
        let start = first + usize::from(kind == 3);
        if start >= end {
            return None;
        }
        return Some(vec![kind, 0, 0, start as u32, end as u32]);
    }
    if kind != 2 && kind != 4 {
        return None;
    }
    while tokens.get(first + 1) == Some(&DOT) {
        first += 2;
    }
    if tokens.get(first + 1) != Some(&OPEN) || tokens[end - 1] != CLOSE {
        return None;
    }
    let mut out = vec![4];
    let mut i = first + 2;
    while i < end - 1 {
        let stop = boundary(tokens, i)?;
        let direction = *tokens.get(i + 1)?;
        let named = direction == INPUT || direction == OUTPUT;
        let start = if named { i + 2 } else { i };
        if start >= stop || stop >= end || (!named && kind == 4) {
            return None;
        }
        out.extend([
            u32::from(direction == OUTPUT),
            if named { (i + 1) as u32 } else { 0 },
            start as u32,
            stop as u32,
        ]);
        i = stop + 1;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::lower;

    #[test]
    fn nested_operands_and_side_output() {
        // fn(a := data[i,j], b => q)
        assert_eq!(
            lower(&[2, 0, 0, 1, 0, 4, 0, 7, 0, 3, 0, 8, 3, 0, 5, 0, 2]),
            [4, 0, 3, 4, 10, 1, 12, 13, 14]
        );
        // ((a + b) * c)
        assert_eq!(
            lower(&[1, 6, 1, 1, 0, 0, 0, 2, 0, 0, 2]),
            [1, 0, 0, 1, 6, 0, 0, 7, 8]
        );
        assert!(lower(&[4, 0, 0, 1, 0, 2]).is_empty());
        assert!(lower(&[2, 0, 0, 1, 0, 4, 2]).is_empty());
    }
}

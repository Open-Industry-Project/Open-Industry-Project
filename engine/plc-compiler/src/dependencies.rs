//! Incremental semantic dependencies. Symbol ids are
//! interned by the host for one request. No source offsets cross this API.

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    match input.split_first() {
        Some((1, rows)) => graph(rows, false),
        Some((2, rows)) => graph(rows, true),
        _ => None,
    }
    .unwrap_or_default()
}

// Each vertex has a local change flag and a list of dependencies. Propagate
// invalidation back to callers. For recursion diagnostics return the first
// back edge in declaration order. Walk iteratively for deep input graphs.
fn graph(mut input: &[u32], recursion: bool) -> Option<Vec<u32>> {
    let mut edges = Vec::new();
    let mut changed = Vec::new();
    while !input.is_empty() {
        let [dirty, n, rest @ ..] = input else {
            return None;
        };
        let (deps, tail) = rest.split_at_checked(*n as usize)?;
        edges.push(deps);
        changed.push(*dirty != 0);
        input = tail;
    }
    let mut state = vec![0u8; edges.len()];
    let mut stack = Vec::new();
    for root in 0..edges.len() {
        if state[root] != 0 {
            continue;
        }
        stack.push((root, 0));
        state[root] = 1;
        while let Some(&mut (index, next)) = stack.last_mut() {
            if let Some(&target) = edges[index].get(next) {
                let child = target as usize;
                match *state.get(child)? {
                    0 => {
                        state[child] = 1;
                        stack.push((child, 0));
                        continue;
                    }
                    1 if recursion => return Some(vec![target + 1]),
                    // Invalid input while typing must never authorize reuse.
                    1 => return None,
                    _ => changed[index] |= changed[child],
                }
                stack.last_mut()?.1 += 1;
            } else {
                state[index] = 2;
                stack.pop();
            }
        }
    }
    if recursion {
        Some(vec![0])
    } else {
        Some(changed.into_iter().map(|dirty| u32::from(!dirty)).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changed_leaf_reaches_only_its_dependents() {
        assert_eq!(plan(&[1, 0, 1, 1, 0, 1, 2, 1, 0, 0, 0]), [0, 0, 0, 1]);
        assert_eq!(plan(&[2, 0, 1, 1, 0, 1, 1]), [2]);
        assert_eq!(plan(&[2, 0, 1, 1, 0, 0]), [0]);
        assert!(plan(&[1, 0, 1, 1, 0, 1, 0]).is_empty());
        assert!(plan(&[1, 0, 1, 1]).is_empty());
        assert!(plan(&[1, 0, u32::MAX]).is_empty());
    }
}

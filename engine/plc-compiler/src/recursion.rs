//! By-value storage and inheritance graphs. Rows and outgoing edges are in
//! declaration order so the first offending site is stable across hosts.

const END: u32 = u32::MAX;

pub(crate) fn plan(words: &[u32]) -> Vec<u32> {
    match words {
        [1, blocks, rows @ ..] => storage(*blocks as usize, rows),
        [2, bases @ ..] => classes(bases),
        [3, rows @ ..] => interfaces(rows),
        _ => None,
    }
    .unwrap_or_default()
}

// Block rows come first, followed by structures. Each edge gives the held
// type and the declaration slot. References and external bindings own no
// storage. Sharing the structure rows avoids expanding all their fields
// again at every declaration that uses them.
fn storage(blocks: usize, mut rows: &[u32]) -> Option<Vec<u32>> {
    let mut edges = Vec::new();
    while let Some((&n, tail)) = rows.split_first() {
        let (row, tail) = tail.split_at_checked((n as usize).checked_mul(2)?)?;
        edges.push(row.as_chunks::<2>().0);
        rows = tail;
    }
    if blocks > edges.len()
        || edges
            .iter()
            .flat_map(|row| row.iter())
            .any(|e| e[0] as usize >= edges.len())
    {
        return None;
    }
    let mut state = vec![0u8; edges.len()];
    let mut stack = Vec::new();
    for root in 0..blocks {
        if state[root] != 0 {
            continue;
        }
        stack.push((root, 0));
        state[root] = 1;
        while let Some((at, next)) = stack.last_mut() {
            let Some(&[id, _]) = edges[*at].get(*next) else {
                state[*at] = 2;
                stack.pop();
                continue;
            };
            *next += 1;
            let target = id as usize;
            match state[target] {
                0 => {
                    state[target] = 1;
                    stack.push((target, 0));
                }
                1 => {
                    // A repeated structure leads to the first active block
                    // inside it. Pure structure cycles were checked earlier.
                    let repeated = stack
                        .iter()
                        .skip_while(|(v, _)| *v != target)
                        .find(|(v, _)| *v < blocks)?
                        .0;
                    let &(owner, slot) = stack.iter().rev().find(|(v, _)| *v < blocks)?;
                    return Some(vec![
                        1,
                        owner as u32,
                        edges[owner][slot - 1][1],
                        repeated as u32,
                    ]);
                }
                _ => {}
            }
        }
    }
    Some(vec![0])
}

// An erroneous chain drops its starting EXTENDS edge, even when the cycle
// is higher up. A root needs that diagnostic exactly when its chain reaches
// a cycle without meeting an earlier declaration that already broke it.
fn classes(bases: &[u32]) -> Option<Vec<u32>> {
    let mut state = vec![0u8; bases.len()];
    let mut earliest = vec![END; bases.len()];
    let mut path = Vec::new();
    for root in 0..bases.len() {
        let mut at = root as u32;
        while at != END && *state.get(at as usize)? == 0 {
            state[at as usize] = 1;
            path.push(at);
            at = bases[at as usize];
        }
        if at != END && state[at as usize] == 1 {
            let start = path.iter().position(|&x| x == at)?;
            let first = *path[start..].iter().min()?;
            for v in path.drain(start..) {
                earliest[v as usize] = first;
                state[v as usize] = 2;
            }
        }
        while let Some(v) = path.pop() {
            if at != END && earliest[at as usize] != END {
                earliest[v as usize] = v.min(earliest[at as usize]);
            }
            state[v as usize] = 2;
            at = v;
        }
    }
    let mut out = vec![0];
    let mut parent = bases.to_vec();
    for (i, base) in parent.iter_mut().enumerate() {
        if earliest[i] == i as u32 {
            *base = END;
            out.push(i as u32);
        }
    }
    out[0] = (out.len() - 1) as u32;
    state.fill(0);
    for root in 0..bases.len() {
        let mut at = root as u32;
        while at != END && state[at as usize] == 0 {
            state[at as usize] = 1;
            path.push(at);
            at = parent[at as usize];
        }
        out.extend(path.drain(..).rev());
    }
    Some(out)
}

// The interface checker merges a parent's methods immediately on return.
// Emit each merge and each completed interface in that order, including
// diamonds where a single parent contributes to several tables.
fn merge_order(edges: &[Vec<u32>], out: &mut Vec<u32>) -> bool {
    let mut state = vec![0u8; edges.len()];
    let mut stack = Vec::new();
    for root in 0..edges.len() {
        if state[root] != 0 {
            continue;
        }
        stack.push((root, 0));
        state[root] = 1;
        while let Some((at, next)) = stack.last_mut() {
            let Some(&id) = edges[*at].get(*next) else {
                state[*at] = 2;
                out.extend([*at as u32, END]);
                stack.pop();
                continue;
            };
            match state[id as usize] {
                0 => {
                    state[id as usize] = 1;
                    stack.push((id as usize, 0));
                }
                1 => return false,
                _ => {
                    out.extend([*at as u32, *next as u32]);
                    *next += 1;
                }
            }
        }
    }
    true
}

fn interfaces(mut words: &[u32]) -> Option<Vec<u32>> {
    let mut rows = Vec::new();
    while let Some((&n, tail)) = words.split_first() {
        let (row, rest) = tail.split_at_checked(n as usize)?;
        rows.push(row.to_vec());
        words = rest;
    }
    if rows.iter().flatten().any(|&id| id as usize >= rows.len()) {
        return None;
    }
    let mut out = vec![0];
    if merge_order(&rows, &mut out) {
        return Some(out);
    }
    out.truncate(1);
    // Repair cycles only for malformed programs. A parent link closes a
    // cycle if that parent can reach the current interface. Earlier rows
    // have already dropped every link that could put them on such a path.
    let mut children = vec![Vec::new(); rows.len()];
    for (child, row) in rows.iter().enumerate() {
        for &parent in row {
            children[parent as usize].push(child);
        }
    }
    let mut seen = vec![usize::MAX; rows.len()];
    let mut stack = Vec::new();
    for (root, row) in rows.iter_mut().enumerate() {
        if row.is_empty() || children[root].is_empty() {
            continue;
        }
        seen[root] = root;
        stack.push(root);
        while let Some(at) = stack.pop() {
            for &child in &children[at] {
                if child > root && seen[child] != root {
                    seen[child] = root;
                    stack.push(child);
                }
            }
        }
        let mut slot = 0;
        row.retain(|&id| {
            let drop = seen[id as usize] == root;
            if drop {
                out.extend([root as u32, slot]);
            }
            slot += 1;
            !drop
        });
    }
    out[0] = (out.len() - 1) as u32 / 2;
    merge_order(&rows, &mut out).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_structure_preserves_the_closing_block_declaration() {
        // A contains S. S holds B, which contains S again at slot 5.
        assert_eq!(plan(&[1, 2, 1, 2, 1, 1, 2, 5, 1, 1, 0]), [1, 1, 5, 1]);
        assert_eq!(plan(&[1, 2, 1, 2, 1, 0, 1, 1, 0]), [0]);
        assert!(plan(&[1, 2, 1, 2, 1, 0]).is_empty());
        assert!(plan(&[1, 1, u32::MAX]).is_empty());
    }

    #[test]
    fn invalid_chain_breaks_in_source_order() {
        assert_eq!(plan(&[2, 1, 2, 1, 0]), [2, 0, 1, 0, 1, 2, 3]);
        assert_eq!(plan(&[2, 3, 0, 1, END]), [0, 3, 0, 1, 2]);
        assert!(plan(&[2, 1]).is_empty());
    }

    #[test]
    fn multiple_parents_and_cycle_recovery() {
        assert_eq!(
            plan(&[3, 2, 1, 2, 1, 0, 0]),
            [1, 0, 0, 2, END, 0, 0, 0, END, 1, 0, 1, END,]
        );
        assert_eq!(
            plan(&[3, 2, 0, 1, 1, 0]),
            [2, 0, 0, 0, 1, 0, END, 1, 0, 1, END]
        );
        assert!(plan(&[3, 1, 1]).is_empty());
    }

    #[test]
    fn long_chains_use_heap_storage() {
        let n = 50_000;
        let mut words = vec![2];
        words.extend(1..n);
        words.push(END);
        let order = plan(&words);
        assert_eq!(order[1], n - 1);
        assert_eq!(order.last(), Some(&0));
    }
}

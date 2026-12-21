//! Relay expressions and jump schedules. Operands and label positions stay in
//! the editor's syntax tree. A name number identifies a case-folded variable.
use std::collections::HashSet;

pub fn lower(input: &[u32]) -> Vec<u32> {
    match input.split_first() {
        Some((0, data)) => relays(data).unwrap_or_default(),
        Some((1, data)) => flow(data).unwrap_or_default(),
        _ => Vec::new(),
    }
}

// Expression zero is the left rail. Each value instruction appends a node,
// so a branch or a series of coils can share its condition without copying it.
const END: u32 = 0;
const READ: u32 = 1;
const NOT: u32 = 2;
const AND: u32 = 3;
const OR: u32 = 4;
const CAPTURE: u32 = 5;
const STORE: u32 = 6;
const SET: u32 = 7;
const RESET: u32 = 8;

#[derive(Default)]
struct Relays {
    code: Vec<u32>,
    last: u32,
}

impl Relays {
    fn node(&mut self, op: u32, a: u32, b: u32) -> u32 {
        self.code.extend([op, a, b]);
        self.last += 1;
        self.last
    }
}

// Input pairs are element mode and root variable. A branch containing
// writes needs the general lowerer's full set of live paths.
fn relays(data: &[u32]) -> Option<Vec<u32>> {
    let (elements, tail) = data.as_chunks::<2>();
    if !tail.is_empty() || elements.last()?[0] != 0 {
        return None;
    }
    let mut out = Relays::default();
    let mut reads = HashSet::new();
    let mut branches = Vec::new();
    let mut link = 0;
    let mut operand = 0;
    for (i, &[mode, root]) in elements.iter().enumerate() {
        match mode {
            0 if branches.is_empty() => {
                out.code.extend([END, link, 0]);
                out.last = 0;
                link = 0;
                operand = 0;
                reads.clear();
            }
            1 | 2 => {
                reads.insert(root);
                let mut contact = out.node(READ, operand, 0);
                if mode == 2 {
                    contact = out.node(NOT, contact, 0);
                }
                link = out.node(AND, link, contact);
                operand += 1;
            }
            3..=6 if branches.is_empty() => {
                // A coil passes its incoming link on. A subsequent element or
                // an exit must see the condition as it was before this write.
                if elements.get(i + 1)? != &[0, 0] && reads.contains(&root) {
                    link = out.node(CAPTURE, link, operand);
                    reads.clear();
                }
                let (op, condition) = match mode {
                    4 => (STORE, out.node(NOT, link, 0)),
                    5 => (SET, link),
                    6 => (RESET, link),
                    _ => (STORE, link),
                };
                out.code.extend([op, operand, condition]);
                operand += 1;
            }
            7 => branches.push((link, None)),
            8 | 9 => {
                let (incoming, other) = branches.pop()?;
                let merged = other.map_or(link, |prev| out.node(OR, prev, link));
                if mode == 8 {
                    branches.push((incoming, Some(merged)));
                    link = incoming;
                } else {
                    link = merged;
                }
            }
            _ => return None,
        }
    }
    Some(out.code)
}

// Each row holds a one-based target (zero for fallthrough) and a label bit.
// Return the first back edge and group boundaries, or each rung's forward guards.
fn flow(data: &[u32]) -> Option<Vec<u32>> {
    let (rows, tail) = data.as_chunks::<2>();
    if !tail.is_empty() || rows.iter().any(|row| row[0] as usize > rows.len()) {
        return None;
    }
    let back = rows
        .iter()
        .enumerate()
        .position(|(i, &[to, _])| to != 0 && to as usize <= i + 1);
    let mut out = vec![back.map_or(0, |i| i as u32 + 1)];
    if back.is_some() {
        for (i, &[to, _]) in rows.iter().enumerate() {
            let end = to != 0 || rows.get(i + 1).is_none_or(|next| next[1] != 0);
            out.push(u32::from(end));
        }
    } else {
        let mut active = Vec::new();
        for (i, &[to, label]) in rows.iter().enumerate() {
            if label != 0 {
                active.retain(|&target| target != i as u32 + 1);
            }
            if out.len() + active.len() >= 1_048_576 {
                return None;
            }
            out.push(active.len() as u32);
            out.extend_from_slice(&active);
            if to != 0 && !active.contains(&to) {
                active.push(to);
            }
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alias_is_captured_only_while_live() {
        let code = lower(&[0, 1, 4, 3, 4, 4, 5, 0, 0]);
        assert_eq!(
            code,
            [
                READ, 0, 0, AND, 0, 1, CAPTURE, 2, 1, STORE, 1, 3, NOT, 3, 0, STORE, 2, 4, END, 3,
                0
            ]
        );
        assert!(lower(&[0, 7, 0, 0, 0]).is_empty());
    }

    #[test]
    fn forward_guards_end_at_the_label_and_back_edges_split_groups() {
        assert_eq!(lower(&[1, 3, 0, 0, 0, 0, 1]), [0, 0, 1, 3, 0]);
        assert_eq!(lower(&[1, 0, 1, 1, 0, 0, 0]), [2, 0, 1, 1]);
        assert!(lower(&[1, 2, 0]).is_empty());
    }
}

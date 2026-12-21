//! One namespace per program. Each row carries an interned spelling, the
//! declaration kind, an optional alias target and the properties it owns.
//! Results refer to one-based input rows, never host AST addresses.
use std::collections::HashMap;

const ABSTRACT: u32 = 4;
const ALIAS: u32 = 6;
const PROGRAM: u32 = 7;
const STANDARD: u32 = 8;
const CALENDAR: u32 = 9;
const SUBRANGE: u32 = 10;

const INITIAL: u32 = 1;
const CAPACITY: u32 = 2;
const ARRAY: u32 = 4;
const REFERENCE: u32 = 8;

#[derive(Clone, Copy, Default)]
struct Resolution {
    terminal: u32,
    initial: u32,
    capacity: u32,
    cycle: u32,
}

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    let (rows, tail) = input.as_chunks::<4>();
    if !tail.is_empty() {
        return vec![];
    }
    // Subranges can name a declaration or result only. In other contexts
    // the same spelling can still denote a standard block or calendar type.
    let mut primary = HashMap::new();
    let mut ranges = HashMap::new();
    for (i, &[key, kind, _, _]) in rows.iter().enumerate() {
        if key == 0 || !(1..=SUBRANGE).contains(&kind) {
            return vec![];
        }
        match kind {
            SUBRANGE => {
                ranges.insert(key, i as u32 + 1);
            }
            STANDARD | CALENDAR => {
                primary.entry(key).or_insert(i);
            }
            _ => {
                primary.insert(key, i);
            }
        }
    }
    let mut answers = vec![Resolution::default(); rows.len()];
    let mut state = vec![0u8; rows.len()];
    let mut path = Vec::new();
    for start in 0..rows.len() {
        let mut at = start;
        let mut resolved = loop {
            if state[at] == 2 {
                break answers[at];
            }
            if state[at] == 1 {
                // Each member reports itself when it starts the walk.
                // A prefix reports the first cycle member it reached.
                while let Some(i) = path.pop() {
                    state[i] = 2;
                    answers[i] = Resolution {
                        cycle: i as u32 + 1,
                        ..Resolution::default()
                    };
                    if i == at {
                        break;
                    }
                }
                break answers[at];
            }
            state[at] = 1;
            path.push(at);
            let [_, kind, target, _] = rows[at];
            if kind != ALIAS {
                break Resolution::default();
            }
            let Some(&next) = primary.get(&target) else {
                break Resolution::default();
            };
            // Keep the alias's own position for a bad target. REF_TO
            // permits an abstract block where an instance would not.
            if matches!(rows[next][1], PROGRAM | ABSTRACT) {
                break Resolution::default();
            }
            at = next;
        };
        for i in path.drain(..).rev() {
            let flags = rows[i][3];
            let own = i as u32 + 1;
            if resolved.cycle == 0 {
                if resolved.terminal == 0 || flags & (ARRAY | REFERENCE) != 0 {
                    resolved.terminal = own;
                }
                // Arrays keep element defaults and capacities on their
                // element. A reference can inherit only the target width.
                if flags & (ARRAY | REFERENCE) != 0 {
                    resolved.initial = 0;
                }
                if flags & ARRAY != 0 {
                    resolved.capacity = 0;
                }
                if flags & INITIAL != 0 {
                    resolved.initial = own;
                }
                if flags & CAPACITY != 0 {
                    resolved.capacity = own;
                }
            }
            state[i] = 2;
            answers[i] = resolved;
        }
    }
    let mut out = Vec::with_capacity(rows.len() * 6);
    for (i, &[key, _, _, _]) in rows.iter().enumerate() {
        let selected = primary.get(&key).map_or(0, |&n| n as u32 + 1);
        let range = ranges.get(&key).copied().unwrap_or(0);
        let a = answers[i];
        out.extend([selected, range, a.terminal, a.initial, a.capacity, a.cycle]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_widths_shadowing_and_wrapped_elements() {
        let rows = [
            [1, STANDARD, 0, 0],
            [1, ALIAS, 2, 0],
            [2, ALIAS, 0, INITIAL | CAPACITY],
            [4, ALIAS, 1, ARRAY],
            [5, ALIAS, 1, REFERENCE],
            [6, SUBRANGE, 0, INITIAL],
            [6, CALENDAR, 0, 0],
        ];
        let result = plan(rows.as_flattened());
        let out = result.as_chunks::<6>().0;
        assert_eq!(out[1], [2, 0, 3, 3, 3, 0]);
        assert_eq!(out[3], [4, 0, 4, 0, 0, 0]);
        assert_eq!(out[4], [5, 0, 5, 0, 3, 0]);
        assert_eq!(out[5][..2], [7, 6]);
    }

    #[test]
    fn cycles_name_the_first_revisited_alias() {
        let result = plan(&[1, ALIAS, 2, 0, 2, ALIAS, 3, ARRAY, 3, ALIAS, 2, REFERENCE]);
        assert_eq!([result[5], result[11], result[17]], [2, 2, 3]);
        assert!(plan(&[1, 2, 3]).is_empty());
    }
}

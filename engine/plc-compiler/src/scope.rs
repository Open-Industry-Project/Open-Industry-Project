//! Bind declarations in source order. Names are interned across the whole
//! input. Targets are one-based declaration indices within the named scope.
use std::collections::HashMap;

const EXTERNAL: u32 = 1;
const CONSTANT: u32 = 2;
const TEMP_OR_IN_OUT: u32 = 4;

const OWN: u32 = 1;
const DUPLICATE: u32 = 2;
const EXTERNAL_DUPLICATE: u32 = 3;
const CLASH: u32 = 4;
const UNDEFINED: u32 = 5;
const NEEDS_CONSTANT: u32 = 6;
const GLOBAL: u32 = 7;
const READ_ONLY: u32 = 8;
const INVALID_TAG: u32 = 9;
const TAG_CLASH: u32 = 10;

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    bind(input).unwrap_or_default()
}

// The first two counts describe explicit globals and controller tags.
// Each following count introduces one POU's (symbol, flags) pairs.
fn bind(input: &[u32]) -> Option<Vec<u32>> {
    let &[globals, tags, ref words @ ..] = input else {
        return None;
    };
    let count = globals.checked_add(tags)? as usize;
    let (head, mut rest) = words.split_at_checked(count.checked_mul(2)?)?;
    let mut output = Vec::with_capacity(words.len());
    let mut shared = HashMap::with_capacity(count);
    for (i, &[name, flags]) in head.as_chunks::<2>().0.iter().enumerate() {
        let index = i as u32 + 1;
        let tag = index > globals;
        if tag && flags & TEMP_OR_IN_OUT != 0 {
            output.extend([INVALID_TAG, 0]);
        } else if let Some(&(previous, _)) = shared.get(&name) {
            // Two tags with the same name are a regular duplicate. A tag
            // conflicting with an explicit global is rejected before typing.
            let kind = if tag && previous <= globals {
                TAG_CLASH
            } else {
                DUPLICATE
            };
            output.extend([kind, previous]);
        } else {
            shared.insert(name, (index, flags));
            output.extend([OWN, 0]);
        }
    }
    let mut locals = HashMap::new();
    let mut externals = HashMap::new();
    while let Some((&n, tail)) = rest.split_first() {
        let (group, next) = tail.split_at_checked((n as usize).checked_mul(2)?)?;
        rest = next;
        locals.clear();
        externals.clear();
        let first = output.len();
        let rows = group.as_chunks::<2>().0;
        // A later local can conflict with an earlier VAR_EXTERNAL. Resolve
        // the first declaration in each section before binding externals.
        for (i, &[name, flags]) in rows.iter().enumerate() {
            let index = i as u32 + 1;
            let (names, duplicate) = if flags & EXTERNAL == 0 {
                (&mut locals, DUPLICATE)
            } else {
                (&mut externals, EXTERNAL_DUPLICATE)
            };
            let previous = *names.entry(name).or_insert(index);
            output.extend(if previous == index {
                [OWN, 0]
            } else {
                [duplicate, previous]
            });
        }
        for (&name, &index) in &externals {
            let binding = if let Some(&owner) = locals.get(&name) {
                [CLASH, owner]
            } else if let Some(&(target, global_flags)) = shared.get(&name) {
                let mode = match (
                    global_flags & CONSTANT,
                    rows[index as usize - 1][1] & CONSTANT,
                ) {
                    (CONSTANT, 0) => NEEDS_CONSTANT,
                    (0, CONSTANT) => READ_ONLY,
                    _ => GLOBAL,
                };
                [mode, target]
            } else {
                [UNDEFINED, 0]
            };
            let at = first + (index as usize - 1) * 2;
            output[at..at + 2].copy_from_slice(&binding);
        }
    }
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_and_earliest_global_survive_errors() {
        assert_eq!(
            plan(&[
                2,
                4,
                10,
                CONSTANT,
                10,
                0,
                10,
                0,
                11,
                4,
                11,
                0,
                11,
                0,
                2,
                10,
                EXTERNAL,
                11,
                EXTERNAL | CONSTANT
            ]),
            [
                OWN,
                0,
                DUPLICATE,
                1,
                TAG_CLASH,
                1,
                INVALID_TAG,
                0,
                OWN,
                0,
                DUPLICATE,
                5,
                NEEDS_CONSTANT,
                1,
                READ_ONLY,
                5
            ]
        );
    }

    #[test]
    fn a_local_shadows_the_global_only_in_its_own_scope() {
        assert_eq!(
            plan(&[
                1, 0, 9, 0, 4, 9, EXTERNAL, 9, 0, 9, EXTERNAL, 9, 0, 2, 9, EXTERNAL, 10, EXTERNAL
            ]),
            [
                OWN,
                0,
                CLASH,
                2,
                OWN,
                0,
                EXTERNAL_DUPLICATE,
                1,
                DUPLICATE,
                2,
                GLOBAL,
                1,
                UNDEFINED,
                0
            ]
        );
        for bad in [&[u32::MAX, 2][..], &[0, 0, 1, 2], &[1, 1, 4, 0]] {
            assert!(plan(bad).is_empty());
        }
    }
}

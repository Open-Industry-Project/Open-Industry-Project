//! CASE member binding and FOR widths. The host keeps spelling and source
//! positions, and passes interned symbol identities for names and enum types.
use crate::rules::{Scalar, Scalar::*, TYPES};
use std::collections::HashMap;

fn labels(selector: u32, owner: u32, count: u32, data: &[u32]) -> Option<Vec<u32>> {
    let ty = *TYPES.get(selector as usize)?;
    if !(ty.bits() || ty.number() && !matches!(ty, Real | Lreal)) {
        return Some(vec![1]);
    }
    let (members, queries) = data.split_at_checked((count as usize).checked_mul(3)?)?;
    let (queries, tail) = queries.as_chunks::<2>();
    if !tail.is_empty() {
        return None;
    }
    let mut by_name = HashMap::new();
    for (i, &[qualifier, name, ty]) in members.as_chunks::<3>().0.iter().enumerate() {
        by_name.entry((qualifier, name)).or_insert((i as u32, ty));
    }
    let mut out = vec![0];
    for (i, &[qualifier, name]) in queries.iter().enumerate() {
        let Some(&(index, ty)) = by_name.get(&(qualifier, name)) else {
            return Some(vec![2, i as u32]);
        };
        if owner != 0 && owner != ty {
            return Some(vec![3, i as u32, index]);
        }
        out.push(index);
    }
    Some(out)
}

fn wide(t: Scalar) -> bool {
    matches!(t, Lint | Ulint | Lword | Ltime | Ldate | Ltod | Ldt)
}

fn counter(id: u32, bounds: &[u32]) -> Option<Vec<u32>> {
    let ty = *TYPES.get(id as usize)?;
    if matches!(ty, Bool | Real | Lreal) {
        return Some(vec![1]);
    }
    if !wide(ty) {
        for (i, &bound) in bounds.iter().enumerate() {
            if wide(*TYPES.get(bound as usize)?) {
                return Some(vec![2, i as u32]);
            }
        }
    }
    Some(vec![0])
}

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    match *input {
        [0, selector, owner, count, ref data @ ..] => labels(selector, owner, count, data),
        [1, id, ref bounds @ ..] => counter(id, bounds),
        _ => None,
    }
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolved_indices_obey_qualifiers_and_selector_identity() {
        let mut p = vec![0, Int as u32, 7, 2, 0, 1, 7, 8, 1, 8, 0, 1];
        assert_eq!(plan(&p), [0, 0]);
        p.extend([8, 1]);
        assert_eq!(plan(&p), [3, 1, 1]);
        p[2] = 0;
        assert_eq!(plan(&p), [0, 0, 1]);
        p.extend([0, 9]);
        assert_eq!(plan(&p), [2, 2]);
        assert_eq!(plan(&[0, Bool as u32, 0, 0]), [1]);
    }

    #[test]
    fn first_wide_bound_is_rejected_only_for_a_narrow_counter() {
        assert_eq!(plan(&[1, Int as u32, Int as u32, Lint as u32]), [2, 1]);
        assert_eq!(plan(&[1, Lint as u32, Int as u32, Lint as u32]), [0]);
        assert_eq!(plan(&[1, Real as u32]), [1]);
    }
}

// componentLogic.ts interns the machine field before all other names.
const MACHINE: f64 = 1.;

/// Four counts, then the old and new field names, old and new mode names,
/// live registers and fresh defaults. Only the defaults are overwritten.
pub(super) fn migrate(data: &mut [f64]) -> i32 {
    let Some((counts, data)) = data.split_first_chunk_mut::<4>() else {
        return -1;
    };
    let sizes = counts.map(|n| n as usize);
    if sizes.map(|n| n as f64) != *counts || sizes.iter().any(|&n| n > 1 << 20) {
        return -1;
    }
    let [old, new, modes, next_modes] = sizes;
    let names = old + new + modes + next_modes;
    if data.len() != names + old + new || data.iter().any(|x| !x.is_finite()) {
        return -1;
    }
    let (ids, registers) = data.split_at_mut(names);
    if ids.iter().any(|&id| id < 1. || id != f64::from(id as u32)) {
        return -1;
    }
    let (before, rest) = ids.split_at(old);
    let (after, states) = rest.split_at(new);
    let (previous, current) = states.split_at(modes);
    let (live, defaults) = registers.split_at_mut(old);
    // Reload names are interned before migration. A wide state array must
    // migrate in one pass even when an edit changes the field order.
    let slots: std::collections::HashMap<_, _> = before
        .iter()
        .enumerate()
        .map(|(i, &id)| (id as u32, i))
        .collect();
    for (name, dst) in after.iter().zip(defaults) {
        let Some(&index) = slots.get(&(*name as u32)) else {
            continue;
        };
        let value = live[index];
        if *name != MACHINE {
            *dst = value;
        } else if value == (value as usize) as f64
            && let Some(mode) = previous.get(value as usize)
            && let Some(index) = current.iter().position(|id| id == mode)
        {
            *dst = index as f64;
        }
    }
    new as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_typed_fields_and_mode_names_across_a_reorder() {
        let mut data = [
            4., 5., 2., 3., // sizes
            MACHINE, 2., 3., 4., // old fields
            MACHINE, 4., 3., 5., 6., // field 2 changed type, field 6 is new
            7., 8., 9., 7., 8., // mode 8 moved from slot 1 to slot 2
            1., 19., -0., 0.125, // live
            0., 1., 42., 9., -0., // defaults
        ];
        let before = data;
        assert_eq!(migrate(&mut data), 5);
        assert_eq!(data[..22], before[..22]);
        assert_eq!(data[22..], [2., 0.125, -0., 9., -0.]);
        assert!(data[24].is_sign_negative());
        assert!(data[26].is_sign_negative());
    }

    #[test]
    fn remaps_an_entire_wide_state_array() {
        let n = 10_000;
        let mut data = vec![n as f64, n as f64, 0., 0.];
        data.extend((2..n + 2).map(f64::from));
        data.extend((2..n + 2).rev().map(f64::from));
        data.extend((0..n).map(f64::from));
        data.resize(data.len() + n as usize, -1.);
        assert_eq!(migrate(&mut data), n);
        assert_eq!(data[4 + 3 * n as usize], 9_999.);
        assert_eq!(data.last(), Some(&0.));
    }

    #[test]
    fn a_removed_mode_keeps_the_new_initial_mode() {
        let mut data = [1., 1., 2., 2., MACHINE, MACHINE, 2., 3., 3., 4., 0., 1.];
        assert_eq!(migrate(&mut data), 1);
        assert_eq!(data[11], 1.);
    }

    #[test]
    fn accepts_stateless_programs_and_rejects_invalid_layouts() {
        assert_eq!(migrate(&mut [0.; 4]), 0);
        assert_eq!(migrate(&mut [0., 1., 0., 0., 2., 12.]), 1);
        assert_eq!(migrate(&mut [1., 0., 0., 0., 2., 12.]), 0);
        assert_eq!(migrate(&mut [0.; 3]), -1);
        assert_eq!(migrate(&mut [65., 0., 0., 0.]), -1);
        assert_eq!(migrate(&mut [0.5, 0., 0., 0.]), -1);
        assert_eq!(migrate(&mut [1., 1., 0., 0., 2., 2., 4.]), -1);
        assert_eq!(migrate(&mut [1., 0., 0., 0., 2.5, 4.]), -1);
        assert_eq!(migrate(&mut [1., 0., 0., 0., 2., f64::NAN]), -1);
    }
}

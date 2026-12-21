//! Compile-time binding. Only indices cross the boundary. Identifiers are
//! interned by the caller with the same case folding as the symbol table.
use std::collections::HashMap;

pub fn plan(packet: &[u32]) -> Vec<u32> {
    match packet {
        [kind @ (1 | 2), rest @ ..] => bind(rest, *kind == 2).unwrap_or_default(),
        [3, rest @ ..] => crate::ladder::lower(rest),
        [4, rest @ ..] => crate::sfc::lower(rest),
        [5, rest @ ..] => crate::fbd::lower(rest),
        [6, rest @ ..] => crate::layout::plan(rest),
        [7, rest @ ..] => crate::dependencies::plan(rest),
        [9, rest @ ..] => crate::configuration::plan(rest),
        [10, rest @ ..] => crate::compatibility::plan(rest),
        [11, rest @ ..] => crate::standard::plan(rest),
        [12, rest @ ..] => crate::subscripts::plan(rest),
        [13, rest @ ..] => crate::constants::plan(rest),
        [14, rest @ ..] => crate::control::plan(rest),
        [15, rest @ ..] => crate::type_names::plan(rest),
        [16, rest @ ..] => crate::expressions::plan(rest),
        [17, rest @ ..] => crate::generics::plan(rest),
        [18, rest @ ..] => crate::access::plan(rest),
        [19, rest @ ..] => crate::recursion::plan(rest),
        [20, rest @ ..] => crate::scope::plan(rest),
        [21, rest @ ..] => crate::project::plan(rest),
        _ => Vec::new(),
    }
}

// Parameters are (symbol, direction), arguments are (symbol, output).
// 0 input, 1 required in-out, 2 output, 3 retained in-out, 4 local.
// On invalid input leave the syntax tree untouched for source diagnostics.
fn bind(input: &[u32], block: bool) -> Option<Vec<u32>> {
    let &[formal, count, ref words @ ..] = input else {
        return None;
    };
    let (pairs, tail) = words.as_chunks::<2>();
    if !tail.is_empty() {
        return None;
    }
    let (params, args) = pairs.split_at_checked(count as usize)?;
    let mut result = vec![1];
    if !block && formal == 0 {
        let arity = params.iter().take_while(|p| p[1] != 2).count();
        if args.len() != arity {
            return None;
        }
        return Some(result);
    }
    let mut names = HashMap::with_capacity(params.len());
    for (slot, &[id, direction]) in params.iter().enumerate() {
        if direction == 4 {
            continue;
        }
        if direction > 3 || names.insert(id, slot).is_some() {
            return None;
        }
    }
    let mut given = vec![None; params.len()];
    for (i, &[name, output]) in args.iter().enumerate() {
        let slot = *names.get(&name)?;
        if u32::from(params[slot][1] == 2) != output {
            return None;
        }
        if given[slot].replace(i).is_some() && !block {
            return None;
        }
        // Blocks evaluate arguments in source order.
        if block {
            result.push(slot as u32);
        }
    }
    for (slot, arg) in given.into_iter().enumerate() {
        match arg {
            Some(i) if !block => result.extend([slot as u32, i as u32]),
            None if params[slot][1] == 1 => return None,
            _ => {}
        }
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::plan;

    #[test]
    fn function_defaults_in_out_and_output_order() {
        let mut packet = vec![1, 1, 4, 10, 0, 11, 1, 12, 0, 13, 2, 13, 1, 11, 0];
        assert_eq!(plan(&packet), [1, 1, 1, 3, 0]);
        packet[12] = 0;
        assert!(plan(&packet).is_empty());
        packet[12] = 1;
        packet.truncate(13);
        assert!(plan(&packet).is_empty());
        packet.extend([11, 0, 11, 0]);
        assert!(plan(&packet).is_empty());
        assert_eq!(plan(&[1, 0, 2, 10, 0, 11, 2, 0, 0]), [1]);
        assert!(plan(&[1, 0, 2, 10, 0, 11, 2]).is_empty());
    }

    #[test]
    fn instance_order_and_retained_binding() {
        assert_eq!(
            plan(&[2, 1, 4, 12, 4, 11, 3, 13, 0, 14, 2, 14, 1, 13, 0]),
            [1, 3, 2]
        );
        assert!(plan(&[2, 1, 1, 11, 1]).is_empty());
        assert!(plan(&[2, 1, u32::MAX]).is_empty());
    }
}

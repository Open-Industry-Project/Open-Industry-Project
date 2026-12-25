//! Register inheritance bases before derived types, keeping all other
//! definitions in source order. Object storage itself remains in field order.
use super::*;

pub(super) fn order(d: &mut Tokens) -> Option<()> {
    let mut i = 0;
    let mut groups = Vec::new();
    let mut names = HashMap::new();
    while matches!(
        d.key(i),
        "CLASS" | "FUNCTION_BLOCK" | "INTERFACE" | "TYPE" | "FUNCTION" | "VAR_GLOBAL"
    ) {
        if groups.len() >= 256 {
            return None;
        }
        let start = i;
        if matches!(d.key(i), "TYPE" | "FUNCTION" | "VAR_GLOBAL") {
            let end = match d.key(i) {
                "TYPE" => "END_TYPE",
                "FUNCTION" => "END_FUNCTION",
                _ => "END_VAR",
            };
            i += 1;
            d.until(&mut i, end)?;
            groups.push((start..i, vec![]));
            continue;
        }
        let end = format!("END_{}", d.key(i));
        i += 1;
        if matches!(d.key(i), "ABSTRACT" | "FINAL") {
            i += 1;
        }
        let name = d.name(&mut i)?;
        if names.insert(d.key(name).to_owned(), groups.len()).is_some() {
            return None;
        }
        let mut parents = Vec::new();
        for relation in ["EXTENDS", "IMPLEMENTS"] {
            if d.take(&mut i, relation) {
                loop {
                    parents.push(d.name(&mut i)?);
                    if !d.take(&mut i, ",") {
                        break;
                    }
                }
            }
        }
        d.until(&mut i, &end)?;
        groups.push((start..i, parents));
    }
    let mut ready = HashSet::new();
    let mut order = Vec::new();
    while order.len() < groups.len() {
        let before = order.len();
        for (index, (_, parents)) in groups.iter().enumerate() {
            if ready.contains(&index) {
                continue;
            }
            if parents
                .iter()
                .all(|&at| names.get(d.key(at)).is_some_and(|id| ready.contains(id)))
            {
                order.push(index);
                ready.insert(index);
            }
        }
        if before == order.len() {
            return None;
        }
    }
    if order.iter().copied().eq(0..groups.len()) {
        return Some(());
    }
    let mut indices = order
        .into_iter()
        .flat_map(|id| groups[id].0.clone())
        .collect::<Vec<_>>();
    indices.extend(i..d.keys.len());
    arrange(d, &indices);
    Some(())
}

fn arrange(d: &mut Tokens, indices: &[usize]) {
    d.text = indices.iter().map(|&i| d.text[i].clone()).collect();
    d.keys = indices.iter().map(|&i| d.keys[i].clone()).collect();
    d.kinds = indices.iter().map(|&i| d.kinds[i]).collect();
    d.offsets = indices.iter().map(|&i| d.offsets[i]).collect();
}

/// Move TYPE sections that follow a POU before it. Answers whether any moved.
/// The passes here read a type before the declarations that use it.
pub(super) fn types_first(d: &mut Tokens) -> Option<bool> {
    let mut types = Vec::new();
    let mut rest = Vec::new();
    let mut late = false;
    let mut i = 0;
    while i < d.keys.len() {
        let start = i;
        let named = d.kinds.get(i + 1) == Some(&lexer::IDENT);
        let end = match d.key(i) {
            "TYPE" if d.key(i + 2) == ":" => "END_TYPE",
            "PROGRAM" if named => "END_PROGRAM",
            "FUNCTION" if named => "END_FUNCTION",
            "FUNCTION_BLOCK" if named => "END_FUNCTION_BLOCK",
            "CLASS" if named => "END_CLASS",
            "INTERFACE" if named => "END_INTERFACE",
            "CONFIGURATION" if named => "END_CONFIGURATION",
            _ => {
                rest.push(i);
                i += 1;
                continue;
            }
        };
        i += 1;
        d.until(&mut i, end)?;
        if end == "END_TYPE" {
            // Statements before a section leave it where it is refused.
            if rest
                .last()
                .is_some_and(|&j: &usize| d.key(j) != ";" && !d.key(j).starts_with("END_"))
            {
                return Some(false);
            }
            late |= rest
                .iter()
                .any(|&j| d.key(j).starts_with("END_") && d.key(j) != "END_VAR");
            d.take(&mut i, ";");
            types.extend(start..i);
        } else {
            rest.extend(start..i);
        }
    }
    if late {
        types.extend(rest);
        arrange(d, &types);
    }
    Some(late)
}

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
    d.text = indices.iter().map(|&i| d.text[i].clone()).collect();
    d.keys = indices.iter().map(|&i| d.keys[i].clone()).collect();
    d.kinds = indices.iter().map(|&i| d.kinds[i]).collect();
    d.offsets = indices.iter().map(|&i| d.offsets[i]).collect();
    Some(())
}

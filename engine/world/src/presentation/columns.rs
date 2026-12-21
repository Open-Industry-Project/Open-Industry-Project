//! A stable key order lets the editor reuse a bank's names across frames.
//! A change in membership or order sends the complete record instead.
use crate::{Tags, World};
use serde_json::{Value, json};

pub(crate) const BANK: usize = 64;

pub(crate) fn equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            x == y && x.as_f64().map(f64::to_bits) == y.as_f64().map(f64::to_bits)
        }
        _ => a == b,
    }
}

/// JavaScript enumerates integer property names before other keys.
/// Keep keyed changes for such a bank so values cannot change places.
pub(crate) fn patch<'a>(
    length: usize,
    changed: &[usize],
    at: impl Fn(usize) -> (&'a String, &'a Value),
) -> Value {
    let mut result = json!({});
    if length >= BANK
        && changed.len() * 2 > length
        && (0..length).all(|i| !at(i).0.as_bytes().first().is_some_and(u8::is_ascii_digit))
    {
        result["values"] = if (0..length).all(|i| at(i).1.is_boolean()) {
            Value::String(
                (0..length)
                    .map(|i| if at(i).1.as_bool().unwrap() { '1' } else { '0' })
                    .collect(),
            )
        } else {
            Value::Array((0..length).map(|i| at(i).1.clone()).collect())
        };
    } else {
        result["set"] = Value::Object(
            changed
                .iter()
                .map(|&i| {
                    let (key, value) = at(i);
                    (key.clone(), value.clone())
                })
                .collect(),
        );
    }
    result
}

/// Compare each tag row once. Replacing a row must also replace its key order,
/// even if the values at every named key stayed the same.
pub(super) fn tags(
    world: &World,
    records: &mut Tags,
    header: &mut Value,
    mut changes: Option<&mut Vec<usize>>,
) {
    let rows = || world.frames().filter(|(_, frame)| !frame.tags.is_empty());
    let Some(previous) = records.get_mut("tags").and_then(Value::as_object_mut) else {
        let all = Value::Object(
            rows()
                .map(|(id, frame)| {
                    (
                        id.to_owned(),
                        Value::Object(frame.tags.clone().into_iter().collect()),
                    )
                })
                .collect(),
        );
        header["tags"] = all.clone();
        records.insert("tags".into(), all);
        return;
    };
    let mut count = 0;
    for (part, frame) in rows() {
        count += 1;
        let current = &frame.tags;
        let mut sparse = changes.as_deref_mut().filter(|_| current.len() >= BANK);
        if let Some(last) = previous.get_mut(part).and_then(Value::as_object_mut)
            && update(last, current, sparse.as_deref_mut())
        {
            if let Some(changed) = sparse
                && !changed.is_empty()
            {
                header["recordPatches"]["tags"]["cells"][part] =
                    patch(current.len(), changed, |i| current.get_index(i).unwrap());
            }
            continue;
        }
        let whole = Value::Object(current.clone().into_iter().collect());
        header["recordPatches"]["tags"]["set"][part] = whole.clone();
        previous.insert(part.to_owned(), whole);
    }
    // Additions are already present. Only a removal needs a membership check.
    if count < previous.len() {
        let ids: std::collections::HashSet<_> = rows().map(|(id, _)| id).collect();
        let mut drop = Vec::with_capacity(previous.len() - count);
        previous.retain(|id, _| {
            let keep = ids.contains(id.as_str());
            if !keep {
                drop.push(Value::String(id.clone()));
            }
            keep
        });
        header["recordPatches"]["tags"]["drop"] = Value::Array(drop);
    }
}

// Return false when the caller needs to send and store a whole row.
fn update(
    last: &mut Tags,
    current: &crate::frame::Fields,
    mut changes: Option<&mut Vec<usize>>,
) -> bool {
    if last.len() != current.len() {
        return false;
    }
    if let Some(changed) = &mut changes {
        changed.clear();
    }
    for (i, ((key, before), (name, now))) in last.iter_mut().zip(current).enumerate() {
        if key != name {
            return false;
        }
        if !equal(before, now) {
            let Some(changed) = &mut changes else {
                return false;
            };
            before.clone_from(now);
            changed.push(i);
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dense_numeric_values_preserve_index_order_but_integer_property_names_stay_keyed() {
        let mut row = crate::frame::Fields::new();
        for i in 0..BANK {
            row.insert(format!("A[{i}]"), Value::from(i as f64 + 0.5));
        }
        let changed: Vec<_> = (0..BANK).collect();
        let data = patch(row.len(), &changed, |i| row.get_index(i).unwrap());
        assert_eq!(data["values"][BANK - 1], BANK as f64 - 0.5);
        row.shift_remove_index(0);
        row.insert("4".into(), Value::from(23));
        let data = patch(row.len(), &changed, |i| row.get_index(i).unwrap());
        assert_eq!(data["set"]["4"], 23);
        assert_eq!(data["set"]["A[1]"], 1.5);
    }
}

//! Format only emitted facts and changes to an existing incident.
use super::{State, cargo_kind_name, parse_solid};
use serde_json::Value;
use std::collections::HashMap;

type Names = HashMap<String, String>;

pub(super) fn fixed(n: f64, digits: usize) -> String {
    let value = crate::frame::fixed_value(n, digits);
    format!("{value:.digits$}")
}

pub(super) fn label(names: &Names, part: &str) -> String {
    match names.get(part) {
        Some(name) if !name.is_empty() && name != part => format!("'{name}' ({part})"),
        _ => format!("'{part}'"),
    }
}

pub(super) fn solid(names: &Names, part: Option<&str>, link: Option<&str>) -> String {
    match (part, link) {
        (None, _) => "the floor".to_owned(),
        (Some(id), None) => label(names, id),
        (Some(id), Some(link)) => format!("{} link '{link}'", label(names, id)),
    }
}

pub(super) fn product(names: &Names, id: u32, part: Option<&str>, kind: Option<u32>) -> String {
    part.and_then(|p| names.get(p))
        .filter(|name| !name.is_empty())
        .cloned()
        .unwrap_or_else(|| format!("{} {id}", kind.map_or("cargo", cargo_kind_name)))
}

pub(super) fn stall(names: &Names, fact: &Value) -> String {
    let n = fact["boxes"].as_u64().unwrap_or(1);
    let first = fact["cargoName"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("box {}", fact["cargo"]));
    let who = if n > 1 {
        format!("{n} boxes (first {first})")
    } else {
        first
    };
    let part = label(names, fact["part"].as_str().unwrap_or_default());
    let speed = fixed(fact["speed"].as_f64().unwrap_or_default(), 2);
    let mut result = format!("{who} sat still on {part} while it ran (speed {speed})");
    if let Some(rows) = fact["against"].as_array() {
        let contacts = rows
            .iter()
            .filter_map(Value::as_str)
            .map(|raw| {
                let (part, link) = parse_solid(raw);
                solid(names, part, link)
            })
            .collect::<Vec<_>>();
        if !contacts.is_empty() {
            result.push_str(&format!(", against {}", contacts.join(", ")));
        }
    }
    if let Some(duration) = fact["duration"].as_f64() {
        result.push_str(&format!(" for {} s", fixed(duration, 1)));
        if fact["ongoing"] == true {
            result.push_str(", still at the end of the run");
        }
    }
    result
}

pub(super) fn flicker(names: &Names, bodies: &HashMap<u32, State>, fact: &Value) -> String {
    let part = label(names, fact["part"].as_str().unwrap_or_default());
    let link = fact["link"].as_str().unwrap_or_default();
    let ms = (fact["gap"].as_f64().unwrap_or_default() * 1000.).round() as i64;
    let mut row =
        format!("{part} beam '{link}' read clear for {ms} ms between two blocked periods");
    if let Some(id) = fact["cargo"].as_u64().map(|id| id as u32) {
        let body = bodies.get(&id);
        let part = body.and_then(|b| b.part.as_deref());
        row.push_str(&format!(
            " by {}",
            product(names, id, part, body.map(|b| b.kind))
        ));
    }
    if let Some(n) = fact["count"].as_u64().filter(|n| *n > 1) {
        row.push_str(&format!(" ({n} times)"));
    }
    if let Some(tags) = fact["tags"].as_array().filter(|t| !t.is_empty()) {
        let names = tags.iter().filter_map(Value::as_str).collect::<Vec<_>>();
        row.push_str(&format!("; {} toggled", names.join(", ")));
    } else {
        row.push_str("; no BOOL tag of the part toggled");
    }
    row
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn decimal_messages_match_exact_and_near_ties() {
        assert_eq!(fixed(2.25, 1), "2.3");
        assert_eq!(fixed(-1.125, 2), "-1.13");
        assert_eq!(fixed(1.005, 2), "1.00");
        assert_eq!(fixed(-0., 2), "0.00");
    }
}

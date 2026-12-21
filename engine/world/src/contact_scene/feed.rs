//! Bind the variable feed lists once. Selection, timing and random draws
//! belong to oip_signals::builtin, shared with the script host.
use serde_json::{Value, json};

fn csv(text: &str) -> impl Iterator<Item = &str> {
    text.split(',').map(str::trim).filter(|v| !v.is_empty())
}

fn mark(text: &str) -> Value {
    match text {
        "true" => return true.into(),
        "false" => return false.into(),
        _ => {}
    }
    // An initial zero belongs to the barcode, even when the rest is numeric.
    let digits = text.trim_start_matches(['+', '-']).as_bytes();
    if digits.first() == Some(&b'0') && digits.get(1).is_some_and(u8::is_ascii_digit) {
        return text.into();
    }
    let number = match text.as_bytes() {
        [b'0', prefix @ (b'b' | b'B' | b'o' | b'O' | b'x' | b'X'), ..] => {
            let base = match prefix {
                b'b' | b'B' => 2,
                b'o' | b'O' => 8,
                _ => 16,
            };
            u64::from_str_radix(&text[2..], base).ok().map(|n| n as f64)
        }
        _ => text.parse::<f64>().ok(),
    };
    if let Some(n) = number.filter(|n| n.is_finite()) {
        // The scanner publishes the number as text. Keep integer labels
        // free of decimal suffixes just as JSON.stringify does.
        return serde_json::from_str(ryu_js::Buffer::new().format(n)).unwrap();
    }
    text.into()
}

fn labels(attributes: &str, values: &str) -> Vec<Value> {
    let names: Vec<_> = csv(attributes).collect();
    if names.is_empty() {
        return Vec::new();
    }
    csv(values)
        .map(|entry| {
            let mut row = json!({});
            if let [name] = names.as_slice() {
                row[*name] = mark(entry);
            } else {
                for (name, value) in names.iter().zip(entry.split('|').map(str::trim)) {
                    if !value.is_empty() && *name != "__proto__" {
                        row[*name] = mark(value);
                    }
                }
            }
            row
        })
        .collect()
}

/// Hash JSON.stringify of the resolved parameters, in declaration order.
/// Tags enter the seed before address normalization.
pub(crate) fn seed(params: &Value, overrides: &Value) -> Option<u32> {
    let mut text = String::from("{");
    for (i, (key, value)) in params.as_object()?.iter().enumerate() {
        if i > 0 {
            text.push(',');
        }
        text.push_str(&serde_json::to_string(key).ok()?);
        text.push(':');
        crate::project::canonical(overrides.get(key).unwrap_or(value), &mut text);
    }
    text.push('}');
    Some(text.encode_utf16().fold(0x811c_9dc5, |h, unit| {
        (h ^ u32::from(unit)).wrapping_mul(0x0100_0193)
    }))
}

fn rate_key(pallet: bool) -> &'static str {
    if pallet {
        "palletsPerMinute"
    } else {
        "boxesPerMinute"
    }
}

/// Guided lanes require a single fixed request and a positive period.
pub(super) fn variable(row: &Value, part: &Value) -> bool {
    let get = |key: &str| part["params"].get(key).unwrap_or(&row["defaults"][key]);
    let feed = &row["cargo"]["feeds"][0];
    feed.is_object()
        && (get("fixedRate") == false
            || get(rate_key(feed["spec"]["kind"] == 1)).as_f64() == Some(0.)
            || get("randomSize") == true
            || get("turnSpread").as_f64().is_some_and(|v| v != 0.)
            || ["boxColors", "mixValues", "productSettings"]
                .iter()
                .any(|key| get(key).as_str().is_some_and(|v| !v.is_empty())))
}

pub(super) fn configure(row: &mut Value, part: &Value) -> Option<()> {
    if !variable(row, part) {
        return Some(());
    }
    let params = &row["parts"][0]["rig"]["params"];
    let pallet = row["cargo"]["feeds"][0]["spec"]["kind"] == 1;
    let fixed = params["fixedRate"].as_bool()?;
    let size = !pallet && params["randomSize"].as_bool()?;
    let spread = if pallet {
        0.
    } else {
        params["turnSpread"].as_f64()?
    };
    let rate = params[rate_key(pallet)].as_f64()?;
    let seed = match row["feedSeed"].as_u64() {
        Some(s) => s as u32,
        None => seed(params, &part["params"])?,
    };
    let mut variation = json!({"rate":rate,"fixed":fixed,"seed":seed});
    if !pallet {
        let colors = csv(params["boxColors"].as_str()?)
            .filter(|hex| hex.len() >= 6)
            .map(|hex| super::settings::rgb(&hex.into()))
            .collect::<Option<Vec<_>>>()?;
        variation["colors"] = json!(colors);
        variation["marks"] = Value::Array(labels(
            params["mixAttribute"].as_str()?,
            params["mixValues"].as_str()?,
        ));
        variation["shuffle"] = params["randomColors"].as_bool()?.into();
        variation["turn"] = params["turn"].as_f64()?.into();
        variation["spread"] = spread.into();
        variation["randomSize"] = size.into();
        let settings = params["productSettings"].as_str().unwrap_or_default();
        let product = serde_json::from_str::<Value>(settings).unwrap_or(Value::Null);
        match product.get("cargoModel") {
            Some(model) if model == "softParcel" => super::stock::parcel_feed(row)?,
            Some(model) if model != "rigid" => return None,
            _ => (),
        }
    }
    if size {
        // A sampled shape stays live only as long as its cargo row.
        row["cargo"]["shapeRefs"] = json!({});
        row["cargo"]["feeds"][0]["spec"]
            .as_object_mut()?
            .remove("shape");
    }
    row["cargo"]["feeds"][0]["variation"] = variation;
    Some(())
}

#[cfg(test)]
mod tests;

//! Inspector metadata is data. A declaration owns its type, default and port direction.
use super::{Compiler, Result, Token, Tokens, code, components};

impl Compiler<'_> {
    pub(super) fn metadata(&mut self, id: Token, tokens: &mut Tokens) -> Result<()> {
        let spec = self.params.get_mut(id.text).unwrap();
        let at = tokens.peek();
        if at.text == "{" {
            let options = components::object(tokens)?;
            for (key, value) in options.as_object().unwrap() {
                let valid = match key.as_str() {
                    "label" | "desc" | "group" | "unit" => value.is_string(),
                    _ if spec["type"] == "numberList" && super::tables::option(key, value) => true,
                    "min" | "max" | "step" => spec["type"] == "number" && value.is_number(),
                    "bits" => {
                        spec["type"] == "number"
                            && (value.is_string()
                                || value
                                    .as_f64()
                                    .is_some_and(|n| n.fract() == 0. && (1.0..=31.0).contains(&n)))
                    }
                    "product" => spec["type"] == "string" && value.is_boolean(),
                    "settings" => {
                        spec["type"] == "string" && options["product"] == true && value.is_string()
                    }
                    "hidden" => value.is_boolean(),
                    "rest" => spec["type"] == "number" && value == "surfaceBelow",
                    "alpha" => spec["type"] == "color" && value.is_boolean(),
                    "whenAbsent" | "imperialUnits" => {
                        spec["type"] == "boolean" && value.is_boolean()
                    }
                    "stamps" => spec["type"] == "enum" && value.is_string(),
                    "values" => {
                        spec["type"] == "tag"
                            && value.as_array().is_some_and(|items| {
                                items.iter().all(|item| {
                                    item["value"].is_number()
                                        && item["label"].is_string()
                                        && item.as_object().is_some_and(|v| v.len() == 2)
                                })
                            })
                    }
                    "visibleWhen" => {
                        let test = &value["is"];
                        value.as_object().is_some_and(|v| v.len() == 2)
                            && value["param"].is_string()
                            && (test.is_boolean()
                                || test.is_string()
                                || test.as_array().is_some_and(|items| {
                                    !items.is_empty() && items.iter().all(|item| item.is_string())
                                }))
                    }
                    "onlyWhenDriven" => spec["dir"] == "in" && value.is_boolean(),
                    "attribute" => {
                        matches!(spec["type"].as_str(), Some("boolean" | "number" | "string"))
                            && value.is_boolean()
                    }
                    "list" => spec["type"] == "color" && value.is_boolean(),
                    "suggest" => spec["type"] == "string" && value == "marks",
                    "autoWhenDriven" => spec["type"] == "tag" && value.is_boolean(),
                    "setpointFor" => spec["type"] == "tag" && value.is_string(),
                    "handle" if value["kind"] == "rigSize" => {
                        spec["type"] == "number"
                            && value["link"].is_string()
                            && matches!(value["axis"].as_str(), Some("x" | "y" | "z"))
                            && value["frameY"].is_number()
                            && value.as_object().is_some_and(|v| v.len() == 4)
                    }
                    "handle" if value["kind"] == "arc" => {
                        spec["type"] == "number"
                            && value["innerRadiusParam"].is_string()
                            && value["widthParam"].is_string()
                            && (value["endGap"].is_number()
                                || (value["endGapParam"]["param"].is_string()
                                    && value["endGapParam"]["scale"].is_number()
                                    && value["endGapParam"]
                                        .as_object()
                                        .is_some_and(|v| v.len() == 2)))
                            && value.as_object().is_some_and(|v| v.len() == 4)
                    }
                    "handle" => {
                        spec["type"] == "number"
                            && value["kind"] == "face"
                            && matches!(value["axis"].as_str(), Some("x" | "y" | "z"))
                            && value.as_object().is_some_and(|v| {
                                v.iter().all(|(k, x)| {
                                    matches!(k.as_str(), "kind" | "axis")
                                        || (matches!(
                                            k.as_str(),
                                            "bayParam"
                                                | "bayGateParam"
                                                | "angleFrontParam"
                                                | "angleBackParam"
                                        ) && x.is_string())
                                })
                            })
                    }
                    "options" => {
                        spec["type"] == "enum"
                            && value.as_array().is_some_and(|entries| {
                                entries.iter().all(|entry| {
                                    entry["value"].is_string()
                                        && entry["label"].is_string()
                                        && entry.as_object().is_some_and(|v| {
                                            v.len() == 2
                                                || (v.len() == 3
                                                    && options["stamps"].is_string()
                                                    && entry["rows"].as_array().is_some_and(
                                                        |rows| {
                                                            rows.iter().all(|r| {
                                                                r.as_array().is_some_and(|items| {
                                                                    items
                                                                .iter()
                                                                .all(serde_json::Value::is_number)
                                                                })
                                                            })
                                                        },
                                                    ))
                                        })
                                })
                            })
                    }
                    _ => false,
                };
                if !valid {
                    return Err(at.error(
                        code::INVALID_VALUE,
                        format!("Invalid option '{key}' for '{}'", id.text),
                    ));
                }
                spec[key] = value.clone();
            }
        }
        if spec["type"] == "enum"
            && !spec["options"]
                .as_array()
                .is_some_and(|items| items.iter().any(|o| o["value"] == spec["default"]))
        {
            return Err(at.error(
                code::INVALID_VALUE,
                "Enum options must include the default value",
            ));
        }
        Ok(())
    }
}

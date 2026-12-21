//! The handoff history outlives the bounded public recording. Keep its
//! external process images as ordered changes, using the frame column format.
use crate::{frame::Fields, presentation::columns};
use serde_json::Value;

#[derive(Clone, Default)]
pub(super) struct Images {
    // Compare received images, independent of PLC writes or changes to the bus.
    last: Fields,
    changed: Vec<usize>,
}

impl Images {
    pub(super) fn capture(&mut self, image: &mut Value) -> Option<Value> {
        let tags = image.as_object()?;
        if tags.len() < columns::BANK {
            self.last.clear();
            return None;
        }
        if self.last.keys().ne(tags.keys()) {
            self.last.clear();
            self.last
                .extend(tags.iter().map(|(name, v)| (name.clone(), v.clone())));
            return None;
        }
        self.changed.clear();
        for (i, (before, now)) in self.last.values_mut().zip(tags.values()).enumerate() {
            if !columns::equal(before, now) {
                before.clone_from(now);
                self.changed.push(i);
            }
        }
        *image = Value::Object(Default::default());
        Some(if self.changed.is_empty() {
            Value::Bool(true)
        } else {
            columns::patch(self.last.len(), &self.changed, |i| {
                self.last.get_index(i).unwrap()
            })
        })
    }
}

impl Images {
    /// Read one recorded row back, continuing from the image before it.
    pub(super) fn complete(&mut self, row: &Value) -> Value {
        let mut input = row["input"].clone();
        if input["type"] != "setTags" {
            return input;
        }
        let Some(patch) = row.get("tagPatch") else {
            self.capture(&mut input["tags"].clone());
            return input;
        };
        if let Some(set) = patch["set"].as_object() {
            for (key, value) in set {
                self.last.get_mut(key).unwrap().clone_from(value);
            }
        } else if let Some(values) = patch["values"].as_array() {
            for (dst, src) in self.last.values_mut().zip(values) {
                dst.clone_from(src);
            }
        } else if let Some(bits) = patch["values"].as_str() {
            for (dst, src) in self.last.values_mut().zip(bits.bytes()) {
                *dst = Value::Bool(src == b'1');
            }
        }
        input["tags"] = Value::Object(self.last.clone().into_iter().collect());
        input
    }
}

/// Saved inputs have the original complete images. Capture charges their
/// original size before compression, so the cutoff stays at the same step.
pub(super) fn expand(log: &mut Value) {
    let mut images = Images::default();
    for row in log["inputs"].as_array_mut().unwrap() {
        if row["input"]["type"] == "setTags" {
            let input = images.complete(row);
            row["input"] = input;
            row.as_object_mut().unwrap().remove("tagPatch");
        }
    }
}

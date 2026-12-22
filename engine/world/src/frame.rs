//! Each placement retains its last published fields between updates.
use serde::Deserialize;
use serde_json::Value;

/// Insertion order is observable in recordings. Device fields also need
/// constant-time numeric access when a panel has thousands of ports.
pub type Fields = indexmap::IndexMap<String, Value>;

pub(crate) fn put(map: &mut Fields, name: &str, value: impl Into<Value>) {
    if !name.is_empty() {
        if let Some(old) = map.get_mut(name) {
            *old = value.into();
        } else {
            map.insert(name.to_owned(), value.into());
        }
    }
}

#[derive(Default, Clone, Debug)]
pub struct Frame {
    pub tags: Fields,
    pub joints: Fields,
    pub sub_poses: Fields,
    /// The belt speed of each item of a row, by link.
    pub copy_speeds: Fields,
    pub lamps: Fields,
    pub values: Fields,
    pub displays: Fields,
    pub pos: Option<[f64; 3]>,
    pub fwd: Option<[f64; 3]>,
    pub speed: Option<f64>,
}

/// Small frame maps are sparse and retain insertion order. Bind a slot
/// when a field first appears, including when two ports name the same tag.
#[derive(Clone, Deserialize, Default)]
#[serde(from = "String")]
pub(crate) struct Field {
    pub name: String,
    slot: Option<usize>,
}

impl From<String> for Field {
    fn from(name: String) -> Self {
        Self {
            name,
            ..Self::default()
        }
    }
}

impl From<&str> for Field {
    fn from(name: &str) -> Self {
        name.to_owned().into()
    }
}

impl Field {
    fn slot(&mut self, fields: &Fields) -> Option<usize> {
        if let Some(i) = self.slot
            && fields
                .get_index(i)
                .is_some_and(|(key, _)| key == &self.name)
        {
            return self.slot;
        }
        self.slot = fields.get_index_of(&self.name);
        self.slot
    }

    pub fn get<'a>(&mut self, fields: &'a Fields) -> Option<&'a Value> {
        fields.get_index(self.slot(fields)?).map(|(_, v)| v)
    }

    pub fn get_mut<'a>(&mut self, fields: &'a mut Fields) -> Option<&'a mut Value> {
        let i = self.slot(fields)?;
        fields.get_index_mut(i).map(|(_, v)| v)
    }

    pub fn set(&mut self, fields: &mut Fields, value: impl Into<Value>) {
        if self.name.is_empty() {
            return;
        }
        if let Some(i) = self.slot(fields) {
            *fields.get_index_mut(i).unwrap().1 = value.into();
        } else {
            self.slot = Some(fields.len());
            fields.insert(self.name.clone(), value.into());
        }
    }

    pub fn text(&mut self, fields: &mut Fields, next: &str) {
        if self.name.is_empty() {
            return;
        }
        if let Some(i) = self.slot(fields)
            && let Some((_, Value::String(value))) = fields.get_index_mut(i)
        {
            if value != next {
                value.clear();
                value.push_str(next);
            }
        } else {
            self.set(fields, next);
        }
    }

    fn readout(&mut self, fields: &mut Fields, count: f64, rate: f64, cycle: f64) {
        use std::fmt::Write;
        if self.slot(fields).is_none() {
            self.set(fields, String::with_capacity(80));
        }
        if let Some((_, Value::String(text))) = fields.get_index_mut(self.slot.unwrap()) {
            text.clear();
            write!(text, "{count} done  {:.1}/min  ", fixed_value(rate, 1)).unwrap();
            if count > 0. {
                write!(text, "{:.1} s", fixed_value(cycle, 1)).unwrap();
            } else {
                text.push('-');
            }
        }
    }
}

// Number.toFixed rounds exact ties away from zero. A tie is exactly
// representable when the odd numerator cancels every factor of five.
pub(crate) fn fixed_value(n: f64, digits: usize) -> f64 {
    let n = n + 0.;
    let scale = (1usize << digits) as f64;
    if (n * scale).fract().abs() == 0.5 {
        n.abs().next_up().copysign(n)
    } else {
        n
    }
}

/// A transferred outlet keeps its frame. Both solvers must insert the
/// fields in the same order because recordings hash the ordered rows.
#[derive(Clone)]
pub(crate) struct SinkFields {
    tags: [Field; 3],
    displays: [Field; 4],
}

impl SinkFields {
    pub fn new(field: impl FnMut(&'static str) -> Field) -> Self {
        Self {
            tags: ["count", "rate", "cycle"].map(field),
            displays: ["count", "rate", "cycle", "readout"].map(Field::from),
        }
    }

    pub fn publish(&mut self, frame: &mut Frame, count: f64, rate: f64, cycle: f64) {
        for ((field, tag), value) in self
            .displays
            .iter_mut()
            .zip(&mut self.tags)
            .zip([count, rate, cycle])
        {
            tag.set(&mut frame.tags, value);
            field.set(&mut frame.displays, value);
        }
        self.displays[3].readout(&mut frame.displays, count, rate, cycle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sink_fields_keep_display_order_and_round_half_tenths_like_the_editor() {
        let mut sink = SinkFields::new(|name| name.into());
        let mut frame = Frame::default();
        sink.publish(&mut frame, 0., 0., 0.);
        assert_eq!(frame.displays["readout"], "0 done  0.0/min  -");
        sink.publish(&mut frame, 1., 10.25, 2.25);
        assert!(
            frame
                .displays
                .keys()
                .map(String::as_str)
                .eq(["count", "rate", "cycle", "readout"])
        );
        assert_eq!(frame.displays["readout"], "1 done  10.3/min  2.3 s");
        assert_eq!(frame.tags["rate"], 10.25);
        assert_eq!(frame.displays["cycle"], 2.25);
    }

    #[test]
    fn field_follows_same_length_replacement_and_swapped_rows() {
        let mut row = Fields::new();
        let mut last = Field::from("Tip");
        let mut first = Field::from("First");
        first.set(&mut row, 17);
        last.set(&mut row, 22);
        row.swap_remove("First");
        row.insert("Other".into(), 42.into());
        assert_eq!(last.get(&row), Some(&22.into()));
        assert!(first.get(&row).is_none());
        last.set(&mut row, 35);
        first.set(&mut row, 7);
        assert_eq!(row["Other"], 42);
        assert_eq!(row["Tip"], 35);
        assert_eq!(row["First"], 7);
    }
}

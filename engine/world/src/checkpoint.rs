use super::{Part, World, bridge, frame::Fields};
use oip_recording::state::{State, digest, motion};
use serde_json::{Value, json};

pub(super) fn string(writer: &mut State, s: &str, key: bool) {
    writer.text(s, key);
}

pub(super) fn encode(w: &mut State, value: &Value) {
    match value {
        Value::Null => w.token(b'0', 0.),
        Value::Number(n) => w.token(b'n', n.as_f64().unwrap()),
        Value::Bool(v) => w.token(if *v { b't' } else { b'f' }, 0.),
        Value::String(s) => string(w, s, false),
        Value::Array(items) => {
            w.token(b'[', 0.);
            for v in items {
                encode(w, v);
            }
            w.token(b']', 0.);
        }
        Value::Object(obj) => encode_object(w, obj),
    }
}

pub(super) fn encode_object<'a>(
    w: &mut State,
    obj: impl IntoIterator<Item = (&'a String, &'a Value)>,
) {
    w.token(b'{', 0.);
    for (k, v) in obj {
        string(w, k, true);
        encode(w, v);
    }
    w.token(b'}', 0.);
}

/// Same payload allowance and UTF-16 accounting as the recording worker.
pub fn input_bytes(input: &Value) -> usize {
    let mut writer = State::default();
    writer.begin();
    encode(&mut writer, input);
    256 + 2 * writer.size()
}

enum Column<'a> {
    Null,
    Id(&'a str),
    Object(&'a Fields),
    Vector([f64; 3]),
    Number(f64),
}

impl Column<'_> {
    fn write(self, writer: &mut State) {
        match self {
            Self::Null => writer.token(b'0', 0.),
            Self::Id(id) => string(writer, id, false),
            Self::Object(fields) => encode_object(writer, fields),
            Self::Vector(v) => {
                writer.token(b'[', 0.);
                for x in v {
                    writer.token(b'n', x);
                }
                writer.token(b']', 0.);
            }
            Self::Number(n) => writer.token(b'n', n),
        }
    }

    fn value(self) -> Value {
        match self {
            Self::Null => Value::Null,
            Self::Id(id) => id.into(),
            Self::Object(fields) => Value::Object(fields.clone().into_iter().collect()),
            Self::Vector(v) => v.into(),
            Self::Number(n) => n.into(),
        }
    }
}

/// Both the fingerprint and the full state use this order. A transfer frame
/// keeps absent guided fields until contact devices publish their first step.
fn row(p: &Part, sparse: bool) -> [Column<'_>; 11] {
    fn image(fields: &Fields, sparse: bool) -> Column<'_> {
        if sparse && fields.is_empty() {
            Column::Null
        } else {
            Column::Object(fields)
        }
    }
    let f = &p.frame;
    [
        Column::Id(&p.id),
        image(&f.tags, sparse),
        image(&f.joints, sparse && p.drive.is_some() && p.rig.is_none()),
        image(&f.sub_poses, sparse),
        // Null in a part without such belts, as in the browser's recordings.
        image(&f.copy_speeds, true),
        image(&f.lamps, sparse),
        image(&f.values, sparse),
        image(&f.displays, sparse),
        f.pos.map_or(Column::Null, Column::Vector),
        f.fwd.map_or(Column::Null, Column::Vector),
        f.speed.map_or(Column::Null, Column::Number),
    ]
}

impl World {
    fn write_rows(&self, writer: &mut State) {
        writer.begin();
        writer.token(b'[', 0.);
        writer.token(b'n', self.steps as f64);
        writer.token(b'[', 0.);
        for part in &self.parts {
            writer.token(b'[', 0.);
            for column in row(part, self.guided_frame) {
                column.write(writer);
            }
            writer.token(b']', 0.);
        }
        writer.token(b']', 0.);
        writer.token(b']', 0.);
    }

    /// Mesh order comes from the solver. Cargo rows can move on removal.
    pub fn for_each_parcel(&self, mut visit: impl FnMut(u32, &[f32])) {
        let ids = self.cargo.parcel_ids();
        if ids.is_empty() {
            return;
        }
        bridge::with_buffers(self.contact_id(), |b| {
            for (body, points) in b.factory.parcel_frame().rows() {
                if let Some(&id) = ids.get(&body) {
                    visit(id, bytemuck::cast_slice(points));
                }
            }
        });
    }

    pub fn checkpoint(&self) -> Result<Value, String> {
        let (world, plc) = self.hashes()?;
        Ok(json!({"step": self.steps, "world": world, "plc": plc}))
    }

    pub(crate) fn hashes(&self) -> Result<(i32, Option<i32>), String> {
        let world = match &self.guided {
            Some(g) => g.hash(self.steps, &self.parts),
            None => self.contact_hash()?,
        };
        Ok((world, self.plc.as_ref().map(super::Plc::hash)))
    }

    fn contact_hash(&self) -> Result<i32, String> {
        let n = self.cargo.boxes.len();
        let mut hash = 0x811c9dc5;
        for product in &self.cargo.boxes {
            hash = digest(hash, bytemuck::cast_slice(&product.pose));
        }
        if !bridge::cargo_velocities(self.contact_id(), n, true) {
            return Err("missing motion rows".into());
        }
        let seed = bridge::with_buffers(self.contact_id(), |b| {
            motion(hash, bytemuck::cast_slice(&b.scratch[..8 * n]))
        })
        .unwrap();
        let mut writer = self.recording.borrow_mut();
        self.write_rows(&mut writer);
        let mut hash = writer.hash(seed) as u32;
        self.for_each_parcel(|id, points| {
            hash = digest(hash ^ id, bytemuck::cast_slice(points));
        });
        Ok(hash as i32)
    }

    pub fn state(&self) -> Result<Value, String> {
        let (hash, plc) = self.hashes()?;
        let poses: Vec<_> = self.motion().flat_map(|(_, pose)| *pose).collect();
        let motion = if self.is_guided() {
            self.cargo_detail()["velocities"].take()
        } else {
            json!(super::read(self.contact_id(), self.cargo.boxes.len() * 8))
        };
        let mut state = json!({"hash":hash, "plc":plc, "parts":null, "poses":poses, "motion":null,
            "tags":self.commands, "facets":self.facets.as_flattened()});
        state["parts"] = Value::Array(
            self.parts
                .iter()
                .map(|part| {
                    Value::Array(
                        row(part, self.guided_frame)
                            .into_iter()
                            .map(Column::value)
                            .collect(),
                    )
                })
                .collect(),
        );
        state["motion"] = motion;
        Ok(state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn borrowed_columns_match_the_recording_bytes() {
        let mut p = Part::new(json!({"id":"axis\"\n", "kind":"passive"}), 0).unwrap();
        let f = &mut p.frame;
        f.tags.insert("z".into(), true.into());
        f.tags.insert("a".into(), json!([1.0, false, null]));
        f.sub_poses
            .insert("arm".into(), json!({"x":1.5, "angle":1e-8}));
        f.lamps.insert("green".into(), true.into());
        f.values.insert("reading".into(), 3.5.into());
        f.displays.insert("mark".into(), "A\tB\\C".into());
        f.pos = Some([-0.0, 1e21, 1e-7]);
        f.fwd = Some([1., 0., 0.]);
        f.speed = Some(-2.5);
        let expected = json!([
            p.id,
            f.tags,
            {},
            f.sub_poses,
            null,
            f.lamps,
            f.values,
            f.displays,
            f.pos,
            f.fwd,
            f.speed
        ]);
        let mut reference = State::default();
        encode(&mut reference, &expected);
        let mut actual = State::default();
        actual.token(b'[', 0.);
        for column in row(&p, false) {
            column.write(&mut actual);
        }
        actual.token(b']', 0.);
        assert_eq!(actual.bytes(), reference.bytes());
        assert_eq!(
            Value::Array(row(&p, false).into_iter().map(Column::value).collect()),
            expected
        );
    }
}

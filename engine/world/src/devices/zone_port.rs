//! A script's sensor for the cargo in a zone, and its effects on that cargo.
use super::*;
use crate::cargo::loads::{Material, Roll};

#[derive(Clone)]
pub(super) struct ZonePort {
    pub zone: String,
    pub index: Option<usize>,
    enable: Target,
    value: Target,
    action: Action,
    /// The cargo in the zone while the effect is switched on. A zoneProduct
    /// keeps ids because other effects can move the rows before it runs.
    rows: Vec<usize>,
    ids: Vec<u32>,
    amount: f64,
}

#[derive(Clone)]
enum Action {
    Read(Reading),
    Mark {
        key: String,
        value: Mark,
    },
    Dress {
        material: Material,
        limited: bool,
        floor: f64,
        roll: Option<(String, [f64; 3], f64)>,
        previous: Option<[f64; 2]>,
    },
    Join,
    Product,
}

#[derive(Clone)]
enum Mark {
    Fixed(Value),
    Bool,
    Number,
}

#[derive(Clone)]
struct Reading {
    product: String,
    kind: Option<u32>,
    mark: String,
    count: Field,
    present: Field,
    age: Field,
    items: f64,
    seconds: f64,
}

/// The rule JavaScript parts use: false, zero and empty text do not count.
fn is_set(value: &Value) -> bool {
    match value {
        Value::Bool(on) => *on,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        _ => false,
    }
}

impl ZonePort {
    pub fn new(spec: &Value) -> Result<Self, String> {
        let field = |name| Field::from(key(spec, name));
        let action = match key(spec, "kind") {
            "zoneSensor" => Action::Read(Reading {
                product: key(spec, "product").into(),
                kind: match key(spec, "cargo") {
                    "" => None,
                    "box" => Some(0),
                    "pallet" => Some(1),
                    "tote" => Some(2),
                    _ => return Err("Invalid cargo kind".into()),
                },
                mark: key(spec, "mark").into(),
                count: field("countTag"),
                present: field("presentTag"),
                age: field("ageTag"),
                items: 0.,
                seconds: 0.,
            }),
            "zoneMark" => Action::Mark {
                key: key(spec, "mark").into(),
                value: match (&spec["text"], key(spec, "type")) {
                    (text @ Value::String(_), _) => Mark::Fixed(text.clone()),
                    (_, "") => Mark::Fixed(true.into()),
                    (_, "BOOL") => Mark::Bool,
                    _ => Mark::Number,
                },
            },
            "zoneDress" => Action::Dress {
                material: Material::deserialize(spec).map_err(|e| format!("Dressing: {e}"))?,
                limited: spec["limited"] == true,
                floor: 0.,
                roll: if spec["roll"].is_object() {
                    let roll = &spec["roll"];
                    let offset = <[f64; 3]>::deserialize(&roll["offset"])
                        .map_err(|e| format!("Roll offset: {e}"))?;
                    Some((key(roll, "link").into(), offset, number(&roll["height"])))
                } else {
                    None
                },
                previous: None,
            },
            "zoneJoin" => Action::Join,
            _ => Action::Product,
        };
        Ok(Self {
            zone: key(spec, "zone").into(),
            index: None,
            enable: Target::field(spec, "enable"),
            value: Target::field(
                spec,
                if matches!(action, Action::Dress { .. }) {
                    "top"
                } else {
                    "value"
                },
            ),
            action,
            rows: Vec::new(),
            ids: Vec::new(),
            amount: 0.,
        })
    }

    pub fn set_floor(&mut self, y: f64) {
        if let Action::Dress { floor, .. } = &mut self.action {
            *floor = y;
        }
    }

    pub fn bind(&mut self, io: &mut LogicIo, frame: &Frame) {
        for target in [&mut self.enable, &mut self.value] {
            if let Target::Signal(local) = target {
                local.bind(io, frame);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn sample(
        &mut self,
        sensors: &Sensors,
        cargo: &crate::Cargo,
        [enable, value]: [Input; 2],
        bus: &Bus,
        io: &LogicIo,
        outputs: &[f64],
        hz: u32,
    ) {
        self.rows.clear();
        self.ids.clear();
        let rows = self.index.map_or(&[][..], |i| sensors.zone_rows(i));
        if let Action::Read(read) = &mut self.action {
            let now = cargo.step_count as f64 / f64::from(hz);
            (read.items, read.seconds) = (0., 0.);
            for &row in rows {
                let item = &cargo.boxes[row];
                let product = read.product.is_empty()
                    || item.spec.product == read.product
                    || item.load.as_deref() == Some(&read.product);
                let marked = read.mark.is_empty()
                    || item
                        .marks
                        .as_deref()
                        .and_then(|marks| marks.get(&read.mark))
                        .is_some_and(is_set);
                if product && marked && read.kind.is_none_or(|kind| item.spec.kind == kind) {
                    read.items += 1.;
                    read.seconds += now - item.born_step as f64 / f64::from(hz);
                }
            }
            return;
        }
        let level = |target: &Target, input: Input| match target {
            // A tag another part writes is not driven, and still counts.
            Target::Command => input.value(bus),
            _ => target.read(input, bus, io, outputs),
        };
        let on = level(&self.enable, enable);
        if !on.is_finite() || on == 0. {
            return;
        }
        self.amount = level(&self.value, value);
        if matches!(self.action, Action::Product) {
            self.ids.extend(rows.iter().map(|&row| cargo.boxes[row].id));
        } else {
            self.rows.extend(rows);
        }
    }

    pub fn publish(&mut self, frame: &mut Frame) {
        if let Action::Read(read) = &mut self.action {
            read.count.set(&mut frame.tags, read.items);
            read.present.set(&mut frame.tags, read.items > 0.);
            read.age.set(&mut frame.tags, read.seconds);
        }
    }

    pub fn apply(&mut self, cargo: &mut crate::Cargo, rig: Option<&Rig>) -> Result<(), String> {
        if self.rows.is_empty() {
            return Ok(());
        }
        match &mut self.action {
            Action::Mark { key, value } => {
                let value = match value {
                    Mark::Fixed(value) => value.clone(),
                    Mark::Bool => Value::Bool(self.amount != 0.),
                    Mark::Number if self.amount.is_finite() => self.amount.into(),
                    Mark::Number => return Ok(()),
                };
                for &row in &self.rows {
                    cargo.mark_hit(row, key, value.clone());
                }
            }
            Action::Dress {
                material,
                limited,
                floor,
                roll,
                previous,
            } => {
                let limit = if *limited {
                    *floor + self.amount
                } else {
                    f64::INFINITY
                };
                if limit.is_nan() {
                    return Ok(());
                }
                let roll = roll.as_ref().and_then(|(link, offset, height)| {
                    Some(Roll {
                        pose: rig?.pose(link)?,
                        offset: *offset,
                        height: *height,
                    })
                });
                cargo.dress_load(material, limit, roll, previous, &self.rows);
            }
            Action::Join => {
                cargo.join_load(&self.rows)?;
            }
            Action::Read(_) | Action::Product => (),
        }
        Ok(())
    }

    pub fn change(&mut self, id: &str, cargo: &mut crate::Cargo) -> Result<(), String> {
        if self.ids.is_empty() {
            return Ok(());
        }
        cargo.change(id, &self.ids)
    }
}

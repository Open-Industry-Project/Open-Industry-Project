//! The shell is a group of fixed bodies and has no device or program row.
use super::{Assembly, Value, json};
use oip_part_geometry::building::{Footprint, Rule, Solid};

const FRICTION: f64 = 0.5;

fn footprint(part: &Value) -> Option<Footprint> {
    for k in ["rotationX", "rotationZ"] {
        if !part[k].is_null() && part[k].as_f64()? != 0. {
            return None;
        }
    }
    let params = &part["params"];
    let (length, width) = (
        params["lengthSections"].as_f64()?,
        params["widthSections"].as_f64()?,
    );
    if length.fract() != 0. || width.fract() != 0. {
        return None;
    }
    Footprint::new(
        serde_json::from_value(part["position"].clone()).ok()?,
        part["rotationY"].as_f64()?,
        length,
        width,
    )
}

pub(super) fn extent(part: &Value, base: f64) -> Option<f64> {
    let half = footprint(part)?.ground(base);
    (half as f32).is_finite().then_some(half)
}

fn list(value: &Value) -> Option<&[Value]> {
    if value.is_null() {
        Some(&[])
    } else {
        Some(value.as_array()?)
    }
}

pub(crate) struct Building {
    pub half: f64,
    yaw: f64,
    solids: Vec<Solid>,
}

impl Building {
    pub fn new(part: &Value) -> Option<Self> {
        let params = &part["params"];
        let yaw = part["rotationY"].as_f64()?;
        let pitch = &params["columnSpacing"];
        let spacing = if pitch.is_null() { 0. } else { pitch.as_f64()? };
        let mut rules = Vec::new();
        for rule in list(&params["rules"])? {
            rules.push(Rule {
                start: rule["start"].as_f64()?,
                run: rule["run"].as_f64()?,
                gap: rule["gap"].as_f64()?,
                count: rule["count"].as_f64()?,
                leaves: if rule["wall"].as_str()? != "dock_door" {
                    0
                } else if rule["doorCount"].as_f64() == Some(2.) {
                    2
                } else {
                    1
                },
            });
        }
        let mut open = Vec::new();
        for value in list(&params["openDoors"])? {
            let Some((cell, leaf @ ("0" | "1"))) = value.as_str()?.split_once(':') else {
                continue;
            };
            if !cell.bytes().all(|c| c.is_ascii_digit())
                || (cell.len() > 1 && cell.starts_with('0'))
            {
                continue;
            }
            if let Ok(index) = cell.parse::<u32>() {
                open.push([f64::from(index), if leaf == "0" { 0. } else { 1. }]);
            }
        }
        let footprint = footprint(part)?;
        let half = footprint.ground(0.);
        if !(half as f32).is_finite() {
            return None;
        }
        let solids =
            footprint.solids(params["heightSections"].as_f64()?, spacing, &rules, &open)?;
        if solids.iter().any(|b| {
            b.center
                .iter()
                .chain(&b.half)
                .any(|&v| !(v as f32).is_finite())
                || b.half.iter().any(|&v| (v as f32) <= 0.)
        }) {
            return None;
        }
        Some(Self { half, yaw, solids })
    }

    pub fn guided(&self, id: &str, rows: &mut Vec<Value>) {
        for b in &self.solids {
            let [hx, hy, hz] = b.half;
            let [x, y, z] = b.center;
            rows.push(json!({"id":id,"hx":hx,"hy":hy,"hz":hz,"x":x,"y":y,"z":z,"yaw":self.yaw,"friction":FRICTION}));
        }
    }

    pub(super) fn bodies(&self) -> impl Iterator<Item = [u32; 25]> + '_ {
        let (s, c) = (libm::sin(self.yaw / 2.), libm::cos(self.yaw / 2.));
        self.solids.iter().map(move |b| {
            let [x, y, z] = b.center;
            let [hx, hy, hz] = b.half;
            [
                x, y, z, 0., s, 0., c, 0., 0., FRICTION, 0., 0., 0., 0., 0., 0., 0., 0., 1., 0.,
                0., hx, hy, hz, 0.,
            ]
            .map(|v| (v as f32).to_bits())
        })
    }
}

impl Assembly {
    pub(super) fn place_building(&mut self, part: &Value) -> Option<()> {
        let id = part["id"].as_str()?;
        let building = Building::new(part)?;
        let bodies = self.layout["bodies"].as_array_mut()?;
        let ground = bodies.first_mut()?["words"].as_array_mut()?;
        let half = f32::from_bits(ground.get(21)?.as_u64()? as u32).max(building.half as f32);
        *ground.get_mut(21)? = half.to_bits().into();
        *ground.get_mut(23)? = half.to_bits().into();
        let mut ids = Vec::new();
        for words in building.bodies() {
            bodies.push(json!({"pieces":1,"words":words}));
            ids.push(bodies.len() as u32);
            self.cargo["solids"]
                .as_array_mut()?
                .push(json!([bodies.len(), id]));
        }
        self.body_count += ids.len();
        self.bodies.insert(id.into(), ids);
        Some(())
    }
}

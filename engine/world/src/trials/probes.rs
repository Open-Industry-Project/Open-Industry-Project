//! A missing observation stays absent. An empty zone has a count, but a
//! passed-zone check has no evidence until a piece crosses the zone.
use crate::{Frame, World, frame::Field};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Zone {
    min: [f64; 3],
    max: [f64; 3],
}

impl Zone {
    pub(super) fn bind(zone: &Value) -> Result<Self, String> {
        let zone = Self::deserialize(zone).map_err(|e| format!("invalid probe zone: {e}"))?;
        if (0..3).any(|i| zone.min[i] > zone.max[i]) {
            return Err("inverted probe zone".into());
        }
        Ok(zone)
    }
    pub(super) fn contains(&self, p: &[f32]) -> bool {
        (0..3).all(|i| (self.min[i]..=self.max[i]).contains(&(p[i] as f64)))
    }
    fn crossed(&self, before: [f32; 3], after: &[f32]) -> bool {
        let (mut lo, mut hi) = (0f64, 1f64);
        for i in 0..3 {
            let start = before[i] as f64;
            let delta = after[i] as f64 - start;
            let a = self.min[i] - start;
            let b = self.max[i] - start;
            if delta.abs() < 1e-12 {
                if a > 0. || b < 0. {
                    return false;
                }
            } else {
                lo = lo.max((a / delta).min(b / delta));
                hi = hi.min((a / delta).max(b / delta));
                if lo > hi {
                    return false;
                }
            }
        }
        true
    }
}

// The table is stable until a product is added, removed or relabelled.
#[derive(Default)]
pub(super) struct Layout {
    revision: Option<u64>,
    data: Value,
}
impl Layout {
    pub(super) fn get(&mut self, world: &World) -> &Value {
        let revision = Some(world.layout_revision());
        if revision != self.revision {
            self.revision = revision;
            self.data = world.motion_layout();
        }
        &self.data
    }
}

// A guided line may hand its placements to a newly bound contact scene.
pub(super) struct Placement {
    name: String,
    guided: Option<bool>,
    row: Option<usize>,
}

impl Placement {
    fn bind(spec: &Value) -> Result<Self, String> {
        Ok(Self {
            name: required(spec, "part")?.into(),
            guided: None,
            row: None,
        })
    }

    fn frame<'a>(&mut self, world: &'a World) -> Option<&'a Frame> {
        if self.guided != Some(world.is_guided()) {
            self.guided = Some(world.is_guided());
            self.row = world.parts.iter().position(|p| p.id == self.name);
        }
        self.row.map(|i| &world.parts[i].frame)
    }
}

pub(super) enum Probe {
    Field {
        part: Placement,
        name: Field,
        lamp: bool,
        last: Value,
    },
    Pose {
        part: Placement,
        axis: usize,
        revision: Option<u64>,
        product: Option<usize>,
    },
    Cargo(Box<CargoProbe>),
}

#[derive(Default)]
struct Passage {
    before: Option<[f32; 3]>,
    entered: bool,
}

struct Product {
    id: u32,
    matches: bool,
    passage: Passage,
}

pub(super) struct CargoProbe {
    spec: Value,
    marked: Option<Value>,
    zone: Option<Zone>,
    passed: bool,
    heading: Option<f64>,
    seen_color: bool,
    seen_passage: bool,
    revision: Option<u64>,
    rows: Vec<Product>,
    history: HashMap<u32, Passage>,
    total: usize,
}

fn required<'a>(spec: &'a Value, key: &str) -> Result<&'a str, String> {
    spec[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("probe needs {key}"))
}

impl Probe {
    pub(super) fn bind(value: &Value) -> Result<Self, String> {
        let object = value
            .as_object()
            .filter(|m| m.len() == 1)
            .ok_or("expected one probe")?;
        let (kind, spec) = object.iter().next().unwrap();
        if !spec.is_object() {
            return Err("expected probe fields".into());
        }
        Ok(match kind.as_str() {
            "joint" | "lamp" => Self::Field {
                part: Placement::bind(spec)?,
                name: required(spec, kind)?.into(),
                lamp: kind == "lamp",
                last: Value::Null,
            },
            "pose" => Self::Pose {
                part: Placement::bind(spec)?,
                revision: None,
                product: None,
                axis: match required(spec, "axis")? {
                    "x" => 0,
                    "y" => 1,
                    "z" => 2,
                    "yaw" => 3,
                    _ => return Err("invalid pose axis".into()),
                },
            },
            "count" | "passed" | "square" => {
                let zone = spec.get("zone").map(Zone::bind).transpose()?;
                if zone.is_none() && kind != "count" {
                    return Err(format!("{kind} requires a zone"));
                }
                if spec.as_object().unwrap().keys().any(|k| {
                    !matches!(
                        k.as_str(),
                        "zone" | "color" | "product" | "marked" | "part" | "heading" | "kind"
                    )
                }) {
                    return Err("unknown probe filter".into());
                }
                let heading = if kind == "square" {
                    Some(spec["heading"].as_f64().ok_or("square needs a heading")?)
                } else {
                    None
                };
                let mut filter = spec.clone();
                if let Some(color) = spec["color"].as_str() {
                    filter["color"] = color.to_ascii_lowercase().into();
                }
                Self::Cargo(Box::new(CargoProbe {
                    spec: filter,
                    marked: spec.get("marked").cloned(),
                    zone,
                    passed: kind == "passed",
                    heading,
                    seen_color: spec.get("color").is_none(),
                    seen_passage: false,
                    revision: None,
                    rows: Vec::new(),
                    history: HashMap::new(),
                    total: 0,
                }))
            }
            _ => return Err(format!("unknown probe {kind}")),
        })
    }
    pub(super) fn read(&mut self, world: &World, layout: &mut Layout) -> Value {
        match self {
            Self::Field {
                part,
                name,
                lamp,
                last,
            } => {
                if let Some(frame) = part.frame(world)
                    && let Some(v) = name.get(if *lamp { &frame.lamps } else { &frame.joints })
                {
                    last.clone_from(v);
                }
                last.clone()
            }
            Self::Pose {
                part,
                axis,
                revision,
                product,
            } => {
                if let Some((pos, fwd)) = part.frame(world).and_then(|f| f.pos.zip(f.fwd)) {
                    return if *axis < 3 {
                        pos[*axis]
                    } else {
                        libm::atan2(-fwd[2], fwd[0])
                    }
                    .into();
                }
                if *revision != Some(world.layout_revision()) {
                    *revision = Some(world.layout_revision());
                    *product = layout.get(world)["partIds"]
                        .as_array()
                        .and_then(|ids| ids.iter().position(|id| id == part.name.as_str()));
                }
                let Some((_, pose)) = product.and_then(|i| world.motion().nth(i)) else {
                    return Value::Null;
                };
                if *axis == 3 {
                    yaw(pose, false)
                } else {
                    pose[*axis] as f64
                }
                .into()
            }
            Self::Cargo(p) => p.read(world, layout.get(world)),
        }
    }
}

fn yaw(pose: &[f32; 7], square: bool) -> f64 {
    let [_, _, _, x, y, z, w] = pose.map(f64::from);
    let x_up = 2. * (x * y + w * z);
    let z_up = 2. * (y * z - w * x);
    if (square && x_up.abs() <= z_up.abs()) || (!square && z_up.abs() > 0.9999999) {
        libm::atan2(-2. * (x * z - w * y), 1. - 2. * (y * y + z * z))
    } else {
        libm::atan2(2. * (x * z + w * y), 1. - 2. * (x * x + y * y))
    }
}

pub(super) fn heading(pose: &[f32; 7]) -> f64 {
    let deg = yaw(pose, true).to_degrees();
    // The published heading canonicalizes both the half turn and signed zero.
    if deg <= -179.5 { 180. } else { deg + 0. }
}

pub(super) fn rgb(layout: &Value, i: usize) -> [f64; 3] {
    std::array::from_fn(|k| layout["colors"][3 * i + k].as_f64().unwrap_or_default() as f32 as f64)
}

pub(super) fn hex(rgb: [f64; 3]) -> String {
    let [r, g, b] = rgb.map(|v| (v.clamp(0., 1.) * 255.).round() as u8);
    format!("#{r:02x}{g:02x}{b:02x}")
}

pub(super) fn color_name(rgb: [f64; 3]) -> Option<&'static str> {
    let [r, g, b] = rgb;
    let high = r.max(g).max(b);
    let low = r.min(g).min(b);
    let mid = r + g + b - high - low;
    if high < 0.25 {
        return None;
    }
    if mid <= 0.6 * high {
        Some(if high == r {
            "red"
        } else if high == g {
            "green"
        } else {
            "blue"
        })
    } else {
        (low == b && b < 0.5 * mid).then_some("yellow")
    }
}

fn color_matches(color: &str, layout: &Value, i: usize) -> bool {
    let rgb = rgb(layout, i);
    if color.starts_with('#') {
        hex(rgb) == color
    } else {
        color_name(rgb) == Some(color)
    }
}

pub(super) fn cargo_kind(layout: &Value, i: usize) -> &'static str {
    match layout["kinds"][i].as_u64() {
        Some(1) => "pallet",
        Some(2) => "tote",
        Some(3) => "part",
        _ => "box",
    }
}

impl CargoProbe {
    fn matches(s: &Value, layout: &Value, i: usize) -> bool {
        if let Some(part) = s.get("part")
            && layout["partIds"][i] != *part
        {
            return false;
        }
        if let Some(p) = s.get("product") {
            let key = layout["shapes"][i].as_str().unwrap_or_default();
            if layout["shapeRefs"][key]["packageId"] != *p && layout["loads"][i] != *p {
                return false;
            }
        }
        if let Some(kind) = s.get("kind")
            && kind != cargo_kind(layout, i)
        {
            return false;
        }
        true
    }

    fn matches_marks(marked: Option<&Value>, world: &World, i: usize) -> bool {
        if let Some(filter) = marked {
            let Some(marks) = world.cargo.boxes.get(i).and_then(|b| b.marks.as_ref()) else {
                return false;
            };
            return match filter {
                Value::String(k) => marks
                    .get(k)
                    .is_some_and(|v| *v != false && v.as_f64() != Some(0.) && *v != ""),
                Value::Object(o) => o.iter().all(|(k, v)| marks.get(k) == Some(v)),
                _ => false,
            };
        }
        true
    }

    fn bind_rows(&mut self, world: &World, layout: &Value) {
        if self.revision == Some(world.layout_revision()) {
            return;
        }
        self.revision = Some(world.layout_revision());
        // The solver compacts rows on removal. Transfer only live histories
        // by product ID, keeping the cumulative count across removals.
        if self.passed {
            self.history
                .extend(self.rows.drain(..).map(|r| (r.id, r.passage)));
        } else {
            self.rows.clear();
        }
        let color = self.spec["color"].as_str();
        for (i, (id, _)) in world.motion().enumerate() {
            let matches = color.is_none_or(|c| color_matches(c, layout, i));
            self.seen_color |= matches;
            self.rows.push(Product {
                id,
                matches: matches && Self::matches(&self.spec, layout, i),
                passage: if self.passed {
                    self.history.remove(&id).unwrap_or_default()
                } else {
                    Passage::default()
                },
            });
        }
        self.history.clear();
    }

    fn read(&mut self, world: &World, layout: &Value) -> Value {
        self.bind_rows(world, layout);
        let mut worst: Option<f64> = None;
        if !self.passed {
            self.total = 0;
        }
        for (i, (row, (id, p))) in self.rows.iter_mut().zip(world.motion()).enumerate() {
            debug_assert_eq!(id, row.id);
            if self.passed {
                if row.passage.entered {
                    continue;
                }
                let zone = self.zone.as_ref().unwrap();
                let before = row.passage.before.replace([p[0], p[1], p[2]]);
                if !before.map_or_else(|| zone.contains(p), |b| zone.crossed(b, p)) {
                    continue;
                }
                row.passage.entered = true;
                self.seen_passage = true;
            } else if self.zone.as_ref().is_some_and(|z| !z.contains(p)) {
                continue;
            }
            if row.matches && Self::matches_marks(self.marked.as_ref(), world, i) {
                self.total += 1;
                if let Some(target) = self.heading {
                    let d = (heading(p) - target).rem_euclid(90.);
                    worst = Some(worst.unwrap_or_default().max(d.min(90. - d)));
                }
            }
        }
        if self.heading.is_some() {
            return worst.map(|n| (n * 10.).round() / 10.).into();
        }
        if !self.seen_color || self.passed && !self.seen_passage {
            Value::Null
        } else {
            self.total.into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn passage_history_follows_live_ids_and_marks_remain_dynamic() {
        let mut plan = crate::tests::factory();
        plan["cargo"]["dispensers"] = json!([{
            "id":"stack", "pos":[1,0,0], "fwd":[1,0,0],
            "spec":{"kind":0,"product":"box","color":[1,0,0],"caps":0,"half":[0.25,0.25,0.25],
                "mass":3,"friction":0.5,"sensor":[],
                "pieces":[{"pose":[0,0,0,0,0,0,1],"geometry":[0,0,0.25,0.25,0.25,0]}]}
        }]);
        let mut world = World::from_plan(plan).unwrap();
        let mut layout = Layout::default();
        let mut passed = Probe::bind(&json!({
            "passed":{"zone":{"min":[0,0,-1],"max":[2,1,1]},"color":"#FF0000"}
        }))
        .unwrap();
        let mut scanned = Probe::bind(&json!({
            "count":{"color":"red","marked":"scanned"}
        }))
        .unwrap();
        assert_eq!(passed.read(&world, &mut layout), Value::Null);
        world.cargo.dispense("stack", &[0.25, 0.75]).unwrap();
        assert_eq!(passed.read(&world, &mut layout), 2);
        assert_eq!(scanned.read(&world, &mut layout), 0);
        world.cargo.scan(1);
        assert_eq!(scanned.read(&world, &mut layout), 1);
        world.cargo.remove_rows(&[0]).unwrap();
        assert_eq!(passed.read(&world, &mut layout), 2);
        assert_eq!(scanned.read(&world, &mut layout), 1);
        world.cargo.remove_rows(&[0]).unwrap();
        assert_eq!(passed.read(&world, &mut layout), 2);
        assert_eq!(scanned.read(&world, &mut layout), 0);
        world.cargo.dispense("stack", &[0.25]).unwrap();
        assert_eq!(passed.read(&world, &mut layout), 3);
        let Probe::Cargo(probe) = passed else {
            unreachable!()
        };
        assert_eq!(probe.rows.len(), 1);
        assert!(probe.history.is_empty());
    }
}

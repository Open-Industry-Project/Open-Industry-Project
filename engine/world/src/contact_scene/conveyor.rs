//! Dimensions of verified conveyor definitions. Contact and guided placement
//! use the same deck facets and guard cross-sections.
mod authored;
mod belt;
mod curve;
mod roller;
mod scene;
mod spur;
#[cfg(test)]
mod tests;
pub(crate) use scene::resolve;

use oip_part_geometry::belt_path::{
    BeltCollider, BeltSegment, belt_colliders, build_belt_path, sample_belt_path,
};
use oip_part_geometry::guard_walls::{GuardWall, belt_guard_walls, yaw_tilt_quat};
use serde_json::{Value, json};
use std::f64::consts::PI;

pub(crate) const BELT: &str = "oip.belt-conveyor";
pub(crate) const ROLLER: &str = "oip.roller-conveyor";
const CURVE: &str = "oip.curved-conveyor";
const CURVED_ROLLER: &str = "oip.curved-roller-conveyor";
const SPUR: &str = "oip.spur-conveyor";
const SPUR_ROLLER: &str = "oip.spur-roller-conveyor";

fn kind(recipe: &Value) -> Option<&str> {
    // A user definition can reuse a catalog id while supplying a different rig.
    if recipe["declaration"].is_object() {
        return None;
    }
    recipe["id"].as_str()
}

pub(super) fn world_guards(recipe: &Value) -> bool {
    matches!(
        kind(recipe),
        Some(BELT | CURVE | CURVED_ROLLER | SPUR | SPUR_ROLLER)
    )
}

pub(super) fn world_facets(recipe: &Value) -> bool {
    matches!(kind(recipe), Some(CURVE | CURVED_ROLLER))
}

pub(crate) fn field(recipe: &Value, key: &str) -> bool {
    match kind(recipe) {
        Some(CURVE | CURVED_ROLLER) => matches!(
            key,
            "width"
                | "friction"
                | "innerRadius"
                | "sweepDeg"
                | "guardHeight"
                | "innerGuard"
                | "outerGuard"
                | "height"
                | "frameHeight"
                | "beltColor"
                | "beltTexture"
        ),
        Some(SPUR | SPUR_ROLLER) => matches!(
            key,
            "width"
                | "length"
                | "friction"
                | "angleBackDeg"
                | "angleFrontDeg"
                | "guardHeight"
                | "leftGuard"
                | "rightGuard"
                | "height"
                | "frameHeight"
                | "beltColor"
                | "beltTexture"
                | "conveyorCount"
                | "rollerClass"
                | "guardExtents"
                | "guardGaps"
        ),
        Some(BELT | ROLLER)
            if matches!(
                key,
                "width" | "friction" | "leftGuard" | "rightGuard" | "guardHeight"
            ) =>
        {
            true
        }
        Some(BELT) => matches!(
            key,
            "height"
                | "segments"
                | "guardOpenings"
                // The rest only change the drawing.
                | "frameRails"
                | "beltColor"
                | "beltTexture"
                | "legs"
                | "tailLeg"
                | "tailLegOffset"
                | "tailLegClearance"
                | "headLeg"
                | "headLegOffset"
                | "headLegClearance"
                | "middleLegs"
                | "legSpacing"
                | "exclusionStart"
                | "exclusionEnd"
        ),
        Some(ROLLER) => matches!(
            key,
            "length" | "tiltDeg" | "skew" | "frameHeight" | "guardOpenings"
        ),
        _ => false,
    }
}

pub(crate) fn skewed(recipe: &Value, part: &Value) -> bool {
    kind(recipe) == Some(ROLLER) && part["params"]["skew"].as_f64().is_some_and(|s| s != 0.)
}

fn positive(v: &Value) -> Option<f64> {
    v.as_f64().filter(|x| *x > 0. && (*x as f32).is_finite())
}

#[derive(Default)]
pub(crate) struct Bed {
    authored: bool,
    branch: Option<Branch>,
    pub segments: Vec<BeltSegment>,
    pub colliders: Vec<BeltCollider>,
    pub length: f64,
    pub width: f64,
    pub height: f64,
    pub friction: f64,
    pub incline: f64,
    skew: f64,
    guard_height: f64,
    guards: [bool; 2],
    openings: [Vec<[f64; 2]>; 2],
    trims: [Vec<[f64; 2]>; 2],
    bounds: [[Option<f64>; 2]; 2],
    spans: std::collections::HashMap<usize, Vec<[f64; 2]>>,
    pub placed: Vec<GuardWall>,
    ends: [[f64; 5]; 2],
}

#[derive(Clone, Copy)]
enum Branch {
    Curve(curve::Curve),
    Spur(spur::Spur),
}

impl Bed {
    pub(super) fn same_openings(&self, other: &Self) -> bool {
        self.trims == other.trims && self.bounds == other.bounds && self.spans == other.spans
    }

    pub fn new(recipe: &Value, part: &Value) -> Option<Self> {
        let get = |key: &str| part["params"].get(key).unwrap_or(&recipe["defaults"][key]);
        if authored::straight(recipe) {
            return Self::authored(recipe, part);
        }
        let width = positive(get("width"))?;
        let guard_height = positive(get("guardHeight"))?;
        let mu = get("friction").as_f64()?;
        let friction = mu * mu / 0.5;
        if mu < 0. || !(friction as f32).is_finite() {
            return None;
        }
        let family = kind(recipe)?;
        let guards = if matches!(family, CURVE | CURVED_ROLLER) {
            ["innerGuard", "outerGuard"]
        } else {
            ["leftGuard", "rightGuard"]
        };
        let mut bed = Self {
            width,
            friction,
            guard_height,
            guards: [get(guards[0]).as_bool()?, get(guards[1]).as_bool()?],
            ..Self::default()
        };
        match family {
            CURVE | CURVED_ROLLER => {
                bed.height = positive(get(if family == CURVE {
                    "height"
                } else {
                    "frameHeight"
                }))?;
                let curve = curve::Curve::new(
                    positive(get("innerRadius"))?,
                    positive(get("sweepDeg"))?,
                    if family == CURVE {
                        bed.height / 2.
                    } else {
                        0.002
                    },
                )?;
                bed.ends = curve.ends(width);
                bed.branch = Some(Branch::Curve(curve));
                return Some(bed);
            }
            SPUR | SPUR_ROLLER => {
                bed.height = positive(get(if family == SPUR {
                    "height"
                } else {
                    "frameHeight"
                }))?;
                bed.length = positive(get("length"))?;
                let spur = spur::Spur::new(
                    bed.length,
                    width,
                    get("angleFrontDeg").as_f64()?,
                    get("angleBackDeg").as_f64()?,
                    get("guardExtents"),
                )?;
                bed.ends = spur.ends(bed.length);
                bed.branch = Some(Branch::Spur(spur));
                for hole in get("guardGaps").as_array()? {
                    let side = hole[2].as_f64()?;
                    if side.abs() == 1. {
                        bed.openings[usize::from(side > 0.)]
                            .push([hole[0].as_f64()?, hole[1].as_f64()?]);
                    }
                }
                return Some(bed);
            }
            BELT => {
                bed.height = positive(get("height"))?;
                for raw in get("segments").as_array()? {
                    let length = positive(&raw[0])?;
                    if length < 0.01 {
                        return None;
                    }
                    bed.segments.push(BeltSegment {
                        length,
                        tilt_deg: raw[1].as_f64()?,
                    });
                }
                if bed.segments.is_empty() {
                    return None;
                }
                let path = build_belt_path(&bed.segments, bed.height);
                bed.colliders = belt_colliders(&path, 0.01);
                if bed.colliders.is_empty() {
                    return None;
                }
                for (i, (station, sign)) in
                    [(path.top_length, 1.), (0., -1.)].into_iter().enumerate()
                {
                    let p = sample_belt_path(&path, station);
                    let r = sign * path.height / 2.;
                    bed.ends[i] = [
                        p.x + libm::cos(p.angle) * r,
                        p.y + libm::sin(p.angle) * r,
                        0.,
                        sign,
                        0.,
                    ];
                }
            }
            ROLLER => {
                bed.length = positive(get("length"))?;
                bed.height = positive(get("frameHeight"))?;
                let degrees = get("tiltDeg").as_f64()?;
                if degrees.abs() > 30. {
                    return None;
                }
                bed.incline = degrees * PI / 180.;
                bed.skew = get("skew").as_f64()? * PI / 180.;
                if !bed.skew.is_finite() {
                    return None;
                }
                bed.straight_ends();
            }
            _ => return None,
        }
        bed.openings(get("guardOpenings").as_array()?)?;
        Some(bed)
    }

    fn straight_ends(&mut self) {
        for (i, sign) in [1., -1.].into_iter().enumerate() {
            let length = sign * self.length / 2.;
            self.ends[i] = [
                length * libm::cos(self.incline),
                length * libm::sin(self.incline),
                0.,
                sign,
                0.,
            ];
        }
    }

    fn openings(&mut self, ranges: &[Value]) -> Option<()> {
        for row in ranges {
            let range = [row[0].as_f64()?, row[1].as_f64()?];
            if range[1] <= range[0] {
                continue;
            }
            let side = row.get(2).map_or(Some(0.), Value::as_f64)?;
            if side <= 0. {
                self.openings[0].push(range);
            }
            if side >= 0. {
                self.openings[1].push(range);
            }
        }
        Some(())
    }

    pub fn walls(&self, [x, y, z]: [f64; 3], yaw: f64) -> Vec<GuardWall> {
        match self.branch {
            Some(Branch::Curve(curve)) => return curve.walls(self, [x, y, z], yaw),
            Some(Branch::Spur(spur)) => return spur.walls(self, [x, y, z], yaw),
            None => (),
        }
        if self.segments.is_empty() {
            return self.roller_walls([x, y, z], yaw);
        }
        belt_guard_walls(
            &self.segments,
            self.height,
            self.width,
            self.guard_height,
            self.guards[0],
            self.guards[1],
            x,
            y,
            z,
            yaw,
            &self.trims[0],
            &self.trims[1],
            &self.openings[0],
            &self.openings[1],
        )
    }
}

pub(crate) use super::pose::q_apply as rotate;

fn words(body: &mut Value, start: usize, values: &[f64]) -> Option<()> {
    let words = body["words"]
        .as_array_mut()?
        .get_mut(start..start + values.len())?;
    for (dst, v) in words.iter_mut().zip(values) {
        let x = *v as f32;
        if !x.is_finite() {
            return None;
        }
        *dst = x.to_bits().into();
    }
    Some(())
}

pub(super) fn recipe(
    source: &Value,
    part: &Value,
    beds: &std::collections::HashMap<&str, Bed>,
) -> Option<Value> {
    let mut row = source.clone();
    if let Some(bed) = beds.get(part["id"].as_str()?) {
        row["ends"] = json!(bed.ends);
        if bed.authored {
            bed.apply_runs(&mut row)?;
            return Some(row);
        }
        match bed.branch {
            Some(Branch::Curve(curve)) => curve.contact(bed, &mut row, part)?,
            Some(Branch::Spur(spur)) => spur.contact(bed, &mut row)?,
            None if bed.segments.is_empty() => bed.contact_roller(&mut row, part)?,
            None => bed.contact_belt(&mut row)?,
        }
    }
    Some(row)
}

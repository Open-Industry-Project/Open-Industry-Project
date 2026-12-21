//! Straight project conveyors declare their faces and rail links. The
//! junction solver shares their endpoints with the stock geometry, while
//! the authored rig retains ownership of each resulting collider.
use super::{Bed, Value, json, positive};

fn face_key<'a>(schema: &'a Value, axis: &str) -> Option<&'a str> {
    schema.as_object()?.iter().rev().find_map(|(key, spec)| {
        let handle = &spec["handle"];
        (handle["kind"] == "face" && handle["axis"] == axis).then_some(key.as_str())
    })
}

// Guard cuts and seam links are fixed in world space.
pub(super) fn jointed(recipe: &Value) -> bool {
    recipe["geometry"]["joints"]
        .as_array()
        .is_some_and(|joints| !joints.is_empty())
        && recipe["machine"] != true
}

pub(super) fn straight(recipe: &Value) -> bool {
    recipe["declaration"].is_object()
        && recipe["conveyor"]["bed"] == "straight"
        && recipe["geometry"]["kind"] == "rig"
        && !jointed(recipe)
        && ["x", "z"]
            .iter()
            .all(|axis| face_key(&recipe["declaration"]["params"], axis).is_some())
}

impl Bed {
    pub(super) fn authored(recipe: &Value, part: &Value) -> Option<Self> {
        let schema = &recipe["declaration"]["params"];
        let params = crate::project::oip::resolve(recipe, schema, part).ok()?;
        let face = |axis: &str, fallback: &str| {
            let name = face_key(schema, axis)?;
            positive(&params[name]).or_else(|| {
                recipe["geometry"]["bounds"]
                    .get(fallback)
                    .map_or(Some(1.), positive)
            })
        };
        let length = face("x", "length")?;
        let width = face("z", "width")?;
        let (incline, placed) =
            crate::project::rig::side_walls(&recipe["geometry"], &params, part)?;
        let mut bed = Self {
            authored: true,
            width,
            length,
            incline,
            placed,
            ..Self::default()
        };
        bed.straight_ends();
        if let Some(ranges) = params["guardOpenings"].as_array() {
            bed.openings(ranges)?;
        }
        Some(bed)
    }

    pub(super) fn apply_runs(&self, row: &mut Value) -> Option<()> {
        for (i, wall) in self.placed.iter().enumerate() {
            if let Some(spans) = self.spans(i, wall) {
                let name = row["geometry"]["links"][wall.index]["name"]
                    .as_str()?
                    .to_owned();
                row["guardRuns"][name] = json!(spans);
            }
        }
        if self.bounds.iter().flatten().any(Option::is_some) {
            row["railBounds"] = json!(self.bounds);
        }
        Some(())
    }
}

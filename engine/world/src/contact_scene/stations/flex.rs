use super::super::shift;
use super::{Station, Value, json};
use oip_part_geometry::flex_path::flex_stations;

impl Station<'_> {
    pub(super) fn flex(&self, row: &mut Value) -> Option<()> {
        let p = self.params;
        let device = &mut row["parts"][0];
        let n = device["rig"]["joints"].as_array()?.len();
        if n == 0 || n > 16 {
            return None;
        }
        let points: Vec<[f64; 2]> = serde_json::from_value(p["points"].clone()).ok()?;
        let fit = flex_stations(&points, n);
        let motor = &mut device["motor"];
        if motor["kind"] != "flex" {
            return None;
        }
        self.speed(motor, "command")?;
        for (i, angle) in fit.turns.into_iter().enumerate() {
            if !angle.is_finite() {
                return None;
            }
            *motor["joints"].get_mut(format!("h{i}"))? = angle.into();
        }
        for (field, key) in [
            ("run", "runTag"),
            ("release", "releaseTag"),
            ("full", "fullTag"),
            ("gap", "meterGap"),
            ("accumulate", "accumulate"),
        ] {
            motor[field] = p[key].clone();
        }
        for beam in device["beams"].as_array_mut()? {
            let i = self.links.iter().position(|l| l["name"] == beam["name"])?;
            beam["origin"] = json!(self.poses[i].p);
            beam["range"] = p["width"].clone();
        }
        if p["sideGuides"] == true {
            self.guides(row)?;
        }
        Some(())
    }

    /// Optional guide rails come before the deck bodies, so the contact
    /// ids move while facet numbers and the ray indices stay unchanged.
    fn guides(&self, row: &mut Value) -> Option<()> {
        let mut bodies = Vec::new();
        let mut labels = Vec::new();
        let mut mounts = Vec::<Value>::new();
        let mut template = row["layout"]["bodies"].get(1)?.clone();
        *template["words"].get_mut(9)? = 0.6_f32.to_bits().into();
        for (link, l) in self.links.iter().enumerate() {
            if l["showParam"] != "sideGuides" {
                continue;
            }
            let id = bodies.len() + 2;
            let name = l["name"].as_str()?;
            bodies.push(template.clone());
            labels.push(json!([id, format!("unit ({name})")]));
            mounts.extend([link.into(), id.into(), 0.into(), 0.into()]);
        }
        let n = bodies.len();
        if n == 0 {
            return None;
        }
        let device = &mut row["parts"][0];
        let rig = &mut device["rig"];
        let count = rig["count"].as_u64()? as usize;
        let packet = rig["packet"].as_array_mut()?;
        for i in 0..count {
            shift(packet.get_mut(6 + 4 * i)?, n)?;
        }
        packet.splice(5..5, mounts);
        shift(packet.get_mut(2)?, n)?;
        shift(&mut rig["count"], n)?;
        for id in device["bodies"].as_array_mut()? {
            shift(id, n)?;
        }
        let solids = row["cargo"]["solids"].as_array_mut()?;
        for label in &mut *solids {
            if label[0] != 1 {
                shift(&mut label[0], n)?;
            }
        }
        solids.splice(0..0, labels);
        let layout = &mut row["layout"];
        for deck in layout["decks"].as_array_mut()? {
            shift(&mut deck[0], n)?;
        }
        layout["bodies"].as_array_mut()?.splice(1..1, bodies);
        let poses = row["poses"].as_array_mut()?;
        poses.resize(poses.len() + n, Value::Null);
        Some(())
    }
}

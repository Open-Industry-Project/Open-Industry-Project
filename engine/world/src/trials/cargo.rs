//! Snapshot the first completed step at or after each request. A body's
//! velocity is the change in its published centre since the previous step.
use super::probes;
use crate::{World, publication::round};
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Cargo {
    times: Vec<f64>,
    samples: Vec<Value>,
    previous: HashMap<u32, [f64; 3]>,
    previous_time: f64,
}

fn position(pose: &[f32; 7]) -> [f64; 3] {
    std::array::from_fn(|i| f64::from(pose[i]))
}

fn mm(n: f64) -> f64 {
    round(n * 1000.) / 1000.
}

impl Cargo {
    pub fn bind(request: &Value) -> Result<Option<Self>, String> {
        let Some(times) = request.get("cargo") else {
            return Ok(None);
        };
        let mut times = times
            .as_array()
            .ok_or("expected cargo times")?
            .iter()
            .map(|t| {
                t.as_f64()
                    .filter(|t| t.is_finite() && *t >= 0.)
                    .ok_or("invalid cargo sample time")
            })
            .collect::<Result<Vec<_>, _>>()?;
        times.sort_by(f64::total_cmp);
        Ok(Some(Self {
            times,
            ..Self::default()
        }))
    }

    pub fn step(&mut self, world: &World, layout: &mut probes::Layout) {
        let Some(&at) = self.times.get(self.samples.len()) else {
            return;
        };
        let step = world.steps() as f64;
        let hz = f64::from(world.hz());
        if at > (step + 1.) / hz + 1e-9 {
            return;
        }
        let time = step / hz;
        if at <= time + 1e-9 {
            let bodies = self.bodies(world, layout.get(world), time - self.previous_time);
            while let Some(&at) = self.times.get(self.samples.len())
                && at <= time + 1e-9
            {
                self.samples
                    .push(json!({"at":at, "t":time, "bodies":bodies}));
            }
        }
        if self.samples.len() < self.times.len() {
            self.previous.clear();
            self.previous
                .extend(world.motion().map(|(id, p)| (id, position(p))));
            self.previous_time = time;
        }
    }

    fn bodies(&self, world: &World, layout: &Value, dt: f64) -> Vec<Value> {
        let mut shells = world.parcel_bounds();
        let mut detail = world.cargo_detail();
        let mut rows = Vec::with_capacity(world.products());
        for (i, (id, pose)) in world.motion().enumerate() {
            let pos = position(pose);
            let rgb = probes::rgb(layout, i);
            let x = f64::from(pose[3]);
            let z = f64::from(pose[5]);
            let up = (1. - 2. * (x * x + z * z)).clamp(-1., 1.);
            let mut row = json!({
                "id":id,"part":layout["partIds"][i],"kind":probes::cargo_kind(layout,i),
                "color":probes::hex(rgb),"pos":pos.map(mm),
                "tiltDeg":round(libm::acos(up).to_degrees()),
                "yawDeg":round(probes::heading(pose)),
            });
            if let Some(color) = probes::color_name(rgb) {
                row["colorName"] = color.into();
            }
            if let Some(key) = layout["shapes"][i].as_str()
                && let Some(pkg) = layout["shapeRefs"][key]["packageId"].as_str()
                && !pkg.is_empty()
            {
                row["product"] = pkg.into();
            }
            if let Some(bounds) = shells.remove(&id) {
                row["shellBounds"] = bounds;
            }
            if let Some(prev) = self.previous.get(&id)
                && dt > 0.
            {
                let velocity: [f64; 3] = std::array::from_fn(|k| mm((pos[k] - prev[k]) / dt));
                row["vel"] = json!(velocity);
            }
            if detail["touching"][i][0] == id {
                row["touching"] = detail["touching"][i][1].take();
            }
            rows.push(row);
        }
        rows
    }

    pub fn finish(self, result: &mut Value) {
        result["cargoMissed"] = json!(&self.times[self.samples.len()..]);
        result["cargo"] = Value::Array(self.samples);
    }
}

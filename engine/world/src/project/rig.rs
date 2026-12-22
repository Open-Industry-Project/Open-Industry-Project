//! Compile an authored rig at the origin. The scene compiler places the
//! resulting contacts and shifts local body identifiers into the factory.
mod bodies;
mod links;
pub(crate) mod magazines;
pub(crate) mod structure;
use crate::contact_scene::conveyor::rotate;
use bodies::Bodies;
pub(crate) use bodies::{CargoPiece, cargo_pieces, side_walls};
use serde_json::{Value, json};

type Vec3 = [f64; 3];

fn vector(v: &Value) -> Result<Vec3, String> {
    serde_json::from_value(v.clone()).map_err(|_| "Invalid rig vector".into())
}

#[derive(Clone, Copy)]
struct Param<'a>(&'a Value);

impl Param<'_> {
    fn grip(self, link: &Value, grip: &Value) -> Result<Value, String> {
        if (link.get("array").is_some() && link["array"]["posable"] != true) || !grip.is_object() {
            return Err("Expected one gripper on a rig link".into());
        }
        let (half, offset, reach) = if let Some(zone) = grip.get("zone") {
            (
                self.half(zone)?,
                zone.get("offset")
                    .map(vector)
                    .transpose()?
                    .unwrap_or_default(),
                0.,
            )
        } else {
            let mut reach = grip["radius"].as_f64().unwrap_or(0.2);
            for field in grip["radiusParams"].as_array().into_iter().flatten() {
                if let Some(r) = self.resolve(field) {
                    reach = reach.max(r);
                }
            }
            let shape = &link["shape"];
            let half = match shape["kind"].as_str() {
                Some("box") => vector(&shape["size"])?.map(|x| x / 2.),
                Some("cylinder") => {
                    let r = shape["radius"].as_f64().ok_or("Invalid gripper radius")?;
                    [
                        r,
                        shape["height"].as_f64().ok_or("Invalid gripper height")? / 2.,
                        r,
                    ]
                }
                Some("mesh" | "frame") if link["collision"].is_object() => {
                    vector(&link["collision"]["box"])?.map(|x| x / 2.)
                }
                _ => [0.; 3],
            };
            (half, [0.; 3], reach)
        };
        let mut seat = Value::Null;
        if let Some(takes) = grip.get("takes") {
            let at = takes.get("at").map(vector).transpose()?.unwrap_or_default();
            let quat = links::rotation(takes, self)?;
            let part = takes["part"].as_str().ok_or("Missing gripper product")?;
            seat = json!({"part":part,"at":at,"quat":quat,"snap":takes["snap"]!=false});
            for key in ["reach", "maxTurn"] {
                if let Some(value) = takes.get(key) {
                    seat[key] = value.clone();
                }
            }
        }
        Ok(
            json!({"id":"unit","name":link["name"],"scale":1,"zone":grip.get("zone").is_some(),
            "half":half,"offset":offset,"reach":reach,"seat":seat}),
        )
    }

    fn shown(self, condition: &Value) -> bool {
        let Some(test) = condition.as_str() else {
            return true;
        };
        match test.split_once('=') {
            Some((key, value)) => self.0.get(key).is_none_or(|x| x == value),
            None => self.0[test] != false,
        }
    }

    fn resolve(self, field: &Value) -> Option<f64> {
        let mut n = self.0[field["param"].as_str()?].as_f64()?;
        if let Some(key) = field["mulParam"].as_str() {
            n *= self.0[key].as_f64()?;
        }
        n = n * field["scale"].as_f64().unwrap_or(1.) + field["add"].as_f64().unwrap_or(0.);
        if let Some(lo) = field["min"].as_f64() {
            n = n.max(lo);
        }
        if let Some(hi) = field["max"].as_f64() {
            n = n.min(hi);
        }
        Some(n)
    }

    fn apply(self, current: &mut f64, field: &Value, positive: bool) {
        if let Some(mut value) = self.resolve(field) {
            if field["plus"] == true {
                value += *current;
            }
            if !positive || value > 0. {
                *current = value;
            }
        }
    }

    fn tuple(self, item: &Value, key: &str, refs: &str, positive: bool) -> Result<Vec3, String> {
        let mut v = match item.get(key) {
            None if !positive => [0.; 3],
            _ => vector(&item[key])?,
        };
        if let Some(list) = item.get(refs) {
            for field in list.as_array().ok_or("Expected rig parameter list")? {
                let axis = field["axis"]
                    .as_f64()
                    .filter(|n| n.fract() == 0. && (0.0..=2.0).contains(n))
                    .ok_or("Invalid rig parameter axis")? as usize;
                self.apply(&mut v[axis], field, positive);
            }
        }
        if v.iter().any(|x| !x.is_finite() || positive && *x <= 0.) {
            return Err("Invalid resolved rig dimensions".into());
        }
        Ok(v)
    }

    fn half(self, shape: &Value) -> Result<Vec3, String> {
        Ok(self
            .tuple(shape, "size", "sizeParams", true)?
            .map(|x| x / 2.))
    }

    fn copies(self, array: &Value) -> Result<Vec<Vec3>, String> {
        if array["posable"] == true {
            return Err("Unsupported moving array".into());
        }
        self.deltas(array)
    }

    fn deltas(self, array: &Value) -> Result<Vec<Vec3>, String> {
        if array.get("grid").is_some() {
            return Err("Unsupported rig array".into());
        }
        let omit = |key: &str| array[key].as_str().is_some_and(|p| self.0[p] == true);
        let range = |count| {
            let first = usize::from(count > 1 && omit("omitFirstParam"));
            let end = count - usize::from(count - first > 1 && omit("omitLastParam"));
            first..end
        };
        if let Some(dist) = array.get("distribute") {
            if dist["worldPhase"] == true {
                return Err("World-aligned copies need conveyor seams".into());
            }
            let axis = dist["axis"]
                .as_u64()
                .filter(|i| *i < 3)
                .ok_or("Invalid distribution axis")?;
            let span = dist["spanParam"]
                .as_str()
                .and_then(|k| self.0[k].as_f64())
                .unwrap_or(0.);
            let span = (span + dist["spanAdd"].as_f64().unwrap_or(0.)).max(0.);
            let gap = dist["maxSpacing"]
                .as_f64()
                .filter(|x| *x > 0.)
                .ok_or("Invalid post spacing")?;
            let gaps = (span / gap).ceil().clamp(1., 8191.) as usize;
            let spacing = span / gaps as f64;
            return Ok(range(gaps + 1)
                .map(|i| {
                    let mut offset = [0.; 3];
                    offset[axis as usize] = -span / 2. + i as f64 * spacing;
                    offset
                })
                .collect());
        }
        let (count, step, centered) = if let Some(pitch) = array.get("pitch") {
            let num = |v: &Value| v.as_str().and_then(|k| self.0[k].as_f64()).unwrap_or(0.);
            let mut span = num(&pitch["spanParam"]) * pitch["spanScale"].as_f64().unwrap_or(1.)
                + pitch["spanAdd"].as_f64().unwrap_or(0.);
            for term in pitch["spanTerms"].as_array().into_iter().flatten() {
                span += num(&term["param"]) * term["scale"].as_f64().unwrap_or(1.);
            }
            let mut step = [0.; 3];
            let axis = pitch["axis"]
                .as_u64()
                .filter(|v| *v < 3)
                .ok_or("Invalid pitch axis")?;
            let spacing = pitch["pitch"]
                .as_f64()
                .filter(|v| *v > 0.)
                .ok_or("Invalid pitch spacing")?;
            step[axis as usize] = spacing;
            // Match the authored pitch rule at decimal half steps.
            let count = (span.max(0.) / spacing + 1e-9).round().clamp(1., 1024.) as usize;
            (count, step, true)
        } else {
            let count = array["count"]
                .as_str()
                .and_then(|key| self.0[key].as_f64())
                .or_else(|| array["copies"].as_f64())
                .unwrap_or(1.)
                .round()
                .clamp(1., 256.) as usize;
            (
                count,
                self.tuple(array, "step", "stepParams", false)?,
                array["centered"] == true,
            )
        };
        let base = if centered {
            -(count as f64 - 1.) / 2.
        } else {
            0.
        };
        Ok(range(count)
            .map(|i| step.map(|x| x * (base + i as f64)))
            .collect())
    }
}

/// The rows whose items a script can place one by one.
fn bind_rows(row: &mut Value, links: &[Value], params: Param, incline: f64) -> Result<(), String> {
    let mut rows = Vec::new();
    for link in links {
        if link["array"]["posable"] != true || link.get("magazine").is_some() {
            continue;
        }
        if incline != 0. {
            return Err("Unsupported moving array on an inclined rig".into());
        }
        let quat = links::rotation(link, params)?;
        let rest = params.tuple(link, "offset", "offsetParams", false)?;
        let places = if params.shown(&link["showParam"]) {
            params.deltas(&link["array"])?
        } else {
            Vec::new()
        };
        let places: Vec<Vec3> = places
            .into_iter()
            .map(|delta| {
                let d = rotate(quat, delta);
                std::array::from_fn(|i| rest[i] + d[i])
            })
            .collect();
        rows.push(json!({"name":link["name"],"rest":rest,"quat":quat,"places":places}));
    }
    if !rows.is_empty() {
        row["parts"][0]["rig"]["rows"] = rows.into();
    }
    Ok(())
}

pub(crate) fn station_links(
    geometry: &Value,
    params: &Value,
) -> Result<(Vec<u32>, Vec<oip_motion::rig::Pose>), String> {
    let links = geometry["links"].as_array().ok_or("Missing links")?;
    let binding = links::bind(geometry, links, Param(params))?;
    Ok((binding.plan, binding.poses))
}

pub(crate) fn station_half(shape: &Value, params: &Value) -> Result<[f64; 3], String> {
    Param(params).half(shape)
}

pub(super) fn joint_limits(joint: &Value, params: &Value) -> Result<[f64; 2], String> {
    links::limits(joint, Param(params))
}

pub(crate) fn obstacles(
    geometry: &Value,
    params: &Value,
    part: &Value,
    out: &mut Vec<Value>,
) -> Result<(), String> {
    let links = geometry["links"].as_array().ok_or("Expected rig links")?;
    let params = Param(params);
    let fk = links::bind(geometry, links, params)?;
    bodies::obstacles(links, params, &fk, part, out)
}

pub(super) fn assemble(geometry: &Value, params: &Value, row: &mut Value) -> Result<(), String> {
    let role = row["parts"][0]["kind"].as_str().unwrap_or("");
    if geometry["kind"] != "rig"
        || (role != "robot" && params["scale"].as_f64().is_some_and(|s| s != 1.))
    {
        return Err("Expected an unscaled rig".into());
    }
    let params = Param(params);
    let links = geometry["links"].as_array().ok_or("Expected rig links")?;
    let mut fk = links::bind(geometry, links, params)?;
    // A vehicle carries every link with it.
    if row["parts"][0]["ops"]
        .as_array()
        .is_some_and(|ops| ops.iter().any(|op| op["kind"] == "vehicle"))
    {
        fk.moving.fill(true);
    }
    row["parts"][0]["rig"] = json!({
        "kind":role,"params":params.0,"pos":[0,0,0],"fwd":[1,0,0],"rotation":[0,0,0,1],
        "scale":1,"inclineRad":fk.incline,"links":fk.names,"joints":fk.joints,"plan":fk.plan,"copies":[]
    });
    magazines::bind(row, links, params)?;
    bind_rows(row, links, params, fk.incline)?;
    let bodies = Bodies::bind(row, links, params, &fk)?;
    for link in links {
        if let Some(grip) = link.get("grip") {
            row["cargo"]["grips"]
                .as_array_mut()
                .ok_or("Missing grip table")?
                .push(params.grip(link, grip)?);
        }
    }
    let part = &mut row["parts"][0];
    let mut through = Vec::new();
    let mut rays = Vec::new();
    let mut names = Vec::new();
    let zone_poses = fk.zone_poses.as_deref().unwrap_or(&fk.poses);
    for (i, l) in links.iter().enumerate() {
        let pose = fk.poses[i];
        let name = fk.names[i];
        if l["throughDeck"] == true {
            through.push(name);
        }
        if let Some(beam) = l.get("beam") {
            if fk.incline != 0. {
                return Err("Unsupported beam mounting".into());
            }
            let axis = beam
                .get("axis")
                .map(vector)
                .transpose()?
                .unwrap_or([0., 0., 1.]);
            let direction = rotate(pose.q, axis);
            let length = links::length(direction);
            if length <= 0. || !length.is_finite() {
                return Err("Invalid beam direction".into());
            }
            let range = beam["rangeParam"]
                .as_str()
                .and_then(|key| params.0[key].as_f64())
                .filter(|r| *r > 0.)
                .or_else(|| beam["range"].as_f64().filter(|r| *r > 0.))
                .ok_or("Invalid beam range")?;
            let copies = l
                .get("array")
                .map(|array| params.copies(array))
                .transpose()?;
            let offsets = copies.as_deref().unwrap_or(&[[0.; 3]]);
            for (index, &offset) in offsets.iter().enumerate() {
                let mut ray = json!({"name":name,"origin":pose.p,
                    "axis":axis,"dir":direction.map(|x|x/length),"range":range
                });
                if copies.is_some() {
                    ray["name"] = format!("{name}#{index}").into();
                    ray["link"] = name.into();
                    ray["offset"] = json!(offset);
                    // Add each ray's offset after placing the common origin.
                    ray["copyDelta"] = json!(rotate(pose.q, offset));
                }
                names.push(ray["name"].clone());
                part["beams"]
                    .as_array_mut()
                    .ok_or("Missing beams")?
                    .push(ray);
                rays.extend([
                    i as f64, offset[0], offset[1], offset[2], axis[0], axis[1], axis[2],
                ]);
            }
        }
        if let Some(zone) = l.get("zone") {
            let pose = zone_poses[i];
            let overlap = match zone.get("counts") {
                None => false,
                Some(mode) if mode == "centre" => false,
                Some(mode) if mode == "overlap" => true,
                _ => return Err("Expected centre or overlap for zone counts".into()),
            };
            let [cx, cy, cz] = pose.p;
            let [hx, hy, hz] = params.half(zone)?;
            let mut volume = json!({
                "name":name,"cx":cx,"cy":cy,"cz":cz,"hx":hx,"hy":hy,"hz":hz,"cos":1,"sin":0
            });
            if pose.q[..3].iter().any(|x| x.abs() > 1e-9) {
                volume["inv"] = json!(oip_cargo_geometry::host::conj(pose.q));
            }
            if overlap {
                volume["overlap"] = true.into();
            }
            part["zones"]
                .as_array_mut()
                .ok_or("Missing zones")?
                .push(volume);
        }
    }
    let rig = &mut part["rig"];
    if !through.is_empty() {
        rig["throughDeck"] = json!(through);
    }
    rig["rays"] = json!(names);
    rig["count"] = bodies.count().into();
    let base = 5 + 4 * bodies.count() + rays.len();
    for copy in rig["copies"].as_array_mut().ok_or("Missing copies")? {
        let at = copy["at"].as_u64().ok_or("Missing copy target")?;
        copy["at"] = (base + at as usize).into();
    }
    rig["packet"] = Value::Array(bodies.packet(links.len(), rays));
    Ok(())
}

#[cfg(test)]
mod tests;

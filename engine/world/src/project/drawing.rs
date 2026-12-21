//! Bind a compiled OIP drawing to its placement and give both physics
//! solvers the same collision meshes. Decorative drawings require no VM.
use serde_json::{Value, json};
use std::collections::HashSet;

type Vec3 = [f64; 3];

struct Solid {
    center: Vec3,
    half: Vec3,
    points: Vec<Vec3>,
    friction: f64,
}

fn opacity(value: &Value) -> f64 {
    let s = value.as_str().unwrap_or_default().trim_start_matches('#');
    if s.len() == 8 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        f64::from(u8::from_str_radix(&s[6..], 16).unwrap()) / 255.
    } else {
        1.
    }
}

fn points(draw: &Value, meshes: &[Value], params: &Value) -> Result<Vec<Vec<f64>>, String> {
    let mut state = vec![0.; 3];
    let registers: Vec<f64> = serde_json::from_value(draw["registers"].clone())
        .map_err(|_| "Missing drawing registers")?;
    state.extend(registers);
    for binding in draw["bindings"]
        .as_array()
        .ok_or("Missing drawing bindings")?
    {
        let name = binding["key"].as_str().ok_or("Missing drawing key")?;
        let Some(value) = params.get(name) else {
            continue;
        };
        let slot = binding["slot"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .and_then(|n| n.checked_add(3))
            .and_then(|n| state.get_mut(n))
            .ok_or("Invalid drawing slot")?;
        *slot = if binding.get("turns").is_some() {
            return Err("Drawing needs a flexible path".into());
        } else if let Some(options) = binding["options"].as_array() {
            options
                .iter()
                .position(|v| v == value)
                .map_or(-1., |i| i as f64)
        } else if binding["opacity"] == true {
            opacity(value)
        } else if let Some(flag) = value.as_bool() {
            f64::from(flag)
        } else {
            value
                .as_f64()
                .ok_or_else(|| format!("Invalid drawing parameter {name}"))?
        };
    }
    let words = |name: &str| {
        serde_json::from_value::<Vec<u32>>(draw[name].clone())
            .map_err(|_| format!("Invalid drawing {name}"))
    };
    let flags: Vec<_> = meshes
        .iter()
        .map(|mesh| {
            u32::from(mesh["instanced"] == true) | u32::from(mesh["omitEmpty"] == true) << 1
        })
        .collect();
    oip_drawing::positions(&mut state, &words("code")?, &words("commands")?, &flags)
}

fn solids(draw: &Value, params: &Value) -> Result<Vec<Solid>, String> {
    if draw == false {
        return Ok(Vec::new());
    }
    let meshes = draw["meshes"].as_array().ok_or("Expected drawing meshes")?;
    if !meshes.iter().any(|m| m["collision"].is_string()) {
        return Ok(Vec::new());
    }
    let mut hulls = Vec::new();
    let mut boxes = Vec::new();
    let positions = points(draw, meshes, params)?;
    for (mesh, vertices) in meshes.iter().zip(positions) {
        if vertices.is_empty() {
            continue;
        }
        let hull = match mesh["collision"].as_str() {
            Some("box") => false,
            Some("hull") => true,
            _ => continue,
        };
        if mesh.get("sideGuard").is_some() {
            return Err("A side guard needs a conveyor binding".into());
        }
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        let mut seen = HashSet::new();
        let mut points = Vec::new();
        for p in vertices.as_chunks::<3>().0 {
            let point = [p[0], p[1], p[2]];
            for j in 0..3 {
                lo[j] = lo[j].min(p[j]);
                hi[j] = hi[j].max(p[j]);
            }
            if hull && points.len() <= 256 {
                let key = point.map(|x| {
                    let v = (x * 1e6 + 0.5).floor();
                    if v == 0. { 0 } else { v.to_bits() }
                });
                if seen.insert(key) {
                    points.push(point);
                }
            }
        }
        let friction = mesh["friction"]
            .as_f64()
            .unwrap_or(if hull { 0.5 } else { 0. });
        if hull {
            if points.len() < 4 {
                continue;
            }
            // The SDK bounds large hulls by the eight corners of their box.
            if points.len() > 256 {
                points.clear();
                for x in [lo[0], hi[0]] {
                    for y in [lo[1], hi[1]] {
                        for z in [lo[2], hi[2]] {
                            points.push([x, y, z]);
                        }
                    }
                }
            }
            hulls.push(Solid {
                center: [0.; 3],
                half: [0.; 3],
                points,
                friction,
            });
        } else {
            let center = std::array::from_fn(|i| (lo[i] + hi[i]) / 2.);
            let half = std::array::from_fn(|i| (hi[i] - lo[i]) / 2.);
            boxes.push(Solid {
                center,
                half,
                points,
                friction,
            });
        }
    }
    hulls.extend(boxes);
    Ok(hulls)
}

pub(super) fn assemble(row: &mut Value, params: &Value) -> Result<(), String> {
    let shapes = solids(&row["draw"], params)?;
    let bodies = row["layout"]["bodies"]
        .as_array_mut()
        .ok_or("Missing layout bodies")?;
    bodies.truncate(1);
    let mut poses = vec![Value::Null];
    let mut labels = Vec::new();
    for s in shapes {
        let [x, y, z] = s.center;
        let [hx, hy, hz] = s.half;
        let kind = if s.points.is_empty() { 0. } else { 3. };
        let body = [
            x,
            y,
            z,
            0.,
            0.,
            0.,
            1.,
            0.,
            0.,
            s.friction,
            0.,
            0.,
            0.,
            0.,
            0.,
            0.,
            0.,
            0.,
            1.,
            0.,
            kind,
            hx,
            hy,
            hz,
            s.points.len() as f64,
        ];
        let mut words = Vec::with_capacity(25 + 3 * s.points.len());
        for v in body.into_iter().chain(s.points.into_iter().flatten()) {
            let word = v as f32;
            if !word.is_finite() {
                return Err("Invalid drawing collider".into());
            }
            words.push(word.to_bits());
        }
        bodies.push(json!({"pieces":1,"words":words}));
        poses.push(json!([x, y, z, 0, 0, 0, 1]));
        labels.push(json!([bodies.len(), "unit"]));
    }
    labels.push(json!([1, "floor"]));
    poses[0] = row["poses"][0].take();
    row["poses"] = Value::Array(poses);
    row["cargo"]["solids"] = Value::Array(labels);
    Ok(())
}

pub(crate) fn obstacles(row: &Value, part: &Value, out: &mut Vec<Value>) -> Option<()> {
    let params = super::oip::resolve(row, &row["device"]["params"], part).ok()?;
    let yaw = part["rotationY"].as_f64()?;
    let place = crate::contact_scene::Placement::new(part)?;
    for shape in solids(&row["draw"], &params).ok()? {
        let mut p = place.point(shape.center);
        let mut half = shape.half;
        if !shape.points.is_empty() {
            let hull =
                oip_guided_layout::host::hull(shape.points.as_flattened(), p[0], p[1], p[2], yaw);
            half.copy_from_slice(hull.get(..3)?);
            p.copy_from_slice(hull.get(3..6)?);
        }
        out.push(json!({"id":part["id"],"x":p[0],"y":p[1],"z":p[2],
            "hx":half[0],"hy":half[1],"hz":half[2],"yaw":yaw,"friction":shape.friction}));
    }
    Some(())
}

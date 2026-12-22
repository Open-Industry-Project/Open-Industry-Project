//! Convert project-local servo axes, job tables and solver links into the
//! same immutable packets used by live controller instances.
use crate::{contact_scene, project::rig};
use serde_json::{Value, json};

fn joints(geo: &Value) -> Result<&[Value], String> {
    geo["joints"]
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| "Missing controller joints".into())
}

pub(super) fn validate_gantry(geo: &Value) -> Result<(), String> {
    let joints = joints(geo)?;
    if joints.len() != 3
        || joints
            .iter()
            .any(|j| j["type"] != "prismatic" || !j["servo"].is_object())
    {
        return Err("Controller gantry requires three prismatic servos".into());
    }
    Ok(())
}

pub(super) fn gantry(row: &mut Value, geo: &Value, p: &Value) -> Result<(), String> {
    if !matches!(p["mode"].as_str(), Some("follow" | "waypoints")) {
        return Err("Invalid gantry mode".into());
    }
    let mut axes = json!({});
    for j in joints(geo)? {
        let name = j["name"].as_str().ok_or("Missing gantry axis name")?;
        axes[name] = servo_axis(j, p)?;
    }
    row["parts"][0]["rig"]["axes"] = axes;
    Ok(())
}

/// The motion settings and rest position of one servo joint.
pub(in crate::project::oip) fn servo_axis(j: &Value, p: &Value) -> Result<Value, String> {
    let name = &j["name"];
        let [lo, hi] = rig::joint_limits(j, p)?;
        let servo = &j["servo"];
        let positive = |key: &str| {
            servo[key]
                .as_f64()
                .filter(|n| *n > 0.)
                .ok_or_else(|| format!("Invalid {key} for servo {name}"))
        };
        let max_v = positive("maxVelocity")?;
        let accel = positive("maxAccel")?;
        let decel = if servo.get("maxDecel").is_some() {
            positive("maxDecel")?
        } else {
            accel
        };
        let modulo = if servo.get("modulo").is_some() {
            positive("modulo")?
        } else {
            0.
        };
        let mut position = 0.;
        if let Some(rest) = j.get("rest") {
            let key = rest["param"]
                .as_str()
                .ok_or("Missing servo rest parameter")?;
            position = p[key]
                .as_f64()
                .ok_or_else(|| format!("Missing servo rest parameter {key}"))?
                * rest["scale"].as_f64().unwrap_or(1.)
                + rest["add"].as_f64().unwrap_or(0.);
        }
        if modulo == 0. {
            position = position.clamp(lo, hi);
        }
        Ok(json!({"min":lo,"max":hi,"maxVelocity":max_v,"maxAccel":accel,"maxDecel":decel,
            "limitDecel":decel,"modulo":modulo,"tolerance":1e-6,"homingTicks":0,"position":position}))
}

pub(super) fn validate_robot(geo: &Value, decl: &Value, reference: &Value) -> Result<(), String> {
    let joints = joints(geo)?;
    if let Some(names) = decl["joints"].as_array() {
        for name in names {
            let joint = joints
                .iter()
                .find(|j| j["name"] == *name)
                .ok_or_else(|| format!("Controller robot requires joint {name}"))?;
            if joint.get("servo").is_some() || joint.get("mimic").is_some() {
                return Err(format!(
                    "Robot joint {name} cannot be a servo or follow another joint"
                ));
            }
        }
        if let Some(tool) = decl.get("tool")
            && !geo["links"]
                .as_array()
                .is_some_and(|links| links.iter().any(|l| l["name"] == *tool))
        {
            return Err(format!("Controller robot requires link {tool}"));
        }
        return Ok(());
    }
    let arm = reference["joints"].as_array().ok_or("Missing robot axes")?;
    let axes = joints
        .iter()
        .filter(|j| j["cosmetic"] != true && j.get("mimic").is_none());
    if joints.iter().any(|j| j.get("servo").is_some())
        || !axes.map(|j| &j["name"]).eq(arm.iter().map(|j| &j["name"]))
    {
        return Err("Controller robot requires six ordered joints j1 to j6".into());
    }
    if geo["links"]
        .as_array()
        .is_none_or(|links| !links.iter().any(|l| l["name"] == "eoat"))
    {
        return Err("Controller robot requires link eoat".into());
    }
    Ok(())
}

fn words(values: &[f64]) -> Value {
    json!(bytemuck::cast_slice::<f64, u32>(values))
}

fn round_limit(x: f64) -> f64 {
    let n = x * 1e6;
    (n.floor() + f64::from(n - n.floor() >= 0.5)) / 1e6
}

pub(super) fn robot(row: &mut Value, geo: &Value, p: &Value, decl: &Value) -> Result<(), String> {
    let scale = match &p["scale"] {
        Value::Null if decl["joints"].is_array() => 1.,
        value => value
            .as_f64()
            .filter(|n| *n > 0.)
            .ok_or("Invalid robot scale")?,
    };
    let hand = &decl["hand"];
    let own_hand = hand.is_object() && p["tool"] == "hand";
    if decl["tool"].is_string()
        && (!(own_hand || matches!(p["tool"].as_str(), Some("none" | "gripper" | "vacuum")))
            || ["toolSizeX", "toolSizeZ"]
                .iter()
                .any(|k| p[*k].as_f64().is_none_or(|v| v <= 0.)))
    {
        return Err("Invalid robot tool or dimensions".into());
    }
    let device = &mut row["parts"][0];
    let rig = &mut device["rig"];
    let links = rig["links"].as_array().ok_or("Missing robot links")?;
    let index = |name: &Value| {
        links
            .iter()
            .position(|v| v == name)
            .map(|i| i as f64)
            .ok_or_else(|| format!("Missing robot link {name}"))
    };
    let joints = joints(geo)?;
    // Waypoint columns follow the declared order. The catalog arm uses its rig's order.
    let arm: Vec<_> = if let Some(names) = decl["joints"].as_array() {
        names
            .iter()
            .filter_map(|name| joints.iter().enumerate().find(|(_, j)| j["name"] == *name))
            .collect()
    } else {
        joints
            .iter()
            .enumerate()
            .filter(|(_, j)| j["cosmetic"] != true && j.get("mimic").is_none())
            .collect()
    };
    let n = arm.len();
    let mut data = vec![0.; 14 + 7 * n];
    data[6] = f64::from(own_hand);
    for (at, grip) in [(10, &decl["gripJoint"]), (12, &hand["gripJoint"])] {
        if grip.is_object() {
            data[at] = grip["open"].as_f64().ok_or("Missing robot open position")?;
            data[at + 1] = grip["closed"]
                .as_f64()
                .ok_or("Missing robot closed position")?;
        }
    }
    let mut names = Vec::new();
    let mut plan = vec![0.; 21];
    // The grip point is the hand's or gripper's link, or the rig's own tool frame without one.
    let gripper = if own_hand { &hand["gripper"] } else { &decl["gripper"] };
    let last = &arm.last().ok_or("Missing robot joints")?.1["link"];
    let end = [gripper, &geo["tool"], last];
    plan[0] = index(end.into_iter().find(|l| l.is_string()).unwrap_or(last))?;
    plan[1] = scale;
    plan[5] = 1e-4;
    plan[6] = 1e-4;
    // An app tool hangs along -Y of its mount. The rig's own tool frame points along +Z.
    if !own_hand && decl["tool"].is_string() {
        plan[7] = index(&decl["tool"])?;
        plan[9] = -1.;
    } else if geo["tool"].is_string() {
        plan[7] = index(&geo["tool"])?;
        plan[10] = 1.;
    } else {
        plan[7] = f64::NAN;
    }
    plan[14] = f64::NAN;
    let mut remap = vec![f64::NAN; joints.len()];
    for (column, &(i, joint)) in arm.iter().enumerate() {
        remap[i] = column as f64;
        let prismatic = joint["type"] == "prismatic";
        let unit = if prismatic {
            1000.
        } else {
            180. / std::f64::consts::PI
        };
        let to_native = if prismatic {
            0.001
        } else {
            std::f64::consts::PI / 180.
        };
        names.push(json!({"name":joint["name"],"toNative":to_native}));
        let limit = |key: &str| {
            joint[key]
                .as_f64()
                .map(|v| round_limit(v * unit))
                .ok_or("Invalid robot limits")
        };
        let at = 14 + column * 7;
        data[at] = limit("min")?;
        data[at + 1] = limit("max")?;
        data[at + 2] = f64::from(!prismatic);
        let [lo, hi] = rig::joint_limits(joint, p)?;
        let axis: [f64; 3] =
            serde_json::from_value(joint["axis"].clone()).map_err(|_| "Invalid robot axis")?;
        plan.extend([index(&joint["link"])?, f64::from(!prismatic), lo, hi]);
        plan.extend(axis);
    }
    // The job solver sees only the taught columns. Other joint values
    // use seed zero, while negative sources keep their mimic dependency.
    let mut packed: Vec<u32> =
        serde_json::from_value(rig["plan"].clone()).map_err(|_| "Invalid robot plan")?;
    let start = links.len() * std::mem::size_of::<oip_motion::rig::Link>() / 4;
    for command in packed
        .get_mut(start..)
        .ok_or("Invalid robot commands")?
        .as_chunks_mut::<16>()
        .0
    {
        let source = f64::from_bits(command[2] as u64 | (command[3] as u64) << 32);
        if source >= 0. {
            let bits = remap
                .get(source as usize)
                .ok_or("Invalid robot source")?
                .to_bits();
            command[2] = bits as u32;
            command[3] = (bits >> 32) as u32;
        }
    }
    let mut solver = bytemuck::cast_slice::<f64, u32>(&plan).to_vec();
    solver.append(&mut packed);
    let mut table = json!({"data":words(&data),"n":n});
    contact_scene::robot_jobs(&mut table, p, n).ok_or("Invalid robot jobs")?;
    let pattern = contact_scene::robot_pattern(p).ok_or("Invalid robot pattern")?;
    rig["robot"] = json!({"table":table,"joints":names,"solver":{"data":solver,"links":links.len(),"pattern":pattern},
        "toolJoint":decl["gripJoint"]["name"],"handJoint":hand["gripJoint"]["name"],
        "tool":decl["gripper"],"hand":hand["gripper"],"lamp":decl["lamp"]});
    if scale != 1. {
        if rig["count"] != 0
            || row["layout"]["bodies"]
                .as_array()
                .is_none_or(|b| b.len() != 1)
            || ["beams", "zones"].iter().any(|k| {
                row["parts"][0][*k]
                    .as_array()
                    .is_some_and(|v| !v.is_empty())
            })
        {
            return Err("Scaled robot cannot carry additional colliders or sensors".into());
        }
        row["parts"][0]["rig"]["scale"] = scale.into();
        row["parts"][0]["rig"]["packet"][4] = scale.into();
        for grip in row["cargo"]["grips"]
            .as_array_mut()
            .ok_or("Missing robot grip")?
        {
            grip["scale"] = scale.into();
        }
    }
    Ok(())
}

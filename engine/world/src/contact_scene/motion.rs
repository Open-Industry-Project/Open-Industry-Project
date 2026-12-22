//! Bind placements of the verified motion controllers. Keep the template's
//! joint limits and static FK instructions. Route and job rows are per part.
use crate::bus::tag;
use serde_json::{Value, json};

pub(super) fn accepts(row: &Value) -> bool {
    matches!(row["parts"][0]["kind"].as_str(), Some("agv" | "robot"))
}

pub(super) fn resolve(row: &Value, part: &Value) -> Option<Value> {
    let mut params = row["defaults"].clone();
    for (key, value) in part["params"].as_object()? {
        let current = params.get_mut(key)?;
        match &*current {
            Value::String(_) if key.ends_with("Tag") => {
                *current = tag(value)?;
                continue;
            }
            Value::String(_) if value.is_string() => (),
            Value::Number(_) if value.is_number() => (),
            Value::Bool(_) if value.is_boolean() => (),
            Value::Array(_)
                if value.as_array()?.iter().all(|r| {
                    r.as_array()
                        .is_some_and(|xs| xs.iter().all(Value::is_number))
                }) => {}
            _ => return None,
        }
        *current = value.clone();
    }
    Some(params)
}

pub(super) fn configure(row: &mut Value, part: &Value) -> Option<()> {
    let mut params = resolve(row, part)?;
    if row["parts"][0]["kind"] == "agv" {
        if params["forkSpread"] != row["defaults"]["forkSpread"] {
            let geometry = row.get_mut("motionRig")?.take();
            if !geometry.is_object() {
                return None;
            }
            row["geometry"] = geometry;
            crate::project::oip::assemble(row, part).ok()?;
        }
        if params["waypoints"].as_array()?.is_empty() {
            params["waypoints"] = row["defaults"]["waypoints"].clone();
        }
        if !params["waypoints"]
            .as_array()?
            .iter()
            .all(|r| r.as_array().is_some_and(|r| r.len() == 4))
        {
            return None;
        }
    } else {
        robot(row, &params)?;
    }
    row["parts"][0]["rig"]["params"] = params;
    Some(())
}

pub(crate) fn pattern(params: &Value) -> Option<Value> {
    let Some(grid) = params["pattern"].as_array()?.first() else {
        return Some(Value::Null);
    };
    let number = |i: usize| grid[i].as_f64().unwrap_or(0.);
    let [x, z, layers] = [0, 1, 2].map(|i| number(i).round());
    if x < 1. || z < 1. || layers < 1. {
        return Some(Value::Null);
    }
    let slots = x * z * layers;
    if !slots.is_finite() {
        return None;
    }
    Some(json!([
        slots,
        x,
        z,
        number(3) / 1000.,
        number(4) / 1000.,
        number(5) / 1000.,
        number(6) * std::f64::consts::PI / 180.
    ]))
}

fn robot(row: &mut Value, p: &Value) -> Option<()> {
    // This robot has one gripper and no collision bodies on the arm.
    // The tool width is in the robot's frame and the target packet scales
    // the whole mechanism, including the gripper, in world space.
    let scale = p["scale"].as_f64()?;
    let x = p["toolSizeX"].as_f64()?;
    let z = p["toolSizeZ"].as_f64()?;
    if !(scale > 0. && x > 0. && z > 0.)
        || !matches!(p["tool"].as_str()?, "none" | "vacuum" | "gripper")
    {
        return None;
    }
    let grips = row["cargo"]["grips"].as_array_mut()?;
    let [grip] = grips.as_mut_slice() else {
        return None;
    };
    if grip["zone"] != true || grip["name"] != "gripper" {
        return None;
    }
    grip["scale"] = scale.into();
    grip["half"][0] = (x / 2.).into();
    grip["half"][2] = (z / 2.).into();
    let rig = &mut row["parts"][0]["rig"];
    if rig["count"] != 0 || rig["robot"]["tool"] != "gripper" {
        return None;
    }
    rig["scale"] = scale.into();
    *rig["packet"].get_mut(4)? = scale.into();
    let robot = &mut rig["robot"];
    let solver = &mut robot["solver"];
    write(solver["data"].as_array_mut()?, 1, scale)?;
    solver["pattern"] = pattern(p)?;
    let n = robot["joints"].as_array()?.len();
    jobs(&mut robot["table"], p, n)
}

// All packets store doubles as little-endian word pairs. Keep NaNs used
// for absent speeds and poses, which JSON numbers would turn into nulls.
fn write(words: &mut [Value], i: usize, value: f64) -> Option<()> {
    let pair = words.get_mut(i * 2..i * 2 + 2)?;
    let bits = value.to_bits();
    pair[0] = (bits as u32).into();
    pair[1] = ((bits >> 32) as u32).into();
    Some(())
}

pub(crate) fn jobs(table: &mut Value, p: &Value, n: usize) -> Option<()> {
    const HEADER: usize = 14;
    const JOINT: usize = 7;
    if n == 0 || table["n"].as_u64()? != n as u64 {
        return None;
    }
    let poses = p["waypoints"].as_array()?;
    let blends = p["blendWaypoints"].as_array()?;
    let jobs = p["jobs"].as_array()?;
    let names = p["jobNames"].as_str()?;
    let mut count = if names.is_empty() {
        0.
    } else {
        names.split('\n').count() as f64
    };
    let idle = &p["pose"][0];
    let home = poses.first().unwrap_or(idle);
    let words = table["data"].as_array_mut()?;
    let mut at = HEADER + JOINT * n;
    if words.len() < 2 * at {
        return None;
    }
    words.resize(
        2 * (at + n * poses.len() + blends.len() + 5 * jobs.len()),
        Value::Null,
    );
    for (i, key) in [
        "speed",
        "accel",
        "lineSpeed",
        "blendDeg",
        "lineBlend",
        "toolSizeX",
    ]
    .iter()
    .enumerate()
    {
        let value = match p[*key].as_f64() {
            // An arm that carries only its own hand has no tool size.
            None if *key == "toolSizeX" && p[*key].is_null() => f64::NAN,
            value => value?,
        };
        write(words, i, value)?;
    }
    for (i, key) in ["commandTag", "resetTag", "faultTag"].iter().enumerate() {
        write(words, 7 + i, f64::from(!p[*key].as_str()?.is_empty()))?;
    }
    let joint = |r: &Value, i: usize, default: f64| {
        if r.as_array().is_some_and(|a| a.len() == n) {
            r[i].as_f64().unwrap_or(default)
        } else {
            default
        }
    };
    for i in 0..n {
        let pos = HEADER + JOINT * i;
        write(words, pos + 3, joint(idle, i, 0.))?;
        write(words, pos + 4, joint(home, i, f64::NAN))?;
        write(
            words,
            pos + 5,
            p["jointSpeeds"][0][i].as_f64().unwrap_or(f64::NAN),
        )?;
        write(
            words,
            pos + 6,
            p["jointAccels"][0][i].as_f64().unwrap_or(f64::NAN),
        )?;
    }
    for (rows, width, default) in [(poses, n, f64::NAN), (blends, 1, f64::NAN), (jobs, 5, 0.)] {
        for row in rows {
            for i in 0..width {
                write(words, at, row[i].as_f64().unwrap_or(default))?;
                at += 1;
            }
        }
    }
    for row in jobs {
        let id = row[0].as_f64()?;
        if id < 1. || id.fract() != 0. {
            return None;
        }
        count = count.max(id);
    }
    table["poses"] = poses.len().into();
    table["blends"] = blends.len().into();
    table["jobs"] = count.into();
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const CATALOG: &[u8] = include_bytes!("../../web/catalog.json");

    #[test]
    fn one_plc_pulse_executes_the_placed_route_and_job() {
        let version =
            serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"]
                .clone();
        let project = json!({
            "scene":{"version":version,"parts":[
                {"id":"truck","type":"part","packageId":"oip.agv","position":[0,0,0],"rotationY":0,"params":{
                    "driveSpeed":1.5,"waypoints":[[0,0,0,0],[1,0,0,0]],"commandTag":"Route","executeTag":"Go","doneTag":"Parked"}},
                {"id":"arm","type":"part","packageId":"oip.six-axis-robot","position":[6,0,0],"rotationY":0,"params":{
                    "scale":1.5,"toolSizeX":0.9,"toolSizeZ":0.65,"commandTag":"Job","executeTag":"Go","busyTag":"Moving",
                    "pose":[[0,-45,90,25,75,0]],"waypoints":[[0,-45,90,25,75,0],[45,-45,90,25,75,0]],
                    "jobs":[[1,1,1,0,100]],"jobNames":"Turn\nPark"}}
            ]},
            "packages":[],"stScanMs":10,
            "stProgram":"VAR_INPUT Fire : BOOL; END_VAR VAR_OUTPUT Route : INT; Job : INT; Go : BOOL; END_VAR Route := 1; Job := 1; Go := Fire;"
        });
        let plan = crate::compile_project(CATALOG, &project, 60).unwrap();
        let robot = &plan["parts"][1]["rig"]["robot"];
        assert_eq!(robot["table"]["jobs"].as_f64(), Some(2.));
        assert_eq!(plan["cargo"]["grips"][1]["half"][0].as_f64(), Some(0.45));
        let mut world = crate::World::from_plan(plan).unwrap();
        let mut moved = false;
        let mut drove = false;
        for step in 0..120 {
            if step == 2 || step == 8 {
                world.input("Fire", (step == 2).into()).unwrap();
            }
            world.step().unwrap();
            let mut frames = world.frames();
            let truck = frames.next().unwrap().1;
            let arm = frames.next().unwrap().1;
            drove |= truck.tags.get("Parked") == Some(&Value::Bool(false));
            moved |= arm.tags.get("Moving") == Some(&Value::Bool(true));
        }
        assert!(moved && drove);
        let mut frames = world.frames();
        let truck = frames.next().unwrap().1;
        let arm = frames.next().unwrap().1;
        assert_eq!(truck.tags["Parked"], true);
        // The truck stops within 60 mm. The last 25 mm step ends at 0.95 m.
        assert!((truck.pos.unwrap()[0] - 0.95).abs() < 1e-6);
        assert_eq!(arm.tags["Moving"], false);
        assert_eq!(arm.joints["j1"].as_f64(), Some(std::f64::consts::FRAC_PI_4));
    }

    #[test]
    fn incomplete_motion_tables_are_rejected_before_world_start() {
        let plan: Value = serde_json::from_slice(CATALOG).unwrap();
        for (id, params) in [
            ("oip.agv", json!({"waypoints":[[2,0]]})),
            ("oip.six-axis-robot", json!({"waypoints":[["bad"]]})),
            ("oip.six-axis-robot", json!({"jobs":[[0,1,1]]})),
            ("oip.six-axis-robot", json!({"tool":"unknown"})),
        ] {
            let row = plan["binding"]["catalog"]["contact"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == id)
                .unwrap();
            assert!(
                configure(&mut row.clone(), &json!({"params":params})).is_none(),
                "{id}"
            );
        }
    }
}

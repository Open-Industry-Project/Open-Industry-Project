//! A joint writes its parent-first instruction. Contacts and rays still
//! address the declared link index, as does the running pose solver.
use super::{Param, Value, Vec3, vector};
use oip_motion::rig::{AIM, IDENTITY, LEG, Link, Pose};
use oip_robot::Forward;
use std::collections::HashMap;

pub(super) struct Bindings<'a> {
    pub(super) names: Vec<&'a str>,
    pub(super) joints: Vec<&'a str>,
    pub(super) order: Vec<usize>,
    pub(super) moving: Vec<bool>,
    pub(super) poses: Vec<Pose>,
    pub(super) zone_poses: Option<Vec<Pose>>,
    pub(super) plan: Vec<u32>,
    pub(super) incline: f64,
}

fn names(list: &[Value]) -> Result<Vec<&str>, String> {
    let mut unique = std::collections::HashSet::new();
    list.iter()
        .map(|v| {
            v["name"]
                .as_str()
                .filter(|n| !n.is_empty() && unique.insert(*n))
                .ok_or_else(|| "Invalid or duplicate rig name".to_string())
        })
        .collect()
}

pub(super) fn rotation(link: &Value, params: Param) -> Result<[f64; 4], String> {
    if let Some(q) = link.get("quat") {
        let q: [f64; 4] = serde_json::from_value(q.clone()).map_err(|_| "Invalid link rotation")?;
        if (q.iter().map(|x| x * x).sum::<f64>() - 1.).abs() > 1e-4 {
            return Err("Expected a unit quaternion".into());
        }
        return Ok(q);
    }
    let angles = params.tuple(link, "rotation", "rotationParams", false)?;
    let [x, y, z] = angles.map(|v| libm::sin(v / 2.));
    let [a, b, c] = angles.map(|v| libm::cos(v / 2.));
    Ok([
        x * b * c + a * y * z,
        a * y * c - x * b * z,
        a * b * z + x * y * c,
        a * b * c - x * y * z,
    ])
}

pub(super) fn length([x, y, z]: Vec3) -> f64 {
    let m = x.abs().max(y.abs()).max(z.abs());
    if m == 0. {
        return 0.;
    }
    let [a, b, c] = [x, y, z].map(|v| (v / m) * (v / m));
    let sum = a + b;
    libm::sqrt(sum + (c - ((sum - a) - b))) * m
}

pub(super) fn limits(joint: &Value, params: Param) -> Result<[f64; 2], String> {
    let min = joint["min"].as_f64().ok_or("Invalid joint minimum")?;
    let max = joint["max"]
        .as_f64()
        .filter(|x| *x >= min)
        .ok_or("Invalid joint maximum")?;
    let lo = params
        .resolve(&joint["minParam"])
        .unwrap_or(min)
        .clamp(min, max);
    let hi = params
        .resolve(&joint["maxParam"])
        .unwrap_or(max)
        .clamp(min, max);
    Ok(if lo > hi {
        [(lo + hi) / 2.; 2]
    } else {
        [lo, hi]
    })
}

// Iterative traversal also handles an authored chain much deeper than
// the browser worker's call stack.
fn dependency_order(parents: &[Option<usize>], name: &str) -> Result<Vec<usize>, String> {
    let mut order = Vec::with_capacity(parents.len());
    let mut state = vec![0; parents.len()];
    let mut chain = Vec::new();
    for start in 0..parents.len() {
        let mut row = Some(start);
        while let Some(i) = row {
            match state[i] {
                1 => return Err(format!("Rig {name} cycle")),
                2 => break,
                _ => {}
            }
            state[i] = 1;
            chain.push(i);
            row = parents[i];
        }
        while let Some(i) = chain.pop() {
            state[i] = 2;
            order.push(i);
        }
    }
    Ok(order)
}

// How the pose kernel holds a joint's value: 0 clamps it to the limits, 1
// takes it as it is, 2 repeats it from min to max.
const TURNS: f64 = 1.;
const SLIDES: f64 = 2.;

/// A revolute joint with a wrapping servo turns without end.
fn turns(joint: &Value) -> bool {
    joint["type"] == "revolute" && joint["servo"]["modulo"].as_f64().is_some_and(|m| m > 0.)
}

/// A joint geared to an endless one turns with it, unless it slides or its
/// limits span less than a turn. Those start again at min, one pitch at a time.
fn geared(joint: &Value) -> f64 {
    let span = joint["max"].as_f64().unwrap_or(0.) - joint["min"].as_f64().unwrap_or(0.);
    let pitch = span > 0. && span < std::f64::consts::TAU - 1e-9;
    if joint["type"] == "revolute" && !pitch {
        TURNS
    } else {
        SLIDES
    }
}

// A joint may follow one declared later, including in another branch
// of the rig. Resolve the entire chain once in the drive table.
fn leader_order(
    mut commands: Vec<[f64; 8]>,
    joints: &[Value],
    names: &[&str],
) -> Result<Vec<[f64; 8]>, String> {
    if !joints.iter().any(|joint| joint.get("mimic").is_some()) {
        return Ok(commands);
    }
    let indices: HashMap<_, _> = commands
        .iter()
        .enumerate()
        .map(|(i, command)| (names[command[1] as usize], i))
        .collect();
    let mut leaders = vec![None; commands.len()];
    for (leader, command) in leaders.iter_mut().zip(&mut commands) {
        let joint = &joints[command[1] as usize];
        if let Some(mimic) = joint.get("mimic") {
            let name = mimic["joint"].as_str().ok_or("Missing mimic joint")?;
            *leader = Some(
                *indices
                    .get(name)
                    .ok_or_else(|| format!("Unknown mimic joint {name}"))?,
            );
            for (i, key) in [(2, "multiplier"), (3, "offset")] {
                if let Some(value) = mimic.get(key) {
                    command[i] = value.as_f64().ok_or("Invalid mimic coefficient")?;
                }
            }
        }
    }
    let mut positions = vec![0; commands.len()];
    let mut ordered: Vec<[f64; 8]> = Vec::with_capacity(commands.len());
    for i in dependency_order(&leaders, "mimic")? {
        let mut command = commands[i];
        if let Some(leader) = leaders[i] {
            if command[6] == 0. && ordered[positions[leader]][6] == TURNS {
                command[6] = geared(&joints[command[1] as usize]);
            }
            command[1] = -1. - positions[leader] as f64;
        }
        positions[i] = ordered.len();
        ordered.push(command);
    }
    Ok(ordered)
}

pub(super) fn bind<'a>(
    geo: &'a Value,
    links: &'a [Value],
    params: Param,
) -> Result<Bindings<'a>, String> {
    let joints = geo["joints"].as_array().ok_or("Expected rig joints")?;
    let names_of_links = names(links)?;
    let names_of_joints = names(joints)?;
    let ids: HashMap<_, _> = names_of_links
        .iter()
        .copied()
        .enumerate()
        .map(|(i, n)| (n, i))
        .collect();
    let index = |v: &Value| {
        v.as_str()
            .and_then(|n| ids.get(n))
            .copied()
            .ok_or("Missing rig link")
    };
    let mut joint_of = vec![None; links.len()];
    for (i, joint) in joints.iter().enumerate() {
        if (joint.get("servo").is_some() && joint.get("mimic").is_some())
            || joint_of[index(&joint["link"])?].replace(i).is_some()
        {
            return Err("Unsupported joint binding".into());
        }
    }
    let parents = links
        .iter()
        .map(|link| link.get("parent").map(index).transpose())
        .collect::<Result<Vec<_>, _>>()?;
    let mut order = dependency_order(&parents, "parent")?;
    let mut moving = vec![false; links.len()];
    let mut instructions = Vec::with_capacity(links.len());
    let mut commands = Vec::with_capacity(joints.len());
    let mut aimed = vec![false; links.len()];
    for (at, &i) in order.iter().enumerate() {
        let link = &links[i];
        moving[i] = joint_of[i].is_some()
            || (!joints.is_empty() && link.get("aim").is_some())
            || parents[i].is_some_and(|parent| moving[parent]);
        if let Some(cell) = link.get("loadCell")
            && (!cell.is_boolean()
                || (cell == true
                    && (link["shape"]["kind"] != "box"
                        || link["collision"] == "none"
                        || link.get("array").is_some())))
        {
            return Err(format!(
                "Expected a single solid box for load cell {}",
                names_of_links[i]
            ));
        }
        if link.get("magazine").is_some() && joint_of[i].is_some() {
            return Err(format!("Unsupported attachment on {}", names_of_links[i]));
        }
        let mut entry = Link {
            rest: Pose {
                p: params.tuple(link, "offset", "offsetParams", false)?,
                q: rotation(link, params)?,
            },
            axis: [0.; 3],
            axis_length: 0.,
            value: 0.,
            row: i as u32,
            parent: parents[i].map_or(-1, |row| row as i32),
            target: -1,
            flags: if link["shape"]["kind"] == "leg" {
                LEG
            } else {
                0
            },
            up: [0.; 3],
        };
        if let Some(aim) = link.get("aim") {
            entry.target = index(&aim["target"])? as i32;
            entry.up = aim
                .get("up")
                .map(vector)
                .transpose()?
                .unwrap_or([0., 1., 0.]);
            if entry.up == [0.; 3] {
                return Err("Invalid aim up vector".into());
            }
        }
        // Descendants need a second pass after all aim targets are known.
        aimed[i] = entry.target >= 0 || parents[i].is_some_and(|parent| aimed[parent]);
        if aimed[i] {
            entry.flags |= AIM;
        }
        if let Some(j) = joint_of[i] {
            let joint = &joints[j];
            entry.axis = vector(&joint["axis"])?;
            entry.axis_length = match joint["type"].as_str() {
                Some("prismatic") => -1.,
                Some("revolute") => length(entry.axis),
                _ => return Err("Unsupported joint kind".into()),
            };
            if length(entry.axis) == 0. {
                return Err("Missing joint axis".into());
            }
            let [lo, hi] = limits(joint, params)?;
            let held = if turns(joint) { TURNS } else { 0. };
            commands.push([at as f64, j as f64, 1., 0., lo, hi, held, 0.]);
        }
        instructions.push(entry);
    }
    let angle = geo["inclineParam"]
        .as_str()
        .and_then(|p| params.0[p].as_f64())
        .unwrap_or(0.);
    let limit = geo["maxInclineDeg"].as_f64().unwrap_or(30.).abs();
    let incline = angle.clamp(-limit, limit) * std::f64::consts::PI / 180.;
    // Bodies follow the editor's final pose order. The pose instructions
    // keep their original parent-first order and stable link indices.
    if aimed.contains(&true) {
        order.sort_by_key(|&index| aimed[index]);
    }
    let commands = leader_order(commands, joints, &names_of_joints)?;
    let words: &[f64] = bytemuck::cast_slice(&instructions);
    let mut data = Vec::with_capacity(words.len() + commands.len() * 8);
    data.extend_from_slice(words);
    data.extend_from_slice(commands.as_flattened());
    let mut poses = vec![IDENTITY; links.len()];
    let mut fk = Forward::new(&data, links.len(), 0, joints.len(), 1.).ok_or("Invalid rig plan")?;
    let rest = vec![0.; joints.len()];
    fk.place(&rest, &mut poses, incline, IDENTITY);
    // The deck incline tilts colliders. Fixed detection zones stay in
    // the part frame, including a zone attached to a child link.
    let zone_poses =
        (incline != 0. && links.iter().any(|link| link.get("zone").is_some())).then(|| {
            let mut level = vec![IDENTITY; links.len()];
            fk.place(&rest, &mut level, 0., IDENTITY);
            level
        });
    Ok(Bindings {
        names: names_of_links,
        joints: names_of_joints,
        order,
        moving,
        poses,
        zone_poses,
        plan: bytemuck::cast_slice(&data).to_vec(),
        incline,
    })
}

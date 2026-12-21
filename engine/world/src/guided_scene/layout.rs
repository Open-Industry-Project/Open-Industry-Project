//! Build the input rows of the shared lane compiler and unpack its solver image.
//! Preserve the two words of each double, including signed zeros and infinities.
use serde_json::{Value, json};

pub(super) enum Layout {
    Guided(Value),
    Contact,
}

pub(super) fn solve(spec: &Value, ground_half: f64, ground_friction: f64) -> Option<Layout> {
    let belts = spec["belts"].as_array()?;
    let walls = spec["solids"].as_array()?;
    let eyes = spec["eyes"].as_array()?;
    let spawners = spec["spawners"].as_array()?;
    let sinks = spec["sinks"].as_array()?;
    let blades = spec["stops"].as_array()?;
    let stock = spec["authored"].as_array()?;
    let sources = spawners.len() + stock.len();
    let mut rows = vec![
        belts.len() as f64,
        walls.len() as f64,
        eyes.len() as f64,
        sinks.len() as f64,
        sources as f64,
        spawners.len() as f64,
        blades.len() as f64,
        ground_half,
        ground_friction,
    ];
    let mut owners = std::collections::HashMap::new();
    fn body(rows: &mut Vec<f64>, b: &Value) -> Option<()> {
        for field in ["x", "y", "z", "hx", "hy", "hz", "yaw", "friction"] {
            rows.push(b[field].as_f64()?);
        }
        Some(())
    }
    for (index, belt) in belts.iter().enumerate() {
        body(&mut rows, belt)?;
        let drive = &belt["drive"];
        let panels = belt["panels"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        rows.extend([
            drive["authored"].as_f64()? * drive["sign"].as_f64()?,
            panels.len() as f64,
        ]);
        for panel in panels {
            for field in ["x", "y", "hx", "hy", "c", "s"] {
                rows.push(panel[field].as_f64()?);
            }
        }
        owners.insert(belt["id"].as_str()?, index);
    }
    for wall in walls {
        body(&mut rows, wall)?;
        let owner = owners
            .get(wall["id"].as_str()?)
            .copied()
            .unwrap_or(belts.len());
        rows.extend([owner as f64, wall["pitch"].as_f64().unwrap_or_default()]);
    }
    for eye in eyes {
        for field in ["x", "y", "z", "dx", "dy", "dz", "range"] {
            rows.push(eye[field].as_f64()?);
        }
    }
    for sink in sinks {
        for field in ["cx", "cz", "hx", "hz", "cos", "sin"] {
            rows.push(sink["zone"][field].as_f64()?);
        }
    }
    for source in spawners.iter().chain(stock) {
        body(&mut rows, source)?;
        rows.push(source["mass"].as_f64()?);
    }

    for blade in blades {
        body(&mut rows, blade)?;
        rows.extend([
            blade["baseHx"].as_f64()?,
            blade["baseTop"].as_f64()?,
            blade["pos"][1].as_f64()?,
            blade["op"]["stroke"].as_f64()?,
        ]);
    }
    let image = oip_guided_layout::host::guided_layout(&rows);
    let mut data = image.iter().copied();
    if data.next()? != 0. {
        // A layout diagnostic selects contact physics. An unreadable image
        // must leave solver selection to the shared planner.
        return (image.len() == 2).then_some(Layout::Contact);
    }
    let lanes = data.next()? as usize;
    let hits = data.next()? as usize;
    let junctions = data.next()? as usize;
    let joins = data.next()? as usize;
    let bounds = data.next()? as usize;
    let outlets = data.next()? as usize;
    let stop_rows = data.next()? as usize;
    let stop_count = data.next()? as usize;
    let segments = data.next()? as usize;
    let ordered = data.next()? != 0.;
    let start = data.next()? as usize;
    let mut feeds = Vec::new();
    for _ in 0..lanes {
        let source = data.next()? as usize;
        let src = if source < spawners.len() {
            &spawners[source]
        } else {
            stock.get(source - spawners.len())?
        };
        let lane = data.next()? as usize;
        let sign = data.next()?;
        let count = data.next()? as usize;
        let sink_count = data.next()? as usize;
        let mut links = Vec::new();
        for _ in 0..count {
            links.push(json!({"at":data.next()?, "lane":data.next()? as usize, "sign":data.next()?, "mu":data.next()?}));
        }
        let mut outlets = Vec::new();
        for _ in 0..sink_count {
            outlets.push(data.next()? as usize);
        }
        feeds.push(
            json!({"id":src["id"],"y":src["y"],"lane":lane,"sign":sign,"joins":links,"sinks":outlets}),
        );
    }
    let mut placements = Vec::new();
    for _ in 0..sources {
        let lane = data.next()? as usize;
        placements.push(
            json!({"lane":lane, "s":data.next()?, "y":data.next()?, "sinks":feeds.get(lane)?["sinks"]}),
        );
    }
    let mut stops = Vec::new();
    let mut attachments = vec![Vec::new(); lanes];
    for _ in 0..stop_count {
        let lane = data.next()? as usize;
        let index = data.next()? as usize;
        attachments.get_mut(lane)?.push(index);
        stops.push(json!({"lane":lane, "index":index, "y":data.next()?}));
    }
    if !blades.is_empty() {
        for placement in &mut placements {
            placement["stops"] = json!(attachments.get(placement["lane"].as_u64()? as usize)?);
        }
    }
    let eye_lanes: Vec<_> = data.by_ref().take(eyes.len()).map(|v| v as i32).collect();
    let shared: Vec<_> = data
        .by_ref()
        .take(lanes)
        .enumerate()
        .filter_map(|(i, v)| (v != 0.).then_some(i))
        .collect();
    let mut poses = Vec::new();
    let mut inverse = Vec::new();
    if ordered {
        inverse.resize(stock.len(), 0);
        for i in 0..stock.len() {
            let slot = data.next()? as usize;
            *inverse.get_mut(slot)? = i;
            poses.push(slot);
        }
    }
    if image.len() - data.len() != start {
        return None;
    }
    let initial = data
        .flat_map(|v| {
            let bits = v.to_bits();
            [bits as u32, (bits >> 32) as u32]
        })
        .collect::<Vec<_>>();
    let mut layout = json!({"feeds":feeds,"placements":placements,"initial":initial,"bodies":initial.len()/2,
        "spawnCount":spawners.len(),"junctions":junctions,"joinCount":joins,"hits":hits,"bounds":bounds,
        "outlets":outlets,"stopRows":stop_rows,"segments":segments,"eyes":eyes.len(),"stops":stops,
        "eyeLane":eye_lanes,"shared":shared});
    if ordered {
        layout["order"] = json!({"poses":poses,"rows":inverse});
    }
    Some(Layout::Guided(layout))
}

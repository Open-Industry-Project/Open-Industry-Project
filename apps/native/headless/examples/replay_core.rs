//! Replay a linked Core API recording from stdin, including its project and
//! source edits. ProjectPlan::replay checks both hashes at each boundary.
use oip_world::Project;
use serde_json::{Value, json};
use std::{fs, io};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut log: Value = serde_json::from_reader(io::stdin().lock())?;
    let fields = log.as_object_mut().ok_or("Expected a recording")?;
    if fields.remove("backend").as_ref().and_then(Value::as_str) != Some("linked") {
        return Err("Expected a linked Core recording".into());
    }
    let project = fields.remove("project").ok_or("Missing project")?;
    let catalog = fs::read("engine/world/web/catalog.json")?;
    let bytes = serde_json::to_vec(&project)?;
    let plan = Project::from_bytes(&catalog, bytes, 1 << 28)?.bind(None)?;
    let run = plan.replay(log)?;
    let world = run.world();
    let mut tags = json!({});
    for (id, frame) in world.frames() {
        if !frame.tags.is_empty() {
            tags[id] = json!(frame.tags);
        }
    }
    println!(
        "{}",
        json!({"check":world.checkpoint()?, "scans":world.scans(), "tags":tags})
    );
    Ok(())
}

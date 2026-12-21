//! Run the same sorter as the SDK benchmark through the standalone project loader.
use oip_world::{Project, World};
use serde_json::json;
use std::{env, fs, path::Path, time::Instant};

#[allow(dead_code)]
#[path = "../../../../engine/world/tests/support/allocations.rs"]
mod allocations;
use allocations::ALLOCATIONS;

const WIDTH: usize = 10_000;
const WARM: usize = 100;
const STEPS: usize = 1_000;

fn open(file: &Path) -> Result<World, String> {
    if file.extension().is_some_and(|ext| ext == "oip") {
        let catalog = fs::read("engine/world/web/catalog.json").map_err(|e| e.to_string())?;
        let project = Project::open(&catalog, file)?.bind(None)?;
        World::from_plan(project.into_plan())
    } else {
        World::load(&fs::read(file).map_err(|e| e.to_string())?)
    }
}

fn verify(world: &World, tags: &[String], tick: usize) {
    let row = world.frames().find(|(id, _)| *id == "sorter").unwrap().1;
    let lane = if tick.is_multiple_of(3) {
        WIDTH - 1
    } else {
        tick * 13 % WIDTH
    };
    // Every previous high is blocked on the next scan. The last lane also resets the next scan.
    let active = tick % 3 != 1 && (tick.is_multiple_of(2) || lane >= 3356);
    assert_eq!(row.tags.len(), WIDTH);
    for (i, tag) in tags.iter().enumerate() {
        assert_eq!(
            row.tags[tag].as_bool(),
            Some(active && i == lane),
            "tick {tick} {tag}"
        );
    }
}

fn main() -> Result<(), String> {
    let file = env::args_os().nth(1).expect("expected .oip or .world.json");
    let check = env::args().nth(2).as_deref() == Some("--verify");
    let start = Instant::now();
    let mut world = open(Path::new(&file))?;
    let load_ms = start.elapsed().as_secs_f64() * 1000.;
    assert_eq!(world.hz(), 100);
    let names: Vec<_> = (0..WIDTH).map(|i| format!("Divert[{i}]")).collect();
    world.step()?;
    assert_eq!(world.scans(), 0);
    for tick in 0..WARM {
        world.step()?;
        if check || tick == WARM - 1 {
            verify(&world, &names, tick);
        }
    }
    let mut times = Vec::with_capacity(STEPS);
    let (physics, plc) = world.timings();
    ALLOCATIONS.with(|n| n.set(Some(0)));
    for i in 0..STEPS {
        let t = Instant::now();
        world.step()?;
        times.push(t.elapsed().as_secs_f64() * 1000.);
        if check {
            verify(&world, &names, WARM + i);
        }
    }
    let allocations = ALLOCATIONS.with(|n| n.take().unwrap());
    let (end_physics, end_plc) = world.timings();
    let scans = world.scans();
    assert_eq!(world.steps(), (WARM + STEPS + 1) as u64);
    assert_eq!(scans, (WARM + STEPS) as u64);
    verify(&world, &names, WARM + STEPS - 1);
    println!(
        "{}",
        json!({"loadMs":load_ms, "scans":scans, "steps":STEPS, "warmup":WARM,
        "physicsMs":(end_physics-physics).as_secs_f64()*1000.,
        "plcMs":(end_plc-plc).as_secs_f64()*1000., "allocations":allocations,
        "verified":check,"guided":world.is_guided(),"checkpoint":world.checkpoint()?,"times":times})
    );
    Ok(())
}

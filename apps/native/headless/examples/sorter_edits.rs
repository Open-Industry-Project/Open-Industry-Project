//! The controller and sorter come from scripts/verify-engine/benchSorterEdits.mjs.
use oip_world::{Project, World};
use serde_json::{Value, json};
use std::{fs, io, time::Instant};

#[allow(dead_code)]
#[path = "../../../../engine/world/tests/support/allocations.rs"]
mod allocations;
use allocations::ALLOCATIONS;

const WIDTH: usize = 10_000;
const WARM: usize = 4;
const SAMPLES: usize = 24;
const STEPS: usize = 2_000;

fn verify(world: &World, names: &[String], high: &[usize]) {
    let row = world.frames().find(|(id, _)| *id == "sorter").unwrap().1;
    assert_eq!(row.tags.len(), WIDTH);
    for (index, tag) in names.iter().enumerate() {
        assert_eq!(
            row.tags[tag].as_bool(),
            Some(high.contains(&index)),
            "{tag}"
        );
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let catalog = fs::read("engine/world/web/catalog.json")?;
    let bytes = io::read_to_string(io::stdin())?;
    let fixture: Value = serde_json::from_str(&bytes)?;
    let pkg = &fixture["packages"][0];
    let source = pkg["behavior"].as_str().unwrap();
    let plan = Project::from_bytes(&catalog, bytes.into_bytes(), 1 << 20)?.bind(None)?;
    let mut run = plan.start()?;
    assert_eq!(run.world().hz(), 100);
    assert!(!run.world().is_guided());
    assert_eq!(run.world().outputs().len(), 2 * WIDTH + 2);
    let names: Vec<_> = (0..WIDTH).map(|i| format!("Divert[{i}]")).collect();
    run.step(1)?;
    assert_eq!(run.world().scans(), 0);
    let mut edits = Vec::with_capacity(SAMPLES);
    for offset in 1..=WARM + SAMPLES {
        // Reset, then select the last lane with the previous offset.
        run.step(2)?;
        verify(run.world(), &names, &[WIDTH - 1]);
        let scans = run.world().scans();
        let step = run.world().steps();
        let (physics, plc) = run.world().timings();
        let start = Instant::now();
        let text = source.replace("lane + 0", &format!("lane + {offset}"));
        run.input(json!({"type":"reloadPackage","pkg":{"id":pkg["id"],"behavior":text}}))?;
        let installed = start.elapsed();
        run.step(1)?;
        let stepped = start.elapsed();
        assert_eq!(run.world().steps(), step + 1);
        assert_eq!(run.world().scans(), scans + 1);
        assert_eq!(run.world().outputs()["Lane"].as_f64(), Some(0.));
        verify(run.world(), &names, &[WIDTH - 1, offset]);
        let verified = start.elapsed();
        if offset > WARM {
            let (end_physics, end_plc) = run.world().timings();
            edits.push(
                [
                    installed,
                    stepped - installed,
                    verified - stepped,
                    verified,
                    end_plc - plc,
                    end_physics - physics,
                ]
                .map(|t| t.as_secs_f64() * 1000.),
            );
        }
    }
    let checkpoint = run.world().checkpoint()?;
    let replay = run.checkpoint()?.restore()?;
    assert_eq!(replay.world().checkpoint()?, checkpoint);
    verify(replay.world(), &names, &[WIDTH - 1, WARM + SAMPLES]);
    drop(replay);

    let mut steady = Vec::with_capacity(STEPS);
    ALLOCATIONS.with(|n| n.set(Some(0)));
    for _ in 0..STEPS {
        let start = Instant::now();
        run.step(1)?;
        steady.push(start.elapsed().as_secs_f64() * 1000.);
    }
    let allocations = ALLOCATIONS.with(|n| n.take().unwrap());
    assert_eq!(allocations, 0, "steady simulation steps allocated");
    assert_eq!(run.world().scans(), (3 * (WARM + SAMPLES) + STEPS) as u64);
    // The PLC decrements Lane once per three scans while the offset stays fixed.
    verify(run.world(), &names, &[WIDTH - 1 - STEPS / 3]);
    println!(
        "{}",
        json!({"warmup":WARM,"edits":edits,"checkpoint":checkpoint,
        "steady":steady,"allocations":allocations,"end":run.world().checkpoint()?})
    );
    Ok(())
}

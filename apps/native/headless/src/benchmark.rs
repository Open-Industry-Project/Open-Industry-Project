//! Measure a loaded project in fixed-size batches. Both platforms keep one
//! instance alive between batches. Hashing is outside the measured interval.
use oip_world::ProjectPlan;
use serde_json::json;
use std::time::Instant;

pub fn run(project: ProjectPlan, batches: u32, count: Option<u64>) -> Result<(), String> {
    let mut run = project.start()?;
    let hz = u64::from(run.world().hz());
    let steps = count.unwrap_or(hz);
    if steps == 0
        || !(1..=1000).contains(&batches)
        || steps > (9_007_199_254_740_991 - hz) / u64::from(batches)
    {
        return Err("expected 1 to 1000 batches of positive whole steps".into());
    }
    run.step(hz)?;
    let mut samples = Vec::with_capacity(batches as usize);
    for _ in 0..batches {
        let (before_physics, before_plc) = run.world().timings();
        let start = Instant::now();
        run.step(steps)?;
        let micros = start.elapsed().as_secs_f64() * 1e6 / steps as f64;
        let world = run.world();
        let (physics, plc) = world.timings();
        samples.push(json!({
            "usPerStep":micros,
            "physicsUs":(physics-before_physics).as_secs_f64()*1e6 / steps as f64,
            "plcUs":(plc-before_plc).as_secs_f64()*1e6 / steps as f64,
            "scans":world.scans(), "products":world.products(),
            "checkpoint":world.checkpoint()?,
        }));
    }
    println!(
        "{}",
        json!({"hz":hz,"warmup":hz,"steps":steps,"samples":samples})
    );
    Ok(())
}

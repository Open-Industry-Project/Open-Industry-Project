use oip_world::{Project, ProjectPlan, World};
mod benchmark;
mod program;
#[path = "../../src/ring.rs"]
mod ring;
mod suite;
mod worker;
#[path = "../../src/world_motion.rs"]
mod world_motion;
use serde_json::{Value, json};
use std::{env, fs, path::PathBuf, process::ExitCode, time::Instant};

const CATALOG: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/factory.json"));

enum Action {
    Use(String),
    Input(String, Value),
}

impl Action {
    fn parse(flag: &str, s: &str) -> Result<(u64, Self), String> {
        let (at, field) = s
            .split_once(':')
            .ok_or("expected STEP:PART or STEP:TAG=VALUE")?;
        let step = at.parse::<u64>().map_err(|_| "invalid action step")?;
        let action = if flag == "--use" {
            Self::Use(field.to_string())
        } else {
            let (name, value) = field.split_once('=').ok_or("expected STEP:TAG=VALUE")?;
            Self::Input(
                name.into(),
                serde_json::from_str(value).map_err(|e| format!("invalid input value: {e}"))?,
            )
        };
        Ok((step, action))
    }
}

fn run() -> Result<(), String> {
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--program-worker")) {
        return program::run();
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--plc-probe")) {
        return program::probe::run();
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--worker")) {
        return worker::run();
    }
    let mut args = env::args_os().skip(1);
    let mut path = None;
    let mut project = None;
    let mut validate = false;
    let mut suite = suite::Suite::default();
    let mut program = None;
    let mut count = None;
    let mut benchmark = None;
    let mut sequence = None;
    let mut state = None;
    let mut watch = Vec::new();
    let mut actions = Vec::new();
    while let Some(flag) = args.next() {
        let flag = flag.to_str().ok_or("invalid option")?;
        let mut arg = || {
            args.next()
                .ok_or_else(|| format!("missing argument for {flag}"))
        };
        match flag {
            "--project" | "--validate-project" | "--test-project" => {
                if project.is_some() {
                    return Err("expected a single project".into());
                }
                project = Some(PathBuf::from(arg()?));
                validate = flag == "--validate-project";
                suite.project = flag == "--test-project";
            }
            "--test" => suite.test = Some(PathBuf::from(arg()?)),
            "--sample-part" => sequence = Some(PathBuf::from(arg()?)),
            "--experiment" => suite.experiment = Some(PathBuf::from(arg()?)),
            "--case" => {
                suite.case = Some(
                    arg()?
                        .to_string_lossy()
                        .parse()
                        .map_err(|_| "expected numeric case")?,
                )
            }
            "--world" => path = Some(PathBuf::from(arg()?)),
            "--program" => program = Some(PathBuf::from(arg()?)),
            "--benchmark" => {
                benchmark = Some(
                    arg()?
                        .to_string_lossy()
                        .parse::<u32>()
                        .map_err(|_| "expected a benchmark sample count")?,
                );
            }
            "--steps" => {
                count = Some(
                    arg()?
                        .to_string_lossy()
                        .parse::<u64>()
                        .map_err(|_| "invalid step count")?,
                )
            }
            "--state" => state = Some(PathBuf::from(arg()?)),
            "--watch" => {
                let name = arg()?.into_string().map_err(|_| "invalid watch name")?;
                if name.trim().is_empty() {
                    return Err("expected a PLC variable after --watch".into());
                }
                watch.push(name);
            }
            "--use" | "--input" => actions.push(Action::parse(
                flag,
                arg()?.to_str().ok_or("invalid action")?,
            )?),
            "--help" | "-h" => {
                println!(
                    "oip-headless [--world FILE | --project PATH] [--program FILE.st] [--steps N] [--use STEP:PART] [--input STEP:TAG=VALUE] [--watch NAME]... [--state FILE]\noip-headless --project PATH --benchmark SAMPLES [--steps N] [--program FILE.st]\noip-headless --project PATH --sample-part INTERVALS.json\noip-headless --validate-project PATH\noip-headless --test-project PATH [--case N | --test FILE] [--experiment VARIANTS.json]\noip-headless --world FILE --test FILE [--experiment VARIANTS.json]"
                );
                return Ok(());
            }
            _ => return Err(format!("unknown option {flag}")),
        }
    }
    if let Some(sequence) = sequence {
        if validate
            || suite.requested()
            || program.is_some()
            || path.is_some()
            || count.is_some()
            || benchmark.is_some()
            || state.is_some()
            || !actions.is_empty()
            || !watch.is_empty()
        {
            return Err("part intervals provide their own inputs and step counts".into());
        }
        let document = Project::open(CATALOG, project.ok_or("--sample-part requires --project")?)?;
        let samples = document
            .component_sequence_file(&sequence)?
            .ok_or("This part sequence requires the script-capable host")?;
        println!("{samples}");
        return Ok(());
    }
    if benchmark.is_some()
        && (project.is_none()
            || validate
            || suite.requested()
            || state.is_some()
            || !actions.is_empty()
            || !watch.is_empty())
    {
        return Err("--benchmark requires --project with optional --steps and --program".into());
    }
    if suite.requested()
        && (validate
            || count.is_some()
            || state.is_some()
            || !actions.is_empty()
            || !watch.is_empty())
    {
        return Err("tests use their own duration, schedule and checks".into());
    }
    let started = Instant::now();
    let source = program
        .map(|p| fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display())))
        .transpose()?;
    let mut world = if let Some(project) = project {
        if path.is_some() {
            return Err("choose --project or --world".into());
        }
        let document = Project::open(CATALOG, &project)?;
        if validate {
            if count.is_some()
                || source.is_some()
                || state.is_some()
                || !actions.is_empty()
                || !watch.is_empty()
            {
                return Err("validation does not take simulation arguments".into());
            }
            println!("{}", document.summary());
            return Ok(());
        }
        let project = document.bind(source)?;
        if let Some(n) = benchmark {
            return benchmark::run(project, n, count);
        }
        if suite.requested() {
            return suite.run(project);
        }
        World::from_plan(project.into_plan())?
    } else {
        let external = path
            .map(|p| fs::read(&p).map_err(|e| format!("{}: {e}", p.display())))
            .transpose()?;
        let Some(plan) = external
            .as_deref()
            .or(cfg!(embedded_world).then_some(CATALOG))
        else {
            return Err(
                "supply --world FILE or run npm run native:headless:build to embed the demo".into(),
            );
        };
        if suite.requested() {
            if source.is_some() {
                return Err("use --project with --program for test overrides".into());
            }
            let plan = serde_json::from_slice(plan).map_err(|e| format!("invalid world: {e}"))?;
            return suite.run(ProjectPlan::from_plan(plan));
        }
        World::with_program(plan, source.as_deref())?
    };
    let loaded = started.elapsed();
    let hz = u64::from(world.hz());
    let steps = count.unwrap_or(90 * hz);
    if steps == 0 || actions.iter().any(|(at, _)| *at == 0 || *at > steps) {
        return Err("expected positive step numbers within the run".into());
    }
    actions.sort_by_key(|(at, _)| *at);
    let mut pending = actions.into_iter().peekable();
    let mut checks = Vec::new();
    let mut step_time = std::time::Duration::ZERO;
    for step in 1..=steps {
        while let Some((_, action)) = pending.next_if(|(at, _)| *at == step) {
            match action {
                Action::Use(id) => world.use_part(&id)?,
                Action::Input(name, value) => world.input(&name, value)?,
            }
        }
        let before = Instant::now();
        world.step().map_err(|e| format!("step {step}: {e}"))?;
        step_time += before.elapsed();
        if world.guided_exit() {
            return Err(format!(
                "step {step} requires a transfer to general contact physics"
            ));
        }
        if step % hz == 0 || step == steps {
            checks.push(world.checkpoint()?);
        }
    }
    let elapsed = started.elapsed() - loaded;
    let mut values = serde_json::Map::new();
    for name in watch {
        let value = world
            .plc_watch(&name)
            .ok_or_else(|| format!("no PLC value for --watch {name}"))?;
        values.insert(name, value);
    }
    if let Some(p) = state {
        fs::write(
            p,
            serde_json::to_vec(&world.state()?).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
    }
    let (physics, plc) = world.timings();
    let ms = |d: std::time::Duration| d.as_secs_f64() * 1000.;
    let mut summary = json!({
        "steps":steps,"hz":hz,"scans":world.scans(),"products":world.products(),
        "loadMs":ms(loaded),"runMs":ms(elapsed),"elapsedMs":ms(loaded + elapsed),
        "totalMs":ms(step_time.saturating_sub(plc)),"plcTotalMs":ms(plc),
        "nativePhysicsMs":ms(physics),"nativePlcScans":world.scans(),
        "nativePlcBodies":world.plc_batches().2,
        "nativeSteps":if world.is_guided(){world.guided_steps()}else{steps},
        "nativeGuidedSteps":world.guided_steps(),
        "physics":if world.is_guided(){"industrial"}else{"rust"},
        "end":steps,"finalWorld":checks.last().unwrap()["world"],
        "finalPlc":checks.last().unwrap()["plc"],"checks":checks
    });
    if !values.is_empty() {
        summary["watch"] = Value::Object(values);
    }
    println!("{summary}");
    Ok(())
}
#[test]
fn embedded_catalog_binds_a_saved_project() {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../examples/projects/jam-detect");
    let plan = Project::open(CATALOG, path).unwrap().bind(None).unwrap();
    let mut instance = plan.start().unwrap();
    instance.step(2).unwrap();
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("oip-headless: {e}");
            ExitCode::FAILURE
        }
    }
}

//! Compile Structured Text and scan at the configured period or 10 ms by default.
//! cargo run --release --example scan_st -- controller.st 100
use oip_plc_compiler::{Compiler, Image, Scalar};
use oip_plc_host::Program;
use oip_runtime::plc::{Scheduler, TaskTimeline};
use std::{env, fs, path::PathBuf};
use wasmtime::{Result, ensure, format_err};

const PERIOD_NS: f64 = 10_000_000.;

fn compile(text: &str) -> Result<Image> {
    let source: Vec<_> = text.trim_start_matches('\u{feff}').encode_utf16().collect();
    Compiler::default().compile(&source).ok_or_else(|| {
        if let Some(error) = oip_plc_compiler::diagnose(&source).first() {
            return format_err!("{}:{}: {}",error.line,error.column,error.message);
        }
        format_err!("Cannot compile this source directly. Check it in the editor for diagnostics or features requiring the full compiler.")
    })
}

fn run(image: &Image, scans: u32) -> Result<Program> {
    let mut program = Program::load(image)?;
    if let Some(schedule) = &image.schedule {
        let mut rows = Vec::new();
        // The common tick must also divide tasks with fractional milliseconds.
        let mut period_ns = 0u64;
        for t in &schedule.tasks {
            let mut interval_ns = (t.interval_ms * 1_000_000.).round() as u64;
            while interval_ns != 0 {
                (period_ns, interval_ns) = (interval_ns, period_ns % interval_ns);
            }
            rows.extend([
                f64::from(u8::from(t.interval_ms == 0.)),
                t.interval_ms / 1000.,
                f64::from(t.priority),
                f64::from(u8::from(t.trigger.is_some())),
            ]);
        }
        if schedule.instances.iter().any(|p| p.task.is_none()) {
            rows.extend([2., 0., f64::INFINITY, 0.]);
        }
        let dt = if period_ns == 0 {
            PERIOD_NS
        } else {
            period_ns as f64
        } / 1e9;
        let mut scheduler = Scheduler::new(dt, 8).map_err(|e| format_err!("{e}"))?;
        scheduler.configure(&rows).map_err(|e| format_err!("{e}"))?;
        let kinds = rows
            .as_chunks::<4>()
            .0
            .iter()
            .map(|&[kind, _, _, edge]| {
                if edge == 0. {
                    0
                } else if kind == 0. {
                    2
                } else {
                    1
                }
            })
            .collect::<Vec<_>>();
        let mut timeline = TaskTimeline::new(&kinds).map_err(|e| format_err!("{e}"))?;
        for _ in 0..scans {
            scheduler.advance(dt, |task, delta, release, _| -> Result<bool> {
                let index = task as usize;
                let high = schedule
                    .tasks
                    .get(index)
                    .and_then(|t| t.trigger.as_ref())
                    .is_some_and(|trigger| program.arena()[trigger.offset as usize] != 0);
                let Some(now) = timeline.release(index, delta, release, high) else {
                    return Ok(false);
                };
                program.scan_task(now, task)?;
                Ok(true)
            })?;
        }
    } else {
        let mut now = 0.;
        for _ in 0..scans {
            now = TaskTimeline::advance_ns(now, PERIOD_NS / 1e9);
            program.scan(now)?;
        }
    }
    Ok(program)
}

fn display(ty: Scalar, cell: &[u8]) -> Option<String> {
    use Scalar::*;
    Some(match ty {
        Bool => if *cell.first()? == 0 { "FALSE" } else { "TRUE" }.into(),
        Sint => i8::from_le_bytes(*cell.first_chunk()?).to_string(),
        Usint | Byte => cell.first()?.to_string(),
        Int => i16::from_le_bytes(*cell.first_chunk()?).to_string(),
        Uint | Word => u16::from_le_bytes(*cell.first_chunk()?).to_string(),
        Dint => i32::from_le_bytes(*cell.first_chunk()?).to_string(),
        Lint => i64::from_le_bytes(*cell.first_chunk()?).to_string(),
        Ulint | Lword => u64::from_le_bytes(*cell.first_chunk()?).to_string(),
        Udint | Dword => u32::from_le_bytes(*cell.first_chunk()?).to_string(),
        Real => f32::from_le_bytes(*cell.first_chunk()?).to_string(),
        String | Wstring | Ustring | Char | Wchar | Uchar => {
            let n = usize::from(u16::from_le_bytes(*cell.first_chunk()?));
            let units = cell
                .get(2..2 + n * 2)?
                .as_chunks::<2>()
                .0
                .iter()
                .copied()
                .map(u16::from_le_bytes)
                .collect::<Vec<_>>();
            std::string::String::from_utf16_lossy(&units)
        }
        Lreal | Date | Tod | Dt => f64::from_le_bytes(*cell.first_chunk()?).to_string(),
        Time => format!("{} ms", f64::from_le_bytes(*cell.first_chunk()?)),
        _ => return None,
    })
}

fn main() -> Result<()> {
    const USAGE: &str = "Usage: scan_st <source.st> [scan-count]";
    let mut args = env::args_os().skip(1);
    let path = PathBuf::from(args.next().ok_or_else(|| format_err!("{USAGE}"))?);
    let scans = match args.next() {
        Some(n) => n
            .to_str()
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| format_err!("{USAGE}"))?,
        None => 1,
    };
    ensure!(args.next().is_none(), "{USAGE}");
    let text = fs::read_to_string(&path).map_err(|e| format_err!("{}: {e}", path.display()))?;
    let image = compile(&text)?;
    let program = run(&image, scans)?;
    let print = |prefix: &str, base: u32, fields: &[oip_plc_compiler::Field]| -> Result<()> {
        for field in fields {
            if field.hidden && field.location.is_none() {
                continue;
            }
            if let Some(ty) = field.scalar {
                let offset = (base + field.offset) as usize;
                let value = display(ty, &program.arena()[offset..])
                    .ok_or_else(|| format_err!("Cannot read {}", field.name))?;
                println!("{prefix}{} = {value}", field.name);
            }
        }
        Ok(())
    };
    print("", 8, &image.globals.fields)?;
    if let Some(schedule) = &image.schedule {
        for instance in &schedule.instances {
            let def = std::iter::once(&image.main)
                .chain(&image.others)
                .nth(instance.program)
                .unwrap();
            print(&format!("{}.", instance.name), instance.base, &def.fields)?;
        }
    } else {
        print("", image.base, &image.main.fields)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address(image: &Image, name: &str) -> usize {
        let field = image.main.fields.iter().find(|f| f.name == name).unwrap();
        (image.base + field.offset) as usize
    }

    #[test]
    fn initialization_and_scans_share_the_typed_arena() -> Result<()> {
        let image = compile(
            "VAR count: DINT := -3; done: BOOL; x: REAL := 1.5; END_VAR
            count := count + 2;
            done := count >= 0;
            x := x + 0.5;",
        )?;
        let untouched = run(&image, 0)?;
        assert_eq!(&untouched.arena()[..image.initial.len()], image.initial);
        let scanned = run(&image, 3)?;
        let start = image.base as usize;
        assert_eq!(scanned.arena()[start..start + 4], 3i32.to_le_bytes());
        assert_eq!(scanned.arena()[start + 4], 1);
        assert_eq!(scanned.arena()[start + 8..start + 12], 3f32.to_le_bytes());
        assert_eq!(&untouched.arena()[..image.initial.len()], image.initial);
        Ok(())
    }

    #[test]
    fn periodic_outputs_precede_triggered_programs_and_inputs_are_copied_on_release() -> Result<()>
    {
        let image = compile("PROGRAM Clock VAR_OUTPUT high:BOOL; END_VAR high:=NOT high; END_PROGRAM
            PROGRAM Counter VAR_INPUT amount:INT; END_VAR VAR_OUTPUT n:INT; END_VAR n:=n+amount; END_PROGRAM
            CONFIGURATION Cell VAR_GLOBAL total:INT; END_VAR
            TASK T(INTERVAL:=T#10ms,PRIORITY:=0);
            TASK EventTask(SINGLE:=A.high, PRIORITY:=1);
            PROGRAM A WITH T:Clock; PROGRAM B WITH EventTask:Counter(amount:=3,n=>total); END_CONFIGURATION")?;
        let p = run(&image, 5)?;
        assert_eq!(&p.arena()[8..10], &9i16.to_le_bytes());
        Ok(())
    }

    #[test]
    fn task_dispatch_guards_copies_and_runs_blocks_after_their_program() -> Result<()> {
        let source = "TYPE Percent : INT(0..100); END_TYPE
            FUNCTION_BLOCK Count VAR_OUTPUT n:INT; END_VAR n:=n+1; END_FUNCTION_BLOCK
            PROGRAM Worker VAR counter:Count; END_VAR VAR_INPUT add:Percent; END_VAR
              VAR_OUTPUT seen:INT; END_VAR seen:=counter.n+add; END_PROGRAM
            CONFIGURATION C VAR_GLOBAL stepSize:INT:=3; result:Percent; END_VAR
              TASK T(INTERVAL:=T#10ms,PRIORITY:=0);
              PROGRAM A WITH T:Worker(counter WITH T,add:=stepSize,seen=>result);
            END_CONFIGURATION";
        let image = compile(source)?;
        assert!(image.task_module().is_some());
        assert_eq!(&run(&image, 4)?.arena()[10..12], &6i16.to_le_bytes());
        for (value, count) in [("101", 1), ("100", 2)] {
            let image = compile(&source.replace(":=3", &format!(":={value}")))?;
            let err = run(&image, count).err().expect("expected range fault");
            assert!(
                err.to_string().contains("outside the declared subrange"),
                "{err}"
            );
        }
        Ok(())
    }

    #[test]
    fn recursive_method_frames_restore_locals_and_guard_depth() -> Result<()> {
        let factorial = "FUNCTION_BLOCK F
          METHOD Fact : DINT VAR_INPUT n:DINT; END_VAR VAR mine:DINT; END_VAR
            mine:=n;
            IF n<=1 THEN Fact:=1; RETURN; END_IF;
            Fact:=Fact(n:=n-1)*mine;
          END_METHOD
        END_FUNCTION_BLOCK VAR f:F; r:DINT; END_VAR r:=f.Fact(n:=10);";
        let image = compile(factorial)?;
        let start = address(&image, "r");
        let p = run(&image, 2)?;
        assert_eq!(&p.arena()[start..start + 4], &3628800i32.to_le_bytes());
        let depth = factorial.replace("*mine", "+1");
        let image = compile(&depth.replace("n:=10", "n:=64"))?;
        let start = address(&image, "r");
        assert_eq!(
            &run(&image, 1)?.arena()[start..start + 4],
            &64i32.to_le_bytes()
        );
        let excessive = compile(&depth.replace("n:=10", "n:=65"))?;
        let err = run(&excessive, 1).err().expect("expected a depth fault");
        assert!(err.to_string().contains("nested deeper than 64"), "{err}");
        Ok(())
    }

    #[test]
    fn native_scan_reports_the_controller_fault() -> Result<()> {
        for (source, expected) in [
            (
                "VAR a:ARRAY[0..2] OF INT; i:INT := -1; END_VAR a[i]:=2;",
                "array index -1 out of bounds",
            ),
            (
                "VAR t:TOD:=TOD#23:59:59; END_VAR t:=t+T#1s;",
                "past midnight",
            ),
            ("VAR x:INT; y:INT; END_VAR x:=1/y;", "division by zero"),
            (
                "VAR x:TIME; y:INT; END_VAR x:=DIV(T#1s,y);",
                "division by zero",
            ),
            ("VAR x:INT; END_VAR ASSERT(IN:=x > 0);", "ASSERT failed"),
        ] {
            let image = compile(source)?;
            let err = run(&image, 1).err().expect("expected failed scan");
            assert!(err.to_string().contains(expected), "{err}");
        }
        Ok(())
    }

    #[test]
    fn a_configured_task_uses_its_own_period() -> Result<()> {
        let image = compile(
            "PROGRAM Conveyor VAR delay:TON; ready:BOOL; END_VAR
             delay(IN:=TRUE, PT:=T#50ms, Q=>ready); END_PROGRAM
             CONFIGURATION Config0 RESOURCE Res0 ON PLC
               TASK Fast(INTERVAL := T#25ms, PRIORITY := 3);
               PROGRAM Main WITH fast : conveyor;
             END_RESOURCE END_CONFIGURATION",
        )?;
        let schedule = image.schedule.as_ref().unwrap();
        assert_eq!(schedule.instances[0].name, "Main");
        assert_eq!(schedule.tasks[0].name, "Fast");
        assert_eq!(schedule.tasks[0].priority, 3);
        let ready = address(&image, "ready");
        assert_eq!(run(&image, 2)?.arena()[ready], 0);
        assert_eq!(run(&image, 3)?.arena()[ready], 1);
        Ok(())
    }

    #[test]
    fn a_shared_program_runs_on_separate_clocks_and_in_priority_order() -> Result<()> {
        let image = compile(
            "PROGRAM Producer VAR_EXTERNAL n : INT; END_VAR n:=n+1; END_PROGRAM
             PROGRAM Reader VAR_EXTERNAL n : INT; END_VAR
              VAR seen, ticks : INT; END_VAR seen:=n; ticks:=ticks+1; END_PROGRAM
             CONFIGURATION C VAR_GLOBAL n : INT; END_VAR RESOURCE R ON PLC
              TASK Slow(INTERVAL := T#30ms, PRIORITY := 4);
              TASK Fast(INTERVAL := T#10ms, PRIORITY := 1);
              PROGRAM A WITH Slow : Reader;
              PROGRAM B WITH Fast : Producer;
              PROGRAM D : Reader;
             END_RESOURCE END_CONFIGURATION",
        )?;
        let p = run(&image, 7)?;
        let entries = &image.schedule.as_ref().unwrap().instances;
        for (index, values) in [(0, [6, 0, 2, 0]), (2, [7, 0, 7, 0])] {
            let base = entries[index].base as usize;
            assert_eq!(p.arena()[base..base + 4], values);
        }
        Ok(())
    }

    #[test]
    fn two_instances_keep_independent_state() -> Result<()> {
        let image = compile(
            "VAR_GLOBAL stride: DINT := 5; END_VAR
            FUNCTION_BLOCK Add
              VAR_INPUT amount: DINT; END_VAR
              VAR_OUTPUT count: DINT; END_VAR
              count := count + amount;
            END_FUNCTION_BLOCK
            PROGRAM Line
              VAR a, b: Add; END_VAR
              VAR_OUTPUT total: DINT; END_VAR
              a(amount := stride);
              b(amount := 1);
              total := a.count + b.count;
            END_PROGRAM",
        )?;
        let program = run(&image, 7)?;
        let total = &image.main.fields[2];
        let address = (image.base + total.offset) as usize;
        assert_eq!(
            display(total.scalar.unwrap(), &program.arena()[address..]).as_deref(),
            Some("42")
        );
        Ok(())
    }

    #[test]
    fn shipped_carton_programs_complete_a_transfer() -> Result<()> {
        let sender = compile(include_str!("../../../examples/machines/StageCarton.st"))?;
        let receiver = compile(include_str!("../../../examples/machines/ReceiveCarton.st"))?;
        let mut a = run(&sender, 1)?;
        let mut b = run(&receiver, 1)?;
        assert_eq!(a.arena()[address(&sender, "Feed")], 1);
        a.arena_mut()[address(&sender, "StageEye")] = 1;
        a.arena_mut()[address(&sender, "ReadyToReceive")] =
            b.arena()[address(&receiver, "ReadyToReceive")];
        a.scan(2. * PERIOD_NS)?;
        for port in ["ProductAvailable", "TransferRequest"] {
            b.arena_mut()[address(&receiver, port)] = a.arena()[address(&sender, port)];
        }
        b.scan(2. * PERIOD_NS)?;
        assert_eq!(b.arena()[address(&receiver, "Busy")], 1);
        a.arena_mut()[address(&sender, "TransferAccepted")] =
            b.arena()[address(&receiver, "TransferAccepted")];
        a.scan(3. * PERIOD_NS)?;
        a.arena_mut()[address(&sender, "StageEye")] = 0;
        a.scan(4. * PERIOD_NS)?;
        let count = address(&sender, "Released");
        assert_eq!(a.arena()[count..count + 4], 1i32.to_le_bytes());
        Ok(())
    }

    #[test]
    fn timer_clock_is_in_nanoseconds_and_preset_is_in_milliseconds() -> Result<()> {
        let image = compile(
            "VAR t: TON; preset: TIME := T#0.025s; elapsed: TIME; done: BOOL; END_VAR
             t(IN := TRUE, PT := preset, ET => elapsed, Q => done);",
        )?;
        let elapsed = address(&image, "elapsed");
        let done = address(&image, "done");
        let mut program = run(&image, 3)?;
        assert_eq!(program.arena()[done], 0);
        assert_eq!(program.arena()[elapsed..elapsed + 8], 20f64.to_le_bytes());
        program.scan(4. * PERIOD_NS)?;
        assert_eq!(program.arena()[done], 1);
        assert_eq!(program.arena()[elapsed..elapsed + 8], 25f64.to_le_bytes());
        Ok(())
    }

    #[test]
    fn shipped_motor_fault_trips_after_the_full_feedback_delay() -> Result<()> {
        let image = compile(include_str!(
            "../../../examples/projects/start-stop-motor/plc/program.st"
        ))?;
        let mut motor = run(&image, 0)?;
        let start = address(&image, "Start");
        let running = address(&image, "Run");
        let fault = address(&image, "MotorFault");
        motor.arena_mut()[start] = 1;
        motor.scan(PERIOD_NS)?;
        motor.arena_mut()[start] = 0;
        // Scan 2 first observes the command, so scan 52 reaches 500 ms.
        for scan in 2..=51 {
            motor.scan(f64::from(scan) * PERIOD_NS)?;
        }
        assert_eq!(motor.arena()[fault], 0);
        assert_eq!(motor.arena()[running], 1);
        motor.scan(52. * PERIOD_NS)?;
        assert_eq!(motor.arena()[fault], 1);
        assert_eq!(motor.arena()[running], 0);
        Ok(())
    }

    #[test]
    fn incomplete_source_cannot_be_scanned() {
        assert!(compile("VAR x : INT; END_VAR x := 3; x := ;").is_err());
    }
}

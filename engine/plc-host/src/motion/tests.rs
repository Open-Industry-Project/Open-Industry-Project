use super::*;
use crate::{Modules, Program};
use oip_plc_compiler::Compiler;

#[test]
fn axis_record_rejects_unaligned_and_out_of_range_addresses() {
    let motion = Motion::default();
    let mut arena = [0x77; 64];
    for address in [0, 9, 24, u32::MAX] {
        assert!(
            motion
                .call(&mut arena, address, 0., Input::default(), Limits::default())
                .is_err()
        );
    }
    assert_eq!(arena, [0x77; 64]);
}

#[test]
fn compiled_axis_runs_in_wasmtime_and_rewinds_across_force_variants() -> Result<()> {
    let src="VAR pos,vel:LREAL; finished,running:BOOL;
        ax:AXIS_REF; power:MC_Power; drive:MC_MoveAbsolute; END_VAR
        power(Axis:=ax,Enable:=TRUE);
        drive(Axis:=ax,Execute:=power.Status,Position:=5,Velocity:=20,Acceleration:=100,Deceleration:=100);
        pos:=ax.SetPosition; vel:=ax.SetVelocity; finished:=drive.Done; running:=drive.Active;";
    let image = Compiler::default()
        .compile(&src.encode_utf16().collect::<Vec<_>>())
        .expect("compiled motion block");
    let load = || -> Result<Program> {
        let mut program = Program::live(Modules {
            main: &image.main.module,
            blocks: image
                .blocks
                .iter()
                .enumerate()
                .map(|(i, b)| (i as u32, b.module.as_ref()))
                .collect(),
            base: image.base as i32,
            frame: 0,
            memory_bytes: 65536,
        })?;
        program.store.set_fuel(1_000_000)?;
        program.arena_mut()[..image.initial.len()].copy_from_slice(&image.initial);
        Ok(program)
    };
    let output = |program: &Program| {
        let at = |index: usize| {
            &program.arena()[image.base as usize + image.main.fields[index].offset as usize..]
        };
        let read = |index| f64::from_le_bytes(at(index)[..8].try_into().unwrap());
        (read(0), read(1), at(2)[0], at(3)[0])
    };
    let mut normal = load()?;
    let mut held = load()?;
    held.share_motion(&normal);
    normal.scan(1.)?;
    assert_eq!(output(&normal), (0., 0., 0, 1));
    held.arena_mut().copy_from_slice(normal.arena());
    held.scan(100_000_001.)?;
    assert_eq!(output(&held), (0.5, 10., 0, 1));
    let checkpoint = held.capture_motion();
    normal.arena_mut().copy_from_slice(held.arena());
    normal.scan(1_000_000_001.)?;
    assert_eq!(output(&normal), (5., 0., 1, 0));
    normal.restore_motion(&checkpoint)?;
    held.scan(200_000_001.)?;
    assert_eq!(output(&held), (2., 20., 0, 1));
    normal.reset_motion();
    held.arena_mut()[..image.initial.len()].copy_from_slice(&image.initial);
    held.scan(1_100_000_001.)?;
    assert_eq!(output(&held), (0., 0., 0, 1));
    Ok(())
}

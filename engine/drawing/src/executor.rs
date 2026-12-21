use crate::{Command, MAX_COMMAND_ARGS, MAX_STEPS, Op, exact, math, mesh::Error, stored};

// The offset of an index outside its array. No array is this long, so it stays
// negative when the offset of an outer or an inner index is added.
const OUTSIDE: f64 = -65_536.;

/// The placement header holds pitch and both seam flags, followed by registers.
/// After an error `pc` is the instruction that failed.
pub(crate) fn run(
    pc: &mut usize,
    state: &mut [f64],
    code: &[u32],
    commands: &[u32],
    grid: &[f64],
    mut emit: impl FnMut(Command, f64, &[f64], &mut u32) -> Result<(), Error>,
) -> Result<(), Error> {
    let [pitch, head, tail, regs @ ..] = state else {
        return Err(Error::Invalid);
    };
    let (grid, extra) = grid.as_chunks::<3>();
    let (instructions, rest) = code.as_chunks::<5>();
    if !extra.is_empty() || !rest.is_empty() {
        return Err(Error::Invalid);
    }
    let mut values = Vec::new();
    let mut fuel = MAX_STEPS;
    while let Some(&[op, dst, a, b, c]) = instructions.get(*pc) {
        if fuel == 0 {
            return Err(Error::Steps);
        }
        fuel -= 1;
        let op = Op::decode(op).ok_or(Error::Invalid)?;
        let dst = dst as usize;
        let read = |slot: u32| regs.get(slot as usize).copied().ok_or(Error::Invalid);
        let value = match op {
            Op::Jump | Op::Unless => {
                if !dst.is_multiple_of(5) || dst > code.len() {
                    return Err(Error::Invalid);
                }
                let jump = op == Op::Jump || read(a)? == 0.;
                *pc = if jump { dst / 5 } else { *pc + 1 };
                continue;
            }
            Op::Emit => {
                // The destination is a [command, arity, register slots...] record.
                let Some([kind, count, args @ ..]) = commands.get(dst..) else {
                    return Err(Error::Invalid);
                };
                let kind = Command::decode(*kind).ok_or(Error::Invalid)?;
                let args = args.get(..*count as usize).ok_or(Error::Invalid)?;
                if args.len() > MAX_COMMAND_ARGS {
                    return Err(Error::Invalid);
                }
                values.clear();
                for &slot in args {
                    let value = read(slot)?;
                    if !(value as f32).is_finite() {
                        return Err(Error::Coordinate);
                    }
                    values.push(value);
                }
                emit(kind, read(a)?, &values, &mut fuel)?;
                *pc += 1;
                continue;
            }
            Op::Store => {
                let (offset, value) = (read(a)?, read(b)?);
                if offset < 0. {
                    return Err(Error::Element);
                }
                let slot = dst.checked_add(offset as usize).ok_or(Error::Invalid)?;
                *regs.get_mut(slot).ok_or(Error::Invalid)? = value;
                *pc += 1;
                continue;
            }
            Op::Load => {
                let offset = read(b)?;
                if offset < 0. {
                    0.
                } else {
                    read(a.checked_add(offset as u32).ok_or(Error::Invalid)?)?
                }
            }
            // Words b and c are the array's length and the width of an element.
            Op::Element => {
                let index = read(a)?;
                if index >= 0. && index < f64::from(b) && index.fract() == 0. {
                    index * f64::from(c)
                } else {
                    OUTSIDE
                }
            }
            Op::Sin => math::sin(read(a)?),
            Op::Cos => math::cos(read(a)?),
            Op::Tan => math::tan(read(a)?),
            Op::Atan2 => math::atan2(read(a)?, read(b)?),
            Op::GridCount => grid.len() as f64,
            Op::GridPitch => *pitch,
            Op::GridPoint => {
                let index = read(a)?;
                let i = index as usize;
                if index == i as f64 && i < grid.len() {
                    *grid[i].get(b as usize).ok_or(Error::Invalid)?
                } else {
                    0.
                }
            }
            Op::ButtHead => *head,
            Op::ButtTail => *tail,
            // Scan state, events and I/O are unavailable during drawing.
            _ => exact(op, read(a)?, read(b)?, read(c)?).ok_or(Error::Invalid)?,
        };
        *regs.get_mut(dst).ok_or(Error::Invalid)? = stored(value);
        *pc += 1;
    }
    Ok(())
}

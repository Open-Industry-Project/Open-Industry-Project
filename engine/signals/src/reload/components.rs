//! Each edit compares two lists of resolved components from one placement.
//! Names are request-local IDs. Zero is reserved for a missing name.

// Codes from src/core/parts/componentDefinition.ts.
use crate::devices::{MAGAZINE, POSITION_DRIVE, SERVO_DRIVE, ZONE_PRODUCT};
const DRIVE: u8 = 0;
const JOINT: u8 = 4;
const GATE: u8 = 5;
const TRANSFER: u8 = 6;
const CYLINDER: u8 = 9;
const GRIPPER: u8 = 10;
const SOURCE: u8 = 11;
const SINK: u8 = 12;
const LOGIC: u8 = 13;
const LAMP_BANK: u8 = 14;

const KEEP_SPEED: i32 = 1;
const KEEP_ENCODER: i32 = 2;

/// The prefix that identifies persistent state. An unkeyed instruction can
/// only reuse its own slot, and the host still checks the full instruction.
fn state_fields(kind: u8, width: usize) -> usize {
    match kind {
        DRIVE => 3,                              // surface, direction
        JOINT | GATE | TRANSFER | CYLINDER => 5, // joint, stroke, hand, initial
        POSITION_DRIVE => 4,                     // joint and limits
        SERVO_DRIVE | MAGAZINE => 2,             // servo or magazine
        SOURCE | SINK => 3,                      // product and interval, or zone and product filter
        LOGIC => 2,                              // name
        LAMP_BANK => width,                      // test duration and ordered lamp names
        _ => 0,
    }
}

fn match_rows(before: &mut [f64], after: &mut [f64], width: usize) {
    for (i, old) in before.chunks_exact_mut(width).enumerate() {
        let kind = old[0] as u8;
        let fields = state_fields(kind, width);
        let mut candidates = after.chunks_exact(width);
        let same_slot = candidates.clone().nth(i);
        let found = if fields == 0 {
            same_slot.filter(|row| row[0] == old[0]).map(|_| i)
        } else {
            let key = &old[..fields];
            // Only lamp banks can repeat a key. Pair those by occurrence.
            if kind != LAMP_BANK && same_slot.is_some_and(|row| &row[..fields] == key) {
                Some(i)
            } else {
                candidates.position(|row| &row[..fields] == key)
            }
        };
        old[0] = match found {
            Some(j) => {
                after[j * width] = -1.;
                j as f64
            }
            None => -1.,
        };
    }
}

// Keep the ordered list of physical writers. Removing one could leave a
// gripper held or a deck moving even when all surviving outputs still match.
fn outputs(rows: &[f64], width: usize) -> impl Iterator<Item = &[f64]> {
    rows.chunks_exact(width)
        .filter_map(|row| match row[0] as u8 {
            DRIVE | JOINT | GATE | TRANSFER | CYLINDER | GRIPPER | POSITION_DRIVE
            | SERVO_DRIVE | MAGAZINE => Some(&row[..2]),
            _ => None,
        })
}

fn drive(before: &[f64], after: &[f64]) -> i32 {
    if before[0] != f64::from(DRIVE) || after[0] != f64::from(DRIVE) {
        return -1;
    }
    if before[..3] != after[..3] {
        return 0;
    }
    // Both encoder tag names, including an empty binding, have nonzero IDs.
    if before[3] != 0. && before[3..6] == after[3..6] {
        KEEP_SPEED | KEEP_ENCODER
    } else {
        KEEP_SPEED
    }
}

/// [row width, old count, old rows..., new rows...]. Mode 1 writes each
/// successor index over the old opcode. A missing successor is -1.
pub(super) fn plan(mode: u32, data: &mut [f64]) -> i32 {
    let [stride, count, rows @ ..] = data else {
        return -1;
    };
    let width = *stride as usize;
    let n = *count as usize;
    if !(6..=18).contains(&width)
        || width as f64 != *stride
        || n as f64 != *count
        || !rows.len().is_multiple_of(width)
        || n > rows.len() / width
        || rows.chunks_exact(width).any(|row| {
            let kind = row[0] as u8;
            kind > ZONE_PRODUCT || f64::from(kind) != row[0]
        })
    {
        return -1;
    }
    let (before, after) = rows.split_at_mut(n * width);
    match mode {
        1 => {
            match_rows(before, after, width);
            0
        }
        2 => i32::from(outputs(before, width).eq(outputs(after, width))),
        3 if before.len() == width && after.len() == width => drive(before, after),
        _ => -1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type Row = [f64; 6];
    const SENSOR: Row = [1., 0., 0., 0., 0., 0.];
    const RAM: Row = [9., 3., 0.2, 4., 1., 0.];
    const BANK: Row = [14., 0.5, 1., 2., 3., 0.];
    const MOTOR: Row = [0., 1., -1., 2., 3., 0.0254];
    const GRIP: Row = [10., 7., 0., 0., 0., 0.];

    fn request(before: &[Row], after: &[Row]) -> Vec<f64> {
        let mut data = vec![6., before.len() as f64];
        data.extend(before.iter().chain(after).flatten());
        data
    }

    fn successors(before: &[Row], after: &[Row]) -> Vec<f64> {
        let mut data = request(before, after);
        assert_eq!(plan(1, &mut data), 0);
        data[2..]
            .as_chunks::<6>()
            .0
            .iter()
            .take(before.len())
            .map(|r| r[0])
            .collect()
    }

    #[test]
    fn reordered_state_follows_its_owner_and_samples_stay_positional() {
        let logic = [13., 5., 0., 0., 0., 0.];
        let source = [11., 2., 0.3, 0., 0., 0.];
        let sink = [12., 2., 8., 0., 0., 0.];
        assert_eq!(
            successors(
                &[SENSOR, RAM, logic, source, sink, MOTOR],
                &[source, logic, SENSOR, sink, MOTOR, RAM]
            ),
            [-1., 5., 1., 0., 3., 4.]
        );
        assert_eq!(successors(&[SENSOR], &[SENSOR]), [0.]);
        for (op, fields) in [
            (RAM, 5),
            (source, 3),
            (sink, 3),
            (logic, 2),
            (MOTOR, 3),
            (BANK, 5),
        ] {
            for i in 1..fields {
                let mut changed = op;
                changed[i] += 1.;
                assert_eq!(successors(&[op], &[changed]), [-1.]);
            }
        }
    }

    #[test]
    fn repeated_lamp_banks_claim_distinct_successors_in_declaration_order() {
        let mut swapped = BANK;
        swapped.swap(2, 3);
        assert_eq!(
            successors(&[BANK, BANK, BANK, swapped], &[swapped, BANK, BANK]),
            [1., 2., -1., 0.]
        );
        let mut wide = vec![18., 1., 14., 0.5];
        wide.extend((1..=16).map(f64::from));
        wide.extend_from_within(2..);
        *wide.last_mut().unwrap() = 17.;
        assert_eq!(plan(1, &mut wide), 0);
        assert_eq!(wide[2], -1.);
    }

    #[test]
    fn physical_outputs_ignore_sensors_and_settings_but_keep_kind_name_and_order() {
        let compatible = |after: &[Row]| plan(2, &mut request(&[RAM, GRIP, MOTOR], after));
        let mut edited = RAM;
        edited[2] = 0.4;
        assert_eq!(compatible(&[SENSOR, edited, GRIP, BANK, MOTOR]), 1);
        assert_eq!(compatible(&[GRIP, RAM, MOTOR]), 0);
        assert_eq!(compatible(&[RAM, MOTOR]), 0);
        assert_eq!(compatible(&[RAM, GRIP, MOTOR, RAM]), 0);
        for i in 0..2 {
            let mut changed = RAM;
            changed[i] -= 1.;
            assert_eq!(compatible(&[changed, GRIP, MOTOR]), 0);
        }
    }

    #[test]
    fn encoder_requires_both_tags_and_pitch_in_addition_to_surface_and_direction() {
        let keep = |a, b| plan(3, &mut request(&[a], &[b]));
        assert_eq!(keep(MOTOR, MOTOR), KEEP_SPEED | KEEP_ENCODER);
        for i in 1..6 {
            let mut changed = MOTOR;
            changed[i] = if i == 2 { 1. } else { changed[i] + 1. };
            assert_eq!(keep(MOTOR, changed), if i < 3 { 0 } else { KEEP_SPEED });
            assert_eq!(
                successors(&[MOTOR], &[changed]),
                [if i < 3 { -1. } else { 0. }]
            );
        }
        let mut plain = MOTOR;
        plain[3..].fill(0.);
        for pair in [(plain, plain), (plain, MOTOR), (MOTOR, plain)] {
            assert_eq!(keep(pair.0, pair.1), KEEP_SPEED);
        }
    }

    #[test]
    fn rejects_partial_rows_invalid_counts_and_wrong_drive_kinds() {
        for mut data in [
            vec![],
            vec![0., 1.],
            vec![6., 0., 1.],
            vec![6., 2.],
            vec![6., 0.5],
        ] {
            assert_eq!(plan(1, &mut data), -1);
        }
        assert_eq!(plan(3, &mut request(&[MOTOR], &[RAM])), -1);
        assert_eq!(plan(3, &mut request(&[], &[])), -1);
    }
}

//! Native and Wasm borrow the same lane image. A tail per lane precedes
//! the replay data. Edit commands reuse the output space between steps.
use super::{Activity, Belt, Case, Scratch, index, rows, step};

const HANDOFF: usize = 8;

/// The queue contains every case, including guided followers. Belt.tail
/// belongs to the contact solver and ends at the last rigid case instead.
pub fn edit(
    image: &mut [f64],
    lanes: usize,
    bodies: usize,
    count: usize,
    operation: usize,
    arg: usize,
) -> Option<usize> {
    let (tails, data) = image.split_at_mut_checked(lanes)?;
    let (layout, rest) = data.split_at_mut_checked(bodies)?;
    let (belts, _) = rows::<22>(layout, lanes)?;
    let (cases, commands) = rows::<12>(rest, count)?;
    // SAFETY: these repr(C) rows consist entirely of f64. Their sizes are
    // checked in lib.rs and the mutable slices are disjoint.
    let belts =
        unsafe { core::slice::from_raw_parts_mut(belts.as_mut_ptr().cast::<Belt>(), lanes) };
    let cases =
        unsafe { core::slice::from_raw_parts_mut(cases.as_mut_ptr().cast::<Case>(), count) };
    match operation {
        0 => {
            let start = count.checked_sub(arg)?;
            let (releases, _) = rows::<3>(commands, arg)?;
            for &[lane, s, y] in releases.iter() {
                let previous = *tails.get(index(lane).ok()?)?;
                if index(previous).ok()? > start || !s.is_finite() || !y.is_finite() {
                    return None;
                }
            }
            for (i, &[lane, s, y]) in releases.iter().enumerate() {
                let tail = &mut tails[lane as usize];
                cases[start + i] = Case {
                    lane,
                    previous: *tail,
                    s,
                    y,
                    qw: 1.,
                    ..Case::default()
                };
                *tail = (start + i + 1) as f64;
            }
            Some(count)
        }
        1 => {
            let removed = commands.get(..count)?;
            if cases
                .iter()
                .any(|body| !index(body.lane).is_ok_and(|lane| lane < lanes))
            {
                return None;
            }
            tails.fill(0.);
            let mut kept = 0;
            for (i, &remove) in removed.iter().enumerate() {
                let lane = cases[i].lane as usize;
                if remove != 0. {
                    belts[lane].quiet = 0.;
                } else {
                    cases[kept] = cases[i];
                    cases[kept].previous = tails[lane];
                    kept += 1;
                    tails[lane] = kept as f64;
                }
            }
            Some(kept)
        }
        2 | 3 => {
            let body = cases.get_mut(arg)?;
            belts.get_mut(index(body.lane).ok()?)?.quiet = 0.;
            body.pin = (operation - 2) as f64;
            Some(count)
        }
        _ => None,
    }
}

pub(super) fn bytes(words: usize, lanes: usize, count: usize, mode: usize) -> Option<usize> {
    let flags = match mode {
        0 | 3 | 8 => 0,
        1 | 2 | 9 | 10 => lanes,
        _ => return None,
    };
    let data = lanes.checked_add(words)?.checked_mul(8)?;
    let end = data
        .checked_add(count.checked_mul(28)?)?
        .checked_add(flags)?;
    if mode & HANDOFF == 0 {
        Some(end)
    } else {
        end.checked_next_multiple_of(8)?
            .checked_add(count.checked_mul(size_of::<Case>())?)
    }
}

pub(super) fn run(
    image: &mut [u8],
    words: usize,
    counts: [usize; 6],
    dt: f64,
    mode: usize,
    scratch: &mut Scratch,
) -> Result<bool, usize> {
    let [lanes, _, _, count, _, _] = counts;
    let size = bytes(words, lanes, count, mode).ok_or(0usize)?;
    let image = image.get_mut(..size).ok_or(0usize)?;
    if !image.as_ptr().cast::<f64>().is_aligned() {
        return Err(0);
    }
    let (data, rest) = image[lanes * 8..].split_at_mut(words * 8);
    let (poses, rest) = rest.split_at_mut(count * 28);
    let backup_size = if mode & HANDOFF == 0 {
        0
    } else {
        count * size_of::<Case>()
    };
    let (flags, backup) = rest.split_at_mut(rest.len() - backup_size);
    let pass = mode & !HANDOFF;
    // SAFETY: bytes checked the size and alignment of each table.
    // The f32 and f64 fields accept all bit patterns.
    let (data, poses, backup) = unsafe {
        (
            data.align_to_mut::<f64>().1,
            poses.align_to_mut::<f32>().1,
            backup.align_to_mut::<Case>().1,
        )
    };
    let activity = Activity {
        lanes: if matches!(pass, 1 | 2) {
            &mut flags[..lanes]
        } else {
            &mut []
        },
        backup,
        reuse: pass == 2,
        sample: pass == 3,
    };
    step(data, counts, dt, poses, scratch, activity)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interleaved_releases_compact_and_reconnect_the_correct_tail() {
        const OFFSET: usize = 2 + 44;
        let mut image = [0.; OFFSET + 4 * 12 + 12];
        image[OFFSET + 4 * 12..].copy_from_slice(&[0., 3., 1., 1., 2., 1., 0., 1., 1., 1., 0., 1.]);
        assert_eq!(edit(&mut image, 2, 44, 4, 0, 4), Some(4));
        assert_eq!(&image[..2], &[3., 4.]);
        assert_eq!(image[OFFSET + 24 + 1], 1.);
        assert_eq!(image[OFFSET + 36 + 1], 2.);
        assert_eq!(edit(&mut image, 2, 44, 4, 3, 3), Some(4));
        image[OFFSET + 4 * 12..][..4].copy_from_slice(&[1., 0., 0., 0.]);
        assert_eq!(edit(&mut image, 2, 44, 4, 1, 0), Some(3));
        assert_eq!(&image[..2], &[2., 3.]);
        assert_eq!(image[OFFSET + 12 + 1], 0.);
        assert_eq!(&image[OFFSET + 24..][..3], &[1., 1., 1.]);
        image[OFFSET + 4 * 12..][..3].copy_from_slice(&[0., 0., 1.]);
        assert_eq!(edit(&mut image, 2, 44, 4, 0, 1), Some(4));
        assert_eq!(&image[OFFSET + 36..][..3], &[0., 2., 0.]);
    }

    #[test]
    fn invalid_batches_leave_queue_and_case_rows_untouched() {
        let mut image = [0.; 1 + 22 + 2 * 12 + 6];
        image[1 + 22 + 2 * 12 + 3] = 1.;
        let before = image;
        assert_eq!(edit(&mut image, 1, 22, 2, 0, 2), None);
        assert_eq!(edit(&mut image, 1, 22, 2, 0, 3), None);
        assert_eq!(edit(&mut image, 1, 22, 2, 2, 2), None);
        assert_eq!(edit(&mut image, 1, 22, usize::MAX, 1, 0), None);
        assert_eq!(image, before);
        assert_eq!(bytes(usize::MAX, 1, 2, 0), None);
        assert_eq!(bytes(22, 1, usize::MAX, 9), None);
        assert_eq!(bytes(22, 1, 2, 11), None);
    }
}

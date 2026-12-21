//! SFC transitions. The host binds step and transition indices to generated
//! names and inserts each authored guard with its original token positions.

// Each instruction has one index. Keep in sync with lowerSfc.ts.
#[repr(u32)]
#[derive(Clone, Copy)]
pub(crate) enum Op {
    Initial = 1,
    Inactive,
    SampleClock,
    Started,
    ClearResult,
    RequireAvailable,
    WhenEnabled,
    Guard,
    Success,
    Reserve,
    RequestEntry,
    EndTransition,
    FilterEntry,
    Leave,
    Enter,
}

/// Input holds a counted list of initial flags, then the transition count
/// and two counted lists of step indices per transition, in priority order.
pub(crate) fn lower(input: &[u32]) -> Vec<u32> {
    let mut plan = Vec::new();
    if walk(input, |op, index| plan.extend([op as u32, index])).is_none() {
        return Vec::new();
    }
    plan
}

fn take_list<'a>(input: &mut &'a [u32]) -> Option<&'a [u32]> {
    let (count, tail) = input.split_first()?;
    let (items, rest) = tail.split_at_checked(*count as usize)?;
    *input = rest;
    Some(items)
}

pub(crate) fn walk(mut input: &[u32], mut emit: impl FnMut(Op, u32)) -> Option<()> {
    use Op::*;
    let steps = take_list(&mut input)?;
    if !steps.contains(&1) {
        return None;
    }
    for (i, flag) in steps.iter().enumerate() {
        let op = match flag {
            1 => Initial,
            0 => Inactive,
            _ => return None,
        };
        emit(op, i as u32);
        emit(SampleClock, i as u32);
    }
    emit(Started, 0);

    let (&count, mut tail) = input.split_first()?;
    for t in 0..count {
        let sources = take_list(&mut tail)?;
        let destinations = take_list(&mut tail)?;
        if sources.is_empty()
            || destinations.is_empty()
            || sources
                .iter()
                .chain(destinations)
                .any(|&s| s as usize >= steps.len())
        {
            return None;
        }
        // Failed joins cannot reserve a subset of their inputs. Skip the
        // guard entirely if a higher-priority transition took any source.
        emit(ClearResult, t);
        for &s in sources {
            emit(RequireAvailable, s);
        }
        emit(WhenEnabled, t);
        emit(Guard, t);
        emit(Success, t);
        for &s in sources {
            emit(Reserve, s);
        }
        for &s in destinations {
            emit(RequestEntry, s);
        }
        emit(EndTransition, t);
    }
    if !tail.is_empty() {
        return None;
    }

    // All guards see the old active bits. Exit before entry so a step
    // targeting itself restarts its clock and generates both pulses.
    for i in 0..steps.len() as u32 {
        emit(FilterEntry, i);
        emit(Leave, i);
        emit(Enter, i);
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_precedes_both_reservations_and_all_commits() {
        use Op::*;
        let plan = lower(&[3, 1, 1, 0, 1, 2, 1, 0, 1, 2]);
        let mut expected = Vec::new();
        for (op, index) in [
            (ClearResult, 0),
            (RequireAvailable, 1),
            (RequireAvailable, 0),
            (WhenEnabled, 0),
            (Guard, 0),
            (Success, 0),
            (Reserve, 1),
            (Reserve, 0),
            (RequestEntry, 2),
            (EndTransition, 0),
            (FilterEntry, 0),
            (Leave, 0),
            (Enter, 0),
        ] {
            expected.extend([op as u32, index]);
        }
        assert_eq!(plan[14..14 + expected.len()], expected);
    }

    #[test]
    fn malformed_charts_never_return_a_partial_plan() {
        let chart = [1, 1, 1, 1, 0, 1, 0];
        assert!(!lower(&chart).is_empty());
        for end in 0..chart.len() {
            assert!(lower(&chart[..end]).is_empty());
        }
        assert!(lower(&[1, 1, 1, 1, 0, 1, 1]).is_empty());
        assert!(lower(&[1, 1, 0, 0]).is_empty());
        assert!(lower(&[u32::MAX]).is_empty());
    }
}

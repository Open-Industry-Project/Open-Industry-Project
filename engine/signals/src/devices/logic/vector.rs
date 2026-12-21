//! A counted loop over contiguous slots can run as one slice operation.
//! Keep the scalar path for aliasing, skipped elements and non-linear indices.
use super::Instruction;
use std::ops::Range;

pub(super) fn batch(r: &mut [f64], counter: usize, it: Range<usize>, body: &[Instruction]) -> bool {
    if it.len() < 4 {
        return false;
    }
    let last = it.end - 1;
    let counter_word = counter as u32;
    if let &[[32, base, index, value, len]] = body {
        let value = value as usize;
        if index != counter_word || it.end > len as usize || value == counter {
            return false;
        }
        let dest = base as usize + it.start..base as usize + it.end;
        if dest.contains(&counter) {
            return false;
        }
        let fill = r[value];
        r[dest].fill(fill);
        r[counter] = last as f64;
        return true;
    }

    // Recognize a field of a record array as a strided column. The live
    // counter and temporary registers still contain the last iteration's values.
    let (stride, body) = if let [[37, slot, key, length, step], rest @ ..] = body {
        if *key != counter_word || it.end > *length as usize || *slot == counter_word {
            return false;
        }
        (Some((*slot, *step as usize)), rest)
    } else {
        (None, body)
    };
    let (read, write, invert) = match body {
        [read, write] if read[1] == write[3] => (read, write, None),
        [read, [3, neg, src, _, _], write] if *src == read[1] && *neg == write[3] => {
            (read, write, Some(*neg as usize))
        }
        _ => return false,
    };
    let [31, temp, src, from, n] = *read else {
        return false;
    };
    let [32, dest, to, _, m] = *write else {
        return false;
    };
    let step = |index| {
        if index == counter_word {
            Some(1usize)
        } else {
            stride
                .filter(|&(slot, _)| slot == index)
                .map(|(_, step)| step)
        }
    };
    let (Some(dx), Some(dy)) = (step(from), step(to)) else {
        return false;
    };
    if last * dx >= n as usize || last * dy >= m as usize {
        return false;
    }
    let temp = temp as usize;
    let a = src as usize + it.start * dx..src as usize + last * dx + 1;
    let b = dest as usize + it.start * dy..dest as usize + last * dy + 1;
    let touches = |i| a.contains(&i) || b.contains(&i);
    let scratch =
        |i| i == counter || touches(i) || stride.is_some_and(|(slot, _)| i == slot as usize);
    if (a.start < b.end && b.start < a.end)
        || touches(counter)
        || scratch(temp)
        || invert.is_some_and(scratch)
        || stride.is_some_and(|(slot, _)| touches(slot as usize))
    {
        return false;
    }
    let v = r[a.end - 1];
    if dx == 1 && dy == 1 && invert.is_none() {
        r.copy_within(a, b.start);
    } else {
        let (src, dst) = if a.end <= b.start {
            let (left, right) = r.split_at_mut(b.start);
            (&left[a], &mut right[..b.len()])
        } else {
            let (left, right) = r.split_at_mut(a.start);
            (&right[..a.len()], &mut left[b])
        };
        if dx == 1 && dy == 1 {
            for (&x, y) in src.iter().zip(dst) {
                *y = f64::from(x == 0.);
            }
        } else {
            for (&x, y) in src.iter().step_by(dx).zip(dst.iter_mut().step_by(dy)) {
                *y = if invert.is_some() {
                    f64::from(x == 0.)
                } else {
                    x
                };
            }
        }
    }
    r[counter] = last as f64;
    if let Some((slot, step)) = stride {
        r[slot as usize] = (last * step) as f64;
    }
    r[temp] = v;
    if let Some(neg) = invert {
        r[neg] = f64::from(v == 0.);
    }
    true
}

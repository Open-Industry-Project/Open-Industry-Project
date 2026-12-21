//! Resolve the task graph, program ports and independently scheduled blocks.
//! Symbols are interned by the caller. Returned indices are one-based so the
//! host can point each diagnostic at the original declaration or argument.
use std::collections::{HashMap, HashSet};

struct Words<'a>(&'a [u32]);

impl Words<'_> {
    fn take<const N: usize>(&mut self) -> Option<[u32; N]> {
        let (head, rest) = self.0.split_first_chunk()?;
        self.0 = rest;
        Some(*head)
    }

    fn count(&mut self) -> Option<u32> {
        let [n] = self.take()?;
        (n as usize <= self.0.len()).then_some(n)
    }
}

// (issue, offending argument, interval, priority). Check argument names in
// declaration order before validating either value.
pub(crate) fn task(args: &[[u32; 4]]) -> [u32; 4] {
    let mut given = [0; 4];
    let mut last = 0;
    for (i, &[name, ..]) in args.iter().enumerate() {
        let at = i as u32 + 1;
        if !(1..=3).contains(&name) {
            return [1, at, 0, 0];
        }
        if given[name as usize] != 0 {
            return [2, at, 0, 0];
        }
        if name < last {
            return [3, at, 0, 0];
        }
        given[name as usize] = at;
        last = name;
    }
    let [_, single, period, priority] = given;
    if period == 0 && single == 0 {
        return [4, 0, 0, 0];
    }
    let value = |index: u32| {
        let [_, kind, lo, hi] = args[index as usize - 1];
        (kind, f64::from_bits(u64::from(lo) | (u64::from(hi) << 32)))
    };
    if period != 0 {
        let (kind, ms) = value(period);
        if kind != 1 {
            return [5, period, 0, 0];
        }
        if ms <= 0.0 || ms.is_nan() {
            return [6, period, 0, 0];
        }
    }
    if priority == 0 {
        return [7, 0, period, 0];
    }
    let (kind, n) = value(priority);
    if kind != 2 || n.fract() != 0.0 || n.abs() > 9_007_199_254_740_991.0 {
        return [8, priority, period, 0];
    }
    [0, 0, period, priority]
}

#[derive(Default)]
struct Definition {
    index: u32,
    fields: HashMap<u32, (u32, u32)>,
    required: Vec<(u32, u32)>,
}

const SECTION: u32 = 7;
const INPUT: u32 = 1;
const OUTPUT: u32 = 2;
const IN_OUT: u32 = 3;
const LOCAL: u32 = 4;
const HIDDEN: u32 = 8;
const CONSTANT: u32 = 16;
const BLOCK: u32 = 32;
const CLASS: u32 = 64;
const NEEDS_BINDING: u32 = 128;
const CALLED: u32 = 256;

impl Definition {
    fn pin(&self, name: u32, output: bool, direct: bool) -> u32 {
        let Some(&(slot, flags)) = self.fields.get(&name) else {
            return 0;
        };
        match (flags & (SECTION | HIDDEN), output) {
            (INPUT, false) | (OUTPUT, true) => slot,
            (IN_OUT, false) if direct => slot,
            _ => 0,
        }
    }

    fn block(&self, name: u32, task: u32, bound: &mut HashSet<u32>) -> [u32; 3] {
        let (slot, flags) = self.fields.get(&name).copied().unwrap_or_default();
        let issue = if flags & (SECTION | HIDDEN | CONSTANT | BLOCK) != LOCAL | BLOCK {
            1
        } else if flags & CLASS != 0 {
            2
        } else if flags & NEEDS_BINDING != 0 {
            3
        } else if task == 0 {
            4
        } else if bound.contains(&name) {
            5
        } else if flags & CALLED != 0 {
            6
        } else {
            bound.insert(name);
            0
        };
        [slot, task, issue]
    }
}

fn check(mut input: Words<'_>) -> Option<Vec<u32>> {
    let mut out = vec![1];
    let mut resources = HashMap::new();
    for i in 1..=input.count()? {
        let [id] = input.take()?;
        out.push(*resources.get(&id).unwrap_or(&0));
        resources.entry(id).or_insert(i);
    }
    let mut tasks = HashMap::new();
    for i in 1..=input.count()? {
        let [resource, name] = input.take()?;
        let n = input.count()? as usize;
        let (args, rest) = input.0.split_at_checked(n.checked_mul(4)?)?;
        input.0 = rest;
        out.push(*tasks.get(&(resource, name)).unwrap_or(&0));
        tasks.entry((resource, name)).or_insert(i);
        out.extend(task(args.as_chunks::<4>().0));
    }
    let mut definitions = HashMap::new();
    for index in 1..=input.count()? {
        let [id] = input.take()?;
        let mut def = Definition {
            index,
            ..Default::default()
        };
        for slot in 1..=input.count()? {
            let [name, flags] = input.take()?;
            def.fields.entry(name).or_insert((slot, flags));
            if flags & SECTION == IN_OUT {
                def.required.push((name, slot));
            }
        }
        definitions.insert(id, def);
    }
    let unknown = Definition::default();
    let mut instances = HashMap::new();
    let mut runner = 0;
    for i in 1..=input.count()? {
        let [name, program, resource, schedule] = input.take()?;
        let def = definitions.get(&program).unwrap_or(&unknown);
        let task_at = |t| *tasks.get(&(resource, t)).unwrap_or(&0);
        let (previous, _) = *instances.get(&name).unwrap_or(&(0, 0));
        instances.entry(name).or_insert((i, program));
        out.extend([previous, runner, def.index, task_at(schedule), 0]);
        let missing = out.len() - 1;
        if program == 0 && runner == 0 {
            runner = i;
        }
        let mut mentioned = HashSet::new();
        let mut supplied = HashSet::new();
        for _ in 0..input.count()? {
            let [pin, direction] = input.take()?;
            let slot = def.pin(pin, direction != 0, true);
            mentioned.insert(pin);
            out.extend([slot, u32::from(slot != 0 && !supplied.insert(slot))]);
        }
        if let Some(&(_, slot)) = def.required.iter().find(|(id, _)| !mentioned.contains(id)) {
            out[missing] = slot;
        }
        let mut bound = HashSet::new();
        for _ in 0..input.count()? {
            let [block, schedule] = input.take()?;
            out.extend(def.block(block, task_at(schedule), &mut bound));
        }
    }
    // Resolve cross-instance references after all instances are known.
    for _ in 0..input.count()? {
        let [instance, pin, direction] = input.take()?;
        let def = instances
            .get(&instance)
            .and_then(|(_, id)| definitions.get(id));
        out.push(def.map_or(0, |d| d.pin(pin, direction != 0, false)));
    }
    input.0.is_empty().then_some(out)
}

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    check(Words(input)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_error_order_and_float_priorities() {
        let priority = [3, 2, 0, 1.25f64.to_bits().wrapping_shr(32) as u32];
        let period = [2, 1, 0, 0];
        assert_eq!(task(&[priority, period]), [3, 2, 0, 0]);
        assert_eq!(task(&[period, priority]), [6, 1, 0, 0]);
        assert_eq!(task(&[[1, 0, 0, 0], priority]), [8, 2, 0, 0]);
    }

    #[test]
    fn first_task_per_resource_and_forward_endpoint_resolution() {
        let mut packet = vec![2, 11, 12, 3];
        for resource in [11, 12, 11] {
            packet.extend([resource, 6, 2, 1, 0, 0, 0, 3, 2, 0, 0]);
        }
        packet.extend([1, 9, 2, 7, INPUT, 8, OUTPUT]);
        packet.extend([1, 20, 9, 12, 6, 2, 7, 0, 7, 0, 0]);
        packet.extend([2, 20, 8, 1, 20, 7, 1]);
        let out = plan(&packet);
        assert_eq!(out[13], 1);
        assert_eq!(&out[18..], &[0, 0, 1, 2, 0, 1, 0, 1, 1, 2, 0]);
        assert!(plan(&packet[..packet.len() - 1]).is_empty());
    }
}

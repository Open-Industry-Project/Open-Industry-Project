use crate::{EPS, Value};

#[derive(Clone, Default)]
struct Edge {
    previous: Value,
    since: Option<f64>,
    fired: bool,
}

#[derive(Clone, Default)]
struct Rule {
    edge: Edge,
    kind: u32,
    slot: usize,
    deadline: f64,
    hold: f64,
    log: bool,
    once: bool,
    removed: bool,
    code: Vec<(u32, usize)>,
}

#[derive(Clone, Default)]
pub(super) struct Monitor {
    rules: Vec<Rule>,
    old: Vec<Rule>,
    stack: Vec<Value>,
    hits: Vec<(usize, f64, Value)>,
}

// Unknown and mismatched operands stay unknown, even under negation.
fn binary(op: u32, a: Value, b: Value) -> Value {
    use Value::*;
    if a == Missing || std::mem::discriminant(&a) != std::mem::discriminant(&b) {
        return Missing;
    }
    Bool(match (op, a, b) {
        (2, a, b) => a == b,
        (3, a, b) => a != b,
        (4, Number(a), Number(b)) => a > b,
        (5, Number(a), Number(b)) => a < b,
        (6, Number(a), Number(b)) => a >= b,
        (7, Number(a), Number(b)) => a <= b,
        (8, Bool(a), Bool(b)) => a && b,
        (9, Bool(a), Bool(b)) => a || b,
        (10, Bool(a), Bool(b)) => a != b,
        _ => return Missing,
    })
}

impl Rule {
    fn matches(&self, slots: &[Value], stack: &mut Vec<Value>) -> bool {
        stack.clear();
        for &(op, slot) in &self.code {
            match op {
                0 => stack.push(slots[slot].clone()),
                1 => {
                    if let Some(Value::Bool(b)) = stack.last_mut() {
                        *b = !*b;
                    } else {
                        return false;
                    }
                }
                _ => {
                    let b = stack.pop().unwrap();
                    let a = stack.pop().unwrap();
                    stack.push(binary(op, a, b));
                }
            }
        }
        stack.last() == Some(&Value::Bool(true))
    }

    fn sample(&mut self, t: f64, slots: &[Value], stack: &mut Vec<Value>) -> Option<(f64, Value)> {
        if self.removed {
            return None;
        }
        let active = match self.kind {
            0 => t + EPS >= self.deadline,
            1 => self.matches(slots, stack),
            _ => {
                let after = &slots[self.slot];
                let before = std::mem::replace(&mut self.edge.previous, after.clone());
                let present = before != Value::Missing && after != &Value::Missing;
                let changed = self.kind == 2
                    || matches!(before, Value::Bool(_)) && *after == Value::Bool(self.kind == 3);
                return (present && changed && !before.same(after)).then_some((t, before));
            }
        };
        if !active {
            self.edge.since = None;
            self.edge.fired = false;
            return None;
        }
        let since = *self.edge.since.get_or_insert(t);
        if self.edge.fired || t - since + EPS < self.hold {
            return None;
        }
        self.edge.fired = true;
        Some((since, Value::Missing))
    }
}

impl Monitor {
    fn step(&mut self, t: f64, slots: &[Value]) -> usize {
        self.hits.clear();
        let mut paused = false;
        for (i, rule) in self.rules.iter_mut().enumerate() {
            if let Some((time, before)) = rule.sample(t, slots, &mut self.stack)
                && (rule.log || !paused)
            {
                paused |= !rule.log;
                self.hits.push((i, time, before));
                rule.removed = rule.once;
            }
        }
        self.hits.len()
    }
}

observer_methods! {
    fn begin_rules(&mut self) {
        self.conditions.old = std::mem::take(&mut self.conditions.rules);
    }

    fn add_rule(
        &mut self, previous: usize, kind: u32, slot: usize, deadline: f64, hold: f64, log: bool, once: bool,
    ) {
        let m = &mut self.conditions;
        let edge = m
            .old
            .get(previous)
            .filter(|r| !r.removed)
            .map(|r| r.edge.clone())
            .unwrap_or_default();
        m.rules.push(Rule {
            edge, kind, slot, deadline, hold, log, once,
            ..Rule::default()
        });
    }

    fn instruction(&mut self, op: u32, slot: usize) {
        self.conditions.rules.last_mut().unwrap().code.push((op, slot));
    }

    fn reset_edges(&mut self) {
        for r in &mut self.conditions.rules {
            r.edge.previous = Value::Missing;
        }
    }

    fn monitor(&mut self, t: f64) -> usize {
        self.conditions.step(t, &self.slots)
    }

    fn hit_rule(&mut self, i: usize) -> usize {
        self.conditions.hits[i].0
    }

    fn hit_time(&mut self, i: usize) -> f64 {
        self.conditions.hits[i].1
    }

    fn before_kind(&mut self, i: usize) -> u32 {
        match &self.conditions.hits[i].2 {
            Value::Missing => 0,
            Value::Bool(_) => 1,
            Value::Number(_) => 2,
            Value::Text(_) => 3,
        }
    }

    fn before_value(&mut self, i: usize) -> f64 {
        match &self.conditions.hits[i].2 {
            Value::Bool(b) => f64::from(*b),
            Value::Number(n) => *n,
            Value::Text(s) => s.len() as f64,
            _ => 0.0,
        }
    }
}

impl crate::Observer {
    pub fn read_text(&self, i: usize, out: &mut [u16]) {
        if let Value::Text(s) = &self.conditions.hits[i].2 {
            out.copy_from_slice(s);
        }
    }
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
#[unsafe(no_mangle)]
pub extern "C" fn before_text(i: usize) -> *const u16 {
    crate::OBSERVER.with_borrow(|o| match &o.conditions.hits[i].2 {
        Value::Text(s) => s.as_ptr(),
        _ => std::ptr::null(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holds_rearm_and_only_the_first_pause_wins() {
        let mut m = Monitor::default();
        for log in [false, false, true] {
            m.rules.push(Rule {
                kind: 1,
                code: vec![(0, 0), (1, 0)],
                hold: 0.1,
                log,
                once: log,
                ..Rule::default()
            });
        }
        let off = [Value::Bool(false)];
        assert_eq!(m.step(0.0, &[Value::Missing]), 0);
        assert_eq!(m.step(0.1, &off), 0);
        assert_eq!(m.step(0.2, &off), 2);
        assert_eq!(m.hits[0].1, 0.1);
        assert_eq!(m.hits[1].0, 2);
        assert_eq!(m.step(0.3, &off), 0);
        assert_eq!(m.step(0.4, &[Value::Bool(true)]), 0);
        assert_eq!(m.step(0.5, &off), 0);
        assert_eq!(m.step(0.6, &off), 1);
    }
}

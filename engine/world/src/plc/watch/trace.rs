//! Resolve the selected names once. Only the releasing controller's columns
//! are refreshed, so a paused write to another PLC waits for its own scan.
use super::cells::Probe;
use crate::{World, plc::Group};
use oip_recording::trace::Trace;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Default)]
pub(in crate::plc) struct Traces {
    live: Option<Selection>,
    recording: Option<Selection>,
    trial: Option<TrialWatch>,
}

impl Traces {
    pub(in crate::plc) fn advance(&mut self, boundary: f64) {
        if let Some(recording) = &mut self.recording {
            recording.through = boundary;
        }
    }

    pub(in crate::plc) fn sample(
        &mut self,
        owner: usize,
        arena: &[u8],
        boundary: f64,
        behind: f64,
    ) {
        if let Some(trial) = &mut self.trial
            && behind > 1e-9
        {
            trial.sample(owner, arena, behind);
        }
        if let Some(live) = &mut self.live {
            live.sample(owner, arena, boundary, behind);
        }
        if let Some(recording) = &mut self.recording {
            recording.sample(owner, arena, boundary, behind);
        }
    }
}

// Keep the intervening releases in order for project assertions. A test
// can observe a pulse that has already cleared at the next world step.
#[derive(Default)]
struct TrialSample {
    behind: f64,
    order: usize,
    values: Vec<(usize, Value)>,
}

struct TrialWatch {
    readers: Vec<Vec<(usize, Probe)>>,
    samples: Vec<TrialSample>,
    used: usize,
}

impl TrialWatch {
    fn sample(&mut self, owner: usize, arena: &[u8], behind: f64) {
        let readers = &self.readers[owner];
        if readers.is_empty() {
            return;
        }
        if self.used == self.samples.len() {
            self.samples.push(TrialSample::default());
        }
        let row = &mut self.samples[self.used];
        row.behind = behind;
        row.order = self.used;
        self.used += 1;
        // The observer can skip a step while resolving names. Reuse even
        // the rows it did not consume on the previous step.
        row.values.resize(readers.len(), (0, Value::Null));
        for ((slot, value), (index, probe)) in row.values.iter_mut().zip(readers) {
            *slot = *index;
            probe.read_into(arena, value);
        }
    }
}

impl Group {
    pub(crate) fn observe_trial<'a>(
        &mut self,
        slots: impl Iterator<Item = (usize, &'a super::BoundWatch)>,
    ) {
        let mut readers: Vec<Vec<_>> = self.members.iter().map(|_| Vec::new()).collect();
        for (slot, super::BoundWatch(i, probe)) in slots {
            readers[*i].push((slot, *probe));
        }
        self.traces.trial = readers.iter().any(|r| !r.is_empty()).then_some(TrialWatch {
            readers,
            samples: Vec::new(),
            used: 0,
        });
    }

    pub(crate) fn trial_scans(&mut self) -> impl Iterator<Item = (f64, &mut [(usize, Value)])> {
        let rows = match &mut self.traces.trial {
            Some(trial) => &mut trial.samples[..std::mem::take(&mut trial.used)],
            None => &mut [][..],
        };
        // Controllers can interleave. The release index breaks ties without
        // the scratch allocation used by a stable sort.
        rows.sort_unstable_by(|a, b| b.behind.total_cmp(&a.behind).then(a.order.cmp(&b.order)));
        rows.iter_mut().map(|r| (r.behind, r.values.as_mut_slice()))
    }
}

struct Selection {
    names: Vec<String>,
    readers: Vec<Vec<(usize, Probe)>>,
    trace: Trace,
    slots: Vec<[f64; 3]>,
    rows: Vec<f64>,
    current: Vec<Value>,
    retained: HashMap<usize, Value>,
    initial: Option<Value>,
    missing: Vec<String>,
    from: f64,
    through: f64,
    scans: u64,
    count: usize,
}

impl Selection {
    fn new(group: &Group, names: Vec<String>, from: f64, recording: bool) -> Option<Self> {
        let n = names.len();
        if !(1..=64).contains(&n) {
            return None;
        }
        let mut trace = Trace::default();
        let capacity = trace.reserve(n, recording);
        let mut readers: Vec<Vec<_>> = group.members.iter().map(|_| Vec::new()).collect();
        let mut missing = Vec::new();
        let mut initial = serde_json::Map::new();
        let mut current = vec![Value::Null; n];
        let mut slots = vec![[0.; 3]; n];
        for (slot, name) in names.iter().enumerate() {
            slots[slot][2] = name.encode_utf16().count() as f64;
            if let Some(super::BoundWatch(i, probe)) = group.bind_watch(name) {
                let value = probe.read(group.members[i].program.arena());
                initial.insert(name.clone(), value.clone());
                Self::pack(&mut slots[slot], &mut current[slot], value, 0);
                readers[i].push((slot, probe));
            } else {
                missing.push(name.clone());
            }
        }
        trace.initial(slots.as_flattened()).then(|| Self {
            names,
            readers,
            trace,
            slots,
            rows: vec![0.; capacity * 5],
            current,
            retained: HashMap::new(),
            initial: Some(Value::Object(initial)),
            missing,
            from,
            through: from,
            scans: 0,
            count: 0,
        })
    }

    fn pack(row: &mut [f64; 3], current: &mut Value, next: Value, revision: u64) {
        // A 64-bit value switches between a number and exact decimal text
        // as it crosses the safe integer range of the editor.
        if !next.is_string()
            && let Some(old) = current.as_str()
        {
            row[2] -= old.encode_utf16().count() as f64;
            *current = Value::Null;
        }
        match next {
            Value::String(ref s) if next != *current => {
                row[0] = 3.;
                row[1] = revision as f64;
                row[2] += s.encode_utf16().count() as f64
                    - current.as_str().map_or(0, |s| s.encode_utf16().count()) as f64;
                *current = next;
            }
            Value::Bool(b) => {
                row[0] = 2.;
                row[1] = u8::from(b) as f64;
            }
            Value::Number(n) => {
                row[0] = 1.;
                row[1] = n.as_f64().unwrap_or(0.);
            }
            _ => {}
        }
    }

    fn sample(&mut self, owner: usize, arena: &[u8], boundary: f64, behind: f64) {
        self.scans += 1;
        let t = boundary - behind;
        self.from = self.from.min(t);
        for (i, probe) in &self.readers[owner] {
            // A trace owns a copy of each transition. Steady text can be
            // compared directly against the current UTF-16 arena slot.
            if let (Some(text), Some(previous)) = (probe.text(), self.current[*i].as_str())
                && text.matches(arena, previous)
            {
                continue;
            }
            Self::pack(
                &mut self.slots[*i],
                &mut self.current[*i],
                probe.read(arena),
                self.scans,
            );
        }
        let count = self
            .trace
            .sample(t, self.slots.as_flattened(), &mut self.rows) as usize;
        for row in self.count..count {
            if self.rows[row * 5 + 3] == 3. {
                self.retained
                    .insert(row, self.current[self.rows[row * 5 + 2] as usize].clone());
            }
        }
        self.count = count;
    }

    fn drain(&mut self, recording: bool) -> Value {
        let mut omitted = self.trace.omitted();
        let mut result = json!({"from":self.from});
        if recording {
            self.from = self.through.max(self.from);
            result["to"] = self.from.into();
        } else {
            result["scans"] = self.scans.into();
        }
        let mut changes = Vec::new();
        if recording && omitted != 0 {
            omitted += self.count;
        } else {
            if let Some(initial) = self.initial.take() {
                result["initial"] = initial;
                if !self.missing.is_empty() {
                    result["missing"] = std::mem::take(&mut self.missing).into();
                }
            }
            for (index, row) in self
                .rows
                .as_chunks::<5>()
                .0
                .iter()
                .take(self.count)
                .enumerate()
            {
                let value = match row[3] as u8 {
                    3 => self.retained.remove(&index).unwrap_or_default(),
                    2 => Value::Bool(row[4] != 0.),
                    _ => row[4].into(),
                };
                changes.push(json!({"t":row[0],"scan":row[1] as u64,"tag":self.names[row[2] as usize],"value":value}));
            }
        }
        result["changes"] = Value::Array(changes);
        if omitted > 0 {
            result["changesOmitted"] = omitted.into();
        }
        self.trace.drain();
        self.count = 0;
        self.retained.clear();
        result
    }
}

impl Group {
    /// Read the same variables after an online edit moved them. A name the
    /// trace reported as missing stays missing until a new trace starts.
    pub(in crate::plc) fn rebind_traces(&mut self) {
        let mut traces = std::mem::take(&mut self.traces);
        for selection in [&mut traces.live, &mut traces.recording]
            .into_iter()
            .flatten()
        {
            for (i, probe) in selection.readers.iter_mut().flatten() {
                if let Some(super::BoundWatch(_, moved)) = self.bind_watch(&selection.names[*i]) {
                    *probe = moved;
                }
            }
        }
        self.traces = traces;
    }

    pub(in crate::plc) fn start_trace(
        &mut self,
        names: Vec<String>,
        time: f64,
        recording: bool,
    ) -> bool {
        if let Some(s) = Selection::new(self, names, time, recording) {
            let slot = if recording {
                &mut self.traces.recording
            } else {
                &mut self.traces.live
            };
            if slot.is_none() {
                *slot = Some(s);
                return true;
            }
        }
        false
    }

    pub(in crate::plc) fn finish_trace(&mut self) -> Option<Value> {
        Some(self.traces.live.take()?.drain(false))
    }

    pub(in crate::plc) fn drain_scans(&mut self, stop: bool) -> Option<Value> {
        let selection = self.traces.recording.as_mut()?;
        let delta = selection.drain(true);
        if stop {
            self.traces.recording = None;
        } else if delta["changesOmitted"].is_number() {
            let names = std::mem::take(&mut selection.names);
            let time = selection.from;
            self.traces.recording = Selection::new(self, names, time, true);
        }
        Some(delta)
    }
}

impl World {
    pub fn start_trace(&mut self, names: Vec<String>, recording: bool) -> bool {
        let time = self.steps() as f64 / self.hz() as f64;
        self.plc
            .as_mut()
            .is_some_and(|group| group.start_trace(names, time, recording))
    }

    pub fn finish_trace(&mut self) -> Option<Value> {
        self.plc.as_mut()?.finish_trace()
    }

    pub fn drain_scans(&mut self, stop: bool) -> Option<Value> {
        self.plc.as_mut()?.drain_scans(stop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Tags;

    #[test]
    fn trial_reuses_rows_and_interleaves_qualified_array_cells_in_release_order() {
        let controller = |name: Value, n: u32| {
            json!({
                "controller":name, "hz":100, "periodSec":0.0025,
                "source":format!("VAR Totals : ARRAY[0..9999] OF DINT; END_VAR
                    Totals[9999] := Totals[9999] + {n};"),
            })
        };
        let mut g = Group::new(&json!({"hz":100,"members":[
            controller(Value::Null, 1), controller("Cell".into(), 10)
        ]}))
        .unwrap();
        let first = g.bind_watch("Totals[9999]").unwrap();
        let second = g.bind_watch("Cell::Totals[9999]").unwrap();
        let bit = g.bind_watch("Cell::Totals[9999].1").unwrap();
        assert!(g.bind_watch("Other::Totals[9999]").is_none());
        assert!(g.bind_watch("Cell::Totals[10000]").is_none());
        let mut outputs = Tags::new();
        g.observe_trial([(7, &first), (9, &second), (11, &bit)].into_iter());
        let backing = |group: &Group| {
            let t = group.traces.trial.as_ref().unwrap();
            let mut pointers = t
                .samples
                .iter()
                .map(|r| r.values.as_ptr())
                .collect::<Vec<_>>();
            pointers.sort_unstable();
            (t.samples.as_ptr(), pointers)
        };
        let mut previous = None;
        for step in 1..=5 {
            g.scan(step, &Tags::new(), &mut outputs).unwrap();
            // Dropping an unconsumed step must discard its values, too.
            if step == 1 {
                drop(g.trial_scans());
                continue;
            }
            let mut scans = g.trial_scans();
            for tick in 1..=3 {
                let count = 4 * (step - 1) + tick;
                let (behind, main) = scans.next().unwrap();
                let mut main = main.iter().cloned();
                assert!((behind - (4 - tick) as f64 * 0.0025).abs() < 1e-12);
                assert_eq!(main.next(), Some((7, Value::from(count as f64))));
                assert!(main.next().is_none());
                let (other, cell) = scans.next().unwrap();
                let mut cell = cell.iter().cloned();
                assert_eq!(other, behind);
                assert_eq!(cell.next(), Some((9, Value::from((10 * count) as f64))));
                assert_eq!(cell.next(), Some((11, Value::Bool((10 * count) & 2 != 0))));
                assert!(cell.next().is_none());
            }
            // Boundary releases are sampled by the world, never twice.
            assert!(scans.next().is_none());
            drop(scans);
            assert_eq!(g.read_watch(&second).as_f64(), Some((40 * step) as f64));
            let buffers = backing(&g);
            if let Some(last) = previous {
                assert_eq!(buffers, last);
            }
            previous = Some(buffers);
        }
        g.observe_trial(std::iter::empty());
        assert!(g.traces.trial.is_none());
        g.scan(6, &Tags::new(), &mut outputs).unwrap();
        assert!(g.trial_scans().next().is_none());
    }

    #[test]
    fn wide_digits_can_recur_after_a_numeric_scan() {
        let mut slot = [0., 0., 4.];
        let mut current = Value::Null;
        let digits = json!("9223372036854775807");
        Selection::pack(&mut slot, &mut current, digits.clone(), 1);
        Selection::pack(&mut slot, &mut current, json!(7), 2);
        assert_eq!(slot, [1., 7., 4.]);
        Selection::pack(&mut slot, &mut current, digits, 3);
        assert_eq!(slot, [3., 3., 23.]);
    }
}

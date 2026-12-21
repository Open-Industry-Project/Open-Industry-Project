//! Long-lived incidents can change after the editor has received their first
//! frame. Keep their indices for the run and queue only the changed records.
use serde_json::Value;

#[derive(Clone, Default)]
pub(super) struct Updates {
    records: Vec<Value>,
    queued: Vec<bool>,
    changed: Vec<usize>,
}

impl Updates {
    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn push(&mut self, fact: Value) {
        self.changed.push(self.len());
        self.records.push(fact);
        self.queued.push(true);
    }

    pub fn get_mut(&mut self, index: usize) -> Option<&mut Value> {
        let record = self.records.get_mut(index)?;
        if !self.queued[index] {
            self.queued[index] = true;
            self.changed.push(index);
        }
        Some(record)
    }

    /// Every record, including those already sent.
    pub fn all(&self) -> &[Value] {
        &self.records
    }

    pub fn changed(&self) -> bool {
        !self.changed.is_empty()
    }

    pub fn drain(&mut self) -> Vec<Value> {
        self.changed
            .drain(..)
            .map(|i| {
                self.queued[i] = false;
                self.records[i].clone()
            })
            .collect()
    }
}

#[cfg(test)]
impl std::ops::Index<usize> for Updates {
    type Output = Value;
    fn index(&self, index: usize) -> &Value {
        &self.records[index]
    }
}

#[test]
fn a_later_change_cannot_overwrite_an_unrelated_event_in_a_new_frame() {
    use serde_json::json;
    let mut batch = Updates::default();
    batch.push(json!({"id":1,"kind":"stalled"}));
    assert_eq!(batch.drain().len(), 1);
    assert!(batch.drain().is_empty());
    batch.push(json!({"id":2,"kind":"lost"}));
    batch.get_mut(0).unwrap()["boxes"] = 3.into();
    batch.get_mut(0).unwrap()["duration"] = 4.into();
    assert_eq!(
        batch.drain(),
        [
            json!({"id":2,"kind":"lost"}),
            json!({"id":1,"kind":"stalled","boxes":3,"duration":4})
        ]
    );
    assert!(batch.drain().is_empty());
}

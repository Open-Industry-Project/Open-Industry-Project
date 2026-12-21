//! World copies kept along a run, so going back does not start from step zero.
//! The copies share one memory budget. Over it, the least useful one goes:
//! the closest pair relative to its age. Recent steps stay about a second
//! apart and old ones spread out, so a long run still has a near keyframe.
//! The first and the last always stay, however large they are.
const LIMIT: usize = 48 * 1024 * 1024;

struct Row<T> {
    step: u64,
    bytes: usize,
    value: T,
}

pub(crate) struct Keyframes<T> {
    rows: Vec<Row<T>>,
    bytes: usize,
    limit: usize,
}

impl<T> Default for Keyframes<T> {
    fn default() -> Self {
        Self::new(LIMIT)
    }
}

impl<T> Keyframes<T> {
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            rows: Vec::new(),
            bytes: 0,
            limit,
        }
    }

    fn after(&self, step: u64) -> usize {
        self.rows.partition_point(|row| row.step <= step)
    }

    pub(crate) fn contains(&self, step: u64) -> bool {
        self.before_row(step).is_some_and(|row| row.step == step)
    }

    fn before_row(&self, step: u64) -> Option<&Row<T>> {
        self.after(step).checked_sub(1).map(|i| &self.rows[i])
    }

    /// The nearest keyframe at or before `step`.
    pub(crate) fn before(&self, step: u64) -> Option<&T> {
        self.before_row(step).map(|row| &row.value)
    }

    pub(crate) fn push(&mut self, step: u64, bytes: usize, value: T) {
        let i = self.after(step);
        self.rows.insert(i, Row { step, bytes, value });
        self.bytes += bytes;
        while self.bytes > self.limit && self.rows.len() > 2 {
            let row = self.rows.remove(self.spare());
            self.bytes -= row.bytes;
        }
    }

    fn spare(&self) -> usize {
        let last = self.rows.len() - 1;
        let now = self.rows[last].step;
        (1..last)
            .min_by(|&a, &b| {
                let cost = |i: usize| {
                    let gap = self.rows[i + 1].step - self.rows[i - 1].step;
                    gap as f64 / (now - self.rows[i].step) as f64
                };
                cost(a).total_cmp(&cost(b))
            })
            .unwrap_or(last)
    }

    pub(crate) fn truncate(&mut self, step: u64) {
        let end = self.after(step);
        self.bytes -= self.rows.drain(end..).map(|row| row.bytes).sum::<usize>();
    }

    pub(crate) fn clear(&mut self) {
        self.rows.clear();
        self.bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_budget_thins_old_keyframes_and_keeps_recent_ones_close() {
        let mut keys = Keyframes::new(20 * 10);
        for second in 0..=600u64 {
            keys.push(second * 60, 10, second);
            assert!(keys.bytes <= 200);
        }
        assert_eq!(keys.rows.len(), 20);
        assert_eq!(keys.rows[0].step, 0);
        assert!(keys.contains(600 * 60));
        // The distance to replay stays a fraction of how far back the step is.
        for second in 0..=600u64 {
            let near = *keys.before(second * 60 + 30).unwrap();
            let age = 600 - second;
            assert!(second - near <= 2 + age, "{near} for {second}");
        }
        assert!(600 - *keys.before(598 * 60).unwrap() <= 5);
        keys.truncate(300 * 60);
        assert_eq!(keys.bytes, keys.rows.len() * 10);
        assert!(*keys.before(u64::MAX).unwrap() <= 300);
        keys.clear();
        assert!(keys.before(9).is_none());
    }

    #[test]
    fn the_first_and_last_stay_when_they_exceed_the_budget() {
        let mut keys = Keyframes::new(5);
        keys.push(0, 10, 'a');
        keys.push(60, 10, 'b');
        keys.push(120, 10, 'c');
        assert_eq!(keys.before(150), Some(&'c'));
        assert_eq!(keys.before(90), Some(&'a'));
    }
}

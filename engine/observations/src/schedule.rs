use crate::EPS;

#[derive(Clone, Default)]
struct Queue {
    events: Vec<(f64, i32)>,
    cursor: usize,
}

impl Queue {
    fn due(&mut self, time: f64) -> i32 {
        if let Some(&(at, id)) = self.events.get(self.cursor)
            && at <= time + EPS
        {
            self.cursor += 1;
            return id;
        }
        -1
    }
}

// Independent phases preserve the ordering of uses, scans and paused writes.
#[derive(Clone, Default)]
pub(super) struct Schedule {
    queues: [Queue; 4],
}

observer_methods! {
    fn enqueue(&mut self, phase: usize, time: f64, id: i32) {
        self.schedule.queues[phase].events.push((time, id));
    }

    fn prepare(&mut self, phase: usize) {
        let queue = &mut self.schedule.queues[phase];
        queue
            .events
            .sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    }

    fn due(&mut self, phase: usize, time: f64) -> i32 {
        self.schedule.queues[phase].due(time)
    }

    fn cursor(&mut self, phase: usize) -> usize {
        self.schedule.queues[phase].cursor
    }

    fn seek(&mut self, phase: usize, cursor: usize) {
        self.schedule.queues[phase].cursor = cursor;
    }

    fn steps(&mut self, duration: f64, hz: f64) -> f64 {
        (duration * hz).round()
    }

    fn first_step(&mut self, at: f64, hz: f64) -> f64 {
        ((at - EPS) * hz).ceil()
    }

    fn active(&mut self, t: f64, start: f64, end: f64) -> bool {
        t + EPS >= start && t + EPS < end
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn stable_order_after_a_branch_and_exclusive_end() {
        let mut schedule = crate::Observer::default();
        schedule.enqueue(0, 1.0, 0);
        schedule.enqueue(0, 0.25, 1);
        schedule.enqueue(0, 1.0, 2);
        schedule.prepare(0);
        assert_eq!(schedule.due(0, 0.25), 1);
        assert_eq!(schedule.due(0, 0.9), -1);
        assert_eq!(schedule.due(0, 1.0), 0);
        assert_eq!(schedule.due(0, 1.0), 2);
        schedule.seek(0, 1);
        assert_eq!(schedule.due(0, 1.0), 0);
        assert!(!schedule.active(1.0, 0.0, 1.0));
    }
}

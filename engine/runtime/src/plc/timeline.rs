//! Controller state carried across an online edit. The scheduler owns
//! release order. A timeline records what each task has observed so far.
use super::Release;

#[derive(Clone, Copy)]
struct Edge {
    slot: usize,
    periodic: bool,
}

#[derive(Clone)]
pub struct TaskTimeline {
    edges: Vec<Option<Edge>>,
    // Existing checkpoints store every clock first, then pairs of
    // (previous input, last release ran) for triggered tasks in order.
    state: Vec<f64>,
}

impl TaskTimeline {
    /// Zero for an ordinary task, one for an edge and two for an edge
    /// supplementing a periodic release. An unconfigured program has one clock.
    pub fn new(kinds: &[u8]) -> Result<Self, &'static str> {
        let mut edges = Vec::with_capacity(kinds.len().max(1));
        let mut state = vec![0.; kinds.len().max(1)];
        for &kind in kinds {
            let edge = match kind {
                0 => None,
                1 | 2 => {
                    let slot = state.len();
                    state.extend([0., 0.]);
                    Some(Edge {
                        slot,
                        periodic: kind == 2,
                    })
                }
                _ => return Err("Invalid PLC task trigger"),
            };
            edges.push(edge);
        }
        if edges.is_empty() {
            edges.push(None);
        }
        Ok(Self { edges, state })
    }

    pub fn advance_ns(clock: f64, dt: f64) -> f64 {
        if dt > 0. {
            clock + (dt * 1e9).round()
        } else {
            clock
        }
    }

    /// A boundary sample advances time even when no program runs. A
    /// periodic-only release between boundaries leaves the old sample alone.
    pub fn release(&mut self, index: usize, dt: f64, release: u32, high: bool) -> Option<f64> {
        let edge = self.edges.get(index)?;
        let time = Self::advance_ns(self.state[index], dt);
        self.state[index] = time;
        if let Some(Edge { slot, periodic }) = *edge {
            let mut run = periodic && release != Release::Sample as u32;
            if release != Release::Periodic as u32 {
                run |= high && self.state[slot] == 0.;
                self.state[slot] = f64::from(high);
            }
            self.state[slot + 1] = f64::from(run);
            if !run {
                return None;
            }
        }
        Some(time)
    }

    pub fn ran(&self, index: usize) -> bool {
        self.edges
            .get(index)
            .and_then(Option::as_ref)
            .is_none_or(|edge| self.state[edge.slot + 1] != 0.)
    }

    pub fn checkpoint(&self) -> &[f64] {
        &self.state
    }

    pub fn restore(&mut self, values: &[f64]) -> Result<(), &'static str> {
        if values.len() != self.state.len()
            || values[..self.edges.len()]
                .iter()
                .any(|v| !v.is_finite() || *v < 0. || v.fract() != 0.)
            || values[self.edges.len()..]
                .iter()
                .any(|v| !matches!(v, 0. | 1.))
        {
            return Err("Invalid PLC task checkpoint");
        }
        self.state.copy_from_slice(values);
        Ok(())
    }

    pub fn reset(&mut self) {
        self.state.fill(0.);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edge_samples_and_periods_share_the_original_checkpoint_shape() {
        let mut a = TaskTimeline::new(&[0, 1, 2]).unwrap();
        assert!(a.ran(0));
        assert!(!a.ran(1));
        assert_eq!(a.release(0, 0.5e-9, 0, false), Some(1.));
        assert_eq!(a.release(1, 0.001, 0, false), None);
        assert_eq!(a.release(1, 0.001, 0, true), Some(2_000_000.));
        assert_eq!(a.release(2, 0.001, 1, true), Some(1_000_000.));
        assert_eq!(a.release(2, 0.001, 3, true), Some(2_000_000.));
        assert_eq!(a.checkpoint(), [1., 2_000_000., 2_000_000., 1., 1., 1., 1.]);
        let mut b = TaskTimeline::new(&[0, 1, 2]).unwrap();
        b.restore(a.checkpoint()).unwrap();
        assert!(b.ran(1));
        assert_eq!(b.release(1, 0.001, 0, true), None);
        assert!(!b.ran(1));
        assert_eq!(b.release(2, 0.001, 2, true), Some(3_000_000.));
        assert_eq!(b.release(2, 0.001, 3, true), None);
        let previous = b.checkpoint().to_owned();
        assert!(b.restore(&[100., 1.]).is_err());
        assert!(b.restore(&[0., 0., 0., 1., 2., 0., 1.]).is_err());
        assert_eq!(b.checkpoint(), previous);
        b.reset();
        assert_eq!(b.checkpoint(), [0.; 7]);
        assert_eq!(b.release(1, 0., 0, true), Some(0.));
    }

    #[test]
    fn bare_program_and_batch_agree_on_nanoseconds() {
        let mut task = TaskTimeline::new(&[]).unwrap();
        let mut now = 0.;
        for dt in [-0.1, 0., f64::NAN, 1. / 60., 0.1e-9, 0.5e-9] {
            now = TaskTimeline::advance_ns(now, dt);
            assert_eq!(task.release(0, dt, 0, false), Some(now));
        }
        assert_eq!(now, 16_666_668.);
    }
}

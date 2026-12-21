//! Rebuild from step zero using the same input and checkpoint boundaries as
//! the editor's review cursor. A failed verification never exposes the run.
use super::{CAPTURE_LIMIT, Instance};
use crate::ProjectPlan;
use oip_recording::plan::{Advance, Host, Outcome, Plan, Position, ScanCheck};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Recording {
    hz: u32,
    end: u64,
    inputs: Vec<Value>,
    checks: Vec<Check>,
    final_world: i32,
    #[serde(deserialize_with = "Option::deserialize")]
    final_plc: Option<i32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    step: u64,
    #[serde(deserialize_with = "Option::deserialize")]
    plc: Option<i32>,
    world: i32,
}

impl ProjectPlan {
    pub fn replay(&self, log: Value) -> Result<Instance, String> {
        let log: Recording = serde_json::from_value(log)
            .map_err(|e| format!("Invalid or incomplete recording: {e}"))?;
        let run = self.start_recorded()?;
        if log.hz != run.world.hz() || log.end > 9_007_199_254_740_991 {
            return Err("Recording clock does not match the project".into());
        }
        let hz = u64::from(log.hz);
        if log.checks.len() as u64 != log.end / hz
            || log
                .checks
                .iter()
                .enumerate()
                .any(|(i, check)| check.step != (i as u64 + 1) * hz)
        {
            return Err("Missing or misplaced recording checkpoint".into());
        }
        if !oip_recording::inputs::Log::checks_fit(log.checks.len(), CAPTURE_LIMIT) {
            return Err("Recording exceeds capture budget".into());
        }
        let checks: Vec<_> = log
            .checks
            .into_iter()
            .map(|row| {
                [
                    row.step as f64,
                    row.plc.map_or(f64::NAN, f64::from),
                    f64::from(row.world),
                ]
            })
            .collect();
        run.rebuild(
            Arc::new(log.inputs),
            &checks,
            log.end,
            (log.final_world, log.final_plc),
        )
    }
}

impl Instance {
    pub(super) fn rebuild(
        mut self,
        inputs: Arc<Vec<Value>>,
        checks: &[[f64; 3]],
        end: u64,
        expected: (i32, Option<i32>),
    ) -> Result<Self, String> {
        let times = inputs
            .iter()
            .map(|row| {
                row["step"]
                    .as_u64()
                    .filter(|t| *t <= end)
                    .map(|t| t as f64)
                    .ok_or("Invalid recording input step")
            })
            .collect::<Result<Vec<_>, _>>()?;
        let plan = Plan {
            inputs: &times,
            checks,
            probes: &[],
            stop: end as f64,
            end: end as f64,
            final_world: f64::from(expected.0),
        };
        let mut pos = Position {
            step: 0.,
            next: 0,
            checked: 0,
        };
        let mut playback = Playback {
            run: &mut self,
            inputs: &inputs,
            error: None,
            digest: None,
        };
        let outcome = plan.run(&mut playback, &mut pos, false);
        if let Some(error) = playback.error {
            return Err(error);
        }
        if outcome == Outcome::Invalid {
            return Err("Invalid recording input order".into());
        }
        if outcome != Outcome::Finished || playback.digest.and_then(|d| d.1) != expected.1 {
            let area = if matches!(outcome, Outcome::PlcMismatch | Outcome::Finished) {
                "PLC"
            } else {
                "world"
            };
            return Err(format!("Replay diverged at step {} in {area}", pos.step));
        }
        self.inputs = inputs;
        Ok(self)
    }
}

impl Instance {
    /// Run the first `inputs` commands of `source` up to `step`, checking the
    /// digests it recorded on the way.
    pub(super) fn follow(
        mut self,
        source: &Instance,
        inputs: usize,
        step: u64,
    ) -> Result<Self, String> {
        let from = self.world.steps();
        let skip = self.inputs.len();
        let rows = &source.inputs[..inputs];
        let times: Vec<_> = rows[skip..]
            .iter()
            .filter_map(|row| row["step"].as_f64())
            .collect();
        let checks = source.history.checks();
        let checks = &checks[checks.partition_point(|row| row[0] <= from as f64)
            ..checks.partition_point(|row| row[0] <= step as f64)];
        let plan = Plan {
            inputs: &times,
            checks,
            probes: &[],
            stop: step as f64,
            // Stop before the inputs given at this step.
            end: step as f64 + 1.,
            final_world: 0.,
        };
        let mut pos = Position {
            step: from as f64,
            next: skip,
            checked: 0,
        };
        let mut playback = Playback {
            run: &mut self,
            inputs: rows,
            error: None,
            digest: None,
        };
        let outcome = plan.run(&mut playback, &mut pos, false);
        if let Some(error) = playback.error {
            return Err(error);
        }
        if outcome != Outcome::Stopped {
            return Err(format!("Replay diverged at step {}", pos.step));
        }
        self.inputs = Arc::new(rows.to_vec());
        Ok(self)
    }
}

struct Playback<'a> {
    run: &'a mut Instance,
    inputs: &'a [Value],
    error: Option<String>,
    digest: Option<(i32, Option<i32>)>,
}

impl Host for Playback<'_> {
    fn input(&mut self, i: usize) {
        self.digest = None;
        if self.error.is_none() {
            self.error = self.run.submit(&self.inputs[i]["input"]).err();
        }
    }

    fn tick(&mut self, check: Option<ScanCheck>) -> Advance {
        self.digest = None;
        if self.error.is_none() {
            self.error = self.run.step(1).err();
        }
        if self.error.is_some() {
            return Advance::Rejected;
        }
        if let Some(check) = check {
            let Some(&[step, plc, digest]) = self.run.history.checks().last() else {
                return Advance::Rejected;
            };
            if step != self.run.world.steps() as f64 {
                return Advance::Rejected;
            }
            self.digest = Some((digest as i32, plc.is_finite().then_some(plc as i32)));
            return check.verify(plc.is_finite().then_some(plc));
        }
        Advance::Matched
    }

    fn world_hash(&mut self) -> f64 {
        if self.digest.is_none() && self.error.is_none() {
            match self.run.world.hashes() {
                Ok(row) => self.digest = Some(row),
                Err(e) => self.error = Some(e),
            }
        }
        self.digest.map_or(f64::NAN, |(world, _)| f64::from(world))
    }

    fn probe(&mut self, _: f64) {}
    fn checkpoint(&mut self, _: Position) {}
    fn difference(&mut self, _: f64, _: bool) {}
}

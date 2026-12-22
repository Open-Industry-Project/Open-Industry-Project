use super::*;

impl Device {
    // The component identity is independent of signal names and geometry.
    pub(crate) fn same_stroke(from: &Value, to: &Value) -> bool {
        matches!(
            from["kind"].as_str(),
            Some("jointActuator" | "gate" | "cylinder" | "transfer")
        ) && ["kind", "joint", "stroke", "hand", "initial"]
            .iter()
            .all(|key| from[*key] == to[*key])
    }

    pub(crate) fn carry_stroke(&mut self, old: &Self) {
        let next = &mut self.components[0];
        let prior = &old.components[0];
        next.position = prior.position;
        next.on = prior.on;
        self.used = old.used;
    }

    /// A stand-alone sensor has no state to preserve across a move. Its
    /// completed reading belongs to the old pose, including a clear beam.
    pub(crate) fn sensor_only(&self) -> bool {
        self.panel.is_none()
            && !self.components.is_empty()
            && self.components.iter().all(|component| {
                matches!(
                    component.op,
                    Operation::Beam { .. } | Operation::LoadCell(_)
                )
            })
    }

    /// A move keeps the running program and replaces its spatial observations.
    pub(crate) fn relocate(&mut self, placement: &Self, sensors: &Sensors) {
        self.forward = placement.forward;
        self.bind_sensors(sensors);
    }

    /// Catalog components with unchanged geometry only need new signal slots.
    /// A first transfer from guided motion has no preceding contact instructions.
    pub(crate) fn rewire(&mut self, prior: &mut Self, sensors: &Sensors, contacts: bool) {
        self.relocate(prior, sensors);
        self.used = prior.used;
        if contacts {
            std::mem::swap(&mut self.plan, &mut prior.plan);
            for (next, old) in self.components.iter_mut().zip(&prior.components) {
                next.on = old.on;
                next.position = old.position;
                if let (Operation::Servo(servo), Operation::Servo(prev)) = (&mut next.op, &old.op) {
                    servo.carry(prev);
                }
            }
        }
        // Keep the completed output image while paused, then retire old names
        // just before the first publication under the new wiring.
        self.io.initial = Some(Fields::new());
    }

    /// Component order is fixed by the source. Match the state identity used
    /// by the scene host before carrying a stroke or register to a new binding.
    pub(crate) fn transfer_from(
        &mut self,
        old: &Self,
        layouts: (&Value, &Value),
        frames: (&Frame, &mut Frame),
        retain_feedback: bool,
    ) -> Result<bool, String> {
        if self.components.len() != old.components.len()
            || self.panel.is_some()
            || old.panel.is_some()
        {
            return Ok(false);
        }
        let (before, after) = layouts;
        let (previous, frame) = frames;
        for (i, (next, prior)) in self.components.iter_mut().zip(&old.components).enumerate() {
            if next.code != prior.code {
                return Ok(false);
            }
            match (&mut next.op, &prior.op) {
                (Operation::Logic(logic), Operation::Logic(prev)) => {
                    let (Some(a), Some(b)) = (logic.script(), prev.script()) else {
                        return Ok(false);
                    };
                    if a.id != b.id || a.interface != b.interface {
                        return Ok(false);
                    }
                    if !self.plan.copy_logic_fields(i, &old.plan) {
                        return Err("Mismatched OIP state layout".into());
                    }
                    if retain_feedback {
                        self.plan.copy_logic_outputs(i, &old.plan);
                        logic.restore_feedback(&mut self.io, &previous.tags);
                    }
                }
                (
                    Operation::Surface {
                        run_from, angle, ..
                    },
                    Operation::Surface { .. },
                ) => {
                    let turn = match angle {
                        Target::Signal(local) => Some(&*local),
                        _ => None,
                    };
                    for local in run_from.as_ref().into_iter().chain(turn) {
                        if retain_feedback {
                            self.io.previous[local.slot].1 = signal(&previous.tags, &local.name);
                        }
                    }
                }
                (Operation::Position(axis), Operation::Position(prev)) => {
                    let name = &axis.axis.name;
                    if prev.axis.name != *name || prev.min != axis.min || prev.max != axis.max {
                        return Ok(false);
                    }
                    if let Some(value) = previous.joints.get(name) {
                        frame.joints.insert(name.clone(), value.clone());
                    }
                    if retain_feedback && let Target::Signal(local) = &axis.target {
                        self.io.previous[local.slot].1 = signal(&previous.tags, &local.name);
                    }
                }
                (Operation::Servo(servo), Operation::Servo(prev)) => {
                    if !servo.same_axis(prev) {
                        return Ok(false);
                    }
                    servo.carry(prev);
                    let name = key(&after["ops"][i], "servo");
                    if let Some(value) = previous.joints.get(name) {
                        frame.joints.insert(name.to_owned(), value.clone());
                    }
                    if retain_feedback && let Target::Signal(local) = &servo.target {
                        self.io.previous[local.slot].1 = signal(&previous.tags, &local.name);
                    }
                }
                (Operation::Actuator(actuator), Operation::Actuator(_)) if next.code == JOINT => {
                    let from = &before["ops"][i];
                    let to = &after["ops"][i];
                    if !Self::same_stroke(from, to) {
                        return Ok(false);
                    }
                    next.position = prior.position;
                    next.on = prior.on;
                    let name = &actuator.joint.name;
                    if let Some(value) = previous.joints.get(name) {
                        frame.joints.insert(name.clone(), value.clone());
                    }
                }
                (Operation::Cargo(port), _) => {
                    if retain_feedback && let Some(locals) = &port.local {
                        for local in locals {
                            self.io.previous[local.slot].1 = signal(&previous.tags, &local.name);
                        }
                    }
                }
                (Operation::Text(port), _) => {
                    if retain_feedback {
                        for local in port.locals() {
                            self.io.previous[local.slot].1 = signal(&previous.tags, &local.name);
                        }
                    }
                }
                (Operation::Row(_), _) => {}
                // Recompute sensors and lamps from the new bindings on the next tick.
                (Operation::Beam { .. } | Operation::LoadCell(_), _) => {}
                (Operation::Light { grip: None, .. }, _) => {}
                _ => return Ok(false),
            }
        }
        self.used = old.used;
        self.io.pending = true;
        Ok(true)
    }
}

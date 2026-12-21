//! Keep the same arrival and departure ordering as the browser's sensors.
//! An outlet may remove a product before it appears in a UI frame.
use crate::World;
use oip_cargo_geometry::host::{self as geo, Group, Session};
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone)]
struct Watch {
    key: String,
    part: String,
    link: String,
    cargo: u32,
    exit: Option<bool>,
    log: bool,
}

impl Watch {
    fn emit(
        &self,
        cargo: u32,
        center: [f64; 3],
        t: f64,
        stop: &mut Option<Value>,
        logs: &mut Vec<Value>,
    ) {
        if !self.log && stop.is_some() {
            return;
        }
        let mut hit = json!({"zoneKey":self.key,"kind":"zone","t":t,"part":self.part,"link":self.link,"cargo":cargo,"at":center});
        if let Some(exit) = self.exit {
            hit["exit"] = exit.into();
        }
        if self.log {
            logs.push(json!({"hit":hit,"time":t}));
        } else {
            *stop = Some(hit);
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Zones {
    history: Session,
    rules: Vec<Watch>,
    removed: Vec<f64>,
}

impl Zones {
    fn watches(&self, part: &str, link: &str) -> bool {
        self.rules.iter().any(|r| r.part == part && r.link == link)
    }

    fn sample(
        &mut self,
        (part, link): (&str, &str),
        center: [f64; 3],
        ids: &[u32],
        t: f64,
        stop: &mut Option<Value>,
        logs: &mut Vec<Value>,
    ) {
        let matches = |(_, r): &(usize, &Watch)| r.part == part && r.link == link;
        for &id in ids {
            for (i, rule) in self.rules.iter().enumerate().filter(matches) {
                if self
                    .history
                    .scalar(Group::Watches, || geo::watch_arrival(i, id, rule.cargo))
                    && rule.exit != Some(true)
                {
                    rule.emit(id, center, t, stop, logs);
                }
            }
        }
        for (i, rule) in self.rules.iter().enumerate().filter(matches) {
            let n = self.history.command(Group::Watches, &mut [], || {
                geo::watch_finish(i, rule.exit == Some(true))
            });
            if n > 0 {
                self.removed.resize(n, 0.);
                self.history.resize(&mut self.removed, 0);
                for &id in &self.removed {
                    rule.emit(id as u32, center, t, stop, logs);
                    if !rule.log {
                        break;
                    }
                }
            }
        }
    }
}

impl World {
    pub(super) fn watch_zones(&mut self, config: &Value) -> Result<(), String> {
        let watches = &mut self.monitors.zones;
        let mut prior: HashMap<_, _> = watches
            .rules
            .iter()
            .enumerate()
            .map(|(i, r)| (&r.key, i))
            .collect();
        let mut layout = Vec::new();
        let mut rules = Vec::new();
        for row in config
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| r["disabled"] != true)
        {
            let part = row["part"].as_str().ok_or("missing sensor")?.to_owned();
            let link = row["link"].as_str().ok_or("missing zone")?.to_owned();
            let exit = row["exit"].as_bool();
            let key = json!([part, link, row["cargo"], exit == Some(true)]).to_string();
            layout.push(prior.remove(&key).map_or(-1., |n| n as f64));
            rules.push(Watch {
                part,
                link,
                key,
                exit,
                cargo: row["cargo"].as_u64().unwrap_or(0) as u32,
                log: row["logOnly"] == true,
            });
        }
        watches
            .history
            .command(Group::Watches, &mut layout, || geo::watch_layout());
        watches.rules = rules;
        if let Some(line) = &mut self.guided {
            line.watch_zones(|i, link| watches.watches(&self.parts[i].id, link));
        } else {
            for p in &mut self.parts {
                p.sensors.watch_zones(|link| watches.watches(&p.id, link));
            }
        }
        Ok(())
    }

    pub(crate) fn rewatch_zones(&mut self) {
        self.monitors.events.invalidate_driven();
        let watches = &self.monitors.zones;
        if watches.rules.is_empty() || self.guided.is_some() {
            return;
        }
        for p in &mut self.parts {
            p.sensors.watch_zones(|link| watches.watches(&p.id, link));
        }
    }

    pub(super) fn check_zones(&mut self) -> Option<Value> {
        let watches = &mut self.monitors.zones;
        if watches.rules.is_empty() {
            return None;
        }
        // Sensors run before physics increments the completed step count.
        let t = self.steps.saturating_sub(1) as f64 / self.hz as f64;
        let mut stop = None;
        if let Some(line) = &self.guided {
            for (i, link, center, ids) in line.watched_zones() {
                watches.sample(
                    (&self.parts[i].id, link),
                    center,
                    ids,
                    t,
                    &mut stop,
                    &mut self.monitors.logs,
                );
            }
        } else {
            for p in &self.parts {
                for (link, center, ids) in p.sensors.watched_zones() {
                    watches.sample(
                        (&p.id, link),
                        center,
                        ids,
                        t,
                        &mut stop,
                        &mut self.monitors.logs,
                    );
                }
            }
        }
        stop
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remembers_the_occupants_in_sensor_order() {
        let mut zones = Zones::default();
        zones.rules.push(Watch {
            key: "a".into(),
            part: "p".into(),
            link: "mouth".into(),
            cargo: 0,
            exit: Some(true),
            log: true,
        });
        zones
            .history
            .command(Group::Watches, &mut [-1.], || geo::watch_layout());
        let mut logs = vec![];
        let mut hit = None;
        for ids in [&[21u32, 8, 3][..], &[8, 1]] {
            zones.sample(("p", "mouth"), [0.; 3], ids, 0.1, &mut hit, &mut logs);
        }
        assert_eq!(logs[0]["hit"]["cargo"], 21);
        assert_eq!(logs[1]["hit"]["cargo"], 3);
        assert!(hit.is_none());
    }
}

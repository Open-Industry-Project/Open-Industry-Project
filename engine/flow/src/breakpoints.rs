const NONE: u32 = 0;
const PAUSE: u32 = 1;
const LOG: u32 = 2;

#[derive(Clone, Default)]
pub(super) struct Breakpoints {
    pause_kinds: u32,
    stall_seconds: f64,
    rules: Vec<Rule>,
    fired: Vec<bool>,
    stopped_stalls: Vec<u32>,
}

#[derive(Clone, Copy)]
struct Rule {
    kind: u32,
    part: u32,
    link: u32,
    any_link: bool,
    product: u32,
    log_only: bool,
    once: usize,
}

flow_methods! {
    fn watch_events(&mut self, pause_kinds: u32, stall_seconds: f64) {
        let b = &mut self.breakpoints;
        b.pause_kinds = pause_kinds;
        b.stall_seconds = stall_seconds;
        b.rules.clear();
        // Reconfiguring an active run keeps consumed logpoints and live stall IDs.
    }

    fn repeat_event(&mut self, kind: u32, part: u32, link: u32, any_link: bool, product: u32, log_only: bool, once: usize) {
        let b = &mut self.breakpoints;
        if once >= b.fired.len() {
            b.fired.resize(once + 1, false);
        }
        b.rules.push(Rule {
            kind,
            part,
            link,
            any_link,
            product,
            log_only,
            once,
        });
    }

    fn event_action(&mut self, kind: u32, part: u32, link: u32, product: u32, stall: u32, elapsed: f64, active: bool) -> u32 {
        let b = &mut self.breakpoints;
        let mut insert_at = 0;
        if stall != 0 {
            if !active || elapsed + 1e-9 < b.stall_seconds {
                return NONE;
            }
            match b.stopped_stalls.binary_search(&stall) {
                Ok(_) => return NONE,
                Err(i) => insert_at = i,
            }
        }
        let mut pause = b.pause_kinds & kind != 0;
        let mut log = false;
        for rule in &b.rules {
            if rule.kind != kind || (rule.product != 0 && rule.product != product) {
                continue;
            }
            let matches = if rule.any_link {
                rule.part == 0 || rule.part == part
            } else {
                rule.part == part && rule.link == link
            };
            if !matches || b.fired[rule.once] {
                continue;
            }
            if rule.log_only {
                log = true;
                // More steps can run before the editor receives the log and disarms it.
                if rule.once != 0 {
                    b.fired[rule.once] = true;
                }
            } else {
                pause = true;
            }
        }
        if stall != 0 && (pause || log) {
            b.stopped_stalls.insert(insert_at, stall);
        }
        if pause {
            PAUSE
        } else if log {
            LOG
        } else {
            NONE
        }
    }

    fn close_stall(&mut self, id: u32) {
        let stopped = &mut self.breakpoints.stopped_stalls;
        if let Ok(i) = stopped.binary_search(&id) {
            stopped.remove(i);
        }
    }

    // Restore by logical rule and episode IDs. A branch can assign different
    // slots to its one-shot rules, and closed stalls need no entry.
    fn event_consumed(&mut self, once: usize, stall: u32) -> bool {
        let b = &self.breakpoints;
        if stall != 0 {
            b.stopped_stalls.binary_search(&stall).is_ok()
        } else {
            b.fired.get(once).copied().unwrap_or(false)
        }
    }

    fn restore_consumed(&mut self, once: usize, stall: u32) {
        let b = &mut self.breakpoints;
        if stall != 0 {
            if let Err(i) = b.stopped_stalls.binary_search(&stall) {
                b.stopped_stalls.insert(i, stall);
            }
        } else if once != 0 {
            if b.fired.len() <= once {
                b.fired.resize(once + 1, false);
            }
            b.fired[once] = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restoring_consumed_rules_does_not_dispatch_events() {
        restore_consumed(5, 0);
        restore_consumed(0, 7);
        restore_consumed(0, 2);
        restore_consumed(0, 2);
        watch_events(2, 1.);
        repeat_event(1, 0, 0, true, 0, true, 5);
        assert!(event_consumed(5, 0));
        assert!(event_consumed(0, 7));
        assert_eq!(event_action(1, 0, 0, 0, 0, 0., true), NONE);
        assert_eq!(event_action(2, 0, 0, 0, 2, 1., true), NONE);
        close_stall(2);
        assert!(!event_consumed(0, 2));
        assert_eq!(event_action(2, 0, 0, 0, 2, 1., true), PAUSE);
    }

    #[test]
    fn scope_precedence_and_one_shot_logs() {
        watch_events(0, 2.);
        repeat_event(1, 3, 0, true, 7, true, 1);
        repeat_event(1, 3, 4, false, 0, false, 0);
        let event = |part, link, product| event_action(1, part, link, product, 0, 0., true);
        assert_eq!(event(2, 5, 7), NONE);
        assert_eq!(event(3, 5, 6), NONE);
        assert_eq!(event(3, 4, 7), PAUSE);
        assert_eq!(event(3, 5, 7), NONE);
        repeat_event(1, 0, 0, true, 7, true, 2);
        assert_eq!(event(2, 5, 7), LOG);
        assert_eq!(event(2, 5, 7), NONE);
    }

    #[test]
    fn stall_only_triggers_once_while_occupied() {
        let stall = |elapsed, active| event_action(2, 3, 0, 0, 1, elapsed, active);
        watch_events(2, 2.);
        assert_eq!(stall(1.99, true), NONE);
        assert_eq!(stall(2., false), NONE);
        assert_eq!(stall(2. - 1e-10, true), PAUSE);
        watch_events(2, 1.);
        assert_eq!(stall(3., true), NONE);
        close_stall(1);
        assert_eq!(stall(3., true), PAUSE);
    }
}

use oip_runtime::{
    Command::{self, *},
    Host, Outcome,
    Phase::{self, *},
    Runtime, advance, catch_up,
};

const NONE: f64 = f64::NAN;
const WORLD: u32 = 37;
const FLAGS: u32 = 5;
type Event = (Phase, f64, f64);

#[derive(Default)]
struct Fixture {
    ms: f64,
    solve_ms: f64,
    events: Vec<Event>,
    begin: u32,
    defer_at: Option<u64>,
    mismatch: bool,
    hit: Option<u64>,
    fail_solve: bool,
}

impl Host for Fixture {
    type Error = &'static str;

    fn now(&self) -> f64 {
        self.ms
    }

    fn call(&mut self, op: Phase, a: f64, b: f64) -> Result<u32, Self::Error> {
        self.events.push((op, a, b));
        Ok(match op {
            Scan => self.mismatch as u32,
            Begin if self.defer_at == Some(a as u64) => 2,
            Begin => self.begin,
            Surfaces => WORLD,
            Solve => panic!("the runtime must invoke Host::solve directly"),
            Breakpoint => (self.hit == Some(a as u64)) as u32,
            HasController => 1,
            _ => 0,
        })
    }

    fn solve(&mut self, world: u32, dt: f64) -> Result<u32, Self::Error> {
        self.events.push((Solve, world.into(), dt));
        self.ms += self.solve_ms;
        if self.fail_solve {
            return Err("solver failed");
        }
        Ok(FLAGS)
    }
}

impl Fixture {
    fn send(&mut self, run: &mut Runtime, command: Command, a: f64, b: f64, c: f64) {
        run.command(command as u32, a, b, c, self).unwrap();
    }

    fn start(&mut self) -> Runtime {
        let mut run = Runtime::new(100, self.ms);
        self.send(&mut run, Start, 0., 0., 0.);
        run
    }

    fn pump(&mut self, run: &mut Runtime, elapsed_ms: f64) -> usize {
        self.ms += elapsed_ms;
        self.events.clear();
        run.pump(self).unwrap();
        self.events.iter().filter(|e| e.0 == Solve).count()
    }

    fn publications(&self) -> Vec<Event> {
        self.events
            .iter()
            .copied()
            .filter(|e| matches!(e.0, Publish | Reply | Hit | Interrupted))
            .collect()
    }
}

#[test]
fn contact_phases_pass_world_and_flags_across_the_direct_solve() {
    let mut host = Fixture::default();
    let result = advance(&mut host, 41, 0.025, false).unwrap();
    assert!(result == Outcome::Complete);
    assert_eq!(
        host.events,
        [
            (Scan, 42., 0.),
            (Begin, 41., 0.),
            (Parts, 0., 0.),
            (AfterParts, 0., 0.),
            (Flow, 0., 0.),
            (Drives, 0., 0.),
            (Surfaces, 0., 0.),
            (Solve, WORLD.into(), 0.025),
            (Commit, 42., FLAGS.into()),
            (Checkpoint, 42., 0.),
        ]
    );

    host.events.clear();
    host.begin = 1;
    assert!(advance(&mut host, 42, 0.025, false).unwrap() == Outcome::Complete);
    assert_eq!(
        host.events,
        [
            (Scan, 43., 0.),
            (Begin, 42., 0.),
            (Commit, 43., 0.),
            (Checkpoint, 43., 0.),
        ]
    );
}

#[test]
fn wake_deadlines_follow_fractional_steps_through_jitter_and_solve_time() {
    let mut host = Fixture {
        ms: 123.,
        solve_ms: 2.4,
        ..Fixture::default()
    };
    let mut run = Runtime::new(60, 0.);
    host.send(&mut run, Start, 0., 0., 0.);
    for tick in 1..=600 {
        let due = 123. + tick as f64 * 1000. / 60.;
        assert!((run.next_wake_ms(None) - due).abs() < 1e-8);
        let delay = due - host.ms;
        if tick % 5 == 0 {
            assert_eq!(host.pump(&mut run, delay - 0.25), 0);
            assert!((run.next_wake_ms(None) - due).abs() < 1e-8);
        }
        let wait = due - host.ms + (tick % 4) as f64 + 0.25;
        assert_eq!(host.pump(&mut run, wait), 1);
    }
}

#[test]
fn wake_deadlines_batch_fast_steps_and_reset_after_stalls_and_pause() {
    let mut host = Fixture::default();
    let mut run = host.start();
    host.send(&mut run, Scale, 4., 0., 0.);
    assert_eq!(run.next_wake_ms(None), 10.);
    assert_eq!(host.pump(&mut run, 11.), 4);
    assert_eq!(run.next_wake_ms(None), 20.);
    assert_eq!(host.pump(&mut run, 500.), 20);
    assert_eq!(run.next_wake_ms(None), host.ms + 10.);
    host.send(&mut run, Pause, 1., 0., 0.);
    assert_eq!(host.pump(&mut run, 100.), 0);
    assert_eq!(run.next_wake_ms(None), host.ms + 8.);
    host.send(&mut run, Scale, 0.25, 0., 0.);
    host.send(&mut run, Pause, 0., 0., 0.);
    assert_eq!(host.pump(&mut run, 100.), 0);
    assert_eq!(run.next_wake_ms(None), host.ms + 8.);
    assert_eq!(host.pump(&mut run, 27.), 0);
    assert_eq!(run.next_wake_ms(None), host.ms + 13.);
}

#[test]
fn display_phase_only_changes_the_wake_and_leaves_the_clock_running() {
    let mut host = Fixture::default();
    let mut run = host.start();
    for tick in 1..=100 {
        let due = tick as f64 * 10.;
        assert_eq!(run.next_wake_ms(None), due);
        // A deadline midway between refreshes needs no delay.
        assert_eq!(run.next_wake_ms(Some((-5., 10.))), due);
        assert_eq!(run.next_wake_ms(Some((0., 1000. / 144.))), due);
        assert_eq!(run.next_wake_ms(Some((-3000., 10.))), due);
        let wake = run.next_wake_ms(Some((0., 10.)));
        assert!((wake - due - 10. / 3.).abs() < 1e-9);
        let wait = wake - host.ms + 0.5;
        assert_eq!(host.pump(&mut run, wait), 1);
    }
    host.send(&mut run, Scale, 10., 0., 0.);
    assert_eq!(run.next_wake_ms(Some((0., 10.))), run.next_wake_ms(None));
    host.send(&mut run, Pause, 1., 0., 0.);
    assert_eq!(run.next_wake_ms(Some((0., 10.))), run.next_wake_ms(None));
}

#[test]
fn refresh_samples_keep_publications_clear_of_a_drifting_display() {
    let mut host = Fixture {
        solve_ms: 1.,
        ..Fixture::default()
    };
    let mut run = Runtime::new(60, 0.);
    host.send(&mut run, Start, 0., 0., 0.);
    let refresh = 1000. / 59.95;
    let mut sample = 0.;
    for tick in 1..=3600 {
        if tick % 60 == 1 {
            sample = (host.ms / refresh).floor() * refresh;
        }
        let wake = run.next_wake_ms(Some((sample, refresh)));
        let wait = (wake - host.ms).ceil() + 0.25;
        assert_eq!(host.pump(&mut run, wait), 1);
        let phase = host.ms % refresh;
        assert!(phase > 1. && phase < refresh - 1., "tick {tick} at {phase}");
        let due = (tick + 1) as f64 * 1000. / 60.;
        assert!((run.next_wake_ms(None) - due).abs() < 1e-7);
    }
}

#[test]
fn refresh_wakes_account_for_wall_time_even_when_the_display_stops() {
    let mut host = Fixture {
        solve_ms: 1.,
        ..Fixture::default()
    };
    let mut run = Runtime::new(60, 0.);
    let interval = 1000. / 59.95;
    assert!(run.refresh_backup_ms(0., interval).is_none());
    host.send(&mut run, Start, 0., 0., 0.);
    assert_eq!(host.pump(&mut run, 4.), 0);
    let mut steps = 0;
    let mut backup = 0.;
    for index in 1..=3600 {
        let frame = index as f64 * interval;
        backup = run.refresh_backup_ms(frame, interval).unwrap();
        assert!(backup > frame + interval && backup < frame + interval * 1.5);
        let wake = frame + 0.35;
        let wait = wake - host.ms;
        steps += host.pump(&mut run, wait);
        assert_eq!(steps, (wake * 60. / 1000.) as usize);
    }
    let wait = backup - host.ms;
    steps += host.pump(&mut run, wait);
    assert_eq!(steps, (backup * 60. / 1000.) as usize);
    let due = (steps + 1) as f64 * 1000. / 60.;
    assert!((run.next_wake_ms(None) - due).abs() < 1e-7);
}

#[test]
fn refresh_wakes_require_a_running_world_at_a_matching_rate() {
    let mut host = Fixture::default();
    let mut run = host.start();
    assert_eq!(run.refresh_backup_ms(30., 10.5), Some(42.5));
    assert!(run.refresh_backup_ms(30., 1000. / 144.).is_none());
    assert!(run.refresh_backup_ms(NONE, 10.).is_none());
    assert!(run.refresh_backup_ms(30., NONE).is_none());
    host.send(&mut run, Scale, 2., 0., 0.);
    assert!(run.refresh_backup_ms(30., 5.).is_none());
    host.send(&mut run, Scale, 1., 0., 0.);
    host.send(&mut run, Pause, 1., 0., 0.);
    host.send(&mut run, Step, 1., NONE, NONE);
    assert!(run.refresh_backup_ms(30., 10.).is_none());
    assert_eq!(host.pump(&mut run, 10.), 1);
    host.send(&mut run, Pause, 0., 0., 0.);
    assert!(run.refresh_backup_ms(30., 10.).is_none());
    assert_eq!(host.pump(&mut run, 10.), 0);
    host.defer_at = Some(1);
    assert_eq!(host.pump(&mut run, 10.), 0);
    assert!(run.refresh_backup_ms(30., 10.).is_none());
}

#[test]
fn wall_time_scales_and_discards_excess_backlog_and_paused_time() {
    let mut host = Fixture::default();
    let mut run = Runtime::new(100, 0.);
    assert_eq!(host.pump(&mut run, 1_000.), 0);
    host.send(&mut run, Start, 0., 0., 0.);
    assert_eq!(host.pump(&mut run, 9.), 0);
    assert_eq!(host.pump(&mut run, 1.), 1);
    assert_eq!(host.publications(), [(Publish, 0., 0.)]);
    host.send(&mut run, Scale, 2., 0., 0.);
    assert_eq!(host.pump(&mut run, 4.), 0);
    assert_eq!(host.pump(&mut run, 1.), 1);
    assert_eq!(catch_up(0.125, 60), 3);
    assert_eq!(catch_up(2., 100), 10);
    assert_eq!(host.pump(&mut run, 500.), 10);
    assert_eq!(host.pump(&mut run, 0.), 0);

    host.send(&mut run, Pause, 1., 0., 0.);
    assert_eq!(host.pump(&mut run, 40.), 0);
    assert_eq!(host.events, [(HasController, 0., 0.), (Publish, 1., 1.)]);
    host.pump(&mut run, 500.);
    assert!(host.events.is_empty());
    host.send(&mut run, Dirty, 0., 0., 0.);
    host.pump(&mut run, 0.);
    assert_eq!(host.events, [(Publish, 1., 0.)]);
    host.pump(&mut run, 0.);
    assert!(host.events.is_empty());
    host.send(&mut run, Pause, 0., 0., 0.);
    assert_eq!(host.pump(&mut run, 5_000.), 0);
    assert_eq!(host.pump(&mut run, 5.), 1);
    assert_eq!(host.events[0], (Scan, 13., 0.));
}

#[test]
fn manual_steps_publish_before_fifo_replies_and_interrupt_at_a_breakpoint() {
    let mut host = Fixture {
        hit: Some(6),
        ..Fixture::default()
    };
    let mut run = host.start();
    host.send(&mut run, Pause, 1., 0., 0.);
    host.send(&mut run, Step, 1., NONE, 11.);
    host.send(&mut run, Step, 0., 0.03, 12.);
    host.send(&mut run, Step, 1., NONE, NONE);
    host.send(&mut run, Step, 10., NONE, 13.);
    host.send(&mut run, Step, 2., NONE, 14.);
    assert_eq!(host.pump(&mut run, 0.), 6);
    assert_eq!(
        host.publications(),
        [
            (Publish, 1., 1.),
            (Reply, 11., 1.),
            (Reply, 12., 2.),
            (Hit, 13., 2.),
            (Interrupted, 14., 0.),
        ]
    );
    host.pump(&mut run, 100.);
    assert!(host.events.is_empty());
    host.send(&mut run, Step, 1., NONE, 15.);
    host.send(&mut run, Pause, 0., 0., 0.);
    host.send(&mut run, Step, 1., NONE, 16.);
    assert_eq!(
        host.events,
        [(Interrupted, 15., 0.), (Interrupted, 16., 0.)]
    );
    assert_eq!(host.pump(&mut run, 500.), 0);
    assert_eq!(host.pump(&mut run, 10.), 1);
    assert_eq!(host.events[0], (Scan, 7., 0.));
}

#[test]
fn deferred_transition_resumes_at_checkpoint_once_and_keeps_earlier_replies() {
    let mut host = Fixture {
        begin: 2,
        ..Fixture::default()
    };
    let mut run = host.start();
    host.send(&mut run, Pause, 1., 0., 0.);
    host.send(&mut run, Step, 0., NONE, 1.);
    host.send(&mut run, Step, 2., NONE, 2.);
    host.pump(&mut run, 0.);
    assert_eq!(host.events, [(Scan, 1., 0.), (Begin, 0., 0.)]);
    host.begin = 0;
    host.pump(&mut run, 2_000.);
    assert_eq!(
        host.events,
        [
            (Checkpoint, 1., 0.),
            (Breakpoint, 1., 0.),
            (Publish, 1., 1.),
            (Reply, 1., 0.),
        ]
    );
    assert_eq!(host.pump(&mut run, 0.), 1);
    assert_eq!(host.events[0], (Scan, 2., 0.));
    assert_eq!(host.publications(), [(Publish, 1., 1.), (Reply, 2., 2.)]);
}

#[test]
fn deferred_last_step_preserves_the_burst_limit() {
    let mut host = Fixture {
        defer_at: Some(4),
        ..Fixture::default()
    };
    let mut run = host.start();
    assert_eq!(host.pump(&mut run, 200.), 4);
    assert!(host.publications().is_empty());
    assert_eq!(host.pump(&mut run, 1_000.), 0);
    assert_eq!(host.events[0], (Checkpoint, 5., 0.));
    assert_eq!(host.pump(&mut run, 1.), 0);
    assert_eq!(host.pump(&mut run, 9.), 1);
}

#[test]
fn mismatched_scan_and_solver_errors_abort_before_commit() {
    let mut host = Fixture {
        mismatch: true,
        ..Fixture::default()
    };
    assert!(advance(&mut host, 8, 0.01, false).unwrap() == Outcome::Mismatch);
    assert_eq!(host.events, [(Scan, 9., 0.)]);
    let mut run = host.start();
    host.pump(&mut run, 10.);
    assert_eq!(host.events, [(Scan, 1., 0.)]);
    host.mismatch = false;
    host.fail_solve = true;
    host.events.clear();
    assert_eq!(run.pump(&mut host), Err("solver failed"));
    assert_eq!(host.events[0], (Scan, 1., 0.));
    assert_eq!(host.events.last(), Some(&(Solve, WORLD.into(), 0.01)));
}

#[test]
fn manual_budget_carries_partial_counts_into_reply_and_resume() {
    let mut host = Fixture {
        solve_ms: 20.,
        ..Fixture::default()
    };
    let mut run = host.start();
    host.send(&mut run, Pause, 1., 0., 0.);
    host.send(&mut run, Step, 3., NONE, 7.);
    host.send(&mut run, Step, 5., NONE, 8.);
    assert_eq!(host.pump(&mut run, 0.), 2);
    assert_eq!(host.publications(), [(Publish, 1., 1.)]);
    assert_eq!(host.pump(&mut run, 0.), 2);
    assert_eq!(host.publications(), [(Publish, 1., 1.), (Reply, 7., 3.)]);
    host.send(&mut run, Pause, 0., 0., 0.);
    assert_eq!(host.events.last(), Some(&(Interrupted, 8., 1.)));
}

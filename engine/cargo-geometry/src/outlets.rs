//! One guided line per instance. The plan uses pre-compaction rows so that
//! each eye sees releases and exits at its own position in the parts phase.
use super::{DATA, handling::advance_feed, run, sensing::zone_point};
use std::cell::RefCell;
pub(super) mod eyes;

#[derive(Clone, Default)]
struct Feed {
    period: f64,
    rearm: bool,
    spacing: bool,
    disabled: bool,
    enabled: bool,
    used: bool,
    clock: [f64; 4],
    first: Option<usize>,
}

#[derive(Clone, Default)]
struct Outlet {
    preceding: usize,
    rate: bool,
    zone: [f64; 8],
    blocked: bool,
    count: f64,
    time: f64,
    cycles: Vec<f64>,
    age: f64,
}

#[derive(Clone)]
struct Source {
    pos: [f64; 3],
    // Outlet and count filter, bound once in declaration order.
    outlets: Vec<(usize, bool)>,
}

#[derive(Clone, Copy)]
struct Body {
    id: usize,
    born: f64,
    feed: usize,
    slot: usize,
}

#[derive(Clone, Default)]
pub(super) struct Line {
    eyes: Vec<eyes::Eye>,
    feeds: Vec<Feed>,
    active: Vec<usize>,
    sources: Vec<Source>,
    outlets: Vec<Outlet>,
    bodies: Vec<Body>,
    free: Vec<usize>,
    spawned: usize,
    completed: usize,
    cycle: f64,
    hits: Vec<(usize, usize)>,
    removed: Vec<(usize, usize)>,
}

thread_local! {
    pub(super) static LINE: RefCell<Line> = RefCell::new(Line::default());
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn line_init(feeds: usize, sinks: usize) -> usize {
    run(|d| {
        let mut line = Line::default();
        let (timing, d) = d.split_at(feeds * 4);
        for &[period, rearm, spacing, disabled] in timing.as_chunks::<4>().0 {
            line.feeds.push(Feed {
                period,
                rearm: rearm != 0.,
                spacing: spacing != 0.,
                disabled: disabled != 0.,
                ..Feed::default()
            });
        }
        let (zones, mut d) = d.split_at(sinks * 10);
        for zone in zones.as_chunks::<10>().0 {
            line.outlets.push(Outlet {
                preceding: zone[0] as usize,
                rate: zone[1] != 0.,
                zone: zone[2..].try_into().unwrap(),
                ..Outlet::default()
            });
        }
        while !d.is_empty() {
            let feed = line.sources.len();
            let pos = d[..3].try_into().unwrap();
            let (pairs, rest) = d[4..].split_at(d[3] as usize * 2);
            let outlets = pairs
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&[id, matches]| (id as usize, matches != 0.))
                .collect();
            line.sources.push(Source { pos, outlets });
            if feed >= feeds {
                line.spawned += 1;
                line.bodies.push(Body {
                    id: line.spawned,
                    born: 0.,
                    feed,
                    slot: line.bodies.len(),
                });
            }
            d = rest;
        }
        let authored = line.spawned;
        LINE.replace(line);
        authored
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn line_use(feed: usize) {
    LINE.with_borrow_mut(|line| line.feeds[feed].used = true);
}

#[cfg(test)]
fn line_first(feed: usize) -> i32 {
    LINE.with_borrow(|line| line.feeds[feed].first.map_or(-1, |i| i as i32))
}

impl Line {
    fn release(&mut self, now: f64, dt: f64, output: &mut Vec<f64>) {
        let mut kept = 0;
        for j in 0..self.active.len() {
            let i = self.active[j];
            let f = &mut self.feeds[i];
            if std::mem::take(&mut f.used) {
                f.clock[1] = 1. - f.clock[1];
            }
            let n = advance_feed(&mut f.clock, f.enabled, f.rearm, f.spacing, f.period, dt, 8);
            // A disabled clock can still count down the spacing interval.
            if (f.enabled && f.clock[1] == 0.) || (!f.rearm && !f.spacing && f.clock[2] > 0.) {
                self.active[kept] = i;
                kept += 1;
            }
            f.first = (n > 0).then_some(self.bodies.len());
            if n > 0 || now == 0. {
                output.extend([i as f64, f.clock[3]]);
                output[5] += 1.;
            }
            for _ in 0..n {
                self.spawned += 1;
                self.bodies.push(Body {
                    id: self.spawned,
                    born: now,
                    feed: i,
                    slot: 0,
                });
            }
        }
        self.active.truncate(kept);
    }

    fn visit(&mut self, i: usize, [x, y, z]: [f64; 3], fresh: bool, now: f64, watching: bool) {
        let b = self.bodies[i];
        for &(id, matches) in &self.sources[b.feed].outlets {
            let out = &mut self.outlets[id];
            if (out.blocked && !watching) || (fresh && b.feed >= out.preceding) {
                continue;
            }
            let [cx, cy, cz, hx, hy, hz, c, s] = out.zone;
            if !zone_point(x, y, z, cx, cy, cz, hx, hy, hz, c, s) {
                continue;
            }
            if watching {
                self.hits.push((id, b.id));
            }
            if out.blocked {
                continue;
            }
            self.removed.push((i, id));
            out.cycles.push(now - b.born);
            if matches {
                out.count += 1.;
                out.age += now - b.born;
            }
            break;
        }
    }

    fn exits(&mut self, now: f64, output: &mut Vec<f64>) {
        // The general world removes high indices first within each outlet.
        // Keep that summation order even for simultaneous completions.
        for (id, out) in self.outlets.iter_mut().enumerate() {
            let changed = !out.cycles.is_empty();
            if changed {
                out.time += std::mem::take(&mut out.age);
                self.completed += out.cycles.len();
                for age in out.cycles.drain(..).rev() {
                    self.cycle += age;
                }
            }
            if changed || now == 0. || (out.rate && out.count > 0.) {
                output.extend([id as f64, out.count, out.time]);
                output[6] += 1.;
            }
        }
        for &(id, body) in &self.hits {
            output.extend([id as f64, body as f64]);
        }
    }

    fn compact(&mut self, old: usize, output: &mut Vec<f64>) {
        let first = self.removed.first().map_or(old, |&(i, _)| old.min(i));
        let mut kept = first;
        let mut exits = self.removed.iter().peekable();
        for i in first..self.bodies.len() {
            let mut b = self.bodies[i];
            let removed = exits.next_if(|&&(row, _)| row == i).is_some();
            if i >= old {
                // A same-tick exit is visible to earlier eyes but has no solver row.
                if !removed {
                    b.slot = self.free.pop().unwrap_or(kept);
                }
                output.extend([b.id as f64, b.feed as f64, b.slot as f64]);
            } else if removed {
                self.free.push(b.slot);
            }
            if !removed {
                self.bodies[kept] = b;
                kept += 1;
            }
        }
        self.bodies.truncate(kept);
        for &(row, sink) in &self.removed {
            output.extend([row as f64, (sink + 1) as f64]);
        }
        output[3] = first as f64;
    }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn line_plan(now: f64, dt: f64, wake: bool, watching: bool) -> usize {
    LINE.with_borrow_mut(|l| {
        DATA.with_borrow_mut(|d| {
            let old = l.bodies.len();
            let mut at = 0;
            if wake {
                l.active.clear();
                for (i, f) in l.feeds.iter_mut().enumerate() {
                    f.enabled = !f.disabled && d[i] != 0.;
                    l.active.push(i);
                }
                at = l.feeds.len();
            }
            for out in &mut l.outlets {
                out.blocked = d[at] != 0.;
                at += 1;
            }
            l.hits.clear();
            l.removed.clear();
            let dirty = !l.active.is_empty();
            // Existing bodies precede all releases. The solver supplies only rows
            // near an outlet, in creation order.
            for &[row, x, y, z] in d[at..].as_chunks::<4>().0 {
                l.visit(row as usize, [x, y, z], false, now, watching);
            }
            d.clear();
            d.resize(10, 0.);
            l.release(now, dt, d);
            for i in old..l.bodies.len() {
                l.visit(i, l.sources[l.bodies[i].feed].pos, true, now, watching);
            }
            l.exits(now, d);
            d[0] = l.spawned as f64;
            d[1] = l.completed as f64;
            d[2] = l.cycle;
            d[4] = (dirty || !l.removed.is_empty()) as u8 as f64;
            d[7] = l.hits.len() as f64;
            d[8] = (l.bodies.len() - old) as f64;
            d[9] = l.removed.len() as f64;
            l.compact(old, d);
            d.len()
        })
    })
}

// Checkpoints append source and tracker bindings to the deterministic state.
// The next latch supplies all gates before the first step of a restored run.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn line_state(tick: f64, full: bool) -> usize {
    LINE.with_borrow(|l| {
        DATA.with_borrow_mut(|d| {
            d.clear();
            d.extend([tick, l.spawned as f64, l.completed as f64, l.cycle]);
            for f in &l.feeds {
                let [armed, paused, remaining, count] = f.clock;
                d.extend([
                    armed + 2. * paused + 4. * f.used as u8 as f64,
                    remaining,
                    count,
                ]);
            }
            for out in &l.outlets {
                d.extend([out.count, out.time]);
            }
            for b in &l.bodies {
                d.extend([b.id as f64, b.born]);
            }
            if full {
                for f in &l.feeds {
                    d.push(f.first.map_or(-1., |v| v as f64));
                }
                for b in &l.bodies {
                    d.extend([b.feed as f64, b.slot as f64]);
                }
                d.extend(l.free.iter().map(|&i| i as f64));
            }
            d.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn line_restore(count: usize) {
    LINE.with_borrow_mut(|l| {
        run(|d| {
            l.spawned = d[1] as usize;
            l.completed = d[2] as usize;
            l.cycle = d[3];
            let mut at = 4;
            for f in &mut l.feeds {
                let flags = d[at] as u8;
                f.clock = [
                    (flags & 1) as f64,
                    ((flags >> 1) & 1) as f64,
                    d[at + 1],
                    d[at + 2],
                ];
                f.used = flags & 4 != 0;
                at += 3;
            }
            for out in &mut l.outlets {
                out.count = d[at];
                out.time = d[at + 1];
                at += 2;
            }
            let bodies = at;
            at += count * 2;
            for f in &mut l.feeds {
                f.first = (d[at] >= 0.).then_some(d[at] as usize);
                at += 1;
            }
            l.bodies.clear();
            for i in 0..count {
                l.bodies.push(Body {
                    id: d[bodies + i * 2] as usize,
                    born: d[bodies + i * 2 + 1],
                    feed: d[at] as usize,
                    slot: d[at + 1] as usize,
                });
                at += 2;
            }
            l.free.clear();
            l.free.extend(d[at..].iter().map(|&slot| slot as usize));
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn sink_readout(elapsed: f64) {
    run(|d| {
        d[1] = if d[0] != 0. { d[1] / d[0] } else { 0. };
        d[0] = d[0] / elapsed * 60.;
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input(words: &[f64]) {
        DATA.with_borrow_mut(|v| {
            v.clear();
            v.extend(words);
        });
    }

    #[test]
    fn earlier_eye_observes_immediate_exit_and_blocked_zone() {
        let mut d = vec![1., 0., 0., 0.];
        for preceding in [0., 1., 1.] {
            d.extend([preceding, 0., 0., 0., 0., 1., 1., 1., 1., 0.]);
        }
        // The last outlet removes everything but counts a different product.
        d.extend([0., 0., 0., 3., 0., 1., 1., 1., 2., 0.]);
        input(&d);
        line_init(1, 3);
        input(&[1., 0., 1., 0.]);
        line_plan(2., 0.1, true, true);
        assert_eq!(line_first(0), 0);
        run(|d| {
            assert_eq!(&d[..4], &[1., 1., 0., 0.]);
            assert_eq!(&d[7..10], &[2., 1., 1.]);
            assert_eq!(&d[12..15], &[2., 0., 0.]);
            assert_eq!(&d[15..19], &[1., 1., 2., 1.]);
            assert_eq!(&d[22..], &[0., 3.]);
        });
        input(&[0., 0., 0.]);
        line_plan(2.1, 0.1, false, false);
        assert_eq!(line_first(0), -1);
    }

    #[test]
    fn checkpoint_preserves_pending_use_and_recycled_slots() {
        input(&[
            1., 1., 0., 0., 0., 0., 0., 0., 0., 1., 1., 1., 1., 0., 0., 0., 0., 1., 0., 1.,
        ]);
        line_init(1, 1);
        input(&[1., 0.]);
        line_plan(0., 0.1, true, false);
        line_use(0);
        input(&[1., 0., 0., 0., 0., 0.]);
        line_plan(0.1, 0.1, true, false);
        line_use(0);
        line_state(2., true);
        let saved = run(|d| d.to_vec());
        for _ in 0..2 {
            input(&saved);
            line_restore(0);
            input(&[1., 0.]);
            line_plan(0.2, 0.1, true, false);
            run(|d| {
                assert_eq!(&d[0..3], &[2., 1., 0.1]);
                assert_eq!(&d[12..], &[2., 0., 0.]);
            });
        }
    }
}

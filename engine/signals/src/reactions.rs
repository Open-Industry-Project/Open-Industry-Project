//! A reactive script waits on the inputs of its last call. Slots stay with
//! script instances across changes to the dispatch order.

const INSPECT: u32 = 0;
const WAIT: u32 = 1;
const CAST: u32 = 2;
const CHECK_BLOCKED: u32 = 3;
const CHECK_NEAR: u32 = 4;

const IDLE: u32 = 1;
const AGES: u32 = 2;
const BEAMS: u32 = 4;

#[derive(Clone, Copy, PartialEq)]
struct Beam {
    hit: bool,
    distance: f64,
    color: [f64; 3],
}

#[derive(Default)]
struct Reaction {
    idle: bool,
    speeds: bool,
    details: bool,
    values: Vec<f64>,
    count: usize,
    beams: Vec<Option<Beam>>,
    beam_count: usize,
    remaining: usize,
}

impl Reaction {
    fn note(&mut self, idle: bool, speeds: bool, details: bool, mix: bool) -> u32 {
        // A product mix or a set of cargo marks can change on every step.
        self.idle = idle && !(details && mix);
        self.speeds = speeds;
        self.details = details;
        self.values.clear();
        self.count = 0;
        self.beams.clear();
        self.beam_count = 0;
        self.fields(true)
    }

    fn fields(&self, beams: bool) -> u32 {
        if !self.idle {
            return 0;
        }
        IDLE | (u32::from(self.details) * AGES) | (u32::from(beams) * BEAMS)
    }

    fn stable(&self, tags: bool, driven: bool, speeds: bool, pose: bool) -> bool {
        self.idle && tags && driven && (speeds || !self.speeds) && pose
    }

    fn check(&mut self, changed: bool, mix: bool, same_beams: bool, presence_changed: bool) -> u32 {
        self.idle &= !changed && !(self.details && mix) && !presence_changed;
        self.remaining = self.count + if same_beams { 0 } else { self.beam_count };
        self.fields(!same_beams)
    }

    fn value(&mut self, record: bool, key: usize, value: f64) {
        if record {
            // A missing field compares unequal even to a newly supplied NaN.
            if self.values.len() <= key {
                self.values.resize(key + 1, f64::NAN);
            }
            self.values[key] = value;
            self.count += 1;
        } else {
            self.idle &= self.values.get(key) == Some(&value);
            self.remaining = self.remaining.saturating_sub(1);
        }
    }

    fn beam(&mut self, record: bool, key: usize, beam: Beam, same_marks: bool) {
        if record {
            if self.beams.len() <= key {
                self.beams.resize(key + 1, None);
            }
            self.beams[key] = Some(beam);
            self.beam_count += 1;
        } else {
            self.idle &= same_marks && self.beams.get(key) == Some(&Some(beam));
            self.remaining = self.remaining.saturating_sub(1);
        }
    }

    fn finish(&mut self) -> bool {
        // A key that vanished has no incoming sample.
        self.idle &= self.remaining == 0;
        self.idle
    }
}

#[derive(Default)]
pub struct Reactions {
    rows: Vec<Reaction>,
    free: Vec<usize>,
}

signal_methods! {
    Reactions, READERS,

    fn reaction_create(&mut self) -> usize {
        self.free.pop().unwrap_or_else(|| {
            self.rows.push(Reaction::default());
            self.rows.len() - 1
        })
    }

    fn reaction_release(&mut self, slot: usize) {
        self.rows[slot] = Reaction::default();
        self.free.push(slot);
    }

    fn reaction_note(&mut self, slot: usize, idle: bool, speeds: bool, details: bool, mix: bool) -> u32 {
        self.rows[slot].note(idle, speeds, details, mix)
    }

    fn reaction_wake(&mut self, slot: usize) {
        self.rows[slot].idle = false;
    }

    fn reaction_stable(&mut self, slot: usize, tags: bool, driven: bool, speeds: bool, pose: bool) -> bool {
        self.rows[slot].stable(tags, driven, speeds, pose)
    }

    // Reuse feedback and beam data only if the rig and sensing layout still match.
    fn reaction_sense(
        &mut self, feedback: f64, previous: f64, plain: bool, emitters: i32,
        cached: i32, had_beams: bool, arrivals: bool, clear: bool,
    ) -> u32 {
        if feedback != previous || !plain {
            INSPECT
        } else if emitters < 0 {
            if had_beams { INSPECT } else { WAIT }
        } else if cached != emitters {
            INSPECT
        } else if arrivals {
            CAST
        } else if clear {
            CHECK_NEAR
        } else {
            CHECK_BLOCKED
        }
    }

    fn reaction_check(
        &mut self, slot: usize, stable: bool, wake: bool, used: bool, weight: bool,
        mix: bool, same_beams: bool, presence_changed: bool,
    ) -> u32 {
        self.rows[slot].check(
            !stable || wake || used || weight,
            mix,
            same_beams,
            presence_changed,
        )
    }

    fn reaction_value(&mut self, slot: usize, record: bool, key: usize, value: f64) {
        self.rows[slot].value(record, key, value)
    }

    fn reaction_clear_beams(&mut self, slot: usize) {
        self.rows[slot].beams.clear();
        self.rows[slot].beam_count = 0;
    }

    fn reaction_beam(
        &mut self, slot: usize, record: bool, key: usize, hit: bool, distance: f64,
        r: f64, g: f64, b: f64, same_marks: bool,
    ) {
        let beam = Beam { hit, distance, color: [r, g, b] };
        self.rows[slot].beam(record, key, beam, same_marks)
    }

    fn reaction_finish(&mut self, slot: usize) -> bool {
        self.rows[slot].finish()
    }

    // An unbounded read set, moving root or closed grip needs per-step inspection.
    fn reaction_park(&mut self, slot: usize, mobile: bool, grips: bool, bounded: bool) -> u32 {
        let row = &self.rows[slot];
        if !row.idle || mobile || grips || !bounded {
            0
        } else if row.speeds {
            2
        } else {
            1
        }
    }

    fn reaction_begin(
        &mut self, calm: bool, driven: bool, layout: bool, sense: f64, previous: f64, speeds: bool,
    ) -> u32 {
        if !calm || !driven || !layout || sense != previous {
            1
        } else if !speeds {
            2
        } else {
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_read_inputs_keep_a_part_active() {
        let mut row = Reaction::default();
        assert_eq!(row.note(true, false, false, true), IDLE | BEAMS);
        assert!(row.stable(true, true, false, true));
        assert_eq!(row.check(false, true, true, false), IDLE);
        assert!(row.finish());
        assert_eq!(row.note(true, true, true, true), 0);
        assert_eq!(row.note(true, true, true, false), IDLE | AGES | BEAMS);
        assert!(!row.stable(true, true, false, true));
        assert_eq!(row.check(false, true, false, false), 0);
    }

    #[test]
    fn an_arrival_overrides_a_clear_beam_cache() {
        assert_eq!(
            reaction_sense(2., 2., true, 1, 1, true, false, true),
            CHECK_NEAR
        );
        assert_eq!(reaction_sense(2., 2., true, 1, 1, true, true, true), CAST);
        assert_eq!(
            reaction_sense(2., 1., true, 1, 1, true, true, true),
            INSPECT
        );
        assert_eq!(
            reaction_sense(2., 2., true, 2, 1, true, false, true),
            INSPECT
        );
    }

    #[test]
    fn changed_key_sets_wake_even_when_the_values_match() {
        let mut row = Reaction::default();
        row.note(true, false, false, false);
        row.value(true, 7, 1.);
        row.check(false, false, true, false);
        row.value(false, 6, 1.);
        assert!(!row.finish());
        row.note(true, false, false, false);
        row.value(true, 7, 1.);
        row.check(false, false, true, false);
        assert!(!row.finish());
    }
}

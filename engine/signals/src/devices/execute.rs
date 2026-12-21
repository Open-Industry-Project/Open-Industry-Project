//! A scan uses fixed-width rows in declaration order. Read every input before
//! publishing a command. A caller ends the batch before an operation that can
//! change the next sensor sample, such as spawning or removing cargo.
use super::*;

const WIDTH: usize = 10;
pub(super) const GATE: u8 = 5;
pub(super) const INDICATOR: u8 = 3;
pub(super) const GRIPPER: u8 = 10;
const SINK: u8 = 12;

impl Plan {
    pub fn execute(&mut self, data: &mut [f64], count: usize, dt: f64) -> bool {
        let Some(batch) = data.get_mut(..count.saturating_mul(WIDTH)) else {
            return false;
        };
        for d in batch.as_chunks_mut::<WIDTH>().0 {
            let index = d[0] as usize;
            let Some(row) = self.rows.get(index) else {
                return false;
            };
            if d[0] != index as f64 {
                return false;
            }
            let forced = d[1] != 0.;
            let flags = match row.kind {
                CARGO_MARK | CARGO_MASS => {
                    d[1] = cargo_flags(d[2] as u8, d[3], d[4] != 0., d[5] != 0., d[6]) as f64;
                    continue;
                }
                LOAD_CELL | CONTACT => {
                    self.physical[0] = d[2];
                    SELECTED | WRITE
                }
                PRESENCE | DISTANCE | CURTAIN | COLOR => {
                    let control = d[2] as i32;
                    if !forced && control >= 0 {
                        0
                    } else {
                        self.component_beam(
                            index,
                            if forced { 2 } else { 1 },
                            control,
                            d[3] != 0.,
                            d[4] != 0.,
                            d[5],
                            d[6] != 0.,
                            d[7],
                            d[8],
                            d[9],
                        )
                    }
                }
                _ if !forced => 0,
                POSITION_DRIVE => {
                    let (value, flags) = position_drive(d[2], d[3], d[4], d[5], d[6], dt);
                    self.physical[0] = value;
                    SELECTED | flags
                }
                LAMP_BANK => {
                    let test = &mut self.rows[index].time;
                    let (value, lit) = lamp_pattern(test, d[4], d[2] as u32, d[3] as u32, dt);
                    self.physical[0] = value as f64;
                    self.physical[1] = lit as f64;
                    SELECTED | if *test > 0. { AGAIN } else { 0 }
                }
                LOGIC => {
                    let Some(logic) = self.rows[index].logic.as_mut() else {
                        return false;
                    };
                    d[1] = logic.step(dt) as f64;
                    continue;
                }
                JOINT | GATE | TRANSFER | CYLINDER => {
                    SELECTED
                        | self.component_actuator(
                            index,
                            d[2],
                            d[3] != 0.,
                            d[4],
                            d[5] != 0.,
                            d[6],
                            d[7],
                        )
                }
                INDICATOR | GRIPPER => {
                    SELECTED
                        | if component_enabled(d[2], d[3] != 0.) {
                            LIT
                        } else {
                            0
                        }
                }
                SOURCE => {
                    SELECTED
                        | if self.component_source(index, d[2], d[3] != 0., dt) {
                            WRITE
                        } else {
                            0
                        }
                }
                SINK => {
                    SELECTED
                        | if self.component_sink(index, d[2] != 0., d[3] != 0., d[4], d[5]) {
                            WRITE
                        } else {
                            0
                        }
                }
                0 => SELECTED,
                _ => return false,
            };
            d[1] = flags as f64;
            if flags != 0 {
                d[2..6].copy_from_slice(&self.physical[..4]);
            }
        }
        true
    }
}

#[cfg(target_arch = "wasm32")]
thread_local! { static COMMANDS: RefCell<Vec<f64>> = RefCell::default(); }

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn device_commands(words: usize) -> *mut f64 {
    COMMANDS.with_borrow_mut(|d| {
        d.resize(words, 0.);
        d.as_mut_ptr()
    })
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn device_execute(count: usize, dt: f64) -> bool {
    PLAN.with_borrow_mut(|p| COMMANDS.with_borrow_mut(|d| p.execute(d, count, dt)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn position_drive_reverses_holds_and_distinguishes_clipping_from_arrival() {
        let mut plan = Plan::default();
        plan.component_bind(0, POSITION_DRIVE, false, 0., 0., 0., 0.);
        let mut at = 0.;
        let mut step = |target| {
            let mut d = [0., 1., at, target, -1., 1., 2., 0., 0., 0.];
            assert!(plan.execute(&mut d, 1, 0.25));
            at = d[2];
            (at, d[1] as u32)
        };
        assert_eq!(step(1.), (0.5, SELECTED | AGAIN));
        assert_eq!(step(f64::NAN), (0.5, SELECTED));
        assert_eq!(step(-0.25), (0., SELECTED | AGAIN));
        assert_eq!(step(-0.25), (-0.25, SELECTED | HIGH));
        assert_eq!(step(-2.), (-0.75, SELECTED | AGAIN));
        assert_eq!(step(-2.), (-1., SELECTED));
        assert_eq!(step(-1.), (-1., SELECTED | HIGH));
    }

    #[test]
    fn lamp_test_leaves_the_command_visible_and_expires_after_restore() {
        let mut plan = Plan::default();
        plan.component_bind(0, LAMP_BANK, false, 0., 0., 0., 0.);
        let mut d = [0., 1., 18., 7., 0.25, 0., 0., 0., 0., 0.];
        assert!(plan.execute(&mut d, 1, 0.125));
        assert_eq!(&d[1..4], &[(SELECTED | AGAIN) as f64, 2., 7.]);
        let state = plan.save_image(&[0.], 1);
        let mut copy = Plan::default();
        copy.component_bind(0, LAMP_BANK, false, 0., 0., 0., 0.);
        assert!(copy.load_image(&state));
        d[1..5].copy_from_slice(&[1., 5., 7., 0.]);
        assert!(copy.execute(&mut d, 1, 0.125));
        assert_eq!(&d[1..4], &[SELECTED as f64, 5., 5.]);
    }

    #[test]
    fn physical_commands_keep_requested_speed_distinct_from_zero() {
        let mut plan = Plan::default();
        plan.component_bind(0, TRANSFER, false, 0., 0., 0., 0.);
        plan.component_bind(1, GRIPPER, false, 0., 0., 0., 0.);
        let mut data = [0.; 20];
        data[1..5].copy_from_slice(&[1., 1., 1., 4.]);
        data[6] = 1.;
        data[10..14].fill(1.);
        assert!(plan.execute(&mut data, 2, 0.));
        assert_eq!(data[2..6], [1., 4., 0., -4.]);
        assert_eq!(data[11] as u32, SELECTED | LIT);
        data[1..5].copy_from_slice(&[1., 0., 1., 0.]);
        data[11] = 0.;
        assert!(plan.execute(&mut data, 2, 0.));
        assert_eq!(data[3], 0.);
        assert_eq!(data[11], 0.);
        assert!(!plan.execute(&mut data[..19], 2, 0.));
    }
    #[test]
    fn batched_outputs_are_independent_and_only_changes_are_published() {
        let mut plan = Plan::default();
        plan.component_bind(0, PRESENCE, false, 1., 0., 0., 0.);
        plan.component_bind(1, TRANSFER, false, 0., 0., 0., 0.);
        plan.component_bind(2, GRIPPER, false, 0., 0., 0., 0.);
        let mut rows = [
            0., 0., -1., 0., 1., 0.7, 1., 0., 0., 0., 1., 1., 0.3, 1., 2., 0., 1., 0., 0., 0., 2.,
            1., 0.9, 1., 0., 0., 0., 0., 0., 0.,
        ];
        let mut first = rows;
        assert!(plan.execute(&mut first, 3, 0.1));
        assert_eq!(first[1] as u32, SELECTED | LIT | HIGH | WRITE);
        assert_eq!(first[12..16], [0.3, 2., 0., -2.]);
        assert_eq!(first[21] as u32, SELECTED);
        rows[22] = 1.;
        assert!(plan.execute(&mut rows, 3, 0.1));
        assert_eq!(rows[1], 0.);
        assert_eq!(rows[21] as u32, SELECTED | LIT);
        assert!(!plan.execute(&mut rows, 4, 0.1));
    }
}

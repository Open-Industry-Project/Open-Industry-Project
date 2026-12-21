use super::{Activity, Scratch, step};

/// The host can reuse parked lanes while their inputs and row order are unchanged.
pub enum Pass<'a> {
    Sample,
    All,
    Measure(&'a mut [u8]),
    Reuse(&'a mut [u8]),
}

/// Only scratch capacity persists here. The line image contains the complete
/// state needed to restart, branch or transfer to general contact.
#[derive(Clone, Default)]
pub struct Solver(Scratch);

impl Solver {
    pub fn run_image(
        &mut self,
        image: &mut [u8],
        words: usize,
        counts: [usize; 6],
        dt: f64,
        mode: usize,
    ) -> Result<bool, usize> {
        super::image::run(image, words, counts, dt, mode, &mut self.0)
    }

    pub fn run(
        &mut self,
        data: &mut [f64],
        counts: [usize; 6],
        dt: f64,
        poses: &mut [f32],
        pass: Pass<'_>,
    ) -> Result<bool, usize> {
        let mut activity = Activity::default();
        match pass {
            Pass::Sample => activity.sample = true,
            Pass::All => {}
            Pass::Measure(lanes) => {
                if lanes.len() != counts[0] {
                    return Err(0);
                }
                activity.lanes = lanes;
            }
            Pass::Reuse(lanes) => {
                activity.lanes = lanes;
                activity.reuse = true;
            }
        }
        step(data, counts, dt, poses, &mut self.0, activity)
    }
}

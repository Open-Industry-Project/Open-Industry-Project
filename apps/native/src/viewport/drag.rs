//! Binary batch adapter over `oip_renderer::drag::Drag` for the native viewport.
use super::commands::Batch;
use oip_renderer::{Renderer, drag::Drag as SharedDrag};

type Matrix = [f64; 16];

#[derive(Default)]
pub(super) struct Drag(SharedDrag);

impl Drag {
    pub fn apply(
        &mut self,
        op: u32,
        batch: &mut Batch,
        renderer: &mut Renderer,
    ) -> Result<(), String> {
        let (rows, poses) = match op {
            38 => {
                let rows = batch.column::<u32>()?;
                let parents = batch.column::<u32>()?;
                let locals = batch.column::<Matrix>()?;
                let colors = batch.column::<[f32; 4]>()?;
                let anchors = batch.column::<Matrix>()?;
                self.0.bind(&rows, &parents, &locals, &colors, &anchors)?
            }
            39 => {
                let next = batch.column::<Matrix>()?;
                self.0.roots(&next)?
            }
            40 => {
                let shift = batch.fixed::<[f64; 3]>()?;
                self.0.shift(shift)?
            }
            _ => return Err("Unknown native drag command".into()),
        };
        // Use the renderer's regular update for picking, shadows and visibility.
        renderer.update(rows, poses)
    }
}

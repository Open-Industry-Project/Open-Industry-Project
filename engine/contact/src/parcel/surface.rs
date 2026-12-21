use super::*;

type SurfaceMesh<'a> = (&'a [[f32; 3]], &'a [[u32; 3]]);

/// World-space vertices in insertion order. Removing a parcel can move a
/// solver slot without reordering the remaining draws or recordings.
#[derive(Clone, Default)]
pub struct ParcelFrame {
    ids: Vec<u32>,
    ends: Vec<usize>,
    vertices: Vec<[f32; 3]>,
    valid: bool,
}

impl ParcelFrame {
    pub fn ids(&self) -> &[u32] {
        &self.ids
    }

    pub fn vertices(&self) -> &[[f32; 3]] {
        &self.vertices
    }

    pub fn rows(&self) -> impl Iterator<Item = (u32, &[[f32; 3]])> + '_ {
        let mut start = 0;
        self.ids.iter().zip(&self.ends).map(move |(&id, &end)| {
            let points = &self.vertices[start..end];
            start = end;
            (id, points)
        })
    }

    pub(super) fn add(&mut self, id: u32) {
        self.ids.push(id);
        self.invalidate();
    }

    pub(super) fn remove(&mut self, id: u32) {
        self.ids.retain(|&other| other != id);
        self.invalidate();
    }

    pub(super) fn invalidate(&mut self) {
        self.valid = false;
    }
}

impl Factory {
    /// Materialize the motion and deformation views once for all local consumers.
    pub fn sample_frame(&mut self) -> Option<WorldFrame<'_>> {
        self.sample_frame_with(&[])
    }

    /// Include commanded product poses before borrowing the frame. A second
    /// sample without them would hand those rows back to the physical proxies.
    pub fn sample_frame_with(
        &mut self,
        supplied: &[oip_motion::Supplied],
    ) -> Option<WorldFrame<'_>> {
        self.sample_with(supplied)?;
        self.parcel_frame();
        Some(WorldFrame {
            bodies: self.world.motion.snapshot()?,
            parcels: &self.parcels.frame,
        })
    }

    /// Borrow the same rounded coordinates for rays, recording and drawing.
    pub fn parcel_frame(&mut self) -> &ParcelFrame {
        let frame = &mut self.parcels.frame;
        if !frame.valid {
            frame.vertices.clear();
            frame.ends.clear();
            for &id in &frame.ids {
                let index = self.world.bodies[BodyKey(id)].parcel.unwrap();
                let s = &mut self.parcels.shells[index];
                s.surface_start = frame.vertices.len();
                let origin = s.pose.translation;
                frame
                    .vertices
                    .extend(s.points.iter().map(|&p| (origin + p).to_array()));
                frame.ends.push(frame.vertices.len());
            }
            frame.valid = true;
        }
        frame
    }

    pub(crate) fn sampled_surface(&self, id: u32) -> Option<SurfaceMesh<'_>> {
        let frame = &self.parcels.frame;
        debug_assert!(frame.valid);
        let s = &self.parcels.shells[self.parcel_index(self.handle(id)?)?];
        let points = &frame.vertices[s.surface_start..s.surface_start + s.points.len()];
        Some((points, s.faces()))
    }
}

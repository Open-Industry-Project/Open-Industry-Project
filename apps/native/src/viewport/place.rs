//! Where the editor has its viewport, and the scene around it.

/// The viewport's rectangle in the window, in device pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Place {
    pub at: [u32; 2],
    pub size: [u32; 2],
    /// The size of its images. The render quality can make it smaller.
    pub pixels: [u32; 2],
    /// The size of the editor's page, which starts at the window's corner.
    pub page: [u32; 2],
    /// A dock's splitter is held, so the layout is about to change.
    pub held: bool,
}

impl Place {
    /// The viewport in a picture that starts at the window's corner and spans
    /// `cover` device pixels.
    pub fn within(&self, cover: [u32; 2]) -> Inset {
        let axis = |i: usize| {
            let [at, size, cover] = [self.at[i], self.size[i], cover[i]].map(f64::from);
            (size / cover, (2. * at + size) / cover - 1.)
        };
        let (x, y) = (axis(0), axis(1));
        // Pixels count down the picture, and device coordinates go up.
        Inset { scale: [x.0, y.0], offset: [x.1, -y.1] }
    }

    /// The image size for a picture of `cover` device pixels, as fine as the
    /// viewport's own.
    pub fn images(&self, cover: [u32; 2]) -> [u32; 2] {
        std::array::from_fn(|i| {
            let density = f64::from(self.pixels[i]) / f64::from(self.size[i]);
            ((f64::from(cover[i]) * density).round() as u32).max(1)
        })
    }
}

/// Takes the viewport's normalized device coordinates to those of a picture
/// with more of the scene around it.
pub(super) struct Inset {
    scale: [f64; 2],
    offset: [f64; 2],
}

impl Inset {
    pub fn camera(&self, vp: &[f32; 16]) -> [f32; 16] {
        let mut wide = *vp;
        for column in wide.as_chunks_mut::<4>().0 {
            for i in 0..2 {
                column[i] = (f64::from(column[i]) * self.scale[i]
                    + f64::from(column[3]) * self.offset[i]) as f32;
            }
        }
        wide
    }

    /// The editor's lines and handles: two coordinates and a colour a vertex.
    pub fn marks(&self, vertices: &[u32]) -> Vec<u32> {
        let mut moved = vertices.to_vec();
        for vertex in moved.as_chunks_mut::<3>().0 {
            for i in 0..2 {
                let at = f64::from(f32::from_bits(vertex[i]));
                vertex[i] = ((at * self.scale[i] + self.offset[i]) as f32).to_bits();
            }
        }
        moved
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLACE: Place = Place { at: [310, 92], size: [1100, 701], pixels: [1100, 701], page: [1920, 1129], held: false };

    fn pixel(ndc: [f64; 2], size: [u32; 2]) -> [f64; 2] {
        [(ndc[0] + 1.) / 2. * f64::from(size[0]), (1. - ndc[1]) / 2. * f64::from(size[1])]
    }

    fn project(vp: &[f32; 16], point: [f64; 3], size: [u32; 2]) -> [f64; 2] {
        let row = |r: usize| (0..3).map(|c| f64::from(vp[4 * c + r]) * point[c]).sum::<f64>() + f64::from(vp[12 + r]);
        pixel([row(0) / row(3), row(1) / row(3)], size)
    }

    #[test]
    fn a_wider_picture_has_every_point_where_the_viewport_has_it() {
        // A perspective camera with an off-centre, sheared view.
        let vp = [
            1.1, 0.2, 0.1, 0.1, -0.3, 1.7, 0.2, 0.05, 0.25, -0.4, 0.99, 1., 0.6, -0.8, 3., 9.,
        ];
        for cover in [[1920, 1129], [2048, 1280], [1500, 900]] {
            let wide = PLACE.within(cover).camera(&vp);
            for point in [[0., 0., 0.], [1.5, -0.7, 4.], [-8., 3., 20.], [40., 11., -3.]] {
                let (own, at) = (project(&vp, point, PLACE.size), project(&wide, point, cover));
                for i in 0..2 {
                    let moved = at[i] - own[i] - f64::from(PLACE.at[i]);
                    assert!(moved.abs() < 1e-3, "{point:?} moved {moved} px in {cover:?}");
                }
            }
            // Depth decides what is in front of what, and stays as it was.
            assert!((0..16).filter(|i| i % 4 > 1).all(|i| wide[i] == vp[i]));
        }
    }

    #[test]
    fn marks_keep_their_place_and_colour() {
        let corner = [(-1f32).to_bits(), 1f32.to_bits(), 0xff00ff00, 0.5f32.to_bits(), 0f32.to_bits(), 7];
        let moved = PLACE.within(PLACE.page).marks(&corner);
        let at = |i: usize| pixel([0, 1].map(|j| f64::from(f32::from_bits(moved[i + j]))), PLACE.page);
        for (got, want) in [(at(0), [310., 92.]), (at(3), [310. + 825., 92. + 350.5])] {
            assert!((0..2).all(|i| (got[i] - want[i]).abs() < 1e-3), "{got:?} for {want:?}");
        }
        assert_eq!((moved[2], moved[5]), (0xff00ff00, 7));
    }

    #[test]
    fn images_are_as_fine_as_the_viewports() {
        assert_eq!(PLACE.images([2048, 1280]), [2048, 1280]);
        let coarse = Place { pixels: [550, 351], ..PLACE };
        assert_eq!(coarse.images([2048, 1280]), [1024, 641]);
    }
}

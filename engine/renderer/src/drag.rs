//! Rigid editor placements. Bind local matrices once for a group, then
//! compose from the original anchors so pointer moves never accumulate drift.

type Matrix = [f64; 16];

#[derive(Default)]
pub struct Drag {
    rows: Vec<u32>,
    parents: Vec<u32>,
    locals: Vec<Matrix>,
    anchors: Vec<Matrix>,
    poses: Vec<f32>,
}

impl Drag {
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    pub fn bind(
        &mut self,
        rows: &[u32],
        parents: &[u32],
        locals: &[Matrix],
        colors: &[[f32; 4]],
        anchors: &[Matrix],
    ) -> Result<(&[u32], &[f32]), String> {
        let n = rows.len();
        if n == 0
            || parents.len() != n
            || locals.len() != n
            || colors.len() != n
            || anchors.len() > n
            || parents.iter().any(|&i| i as usize >= anchors.len())
            || rows.windows(2).any(|w| w[0] >= w[1])
        {
            return Err("Invalid drag binding".into());
        }
        let mut poses = vec![0.; n * 20];
        for (pose, color) in poses.chunks_exact_mut(20).zip(colors.iter()) {
            pose[16..].copy_from_slice(color);
        }
        *self = Self {
            rows: rows.to_vec(),
            parents: parents.to_vec(),
            locals: locals.to_vec(),
            anchors: anchors.to_vec(),
            poses,
        };
        self.compose(None, None)
    }

    pub fn roots(&mut self, next: &[Matrix]) -> Result<(&[u32], &[f32]), String> {
        if self.rows.is_empty() {
            return Err("Missing drag binding".into());
        }
        if next.len() != self.anchors.len() {
            return Err("Invalid drag root count".into());
        }
        self.compose(Some(next), None)
    }

    pub fn shift(&mut self, delta: [f64; 3]) -> Result<(&[u32], &[f32]), String> {
        if self.rows.is_empty() {
            return Err("Missing drag binding".into());
        }
        if !delta.iter().all(|v| v.is_finite()) {
            return Err("Invalid drag translation".into());
        }
        self.compose(None, Some(delta))
    }

    fn compose(
        &mut self,
        roots: Option<&[Matrix]>,
        delta: Option<[f64; 3]>,
    ) -> Result<(&[u32], &[f32]), String> {
        let source = roots.unwrap_or(&self.anchors);
        for (i, pose) in self.poses.chunks_exact_mut(20).enumerate() {
            let mut a = source[self.parents[i] as usize];
            if let Some(shift) = delta {
                for j in 0..3 {
                    a[12 + j] += shift[j];
                }
            }
            let b = &self.locals[i];
            // Match affine.mul's column order. Round only at the draw table.
            for j in [0, 4, 8, 12] {
                for k in 0..4 {
                    pose[j + k] = (a[k] * b[j]
                        + a[k + 4] * b[j + 1]
                        + a[k + 8] * b[j + 2]
                        + a[k + 12] * b[j + 3]) as f32;
                }
            }
        }
        Ok((&self.rows, &self.poses))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matrix(x: f64) -> Matrix {
        [
            1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., x, 0., 0., 1.,
        ]
    }

    #[test]
    fn shifts_and_rotations_keep_the_binding_and_resolve_from_double_precision_anchors() {
        let mut drag = Drag::default();
        let locals = [matrix(-1e8), matrix(1.), matrix(2.)];
        let colors = [[0.1f32, 0.2, 0.3, 1.]; 3];
        let anchors = [matrix(1e8 + 0.125), matrix(3.)];
        let (_, poses) = drag
            .bind(&[1, 3, 7], &[0, 1, 1], &locals, &colors, &anchors)
            .unwrap();
        assert_eq!(poses[12], 0.125);
        assert_eq!(poses[32], 4.);
        assert_eq!(poses[52], 5.);
        let mut rotation = matrix(4.);
        rotation[0] = 0.;
        rotation[2] = -1.;
        rotation[8] = 1.;
        rotation[10] = 0.;
        let (_, poses) = drag.roots(&[matrix(0.), rotation]).unwrap();
        assert_eq!(poses[32], 4.);
        assert_eq!(poses[34], -1.);
        assert_eq!(poses[54], -2.);
        for d in [10., 0.25, 0.] {
            let (_, poses) = drag.shift([d, 0., 1.]).unwrap();
            assert_eq!(poses[12], (0.125 + d) as f32);
            assert_eq!(poses[52], (5. + d) as f32);
            assert_eq!(poses[54], 1.);
            assert_eq!(&poses[56..], &[0.1, 0.2, 0.3, 1.]);
        }
    }

    #[test]
    fn requires_valid_anchors_and_unique_rows() {
        let mut drag = Drag::default();
        let locals = [matrix(-1e8), matrix(1.), matrix(2.)];
        let colors = [[0.1f32, 0.2, 0.3, 1.]; 3];
        let anchors = [matrix(1e8 + 0.125), matrix(3.)];
        assert!(drag.bind(&[1, 1, 3], &[0, 0, 1], &locals, &colors, &anchors).is_err());
        assert!(drag.bind(&[1, 2, 3], &[0, 1, 2], &locals, &colors, &anchors).is_err());
        assert!(drag.shift([4., 0., 0.]).is_err());
        drag.bind(&[1, 2, 3], &[0, 0, 1], &locals, &colors, &anchors)
            .unwrap();
        assert!(drag.roots(&[matrix(0.)]).is_err());
    }
}

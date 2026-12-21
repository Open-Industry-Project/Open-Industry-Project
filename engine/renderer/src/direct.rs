//! WebGL takes instance attributes from contiguous vertex streams. Keep the
//! allocated capacity. The camera and the light can skip different ranges.
use crate::scene::{Draw, Instance, QUERY_ONLY, Scene};
use std::ops::Range;

#[derive(Default)]
pub(crate) struct Spans {
    pub rows: Vec<Range<u32>>,
    camera: Ranges,
    light: Ranges,
    pub rows_changed: bool,
    pub material_changed: bool,
    pub material: Vec<Option<[u32; 4]>>,
}

#[derive(Clone, Copy)]
pub(super) enum View {
    Camera,
    Light,
    Full,
}

#[derive(Default)]
struct Ranges {
    batches: Vec<(usize, Vec<Range<u32>>)>,
    scratch: Vec<Range<u32>>,
    projected: Option<[f32; 16]>,
}

impl Ranges {
    fn get(&self, i: usize) -> Option<&[Range<u32>]> {
        let n = self.batches.binary_search_by_key(&i, |q| q.0).ok()?;
        Some(&self.batches[n].1)
    }

    // Most Play frames move products without moving the large equipment
    // batches. Keep their ranges until an edit or a camera change.
    fn invalidate(&mut self, draw: usize) {
        if self.projected.is_some() && self.get(draw).is_some() {
            self.projected = None;
        }
    }

    fn project(
        &mut self,
        index: &mut crate::picking::Index,
        scene: &Scene,
        active: &[Range<u32>],
        vp: Option<&[f32; 16]>,
    ) -> bool {
        if self.batches.is_empty() {
            return false;
        }
        if vp.is_some() && self.projected.as_ref() == vp {
            return false;
        }
        self.projected = vp.copied();
        let clip = vp.map(crate::picking::Projection::new);
        let mut changed = false;
        for (i, rows) in &mut self.batches {
            let range = active[*i].clone();
            self.scratch.clear();
            if let Some(clip) = &clip {
                let count = scene.draws[*i].index_count;
                // Limit the extra WebGL draws in a scattered layout.
                let gap = ((3 * 32_768) / count).max(range.len() as u32 / 128);
                index.project(scene, clip, range, gap, &mut self.scratch);
            } else {
                self.scratch.push(range);
            }
            if *rows != self.scratch {
                std::mem::swap(rows, &mut self.scratch);
                changed = true;
            }
        }
        changed
    }
}

fn repeated(scene: &Scene, d: &Draw) -> Option<[u32; 4]> {
    // Flat varyings are costly on WebGL even for one detailed mesh.
    // For small draws the extra bind costs more than interpolation.
    if d.index_count.saturating_mul(d.instance_count) < 3 * 1024 {
        return None;
    }
    let start = d.first_instance as usize;
    let batch = &scene.surfaces[start..start + d.instance_count as usize];
    let value = batch[0].fragment();
    batch.iter().all(|s| s.fragment() == value).then_some(value)
}

fn trim(range: &mut Range<u32>, poses: &[Instance]) {
    while range.start < range.end && poses[range.start as usize].color[3] <= 0. {
        range.start += 1;
    }
    while range.start < range.end && poses[(range.end - 1) as usize].color[3] <= 0. {
        range.end -= 1;
    }
}

impl Spans {
    pub fn new(scene: &Scene) -> Self {
        let rows: Vec<_> = scene
            .draws
            .iter()
            .map(|d| {
                let first = d.first_instance;
                if scene.surfaces[first as usize].flags & QUERY_ONLY != 0 {
                    return first..first;
                }
                let mut r = first..first + d.instance_count;
                trim(&mut r, &scene.instances);
                r
            })
            .collect();
        // The light and the camera see different parts of the factory.
        // The mirror retains the full set of equipment.
        let mut camera = Ranges::default();
        let mut light = Ranges::default();
        for (i, d) in scene.draws.iter().enumerate() {
            let start = d.first_instance as usize;
            if d.instance_count < 1024
                || d.index_count.saturating_mul(d.instance_count) < 3 * 262_144
                || !scene.surfaces[start].equipment()
            {
                continue;
            }
            camera.batches.push((i, vec![rows[i].clone()]));
            if scene.shadow.is_some()
                && scene.surfaces[start..start + d.instance_count as usize]
                    .iter()
                    .any(|s| s.flags & 8 != 0)
            {
                light.batches.push((i, vec![rows[i].clone()]));
            }
        }
        Self {
            camera,
            light,
            rows,
            material: scene.draws.iter().map(|d| repeated(scene, d)).collect(),
            ..Default::default()
        }
    }

    pub fn clustered(&self) -> bool {
        !self.camera.batches.is_empty()
    }

    pub fn ranges(&self, i: usize, view: View) -> &[Range<u32>] {
        match view {
            View::Camera => self.camera.get(i),
            View::Light => self.light.get(i),
            View::Full => None,
        }
        .unwrap_or_else(|| std::slice::from_ref(&self.rows[i]))
    }

    pub fn invalidate(&mut self, draw: usize) {
        self.camera.invalidate(draw);
        self.light.invalidate(draw);
    }

    pub fn project(
        &mut self,
        index: &mut crate::picking::Index,
        scene: &Scene,
        vp: Option<&[f32; 16]>,
    ) -> bool {
        self.camera.project(index, scene, &self.rows, vp)
    }

    pub fn project_shadow(&mut self, index: &mut crate::picking::Index, scene: &Scene, cull: bool) {
        self.rows_changed |= self.light.project(
            index,
            scene,
            &self.rows,
            scene.shadow.as_ref().filter(|_| cull),
        );
    }

    pub fn counts(&self) -> impl Iterator<Item = u32> + '_ {
        (0..self.rows.len()).map(|i| {
            self.ranges(i, View::Camera)
                .iter()
                .map(|r| r.len() as u32)
                .sum()
        })
    }

    pub fn triangles(&self, scene: &Scene) -> u64 {
        scene
            .draws
            .iter()
            .zip(self.counts())
            .map(|(d, n)| u64::from(d.index_count / 3) * u64::from(n))
            .sum()
    }

    pub fn covers(&self, scene: &Scene, index: &crate::picking::Index, cull: bool) -> bool {
        let check = Self::new(scene);
        if check
            .rows
            .iter()
            .zip(&self.rows)
            .any(|(a, b)| !a.is_empty() && a != b)
        {
            return false;
        }
        self.camera.batches.iter().all(|(draw, view)| {
            let mut rows = self.rows[*draw].clone();
            let visible = scene.in_view(index, *draw);
            let mut intervals = view.iter().peekable();
            rows.all(|row| {
                if scene.instances[row as usize].color[3] <= 0. {
                    return true;
                }
                while intervals.peek().is_some_and(|r| r.end <= row) {
                    intervals.next();
                }
                intervals.peek().is_some_and(|r| r.contains(&row)) || (cull && !visible(row))
            })
        })
    }

    pub fn paint(&mut self, scene: &Scene, draw: usize) {
        let next = repeated(scene, &scene.draws[draw]);
        self.material_changed |= self.material[draw] != next;
        self.material[draw] = next;
    }

    // The vertex shader hides interior holes. Moving an instance may change
    // which pages are visible without changing the active range.
    pub fn update(&mut self, scene: &Scene, row: u32, draw: usize) {
        self.invalidate(draw);
        let r = &mut self.rows[draw];
        if scene.instances[row as usize].color[3] <= 0. {
            if r.start == r.end || (r.start != row && r.end != row + 1) {
                return;
            }
            trim(r, &scene.instances);
        } else {
            if r.contains(&row) || scene.surfaces[row as usize].flags & QUERY_ONLY != 0 {
                return;
            }
            if r.start == r.end {
                *r = row..row + 1;
            } else {
                r.start = r.start.min(row);
                r.end = r.end.max(row + 1);
            }
        }
        self.rows_changed = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::{Surface, Upload};

    fn repeated_mesh() -> (Scene, crate::picking::Index) {
        let bytes = crate::tests::packet();
        let mut upload = Upload::parse(&bytes).unwrap();
        // Match the cost of a detailed mesh while keeping the point bounds exact.
        upload.indices = upload.indices.repeat(512).into();
        upload.scene.draws[0].index_count = upload.indices.len() as u32;
        let mut index = crate::picking::Index::default();
        index.add(&upload);
        let mut scene = upload.scene;
        scene.grow(&[0, 1023]).unwrap();
        index.layout(&scene);
        (scene, index)
    }

    #[test]
    fn camera_cuts_keep_clipped_edges_and_stay_independent_of_shadows_and_mirrors() {
        let (mut scene, mut index) = repeated_mesh();
        let mut model = scene.instances[0];
        model.model[12] = 3.;
        scene.instances.fill(model);
        // The mesh is a point. Keep both the boundary and a rounding error away.
        scene.instances[4].model[12] = 1.;
        scene.instances[100].model[12] = -1.000001;
        scene.instances[1023].model[12] = -0.75;
        let mut direct = Spans::new(&scene);
        let camera = scene.camera;
        assert!(direct.project(&mut index, &scene, Some(&camera)));
        assert_eq!(
            direct.ranges(0, View::Camera),
            &[4..5, 100..101, 1023..1024]
        );
        assert_eq!(
            direct.ranges(0, View::Full),
            std::slice::from_ref(&(0..1024))
        );
        direct.invalidate(1);
        assert_eq!(direct.camera.projected, Some(camera));
        assert!(!direct.project(&mut index, &scene, Some(&camera)));
        assert_eq!(direct.triangles(&scene), 3 * 512);
        assert!(direct.covers(&scene, &index, true));
        assert!(!direct.covers(&scene, &index, false));

        scene.instances[100] = model;
        scene.instances[721].model[12] = 0.;
        index.moved(&[100, 721]);
        direct.update(&scene, 100, 0);
        direct.update(&scene, 721, 0);
        assert_eq!(direct.camera.projected, None);
        assert!(!direct.covers(&scene, &index, true));
        // A pick can refit the dirty rows between an edit and the next frame.
        let _ = index.cast(&scene, [0., 0., 5.], [0., 0., -1.], 10.);
        assert!(direct.project(&mut index, &scene, Some(&camera)));
        assert_eq!(
            direct.ranges(0, View::Camera),
            &[4..5, 721..722, 1023..1024]
        );

        let mut moved = camera;
        moved[12] = 5.;
        assert!(direct.project(&mut index, &scene, Some(&moved)));
        assert!(direct.ranges(0, View::Camera).is_empty());
        assert_eq!(
            direct.ranges(0, View::Full),
            std::slice::from_ref(&(0..1024))
        );
        assert!(direct.project(&mut index, &scene, None));
        assert_eq!(direct.ranges(0, View::Camera), direct.ranges(0, View::Full));
        assert!(!direct.project(&mut index, &scene, None));
    }

    #[test]
    fn offscreen_casters_follow_the_light_and_ignore_camera_changes() {
        let (mut scene, mut index) = repeated_mesh();
        for surface in &mut scene.surfaces {
            surface.flags |= 8;
        }
        let camera = scene.camera;
        let mut light = camera;
        light[12] = -3.;
        scene.shadow = Some(light);
        let mut model = scene.instances[0];
        model.model[12] = 8.;
        scene.instances.fill(model);
        scene.instances[4].model[12] = 0.;
        scene.instances[777].model[12] = 3.;
        let mut direct = Spans::new(&scene);
        assert!(direct.project(&mut index, &scene, Some(&camera)));
        direct.project_shadow(&mut index, &scene, true);
        assert!(direct.rows_changed);
        assert_eq!(
            direct.ranges(0, View::Camera),
            std::slice::from_ref(&(4..5))
        );
        assert_eq!(
            direct.ranges(0, View::Light),
            std::slice::from_ref(&(777..778))
        );
        assert_eq!(
            direct.ranges(0, View::Full),
            std::slice::from_ref(&(0..1024))
        );
        direct.rows_changed = false;
        assert!(direct.project(&mut index, &scene, None));
        direct.project_shadow(&mut index, &scene, true);
        assert!(!direct.rows_changed);
        assert_eq!(
            direct.ranges(0, View::Light),
            std::slice::from_ref(&(777..778))
        );
        scene.shadow = Some(camera);
        direct.project_shadow(&mut index, &scene, true);
        assert!(direct.rows_changed);
        assert_eq!(direct.ranges(0, View::Light), std::slice::from_ref(&(4..5)));
        scene.instances[4] = model;
        index.moved(&[4]);
        direct.update(&scene, 4, 0);
        direct.project_shadow(&mut index, &scene, true);
        assert!(direct.ranges(0, View::Light).is_empty());
        direct.project_shadow(&mut index, &scene, false);
        assert_eq!(direct.ranges(0, View::Light), direct.ranges(0, View::Full));
    }

    #[test]
    fn camera_cuts_preserve_partial_pages_and_merge_inexpensive_gaps() {
        let (mut scene, mut index) = repeated_mesh();
        let mut model = scene.instances[0];
        model.model[12] = 3.;
        scene.instances.fill(model);
        for i in [13, 75, 201] {
            scene.instances[i].model[12] = 0.;
        }
        for i in 0..13 {
            scene.instances[i].color[3] = 0.;
        }
        for i in 202..1024 {
            scene.instances[i].color[3] = 0.;
        }
        let mut direct = Spans::new(&scene);
        let camera = scene.camera;
        assert!(direct.project(&mut index, &scene, Some(&camera)));
        assert_eq!(direct.ranges(0, View::Camera), &[13..76, 201..202]);
        assert_eq!(
            direct.ranges(0, View::Full),
            std::slice::from_ref(&(13..202))
        );
        for i in [13, 75, 201] {
            scene.instances[i].color[3] = 0.;
            direct.update(&scene, i as u32, 0);
        }
        index.moved(&[13, 75, 201]);
        assert!(direct.project(&mut index, &scene, Some(&camera)));
        assert!(direct.ranges(0, View::Camera).is_empty());
        assert!(!direct.ranges(0, View::Full)[0].is_empty());
    }

    #[test]
    fn only_fragment_changes_break_a_repeated_finish() {
        let data = crate::tests::packet();
        let mut scene = Upload::parse(&data).unwrap().scene;
        let mut material = Surface {
            flags: 256 | 32 | (1 << 26) | (1 << 27),
            albedo: 1,
            light_map: 0x8000_3c00,
            light: 0.,
        };
        scene.surfaces[0] = material;
        scene.grow(&[0, 1023]).unwrap();
        scene.surfaces[1].light = f32::from_bits(99);
        let mut spans = Spans::new(&scene);
        let expected = [1, 0, material.flags, 1_f32.to_bits()];
        assert_eq!(spans.material[0], Some(expected));
        spans.paint(&scene, 0);
        assert!(!spans.material_changed);
        scene.surfaces[1].flags ^= crate::scene::GLOW;
        spans.paint(&scene, 0);
        assert!(spans.material_changed);
        assert!(!spans.rows_changed);
        assert_eq!(spans.material[0], None);
        assert_eq!(Spans::new(&scene).material[0], None);

        spans.material_changed = false;
        scene.surfaces[1].flags ^= crate::scene::GLOW;
        spans.paint(&scene, 0);
        assert!(spans.material_changed);
        assert_eq!(spans.material[0], Some(expected));

        material.flags = 256 | 32 | (1 << 26) | (1 << 28);
        material.albedo = 1 | (123 << 8);
        let belt = material.fragment();
        material.albedo = 1 | (321 << 8);
        assert_eq!(material.fragment(), belt);
        material.albedo += 1;
        assert_ne!(material.fragment(), belt);
        material.flags = 32;
        material.albedo = 1;
        material.light_map = 3;
        material.light = -0.;
        assert_eq!(material.fragment(), [1, 3, 32, (-0_f32).to_bits()]);
    }

    #[test]
    fn hide_reveal_and_duplicate_edits_keep_the_last_visible_rows() {
        let data = crate::tests::packet();
        let mut scene = Upload::parse(&data).unwrap().scene;
        scene.grow(&[0, 12]).unwrap();
        let mut spans = Spans::new(&scene);
        assert_eq!(spans.rows.len(), 1);
        assert_eq!(spans.rows[0], 0..1);
        spans.update(&scene, 0, 0);
        assert!(!spans.rows_changed);
        for (row, alpha) in [
            (7, 1.),
            (3, 1.),
            (7, 0.),
            (0, 0.),
            (3, 0.),
            (12, 1.),
            (0, 1.),
            (12, 0.),
        ] {
            scene.instances[row].color[3] = alpha;
            spans.update(&scene, row as u32, 0);
            if spans.rows[0].is_empty() {
                assert_eq!(scene.visible_counts(false), [0]);
            } else {
                assert_eq!(spans.rows, Spans::new(&scene).rows);
            }
        }
        for s in &mut scene.surfaces {
            s.flags = QUERY_ONLY;
        }
        let mut spans = Spans::new(&scene);
        spans.update(&scene, 0, 0);
        assert!(spans.rows[0].is_empty());
        assert!(!spans.rows_changed);
    }
}

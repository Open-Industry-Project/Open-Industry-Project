//! Borrow the solver's latest complete sample when the editor misses a draw.
//! Only rows already bound by the scene compiler can advance independently.
use super::timing::Stamp;
#[cfg(test)]
use crate::ring::ticks;
use crate::ring::{Data, LINKS, ROWS, Ring, milliseconds, ms_to_ticks};
use oip_motion::{Columns, rig::Pose};
use oip_renderer::Renderer;
use std::array::from_fn;

/// Fixed playout margin absorbing worker wakeup and step-time jitter.
const LEAD_MS: f64 = 4.0;
/// Maximum ring slots walked back when bracketing the target playout time.
const LOOKBACK: u32 = 8;

// The shortest arc treats q and -q as the same rotation. Normalized
// interpolation is sufficient over a single integration step.
fn orientation(a: [f64; 4], b: [f64; 4], t: f64) -> [f64; 4] {
    if a == b {
        return b;
    }
    let dot: f64 = (0..4).map(|i| a[i] * b[i]).sum();
    let sign = if dot < 0. { -1. } else { 1. };
    let q: [f64; 4] = from_fn(|i| a[i] + t * (sign * b[i] - a[i]));
    let norm = q.iter().map(|x| x * x).sum::<f64>().sqrt();
    if norm > 0. { q.map(|v| v / norm) } else { b }
}

fn pose(a: Pose, b: Pose, t: f64) -> Pose {
    Pose {
        p: from_fn(|i| a.p[i] + t * (b.p[i] - a.p[i])),
        q: orientation(a.q, b.q, t),
    }
}

// Traverse one publication interval without extrapolating past the solver.
fn fraction(age_ms: f64, period_ms: f64, _refresh_ms: f64) -> f64 {
    if !(1. ..=250.).contains(&period_ms) {
        return 1.;
    }
    (age_ms / period_ms).clamp(0., 1.)
}

#[derive(Default)]
pub(super) struct Bindings {
    rows: Vec<u32>,
    sources: Vec<usize>,
    visual: Vec<[f64; 3]>,
    adjustments: Vec<[f64; 4]>,
    scratch: Vec<Pose>,
}

impl Bindings {
    pub fn bind(&mut self, map: &[[f64; 5]]) -> Result<(), String> {
        self.rows.clear();
        self.sources.clear();
        self.visual.clear();
        self.adjustments.clear();
        for &[row, source, scale, shrink, anchor] in map {
            if row != row as u32 as f64
                || source != source as usize as f64
                || source >= LINKS as f64
                || !scale.is_finite()
                || !shrink.is_finite()
                || !anchor.is_finite()
                || self.rows.last().is_some_and(|&prev| prev >= row as u32)
            {
                return Err("Invalid native link mapping".into());
            }
            if scale != 1. || shrink != 0. {
                self.adjustments
                    .push([self.rows.len() as f64, scale, shrink, anchor]);
            }
            self.rows.push(row as u32);
            self.sources.push(source as usize);
            self.visual.push([scale, shrink, anchor]);
        }
        Ok(())
    }

    /// Keep each mapped link's squash state in sync with editor updates so
    /// autonomous draws move compressed suction cups with their parent tool.
    pub fn record_adjustments(&mut self, rows: &[u32], count: usize, adjustments: &[[f64; 4]]) {
        if self.rows.is_empty() {
            return;
        }
        let mut pending = adjustments.iter().peekable();
        let mut changed = false;
        for i in 0..count {
            let entry = pending.next_if(|a| a[0] == i as f64);
            let row = if rows.is_empty() { i as u32 } else { rows[i] };
            let Ok(index) = self.rows.binary_search(&row) else {
                continue;
            };
            let next = match entry {
                Some(&[_, scale, shrink, anchor]) => [scale, shrink, anchor],
                None => [1., 0., 0.],
            };
            if self.visual[index] != next {
                self.visual[index] = next;
                changed = true;
            }
        }
        if changed {
            self.adjustments.clear();
            for (index, &[scale, shrink, anchor]) in self.visual.iter().enumerate() {
                if scale != 1. || shrink != 0. {
                    self.adjustments.push([index as f64, scale, shrink, anchor]);
                }
            }
        }
    }

    /// Unmapped rows in the same draw still carry their editor pose.
    pub fn resolve(
        &mut self,
        data: &Data,
        count: usize,
        rows: &[u32],
        other: &[Pose],
    ) -> Result<&[Pose], String> {
        if (!rows.is_empty() && count != rows.len()) || count > self.rows.len() + other.len() {
            return Err("Invalid shared link count".into());
        }
        self.scratch.clear();
        let mut rest = other.iter();
        let poses = data
            .links
            .get(..data.link_count as usize)
            .ok_or("Invalid rig publication")?;
        for i in 0..count {
            let row = if rows.is_empty() { i as u32 } else { rows[i] };
            let pose = match self.rows.binary_search(&row) {
                Ok(index) => bytemuck::cast(
                    *poses
                        .get(self.sources[index])
                        .ok_or("Unknown solver link")?,
                ),
                Err(_) => *rest.next().ok_or("Missing editor link")?,
            };
            self.scratch.push(pose);
        }
        if rest.next().is_some() {
            return Err("Surplus editor links".into());
        }
        Ok(&self.scratch)
    }
}

#[derive(Default)]
struct Sample {
    stamp: super::timing::Stamp,
    layout: u32,
    time: f64,
    positions: Vec<[f32; 3]>,
    rotations: Vec<[f32; 4]>,
    links: Vec<Pose>,
    readings: Vec<super::beams::Reading>,
}

impl Sample {
    fn interpolate(&mut self, a: &Self, b: &Self, t: f64) {
        self.time = a.time + t * (b.time - a.time);
        self.positions.clear();
        self.positions.extend(
            a.positions
                .iter()
                .zip(&b.positions)
                .map(|(a, b)| from_fn(|i| a[i] + t as f32 * (b[i] - a[i]))),
        );
        self.rotations.clear();
        self.rotations
            .extend(a.rotations.iter().zip(&b.rotations).map(|(&a, &b)| {
                if a == b {
                    b
                } else {
                    orientation(a.map(f64::from), b.map(f64::from), t).map(|x| x as f32)
                }
            }));
        self.links.clear();
        self.links
            .extend(a.links.iter().zip(&b.links).map(|(&a, &b)| pose(a, b, t)));
        // Interpolate the lens pose only. A beam result is a discrete observation.
        self.readings.clear();
        self.readings
            .extend(a.readings.iter().zip(&b.readings).map(|(old, &new)| {
                let mut reading = new;
                if let (Some(a), Some(b)) = (old.mount, new.mount) {
                    reading.mount = Some(pose(a, b, t));
                }
                reading
            }));
    }

    fn read(
        &mut self,
        data: &Data,
        bodies: usize,
        bindings: &Bindings,
        beams: &super::beams::Beams,
    ) -> bool {
        if data.layout == 0
            || bodies > ROWS
            || (bodies != 0 && bodies != data.len as usize)
            || data.link_count as usize > LINKS
            || !data.sim_time.is_finite()
            || bindings
                .sources
                .iter()
                .any(|&s| s >= data.link_count as usize)
            || !beams.read(data, &mut self.readings)
        {
            return false;
        }
        self.layout = data.layout;
        self.stamp = data.into();
        self.time = data.sim_time;
        self.positions.clear();
        self.rotations.clear();
        self.links.clear();
        self.positions
            .extend_from_slice(data.positions[..3 * bodies].as_chunks::<3>().0);
        self.rotations
            .extend_from_slice(data.rotations[..4 * bodies].as_chunks::<4>().0);
        self.links.extend(
            bindings
                .sources
                .iter()
                .map(|&s| bytemuck::cast::<_, Pose>(data.links[s])),
        );
        true
    }

    fn apply(&self, renderer: &mut Renderer, bindings: &Bindings, time: f32) -> Result<(), String> {
        if !self.positions.is_empty() {
            renderer.body_poses(
                &[],
                Columns {
                    positions: &self.positions,
                    rotations: &self.rotations,
                },
            )?;
        }
        if !self.links.is_empty() {
            renderer.link_poses(&bindings.rows, &self.links, &bindings.adjustments)?;
        }
        renderer.set_motion_time(time);
        Ok(())
    }
}

/// Soft bodies, each a draw row and its body row. A film's vertices are world
/// positions of the editor's frame, so its row holds only the travel since then.
#[derive(Default)]
pub(super) struct Films {
    rows: Vec<u32>,
    bodies: Vec<u32>,
    shifts: Vec<[f32; 3]>,
}

impl Films {
    pub fn bind(&mut self, map: &[[u32; 2]]) {
        self.rows.clear();
        self.bodies.clear();
        self.rows.extend(map.iter().map(|m| m[0]));
        self.bodies.extend(map.iter().map(|m| m[1]));
    }

    fn shifts(&mut self, editor: &Sample, display: &Sample) -> &[[f32; 3]] {
        self.shifts.clear();
        self.shifts.extend(self.bodies.iter().map(|&row| {
            match (
                editor.positions.get(row as usize),
                display.positions.get(row as usize),
            ) {
                (Some(a), Some(b)) => from_fn(|i| b[i] - a[i]),
                _ => [0.; 3],
            }
        }));
        &self.shifts
    }

    fn apply(
        &mut self,
        renderer: &mut Renderer,
        editor: &Sample,
        display: &Sample,
    ) -> Result<(), String> {
        if self.rows.is_empty() {
            return Ok(());
        }
        self.shifts(editor, display);
        renderer.translate_rows(&self.rows, &self.shifts)
    }
}

/// The bodies the editor's follow camera tracks. The camera is placed at the
/// mean of `count` positions, and `rows` are the ones that can move here. A
/// followed machine counts but has no row, because its root stays still.
#[derive(Default)]
struct Anchor {
    rows: Vec<u32>,
    count: u32,
}

impl Anchor {
    /// How far the anchor moved from the editor baseline to the displayed poses.
    fn shift(&self, editor: &Sample, display: &Sample) -> [f32; 3] {
        let mut sum = [0f64; 3];
        for &row in &self.rows {
            let (Some(a), Some(b)) = (
                editor.positions.get(row as usize),
                display.positions.get(row as usize),
            ) else {
                continue;
            };
            for i in 0..3 {
                sum[i] += f64::from(b[i] - a[i]);
            }
        }
        if self.count == 0 {
            return [0.; 3];
        }
        sum.map(|s| (s / f64::from(self.count)) as f32)
    }
}

fn clip(vp: &[f32; 16], p: [f64; 3]) -> [f64; 4] {
    from_fn(|r| {
        (0..3)
            .map(|c| f64::from(vp[4 * c + r]) * p[c])
            .sum::<f64>()
            + f64::from(vp[12 + r])
    })
}

/// Screen-space shift of the transform gizmo's triangles between editor frames.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) enum GizmoShift {
    #[default]
    Zero,
    Offset([f32; 2]),
    Hidden,
}

/// The transform gizmo's word range and world centre in the latest overlay,
/// and the live body rows whose displayed motion shifts it between editor frames.
#[derive(Default)]
struct GizmoAnchor {
    start: u32,
    end: u32,
    center: [f32; 3],
    anchor: Anchor,
}

impl GizmoAnchor {
    fn active(&self) -> bool {
        self.start < self.end && !self.anchor.rows.is_empty()
    }
}

#[derive(Default)]
pub(super) struct Follow {
    pub bindings: Bindings,
    pub rollers: super::rollers::RollerDrives,
    pub beams: super::beams::Beams,
    pub fabric_time: f32,
    anchor: Anchor,
    // Applied to the editor's camera, so a followed body stays where the
    // editor placed it while its displayed pose advances between editor frames.
    offset: [f32; 3],
    gizmo: GizmoAnchor,
    pub films: Films,
    // World displacement of the transform gizmo's tracked rows from the editor baseline.
    gizmo_offset: [f32; 3],
    editor: Sample,
    current: Sample,
    next: Sample,
    visual: Sample,
    shown: Stamp,
    queued: Option<(bool, bool)>,
    readings_changed: bool,
    from_editor: bool,
    pub interpolating: bool,
    scrolling: bool,
    bodies: usize,
    last: u32,
    advanced: bool,
    pub direct: bool,
}

impl Follow {
    pub fn stamp(&self) -> Stamp {
        self.shown
    }

    pub fn presented(&mut self, stamp: Stamp) {
        self.shown = stamp;
    }

    pub fn arm(&mut self, id: u32, bodies: u32, direct: bool) {
        self.last = id;
        self.scrolling = bodies >> 31 != 0;
        self.bodies = (bodies & 0x7fff_ffff) as usize;
        self.direct = direct;
    }

    /// True when the renderer already shows a live pose advanced from `id` with
    /// the same body count, so display-only edits can keep live interpolation.
    pub fn can_keep_live(&self, id: u32, bodies: u32) -> bool {
        self.armed()
            && self.advanced
            && id != 0
            && self.editor.stamp.id == id
            && self.bodies == (bodies & 0x7fff_ffff) as usize
    }

    /// Update follow flags and camera/gizmo anchors without resetting live state.
    pub fn continue_live(&mut self, bodies: u32, direct: bool) {
        self.scrolling = bodies >> 31 != 0;
        self.direct = direct;
        let display = if self.interpolating {
            &self.visual
        } else {
            &self.current
        };
        self.offset = self.anchor.shift(&self.editor, display);
        self.gizmo_offset = self.gizmo.anchor.shift(&self.editor, display);
    }

    pub fn armed(&self) -> bool {
        self.last != 0
    }

    pub fn pending(&self, ring: &Ring) -> bool {
        self.armed() && (self.queued.is_some() || self.interpolating || self.last != ring.latest())
    }

    pub fn at_editor_pose(&self) -> bool {
        self.last == 0 && !self.advanced
    }

    /// Rows of the live bodies the editor's camera follows, and how many
    /// followed items its anchor averages. An empty list stops following.
    pub fn anchor(&mut self, count: u32, rows: &[u32]) -> Result<(), String> {
        if rows.len() > count as usize || rows.len() > ROWS {
            return Err("Invalid native follow anchor".into());
        }
        self.anchor.rows.clear();
        self.anchor.rows.extend_from_slice(rows);
        self.anchor.count = count;
        if rows.is_empty() {
            self.offset = [0.; 3];
        }
        Ok(())
    }

    /// Word range and world centre of the transform gizmo in the latest overlay,
    /// plus the live cargo rows that shift it between editor frames.
    pub fn gizmo(
        &mut self,
        start: u32,
        end: u32,
        center: [f32; 3],
        count: u32,
        rows: &[u32],
    ) -> Result<bool, String> {
        if start > end
            || !start.is_multiple_of(9)
            || !end.is_multiple_of(9)
            || !center.iter().all(|v| v.is_finite())
            || rows.len() > count as usize
            || rows.len() > ROWS
        {
            return Err("Invalid native gizmo anchor".into());
        }
        let range_changed = self.gizmo.start != start || self.gizmo.end != end;
        self.gizmo.start = start;
        self.gizmo.end = end;
        self.gizmo.center = center;
        self.gizmo.anchor.rows.clear();
        self.gizmo.anchor.rows.extend_from_slice(rows);
        self.gizmo.anchor.count = count;
        if !self.gizmo.active() {
            self.gizmo_offset = [0.; 3];
        }
        Ok(range_changed)
    }

    /// Screen-space NDC offset taking the baked gizmo centre to its displayed
    /// position under the displayed camera.
    pub fn gizmo_shift(&self, editor_vp: &[f32; 16], display_vp: &[f32; 16]) -> GizmoShift {
        if !self.gizmo.active() || (self.gizmo_offset == [0.; 3] && self.offset == [0.; 3]) {
            return GizmoShift::Zero;
        }
        let c0 = clip(editor_vp, self.gizmo.center.map(f64::from));
        if c0[3] <= 1e-6 || !c0.iter().all(|v| v.is_finite()) {
            return GizmoShift::Zero;
        }
        let moved = from_fn(|i| f64::from(self.gizmo.center[i]) + f64::from(self.gizmo_offset[i]));
        let c1 = clip(display_vp, moved);
        // Reversed depth maps the near plane to z = w; behind it clip w drops or z exceeds w.
        if c1[3] <= 1e-6 || c1[2] > c1[3] || !c1.iter().all(|v| v.is_finite()) {
            return GizmoShift::Hidden;
        }
        let dx = (c1[0] / c1[3] - c0[0] / c0[3]) as f32;
        let dy = (c1[1] / c1[3] - c0[1] / c0[3]) as f32;
        if !dx.is_finite() || !dy.is_finite() {
            return GizmoShift::Hidden;
        }
        if dx == 0. && dy == 0. {
            GizmoShift::Zero
        } else {
            GizmoShift::Offset([dx, dy])
        }
    }

    /// Shift or omit only the transform gizmo's slice of `marks`, leaving other overlays intact.
    pub fn shift_marks(&self, marks: &[u32], shift: GizmoShift) -> Option<Vec<u32>> {
        let (start, end) = (self.gizmo.start as usize, self.gizmo.end as usize);
        if start >= end || end > marks.len() {
            return None;
        }
        match shift {
            GizmoShift::Zero => None,
            GizmoShift::Hidden => {
                let mut out = Vec::with_capacity(marks.len() - (end - start));
                out.extend_from_slice(&marks[..start]);
                out.extend_from_slice(&marks[end..]);
                Some(out)
            }
            GizmoShift::Offset([dx, dy]) => {
                let mut out = marks.to_vec();
                for vertex in out[start..end].as_chunks_mut::<3>().0 {
                    vertex[0] = (f32::from_bits(vertex[0]) + dx).to_bits();
                    vertex[1] = (f32::from_bits(vertex[1]) + dy).to_bits();
                }
                Some(out)
            }
        }
    }

    /// The editor's view-projection with the camera moved by the anchor's
    /// displayed travel. Moving the camera by d moves the world by -d.
    pub fn camera(&self, mut vp: [f32; 16]) -> [f32; 16] {
        let [x, y, z] = self.offset;
        if x == 0. && y == 0. && z == 0. {
            return vp;
        }
        for i in 0..4 {
            vp[12 + i] -= vp[i] * x + vp[4 + i] * y + vp[8 + i] * z;
        }
        vp
    }

    /// Incoming edits are sparse deltas against the previous editor frame.
    /// A pick or translation-only edit must also see its original rotations.
    pub fn restore(&mut self, renderer: &mut Renderer) -> Result<(), String> {
        self.last = 0;
        self.interpolating = false;
        self.queued = None;
        self.readings_changed = false;
        self.offset = [0.; 3];
        self.gizmo_offset = [0.; 3];
        if self.advanced {
            self.editor
                .apply(renderer, &self.bindings, self.fabric_time)?;
            self.rollers.apply(renderer, self.editor.time)?;
            self.beams.apply(renderer, &self.editor.readings)?;
            self.films.apply(renderer, &self.editor, &self.editor)?;
            self.advanced = false;
        }
        // The edits that follow can renumber draw rows. The editor sends them again with its draw.
        self.films.bind(&[]);
        self.beams.invalidate();
        Ok(())
    }

    #[cfg(test)]
    fn sample(&mut self, ring: &mut Ring) -> Option<(bool, bool)> {
        self.sample_at(ring, ticks())
    }

    /// Choose the ring slot bracketing the scheduled playout time, falling back
    /// to `latest` when the ring carries no scheduled timestamps.
    fn pick_target(&self, ring: &mut Ring, latest: u32, display_qpc: i64) -> u32 {
        let Some((layout, prev_sched, cadence_ms, cur_time)) = ring.read(latest).and_then(|g| {
            (g.data.layout != 0 && g.data.scheduled > 0 && g.data.cadence_ms > 0.).then_some((
                g.data.layout,
                g.data.prev_scheduled,
                g.data.cadence_ms,
                g.data.sim_time,
            ))
        }) else {
            return latest;
        };
        let offset = cadence_ms.clamp(1., 250.) + LEAD_MS;
        let play_qpc = display_qpc.saturating_sub(ms_to_ticks(offset));
        let same_stream = layout == self.shown.stream;
        let mut target = latest;
        let mut target_prev = prev_sched;
        let mut target_time = cur_time;
        for _ in 0..LOOKBACK {
            if target_prev <= 0 || target_prev <= play_qpc {
                break;
            }
            if self.advanced && target == self.last {
                break;
            }
            let prev_id = target.wrapping_sub(1);
            let Some((next_prev, prev_time)) = ring.read(prev_id).and_then(|g| {
                (g.data.layout == layout
                    && g.data.scheduled == target_prev
                    && g.data.sim_time < target_time
                    && (same_stream || g.data.sim_time >= self.shown.visual))
                    .then_some((g.data.prev_scheduled, g.data.sim_time))
            }) else {
                break;
            };
            if next_prev <= 0 {
                break;
            }
            let prev_prev = prev_id.wrapping_sub(1);
            let has_bracket = ring.read(prev_prev).is_some_and(|g| {
                g.data.layout == layout
                    && g.data.scheduled == next_prev
                    && g.data.sim_time < prev_time
                    && (same_stream || g.data.sim_time >= self.shown.visual)
            });
            if !has_bracket {
                break;
            }
            target = prev_id;
            target_prev = next_prev;
            target_time = prev_time;
        }
        target
    }

    fn sample_at(&mut self, ring: &mut Ring, display_qpc: i64) -> Option<(bool, bool)> {
        let latest = ring.latest();
        if latest == 0 {
            self.last = 0;
            self.interpolating = false;
            return None;
        }
        if self.last == 0 {
            return None;
        }
        if latest.wrapping_sub(self.last) > i32::MAX as u32 {
            self.last = 0;
            self.interpolating = false;
            return None;
        }
        let id = self.pick_target(ring, latest, display_qpc);
        let behind_baseline = !self.advanced && id != self.last && id.wrapping_sub(self.last) > i32::MAX as u32;
        if id == self.last || behind_baseline {
            // Re-arming on the solver's latest slot (or a buffered predecessor of
            // it, including across a bridged layout change) keeps interpolating
            // instead of snapping to the endpoint mid-step.
            if self.advanced {
                return None;
            }
            let editor_id = self.last;
            let Some((layout, previous_pub, cur_time, same_stream)) = ring.read(id).and_then(|g| {
                let same_stream = g.data.layout == self.shown.stream;
                let bridged_stream = self.shown.id != 0
                    && g.data.sim_time > self.shown.visual
                    && g.data.sim_time - self.shown.visual <= 0.25;
                (g.data.layout != 0
                    && (same_stream || bridged_stream)
                    && self.shown.visual < g.data.sim_time
                    && self
                        .current
                        .read(g.data, self.bodies, &self.bindings, &self.beams))
                .then_some((g.data.layout, g.data.previous, g.data.sim_time, same_stream))
            }) else {
                return None;
            };
            let editor_ok = if editor_id == id {
                ring.read(id).is_some_and(|g| {
                    self.editor
                        .read(g.data, self.bodies, &self.bindings, &self.beams)
                })
            } else {
                ring.read(editor_id).is_some_and(|g| {
                    g.data.layout == layout
                        && self
                            .editor
                            .read(g.data, self.bodies, &self.bindings, &self.beams)
                })
            };
            if !editor_ok {
                return None;
            }
            let prev_id = id.wrapping_sub(1);
            let bracketed = ring.read(prev_id).is_some_and(|g| {
                g.data.layout == layout
                    && g.data.published == previous_pub
                    && g.data.sim_time < cur_time
                    && (same_stream || g.data.sim_time >= self.shown.visual)
                    && self
                        .next
                        .read(g.data, self.bodies, &self.bindings, &self.beams)
            });
            if !bracketed {
                return None;
            }
            let bodies = self.current.positions != self.next.positions
                || self.current.rotations != self.next.rotations;
            let links = self.current.links != self.next.links;
            let readings_changed = self.current.readings != self.next.readings;
            self.from_editor = false;
            self.readings_changed |= readings_changed;
            self.last = id;
            self.advanced = true;
            return Some((bodies, links));
        }
        // Copy the baseline only at handoff. It can age out of the ring
        // before the editor resumes, including during a synchronous pick.
        if !self.advanced
            && !ring.read(self.last).is_some_and(|g| {
                self.editor
                    .read(g.data, self.bodies, &self.bindings, &self.beams)
            })
        {
            self.last = 0;
            self.interpolating = false;
            return None;
        }
        let previous = if self.advanced {
            &self.current
        } else {
            &self.editor
        };
        let mut read = |id| {
            ring.read(id).is_some_and(|guard| {
                guard.data.layout == previous.layout
                    && guard.data.sim_time >= previous.time
                    && self.next.read(guard.data, self.bodies, &self.bindings, &self.beams)
            })
        };
        // A camera packet can still name the old baseline when the solver
        // starts the next stream. Keep the pose already shown until the
        // editor supplies that stream's bindings.
        let hold = !self.advanced
            && self.shown.id != id
            && self.shown.stream == previous.layout
            && self.shown.visual > previous.time;
        if !(read(id) || (hold && read(self.shown.id))) {
            self.last = 0;
            self.interpolating = false;
            return None;
        }
        let bodies =
            self.next.positions != previous.positions || self.next.rotations != previous.rotations;
        let links = self.next.links != previous.links;
        let readings_changed = self.next.readings != previous.readings;
        let prior_id = previous.stamp.id;
        let prior_time = previous.time;
        // When the reader jumped more than one ring step (renewal or high sim rate),
        // load the adjacent predecessor from the ring so interpolation continues smoothly.
        let mut from_editor = !self.advanced;
        let target_id = self.next.stamp.id;
        if target_id.wrapping_sub(prior_id) > 1 {
            let prev_id = target_id.wrapping_sub(1);
            let bracketed = ring.read(prev_id).is_some_and(|guard| {
                guard.data.layout == self.next.layout
                    && guard.data.published == self.next.stamp.previous
                    && guard.data.sim_time <= self.next.time
                    && guard.data.sim_time >= prior_time
                    && self
                        .current
                        .read(guard.data, self.bodies, &self.bindings, &self.beams)
            });
            if bracketed {
                from_editor = false;
            }
        }
        self.from_editor = from_editor;
        self.readings_changed |= readings_changed;
        self.last = target_id;
        std::mem::swap(&mut self.current, &mut self.next);
        self.advanced = true;
        Some((bodies, links))
    }

    fn previous(&self) -> &Sample {
        if self.from_editor {
            &self.editor
        } else {
            &self.next
        }
    }

    fn progress(&self, now: i64, refresh_ms: f64) -> f64 {
        let a = self.previous().stamp;
        let b = self.current.stamp;
        if b.id.wrapping_sub(a.id) != 1
            || a.stream != b.stream
            || b.time <= a.time
            || b.previous != a.published
            || b.time - a.time > 0.25
        {
            return 1.;
        }
        let t = if a.scheduled > 0
            && b.scheduled > a.scheduled
            && b.prev_scheduled == a.scheduled
            && b.cadence_ms > 0.
        {
            let offset = b.cadence_ms.clamp(1., 250.) + LEAD_MS;
            let play = now.saturating_sub(ms_to_ticks(offset));
            let span = milliseconds(b.scheduled - a.scheduled);
            fraction(milliseconds(play - a.scheduled), span, refresh_ms)
        } else {
            let elapsed = milliseconds(now - b.published);
            let period = milliseconds(b.published - a.published);
            let step = (b.time - a.time) * 1000.;
            let span = if (period - step).abs() < step * 0.2 {
                step
            } else {
                period
            };
            fraction(elapsed, span, refresh_ms)
        };
        // Restoring a sparse editor baseline can make a previously snapped
        // endpoint eligible for interpolation again.
        if self.shown.stream == b.stream && self.shown.visual > a.time {
            t.max(((self.shown.visual - a.time) / (b.time - a.time)).min(1.))
        } else {
            t
        }
    }

    // Skip swapchain acquisition entirely while the published poses and
    // readings are unchanged. A newer sample can still arrive during acquire.
    #[cfg(test)]
    pub fn prepare(&mut self, ring: &mut Ring) -> bool {
        self.prepare_at(ring, ticks())
    }

    pub fn prepare_at(&mut self, ring: &mut Ring, display_qpc: i64) -> bool {
        if let Some(changes) = self.sample_at(ring, display_qpc) {
            let moving = changes.0
                || changes.1
                || self.scrolling
                || self.rollers.moving
                || (self.shown.stream == self.current.layout
                    && self.shown.visual > self.previous().time)
                || self.readings_changed
                || self.current.readings != self.previous().readings;
            if moving || self.interpolating || self.queued.is_some() {
                self.queued = Some(changes);
            }
        }
        self.armed() && (self.queued.is_some() || self.interpolating)
    }

    pub fn advance(
        &mut self,
        ring: &mut Ring,
        renderer: &mut Renderer,
        refresh_ms: f64,
        display_qpc: i64,
        stamp: &mut Stamp,
    ) -> Result<Option<(bool, bool)>, String> {
        if !self.prepare_at(ring, display_qpc) {
            return Ok(None);
        }
        // Finish a partial pose once when the next step has settled.
        let readings_same = !self.readings_changed && self.current.readings == self.previous().readings;
        let settled = self.queued == Some((false, false))
            && !self.scrolling
            && !self.rollers.moving
            && readings_same;
        self.readings_changed = false;
        let changes = self.queued.take().unwrap_or_default();
        let t = if settled {
            1.
        } else {
            self.progress(display_qpc, refresh_ms)
        };
        self.interpolating = t < 1.;
        *stamp = self.current.stamp;
        let display = if self.interpolating {
            let a = if self.from_editor {
                &self.editor
            } else {
                &self.next
            };
            self.visual.interpolate(a, &self.current, t);
            stamp.visual = self.visual.time;
            let span_ms = if a.stamp.scheduled > 0 && stamp.scheduled > a.stamp.scheduled {
                milliseconds(stamp.scheduled - a.stamp.scheduled)
            } else {
                milliseconds(stamp.published - stamp.previous)
            };
            stamp.delay_ms = (1. - t) * span_ms;
            &self.visual
        } else {
            &self.current
        };
        // Keep the editor's UV origin until it can rebase the belt strips.
        let time = self.fabric_time + (display.time - self.editor.time) as f32;
        display.apply(renderer, &self.bindings, time)?;
        self.rollers.apply(renderer, display.time)?;
        self.beams.apply(renderer, &display.readings)?;
        self.films.apply(renderer, &self.editor, display)?;
        let offset = self.anchor.shift(&self.editor, display);
        self.offset = offset;
        self.gizmo_offset = self.gizmo.anchor.shift(&self.editor, display);
        Ok(Some(changes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use oip_motion::rig::IDENTITY;

    fn ring(test: &str) -> Ring {
        Ring::open(&format!(r"Local\OIP-follow-{test}-{}", std::process::id())).unwrap()
    }

    fn publish(ring: &mut Ring, layout: u32, time: f64) -> u32 {
        ring.publish(layout, true, |data| {
            data.len = 1;
            data.sim_time = time;
            data.positions[0] = time as f32;
            data.rotations[3] = 1.;
            data.link_count = 2;
            data.links[1] = [time + f64::EPSILON, 2., 3., 0., 0., 0., 1.];
        })
        .unwrap()
    }

    #[test]
    fn retained_baseline_survives_wrap_and_rejects_same_length_reorder() {
        let mut ring = ring("layout");
        let first = publish(&mut ring, 0, 1.);
        let mut f = Follow::default();
        f.bindings.bind(&[[2., 1., 0.25, 0., 0.]]).unwrap();
        f.arm(first, 1, true);
        assert!(f.armed() && f.direct);
        assert_eq!(f.sample(&mut ring), None);
        for i in 2..=40 {
            publish(&mut ring, first, f64::from(i));
            assert_eq!(f.sample(&mut ring), Some((true, true)));
            assert_eq!(f.sample(&mut ring), None);
        }
        assert!(ring.read(first).is_none());
        assert_eq!(f.editor.positions[0][0], 1.);
        assert_eq!(f.editor.links[0].p[0], 1. + f64::EPSILON);
        assert_eq!(f.current.positions[0][0], 40.);
        assert_eq!(f.current.links[0].p[0], 40.);
        publish(&mut ring, 0, 41.);
        assert_eq!(f.sample(&mut ring), None);
        assert!(!f.armed());
        assert_eq!(f.current.positions[0][0], 40.);
    }

    #[test]
    fn camera_keeps_the_last_compatible_pose_during_a_stream_handoff() {
        let mut ring = ring("handoff");
        let editor = publish(&mut ring, 0, 68.5);
        let shown = publish(&mut ring, editor, 68.55);
        let mut f = Follow::default();
        f.presented(Stamp::from(&*ring.read(shown).unwrap().data));
        let next = publish(&mut ring, 0, 68.566);
        f.arm(editor, 1, true);
        assert!(f.prepare(&mut ring));
        assert_eq!(f.current.stamp.id, shown);
        assert_eq!(f.current.positions[0][0], 68.55);
        assert_eq!(f.editor.positions[0][0], 68.5);
        // Only a fresh baseline can advance into the replacement stream.
        assert_eq!(f.sample(&mut ring), None);
        assert!(!f.armed());
        assert_eq!(ring.latest(), next);
    }

    #[test]
    fn rearming_from_an_older_baseline_cannot_unwind_interpolation() {
        let mut ring = ring("rearm");
        let first = publish(&mut ring, 0, 1.);
        let second = publish(&mut ring, first, 1.02);
        let mut f = Follow::default();
        f.arm(first, 1, true);
        f.sample(&mut ring).unwrap();
        let published = f.editor.stamp.published + (20. / milliseconds(1)).round() as i64;
        f.current.stamp.published = published;
        let stamp = f.current.stamp;
        assert_eq!(stamp.id, second);
        assert_eq!(f.progress(published, 8.), 0.);
        f.presented(Stamp { visual: 1.015, ..stamp });
        assert!((f.progress(published, 8.) - 0.75).abs() < 1e-12);
        f.presented(stamp);
        assert_eq!(f.progress(published, 8.), 1.);
        f.presented(Stamp { stream: second, ..stamp });
        assert_eq!(f.progress(published, 8.), 0.);
        f.presented(Stamp::default());
        assert_eq!(f.progress(published, 8.), 0.);
    }

    #[test]
    fn stopped_or_evicted_stream_does_not_start_following() {
        let mut ring = ring("stop");
        let first = publish(&mut ring, 0, 1.);
        let mut f = Follow::default();
        f.arm(first, 1, false);
        assert!(f.armed() && !f.direct);
        for i in 2..=40 {
            publish(&mut ring, first, f64::from(i));
        }
        assert_eq!(f.sample(&mut ring), None);
        assert!(!f.armed());
        f.arm(ring.latest(), 1, true);
        publish(&mut ring, first, 41.);
        ring.stop();
        assert_eq!(f.sample(&mut ring), None);
        assert!(!f.armed());
    }

    #[test]
    fn resolve_combines_editor_and_mapped_poses_in_submission_order() {
        let mut ring = ring("resolve");
        let id = publish(&mut ring, 0, 1.);
        let data = ring.read(id).unwrap();
        let mut bindings = Bindings::default();
        bindings.bind(&[[2., 1., 0.25, 0., 0.]]).unwrap();
        assert_eq!(bindings.adjustments, [[0., 0.25, 0., 0.]]);
        let expected = Pose {
            p: [1. + f64::EPSILON, 2., 3.],
            ..IDENTITY
        };
        assert_eq!(
            bindings
                .resolve(data.data, 2, &[1, 2], &[IDENTITY])
                .unwrap(),
            [IDENTITY, expected]
        );
        assert_eq!(
            bindings.resolve(data.data, 3, &[], &[IDENTITY; 2]).unwrap(),
            [IDENTITY, IDENTITY, expected]
        );
        assert!(bindings.resolve(data.data, 2, &[0, 2], &[]).is_err());
        assert!(bindings.resolve(data.data, 1, &[2], &[IDENTITY]).is_err());
        assert!(bindings.bind(&[[2., 0., 1., 0., 0.], [2., 1., 1., 0., 0.]]).is_err());
        assert!(bindings.bind(&[[0., -1., 1., 0., 0.]]).is_err());
    }

    #[test]
    fn bindings_retain_and_update_squash_adjustments_across_editor_updates() {
        let mut bindings = Bindings::default();
        bindings
            .bind(&[[0., 0., 1., 0., 0.], [2., 0., 1., 0.15, -0.15]])
            .unwrap();
        assert_eq!(bindings.adjustments, [[1., 1., 0.15, -0.15]]);
        // Sparse update releases squash on row 2 while leaving row 0 untouched.
        bindings.record_adjustments(&[2], 1, &[]);
        assert!(bindings.adjustments.is_empty());
        // Dense update compresses row 2 again.
        bindings.record_adjustments(&[], 3, &[[2., 1., 0.09, -0.15]]);
        assert_eq!(bindings.adjustments, [[1., 1., 0.09, -0.15]]);
    }

    #[test]
    fn interpolated_rows_are_visual_only_and_cross_the_short_arc() {
        let mut ring = ring("blend");
        let first = publish(&mut ring, 0, 1.);
        let mut f = Follow::default();
        f.bindings.bind(&[[2., 1., 1., 0., 0.]]).unwrap();
        f.arm(first, 1, true);
        let id = publish(&mut ring, first, 1.02);
        {
            let g = ring.read(id).unwrap();
            g.data.rotations[..4].copy_from_slice(&[0., -0.6, 0., -0.8]);
            g.data.links[1][3..].copy_from_slice(&[0., 0., 0., -1.]);
        }
        assert_eq!(f.sample(&mut ring), Some((true, true)));
        let mut visual = Sample::default();
        visual.interpolate(f.previous(), &f.current, 0.5);
        assert!((visual.positions[0][0] - 1.01).abs() < 1e-6);
        assert!((visual.links[0].p[0] - 1.01).abs() < 1e-12);
        assert_eq!(visual.links[0].q, IDENTITY.q);
        let q = visual.rotations[0];
        assert!(q[1] > 0. && q[3] > 0.);
        assert!((q.iter().map(|x| x * x).sum::<f32>() - 1.).abs() < 1e-6);
        assert_eq!(ring.read(id).unwrap().data.positions[0], 1.02);
        assert_eq!(f.editor.positions[0][0], 1.);
        assert_eq!(f.current.positions[0][0], 1.02);
        f.interpolating = true;
        ring.stop();
        assert!(f.sample(&mut ring).is_none());
        assert!(!f.interpolating && !f.armed());
    }

    #[test]
    fn display_rates_preserve_order_and_finish_without_extrapolation() {
        for hz in [60, 120, 144] {
            let refresh = 1000. / f64::from(hz);
            let mut last = 0.;
            for i in 0..hz {
                let now = f64::from(i) * refresh;
                let a = (now / 20.).floor();
                let t = fraction(now - a * 20., 20., refresh);
                let shown = a + t;
                assert!((shown - now / 20.).abs() < 1e-10);
                assert!(shown >= last && shown <= a + 1.);
                last = shown;
            }
            assert_eq!(fraction(1000., 1000. / 60., refresh), 1.);
            assert_eq!(fraction(0., 0., refresh), 1.);
        }
    }

    #[test]
    fn idle_publications_sleep_until_a_change_or_a_moving_belt() {
        let mut ring = ring("idle");
        let first = publish(&mut ring, 0, 1.);
        let mut f = Follow::default();
        f.arm(first, 1, true);
        for _ in 0..40 {
            publish(&mut ring, first, 1.);
            assert!(!f.prepare(&mut ring));
            assert!(!f.pending(&ring));
        }
        f.scrolling = true;
        publish(&mut ring, first, 1.);
        assert!(f.prepare(&mut ring));
        assert!(f.pending(&ring));
        publish(&mut ring, first, 1.01);
        assert!(f.prepare(&mut ring));
        assert_eq!(f.queued, Some((true, false)));
        ring.stop();
        assert!(!f.prepare(&mut ring));
    }

    #[test]
    fn follow_camera_moves_with_the_displayed_anchor() {
        let mut ring = ring("anchor");
        let first = publish(&mut ring, 0, 1.);
        let mut f = Follow::default();
        f.arm(first, 1, true);
        // The mean of one moving body and one still machine root.
        f.anchor(2, &[0]).unwrap();
        publish(&mut ring, first, 1.5);
        assert!(f.sample(&mut ring).is_some());
        let mut visual = Sample::default();
        visual.interpolate(f.previous(), &f.current, 0.5);
        f.offset = f.anchor.shift(&f.editor, &visual);
        assert_eq!(f.offset, [0.125, 0., 0.]);
        // A world point at the displayed body projects where the editor put the body.
        let mut vp = [0f32; 16];
        for i in 0..4 {
            vp[5 * i] = 1.;
        }
        vp[12] = 0.25;
        let shown = f.camera(vp);
        let project = |m: &[f32; 16], x: f32| m[0] * x + m[12];
        assert!((project(&shown, 1.125) - project(&vp, 1.)).abs() < 1e-6);
        // Rows past the published bodies and an empty anchor move nothing.
        f.anchor(1, &[3]).unwrap();
        assert_eq!(f.anchor.shift(&f.editor, &visual), [0.; 3]);
        f.anchor(0, &[]).unwrap();
        assert_eq!(f.camera(vp), vp);
        assert!(f.anchor(0, &[0]).is_err());
    }

    #[test]
    fn film_moves_with_its_displayed_body_and_stays_still_under_the_follow_camera() {
        let mut ring = ring("film");
        let first = publish(&mut ring, 0, 1.);
        let mut f = Follow::default();
        f.arm(first, 1, true);
        f.anchor(1, &[0]).unwrap();
        f.films.bind(&[[7, 0], [9, 3]]);
        publish(&mut ring, first, 1.5);
        assert!(f.sample(&mut ring).is_some());
        for t in [0., 0.25, 0.5, 1.] {
            let mut visual = Sample::default();
            visual.interpolate(f.previous(), &f.current, t);
            // The body publishes x = time, so it travels half a metre. A row past the bodies stays put.
            let travel = [0.5 * t as f32, 0., 0.];
            assert_eq!(f.films.shifts(&f.editor, &visual), [travel, [0.; 3]]);
            assert_eq!(f.anchor.shift(&f.editor, &visual), travel);
        }
        assert_eq!(f.films.shifts(&f.editor, &f.editor), [[0.; 3]; 2]);
        assert_eq!(f.films.rows, [7, 9]);
    }

    #[test]
    fn transform_gizmo_follows_displayed_cargo_and_preserves_other_overlays() {
        let mut ring = ring("gizmo");
        let first = publish(&mut ring, 0, 1.);
        let mut f = Follow::default();
        f.arm(first, 1, true);
        // Reversed-depth perspective matrix looking down -Z from (0, 0, 5), near = 0.1, far = 100.
        let (near, far) = (0.1f32, 100f32);
        let depth = near / (far - near);
        // Column-major proj * view where view translates by (0, 0, -5).
        let vp = [
            1., 0., 0., 0.,
            0., 1., 0., 0.,
            0., 0., depth, -1.,
            0., 0., (far - 5.) * depth, 5.,
        ];
        // Three overlay triangles: grip (0..9), gizmo (9..18), flash (18..27).
        let tri = |x: f32, y: f32, color: u32| -> [u32; 9] {
            [x.to_bits(), y.to_bits(), color, (x + 0.1).to_bits(), y.to_bits(), color, x.to_bits(), (y + 0.1).to_bits(), color]
        };
        let mut marks = Vec::new();
        marks.extend_from_slice(&tri(-0.5, -0.5, 0x11111111));
        let c0 = clip(&vp, [1., 0., 0.]);
        let ndc0 = [(c0[0] / c0[3]) as f32, (c0[1] / c0[3]) as f32];
        marks.extend_from_slice(&tri(ndc0[0], ndc0[1], 0x22222222));
        marks.extend_from_slice(&tri(0.7, 0.7, 0x33333333));

        assert!(f.gizmo(9, 18, [1., 0., 0.], 1, &[0]).unwrap());
        publish(&mut ring, first, 2.);
        assert!(f.sample(&mut ring).is_some());
        let mut visual = Sample::default();
        visual.interpolate(f.previous(), &f.current, 0.5);
        f.gizmo_offset = f.gizmo.anchor.shift(&f.editor, &visual);
        assert_eq!(f.gizmo_offset, [0.5, 0., 0.]);

        let shift = f.gizmo_shift(&vp, &vp);
        let c1 = clip(&vp, [1.5, 0., 0.]);
        let ndc1 = [(c1[0] / c1[3]) as f32, (c1[1] / c1[3]) as f32];
        let GizmoShift::Offset([dx, dy]) = shift else {
            panic!("expected screen offset, got {shift:?}");
        };
        assert!((ndc0[0] + dx - ndc1[0]).abs() < 1e-6);
        assert!((ndc0[1] + dy - ndc1[1]).abs() < 1e-6);

        let moved = f.shift_marks(&marks, shift).unwrap();
        assert_eq!(&moved[0..9], &marks[0..9]);
        assert_eq!(&moved[18..27], &marks[18..27]);
        assert!((f32::from_bits(moved[9]) - ndc1[0]).abs() < 1e-6);
        assert!((f32::from_bits(moved[10]) - ndc1[1]).abs() < 1e-6);
        assert_eq!(moved[11], 0x22222222);

        // When the follow camera tracks the exact same body, camera and gizmo motion cancel.
        f.anchor(1, &[0]).unwrap();
        f.offset = f.anchor.shift(&f.editor, &visual);
        let followed_vp = f.camera(vp);
        assert_eq!(f.gizmo_shift(&vp, &followed_vp), GizmoShift::Zero);
        assert!(f.shift_marks(&marks, GizmoShift::Zero).is_none());

        // Moving behind the camera near plane hides only the gizmo slice.
        f.offset = [0.; 3];
        f.gizmo_offset = [0., 0., 4.95];
        assert_eq!(f.gizmo_shift(&vp, &vp), GizmoShift::Hidden);
        let hidden = f.shift_marks(&marks, GizmoShift::Hidden).unwrap();
        assert_eq!(hidden.len(), 18);
        assert_eq!(&hidden[0..9], &marks[0..9]);
        assert_eq!(&hidden[9..18], &marks[18..27]);

        // Mixed selection (one moving cargo body + one static part) moves by half the body's travel.
        assert!(!f.gizmo(9, 18, [1., 0., 0.], 2, &[0]).unwrap());
        f.gizmo_offset = f.gizmo.anchor.shift(&f.editor, &visual);
        assert_eq!(f.gizmo_offset, [0.25, 0., 0.]);

        // Clearing the rows resets the offset; malformed inputs are rejected.
        assert!(f.gizmo(0, 0, [0.; 3], 0, &[]).unwrap());
        assert_eq!(f.gizmo_offset, [0.; 3]);
        assert!(f.gizmo(3, 9, [0.; 3], 1, &[0]).is_err());
        assert!(f.gizmo(18, 9, [0.; 3], 1, &[0]).is_err());
        assert!(f.gizmo(0, 9, [f32::NAN, 0., 0.], 1, &[0]).is_err());
        assert!(f.gizmo(0, 9, [0.; 3], 0, &[0]).is_err());
    }

    #[test]
    fn gaps_and_duplicate_simulation_times_snap() {
        let mut ring = ring("gap");
        let first = publish(&mut ring, 0, 1.);
        let mut f = Follow::default();
        f.arm(first, 1, true);
        // Skipping a busy slot leaves an actual ring gap (id 2 is missing).
        let mut peer = self::ring("gap");
        let busy = peer.lock(first + 1).unwrap();
        assert!(ring.publish(first, true, |_| panic!("busy slot")).is_none());
        drop(busy);
        publish(&mut ring, first, 1.02);
        f.sample(&mut ring).unwrap();
        assert_eq!(f.progress(ticks(), 6.9), 1.);
        publish(&mut ring, first, 1.02);
        f.sample(&mut ring).unwrap();
        assert_eq!(f.progress(ticks(), 6.9), 1.);
        publish(&mut ring, first, 0.5);
        assert!(f.sample(&mut ring).is_none());
        assert!(!f.armed());
    }

    #[test]
    fn multi_step_jump_brackets_adjacent_ring_slots_for_interpolation() {
        let mut ring = ring("bracket");
        let first = publish(&mut ring, 0, 1.0);
        let second = publish(&mut ring, first, 1.02);
        let third = publish(&mut ring, first, 1.04);
        let step_ticks = (20. / milliseconds(1)).round() as i64;
        let t0 = ring.read(first).unwrap().data.published;
        {
            let g = ring.read(second).unwrap();
            g.data.published = t0 + step_ticks;
            g.data.previous = t0;
        }
        {
            let g = ring.read(third).unwrap();
            g.data.published = t0 + step_ticks * 2;
            g.data.previous = t0 + step_ticks;
        }
        let mut f = Follow::default();
        f.arm(first, 1, true);
        assert_eq!(f.sample(&mut ring), Some((true, false)));
        // Predecessor is slot `second` while the editor baseline remains `first`.
        assert_eq!(f.editor.stamp.id, first);
        assert_eq!(f.previous().stamp.id, second);
        assert_eq!(f.current.stamp.id, third);
        let mid = t0 + step_ticks * 2 + step_ticks / 2;
        assert!((f.progress(mid, 16.67) - 0.5).abs() < 1e-6);
        assert!(f.can_keep_live(first, 1));
        assert!(!f.can_keep_live(second, 1));
    }

    #[test]
    fn rearming_on_latest_slot_keeps_interpolating_from_predecessor() {
        let mut ring = ring("rearm-latest");
        let first = publish(&mut ring, 0, 1.0);
        let second = publish(&mut ring, first, 1.02);
        let step_ticks = (20. / milliseconds(1)).round() as i64;
        let t0 = ring.read(first).unwrap().data.published;
        {
            let g = ring.read(second).unwrap();
            g.data.published = t0 + step_ticks;
            g.data.previous = t0;
        }

        let mut f = Follow::default();
        f.bindings.bind(&[[2., 1., 1., 0., 0.]]).unwrap();
        // The viewport already presented an earlier visual time on this stream.
        f.presented(Stamp {
            id: second,
            stream: first,
            published: t0 + step_ticks,
            previous: t0,
            time: 1.02,
            visual: 1.005,
            ..Stamp::default()
        });
        // A 20 Hz gizmo rebase restores and re-arms directly on the solver's latest slot.
        f.gizmo(0, 9, [1.02, 0., 0.], 1, &[0]).unwrap();
        f.arm(second, 1, true);
        assert_eq!(f.sample(&mut ring), Some((true, true)));
        assert_eq!(f.editor.stamp.id, second);
        assert_eq!(f.previous().stamp.id, first);
        assert_eq!(f.current.stamp.id, second);
        assert!(f.can_keep_live(second, 1));

        let mid = t0 + step_ticks + step_ticks / 2;
        let t = f.progress(mid, 8.33);
        assert!((t - 0.5).abs() < 1e-6);
        let mut visual = Sample::default();
        visual.interpolate(f.previous(), &f.current, t);
        // Editor baseline is at 1.02 while display is midway (1.01), pulling the gizmo back by -0.01.
        let offset = f.gizmo.anchor.shift(&f.editor, &visual);
        assert!((offset[0] + 0.01).abs() < 1e-6);

        // Once the slot's full visual time has been shown, re-arming does not rewind it.
        let mut settled = Follow::default();
        settled.presented(Stamp {
            id: second,
            stream: first,
            published: t0 + step_ticks,
            previous: t0,
            time: 1.02,
            visual: 1.02,
            ..Stamp::default()
        });
        settled.arm(second, 1, true);
        assert_eq!(settled.sample(&mut ring), None);
    }

    #[test]
    fn scheduled_playout_absorbs_publish_jitter_and_bridges_layout_changes() {
        let mut ring = ring("scheduled");
        let step_ms = 1000. / 60.;
        let step_ticks = ms_to_ticks(step_ms);
        let s0 = ticks();
        let publish_scheduled = |ring: &mut Ring, layout: u32, sim: f64, sched: i64| {
            ring.try_publish_timed(layout, true, sched, step_ms, |data| {
                data.len = 1;
                data.sim_time = sim;
                data.positions[0] = sim as f32;
                data.rotations[3] = 1.;
                data.link_count = 2;
                data.links[1] = [sim, 2., 3., 0., 0., 0., 1.];
                true
            })
            .unwrap()
        };
        let first = publish_scheduled(&mut ring, 0, 1.0, s0);
        let second = publish_scheduled(&mut ring, first, 1.0 + 1. / 60., s0 + step_ticks);
        let third = publish_scheduled(&mut ring, first, 1.0 + 2. / 60., s0 + step_ticks * 2);
        // Simulate 3.5 ms of noisy publish jitter on slot 3: scheduled stays exact.
        ring.read(third).unwrap().data.published += ms_to_ticks(3.5);

        let mut f = Follow::default();
        f.arm(first, 1, true);
        let v1 = s0 + step_ticks * 2 + ms_to_ticks(2.0);
        assert!(f.sample_at(&mut ring, v1).is_some());
        // With 4 ms lead, play_qpc = v1 - 20.67 ms = s0 + 14.67 ms -> brackets (first, second).
        assert_eq!(f.previous().stamp.id, first);
        assert_eq!(f.current.stamp.id, second);
        let t1 = f.progress(v1, step_ms);
        let vis1 = f.previous().time + t1 * (f.current.time - f.previous().time);
        f.presented(Stamp { visual: vis1, ..f.current.stamp });

        // Next VBlank (+1 step): advances to (second, third) with identical fractional phase,
        // unaffected by the 3.5 ms publish jitter on slot 3.
        let v2 = v1 + step_ticks;
        assert!(f.sample_at(&mut ring, v2).is_some());
        assert_eq!(f.previous().stamp.id, second);
        assert_eq!(f.current.stamp.id, third);
        let t2 = f.progress(v2, step_ms);
        let vis2 = f.previous().time + t2 * (f.current.time - f.previous().time);
        assert!(((vis2 - vis1) * 1000. - step_ms).abs() < 0.05);
        f.presented(Stamp { visual: vis2, ..f.current.stamp });

        // Bridge slot across a layout change preserves continuous visual time.
        let bridge = ring
            .try_publish_bridge(step_ms, |data| {
                data.len = 2;
                data.sim_time = 1.0 + 2. / 60.;
                data.positions[0] = (1.0 + 2. / 60.) as f32;
                data.rotations[3] = 1.;
                data.rotations[7] = 1.;
                data.link_count = 2;
                data.links[1] = [1.0 + 2. / 60., 2., 3., 0., 0., 0., 1.];
                true
            })
            .unwrap();
        let fourth = ring
            .try_publish_timed(bridge, true, s0 + step_ticks * 3, step_ms, |data| {
                data.len = 2;
                data.sim_time = 1.0 + 3. / 60.;
                data.positions[0] = (1.0 + 3. / 60.) as f32;
                data.rotations[3] = 1.;
                data.rotations[7] = 1.;
                data.link_count = 2;
                data.links[1] = [1.0 + 3. / 60., 2., 3., 0., 0., 0., 1.];
                true
            })
            .unwrap();
        f.advanced = false;
        f.arm(fourth, 2, true);
        let v3 = v2 + step_ticks;
        assert!(f.sample_at(&mut ring, v3).is_some());
        assert_eq!(f.previous().stamp.id, bridge);
        assert_eq!(f.current.stamp.id, fourth);
        let t3 = f.progress(v3, step_ms);
        let vis3 = f.previous().time + t3 * (f.current.time - f.previous().time);
        assert!(((vis3 - vis2) * 1000. - step_ms).abs() < 0.05);
    }
}

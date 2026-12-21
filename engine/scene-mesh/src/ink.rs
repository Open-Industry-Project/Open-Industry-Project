//! 2D/3D screen-space overlay triangle tessellator (`src/render/scene/ink.ts`).
//! Emits interleaved `[ndc_x: f32, ndc_y: f32, rgba: u32]` words directly in Rust.
use crate::camera::{add, cross, dot, scale, sub, unit};

#[derive(Default)]
pub struct InkBuf {
    pub words: Vec<u32>,
    sx: f64,
    sy: f64,
    tx: f64,
    ty: f64,
}

#[derive(Clone, Copy)]
pub struct CamParams {
    pub eye: [f64; 3],
    pub right: [f64; 3],
    pub up: [f64; 3],
    pub forward: [f64; 3],
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
    pub tan: f64,
    pub distance: f64,
    pub near: f64,
    pub ortho: bool,
}

impl CamParams {
    pub fn from_slice(s: &[f64]) -> Option<Self> {
        if s.len() < 20 {
            return None;
        }
        Some(Self {
            eye: [s[0], s[1], s[2]],
            right: [s[3], s[4], s[5]],
            up: [s[6], s[7], s[8]],
            forward: [s[9], s[10], s[11]],
            left: s[12],
            top: s[13],
            width: s[14],
            height: s[15],
            tan: s[16],
            distance: s[17],
            near: s[18],
            ortho: s[19] != 0.0,
        })
    }

    #[inline]
    pub fn project(&self, p: [f64; 3]) -> (f64, f64) {
        let off = sub(p, self.eye);
        let depth = dot(off, self.forward);
        let denom = if self.ortho {
            self.distance
        } else if depth != 0.0 {
            depth
        } else {
            1e-9
        };
        let sc = self.height / (2.0 * self.tan * denom);
        let x = self.width * 0.5 + dot(off, self.right) * sc;
        let y = self.height * 0.5 - dot(off, self.up) * sc;
        (self.left + x, self.top + y)
    }

    #[inline]
    pub fn sight(&self, p: [f64; 3]) -> [f64; 3] {
        if self.ortho {
            self.forward
        } else {
            unit(sub(p, self.eye))
        }
    }
}

impl InkBuf {
    pub fn begin(&mut self, left: f64, top: f64, width: f64, height: f64) {
        self.words.clear();
        self.sx = 2.0 / width;
        self.sy = -2.0 / height;
        self.tx = -1.0 - left * self.sx;
        self.ty = 1.0 - top * self.sy;
    }

    #[inline]
    fn vertex(&mut self, x: f64, y: f64, color: u32) {
        let nx = (x * self.sx + self.tx) as f32;
        let ny = (y * self.sy + self.ty) as f32;
        self.words.push(nx.to_bits());
        self.words.push(ny.to_bits());
        self.words.push(color);
    }

    pub fn triangle(&mut self, ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64, color: u32) {
        self.vertex(ax, ay, color);
        self.vertex(bx, by, color);
        self.vertex(cx, cy, color);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn quad(
        &mut self,
        ax: f64,
        ay: f64,
        bx: f64,
        by: f64,
        cx: f64,
        cy: f64,
        dx: f64,
        dy: f64,
        color: u32,
        far_color: u32,
    ) {
        self.vertex(ax, ay, color);
        self.vertex(bx, by, color);
        self.vertex(cx, cy, far_color);
        self.vertex(ax, ay, color);
        self.vertex(cx, cy, far_color);
        self.vertex(dx, dy, far_color);
    }

    pub fn line(&mut self, ax: f64, ay: f64, bx: f64, by: f64, width: f64, color: u32) {
        let dx = bx - ax;
        let dy = by - ay;
        let len = dx.hypot(dy);
        if len < 1e-4 {
            return;
        }
        let x = -dy * width / (2.0 * len);
        let y = dx * width / (2.0 * len);
        self.quad(
            ax + x,
            ay + y,
            bx + x,
            by + y,
            bx - x,
            by - y,
            ax - x,
            ay - y,
            color,
            color,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn arrow(
        &mut self,
        ax: f64,
        ay: f64,
        tip_x: f64,
        tip_y: f64,
        base_x: f64,
        base_y: f64,
        width: f64,
        head_radius: f64,
        facing: f64,
        color: u32,
    ) {
        let len = (tip_x - ax).hypot(tip_y - ay);
        if len < 1e-4 {
            return;
        }
        let x = (tip_x - ax) * head_radius / len;
        let y = (tip_y - ay) * head_radius / len;
        self.line(ax, ay, base_x, base_y, width, color);
        let side_x = base_x - y;
        let side_y = base_y + x;
        self.triangle(tip_x, tip_y, side_x, side_y, base_x + y, base_y - x, color);
        let mut prev_x = side_x;
        let mut prev_y = side_y;
        for i in 1..=8 {
            let t = std::f64::consts::PI * (i as f64) / 8.0;
            let u = t.cos();
            let v = facing * t.sin();
            let px = base_x - y * u - x * v;
            let py = base_y + x * u - y * v;
            self.triangle(base_x, base_y, prev_x, prev_y, px, py, color);
            prev_x = px;
            prev_y = py;
        }
    }

    /// style_kind: 0=solid, 1=rim (rim_or_stroke = rim color u32), 2=stroke (stroke width in f64).
    pub fn disc(
        &mut self,
        cx: f64,
        cy: f64,
        radius: f64,
        color: u32,
        style_kind: u32,
        rim_color: u32,
        stroke: f64,
    ) {
        let (core, edge) = match style_kind {
            1 => (radius * 0.64, radius * 0.92),
            2 => (radius - stroke * 0.5, radius + stroke * 0.5),
            _ => (radius, radius),
        };
        let mut prev_x = cx + core;
        let mut prev_y = cy;
        let mut outer_x = cx + edge;
        let mut outer_y = cy;
        let segments = ((radius * 2.0).ceil() as usize).clamp(24, 96);
        for i in 1..=segments {
            let theta = 2.0 * std::f64::consts::PI * (i as f64) / (segments as f64);
            let x = theta.cos();
            let y = theta.sin();
            let px = cx + core * x;
            let py = cy + core * y;
            if style_kind != 2 || stroke == 0.0 {
                self.triangle(cx, cy, prev_x, prev_y, px, py, color);
            }
            if style_kind != 0 {
                let nx = cx + edge * x;
                let ny = cy + edge * y;
                let far = if style_kind == 1 { rim_color } else { color };
                self.quad(prev_x, prev_y, px, py, nx, ny, outer_x, outer_y, color, far);
                outer_x = nx;
                outer_y = ny;
            }
            prev_x = px;
            prev_y = py;
        }
    }

    pub fn segment(
        &mut self,
        cam: &CamParams,
        a: [f64; 3],
        b: [f64; 3],
        width: f64,
        color: u32,
    ) {
        let da = dot(sub(a, cam.eye), cam.forward) - cam.near;
        let db = dot(sub(b, cam.eye), cam.forward) - cam.near;
        if da < 0.0 && db < 0.0 {
            return;
        }
        let clipped = |da: f64, db: f64| {
            let t = da / (da - db);
            add(a, scale(sub(b, a), t))
        };
        let pa = if da < 0.0 { clipped(da, db) } else { a };
        let pb = if db < 0.0 { clipped(da, db) } else { b };
        let (ax, ay) = cam.project(pa);
        let (bx, by) = cam.project(pb);
        self.line(ax, ay, bx, by, width, color);
    }

    pub fn circle_lines(
        &mut self,
        cam: &CamParams,
        center: [f64; 3],
        axis: [f64; 3],
        radius: f64,
        near_only: bool,
        width: f64,
        color: u32,
    ) {
        let ref_a = if axis[1].abs() > 0.98 {
            [1.0, 0.0, 0.0]
        } else {
            [0.0, 1.0, 0.0]
        };
        let basis = unit(cross(axis, ref_a));
        let u = scale(basis, radius);
        let v = scale(cross(axis, basis), radius);
        let sight = cam.sight(center);
        let half = near_only && dot(axis, sight).abs() < 0.92;
        let (mut prev_x, mut prev_y) = cam.project(add(center, u));
        for i in 1..=96 {
            let theta = 2.0 * std::f64::consts::PI * (i as f64) / 96.0;
            let delta = add(scale(u, theta.cos()), scale(v, theta.sin()));
            let (px, py) = cam.project(add(center, delta));
            if !half || dot(delta, sight) <= 0.0 {
                self.line(prev_x, prev_y, px, py, width, color);
            }
            prev_x = px;
            prev_y = py;
        }
    }
}

/// Minimum distance from 2D point `p` to the 96-segment projected 3D circle.
pub fn circle_hit_distance(
    cam: &CamParams,
    center: [f64; 3],
    axis: [f64; 3],
    radius: f64,
    near_only: bool,
    px: f64,
    py: f64,
) -> f64 {
    let ref_a = if axis[1].abs() > 0.98 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let basis = unit(cross(axis, ref_a));
    let u = scale(basis, radius);
    let v = scale(cross(axis, basis), radius);
    let sight = cam.sight(center);
    let half = near_only && dot(axis, sight).abs() < 0.92;
    let (mut ax, mut ay) = cam.project(add(center, u));
    let mut best = f64::INFINITY;
    for i in 1..=96 {
        let theta = 2.0 * std::f64::consts::PI * (i as f64) / 96.0;
        let delta = add(scale(u, theta.cos()), scale(v, theta.sin()));
        let (bx, by) = cam.project(add(center, delta));
        if !half || dot(delta, sight) <= 0.0 {
            let dx = bx - ax;
            let dy = by - ay;
            let denom = dx * dx + dy * dy;
            let t = if denom != 0.0 {
                (((px - ax) * dx + (py - ay) * dy) / denom).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let d = (px - ax - dx * t).hypot(py - ay - dy * t);
            if d < best {
                best = d;
            }
        }
        ax = bx;
        ay = by;
    }
    best
}

/// Emit visible 2D screen-space segments `[ax, ay, bx, by, ...]` for a 96-segment 3D circle.
pub fn circle_segments(
    cam: &CamParams,
    center: [f64; 3],
    axis: [f64; 3],
    radius: f64,
    near_only: bool,
    out: &mut Vec<f64>,
) {
    out.clear();
    let ref_a = if axis[1].abs() > 0.98 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let basis = unit(cross(axis, ref_a));
    let u = scale(basis, radius);
    let v = scale(cross(axis, basis), radius);
    let sight = cam.sight(center);
    let half = near_only && dot(axis, sight).abs() < 0.92;
    let (mut ax, mut ay) = cam.project(add(center, u));
    for i in 1..=96 {
        let theta = 2.0 * std::f64::consts::PI * (i as f64) / 96.0;
        let delta = add(scale(u, theta.cos()), scale(v, theta.sin()));
        let (bx, by) = cam.project(add(center, delta));
        if !half || dot(delta, sight) <= 0.0 {
            out.push(ax);
            out.push(ay);
            out.push(bx);
            out.push(by);
        }
        ax = bx;
        ay = by;
    }
}

//! Compound curve wedges share one drive entry. Each tangent stub gets
//! its own slot so a box crossing the joint sees a continuous motion field.
use super::*;
use oip_part_geometry::{deck_colliders::sdk_curved_deck_subs, guard_walls::curved_guard_walls};

#[derive(Clone, Copy)]
pub(super) struct Curve {
    inner: f64,
    sweep: f64,
    stub: f64,
}

impl Curve {
    pub(super) fn new(inner: f64, sweep: f64, stub: f64) -> Option<Self> {
        (sweep <= 360.).then_some(Self { inner, sweep, stub })
    }

    pub(super) fn extent(self, width: f64) -> f64 {
        self.inner + width + self.stub.max(0.085)
    }

    pub(super) fn ends(self, width: f64) -> [[f64; 5]; 2] {
        let angle = self.sweep * (PI / 180.);
        let (c, s) = (libm::cos(angle), libm::sin(angle));
        let r = self.inner + width / 2.;
        [
            [r, 0., self.stub, 0., 1.],
            [r * c - s * self.stub, 0., -r * s - c * self.stub, -s, -c],
        ]
    }

    pub(super) fn walls(self, bed: &Bed, [x, y, z]: [f64; 3], yaw: f64) -> Vec<GuardWall> {
        curved_guard_walls(
            self.inner,
            bed.width,
            self.sweep,
            bed.guard_height,
            bed.guards[0],
            bed.guards[1],
            self.stub,
            x,
            y,
            z,
            yaw,
        )
    }

    pub(super) fn contact(self, bed: &Bed, row: &mut Value, part: &Value) -> Option<()> {
        if row["parts"][0]["drive"]["surface"] != "arc" {
            return None;
        }
        // The deck covers the housing at both ends. Roller guard stubs
        // and snap faces are shorter than the collision surface.
        let speed = part["params"]["speed"].as_f64().unwrap_or_default();
        let x = part["position"][0].as_f64()?;
        let z = part["position"][2].as_f64()?;
        // The editor rotates the unit tangent before scaling by speed.
        // A second rotation in the assembly would change the last bits.
        let deck = sdk_curved_deck_subs(
            self.inner,
            bed.width,
            self.sweep,
            speed,
            part["rotationY"].as_f64()?,
            self.stub.max(0.085),
        );
        let n = deck.wedges.len();
        let count = n + deck.stubs.len();
        let body = &mut row["layout"]["bodies"][1];
        words(body, 9, &[bed.friction])?;
        body["pieces"] = count.into();
        let data = body["words"].as_array_mut()?;
        data.truncate(12);
        let mut append = |values: &[f64]| -> Option<()> {
            for &v in values {
                let v = v as f32;
                if !v.is_finite() {
                    return None;
                }
                data.push(v.to_bits().into());
            }
            Some(())
        };
        let mut facets = Vec::with_capacity(count);
        for (i, wedge) in deck.wedges.iter().enumerate() {
            append(&[
                0.,
                0.,
                0.,
                0.,
                0.,
                0.,
                1.,
                (i + 1) as f64,
                3.,
                0.,
                0.,
                0.,
                8.,
            ])?;
            for p in &wedge.points {
                append(p)?;
            }
            let [fx, fy, fz] = wedge.flow;
            facets.push(json!([
                2, 0, 0, 0, deck.omega, x, z, 0, 1, 0, fx, fy, fz, 0, 0, 0
            ]));
        }
        for (i, stub) in deck.stubs.iter().enumerate() {
            append(&[
                stub.lx,
                stub.ly,
                stub.lz,
                0.,
                stub.qy,
                0.,
                stub.qw,
                (n + i + 1) as f64,
                0.,
                stub.hx,
                stub.hy,
                stub.hz,
                0.,
            ])?;
            let [fx, fy, fz] = rotate([0., stub.qy, 0., stub.qw], [1., 0., 0.]);
            facets.push(json!([
                1, stub.vx, stub.vy, stub.vz, 0, 0, 0, 0, 1, 0, fx, fy, fz, 0, 0, 0
            ]));
        }
        row["layout"]["facets"] = facets.into();
        row["layout"]["decks"] = json!([[2, 0, count]]);
        row["parts"][0]["slots"] = json!([(0..n).collect::<Vec<_>>(), [n], [n + 1]]);
        bed.drawn_guards(row)
    }
}

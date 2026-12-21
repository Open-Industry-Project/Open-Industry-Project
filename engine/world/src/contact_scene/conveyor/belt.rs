use super::*;

impl Bed {
    pub(super) fn contact_belt(&self, row: &mut Value) -> Option<()> {
        if row["parts"][0]["drive"]["surface"] != "linear" {
            return None;
        }
        let layout = &mut row["layout"];
        let bodies = layout["bodies"].as_array_mut()?;
        let body = &mut bodies[1];
        words(body, 9, &[self.friction])?;
        body["pieces"] = self.colliders.len().into();
        let data = body["words"].as_array_mut()?;
        data.truncate(12);
        let mut slots = Vec::new();
        let mut plans = Vec::new();
        let mut facets = Vec::new();
        let hz = self.width / 2.;
        for (index, collider) in self.colliders.iter().enumerate() {
            let id = (index + 1) as f64;
            let mut write = |values: &[f64]| -> Option<()> {
                for v in values {
                    if !(*v as f32).is_finite() {
                        return None;
                    }
                    data.push((*v as f32).to_bits().into());
                }
                Some(())
            };
            let (c, s) = match *collider {
                BeltCollider::Box {
                    cx,
                    cy,
                    angle,
                    length,
                    height,
                    tan_x,
                    tan_y,
                } => {
                    write(&[
                        cx,
                        cy,
                        0.,
                        0.,
                        0.,
                        libm::sin(angle / 2.),
                        libm::cos(angle / 2.),
                        id,
                        0.,
                        length / 2.,
                        height / 2.,
                        hz,
                        0.,
                    ])?;
                    (tan_x, tan_y)
                }
                BeltCollider::Hull {
                    points,
                    tan_x,
                    tan_y,
                } => {
                    write(&[0., 0., 0., 0., 0., 0., 1., id, 3., 0., 0., 0., 8.])?;
                    for [x, y] in points {
                        write(&[x, y, -hz, x, y, hz])?;
                    }
                    (tan_x, tan_y)
                }
            };
            slots.push([index]);
            plans.push(json!([0, null, null, null, null, c, s]));
            facets.push([1., 0., 0., 0., 0., 0., 0., -s, c, 0., c, s, 0., 0., 0., 0.]);
        }
        layout["decks"] = json!([[2, 0, self.colliders.len()]]);
        layout["facets"] = json!(facets);
        row["parts"][0]["slots"] = json!(slots);
        row["parts"][0]["deckPlan"] = plans.into();
        self.drawn_guards(row)
    }

    // The drawn belt, arc and spur each have one deck followed by the
    // merged world-space guards. Only the deck still needs a local pose.
    pub(super) fn drawn_guards(&self, row: &mut Value) -> Option<()> {
        row["poses"].as_array_mut()?.truncate(2);
        let bodies = row["layout"]["bodies"].as_array_mut()?;
        let guard_template = bodies.get(2)?.clone();
        bodies.truncate(2);
        let mut solids = vec![json!([2, "unit"])];
        for (i, wall) in self.placed.iter().enumerate() {
            let spans = self
                .spans(i, wall)
                .unwrap_or_else(|| vec![[-wall.half_len, wall.half_len]]);
            for [lo, hi] in spans {
                if hi - lo <= 1e-4 {
                    continue;
                }
                let mut body = guard_template.clone();
                words(&mut body, 21, &[(hi - lo) / 2., wall.hy, wall.hz])?;
                let delta = rotate(wall.quat, [(lo + hi) / 2., 0., 0.]);
                let [x, y, z] = std::array::from_fn(|k| wall.pos[k] + delta[k]);
                let [a, b, c, d] = wall.quat;
                words(&mut body, 0, &[x, y, z, a, b, c, d])?;
                bodies.push(body);
                solids.push(json!([bodies.len(), "unit"]));
            }
        }
        solids.push(json!([1, "floor"]));
        row["cargo"]["solids"] = solids.into();
        Some(())
    }
}

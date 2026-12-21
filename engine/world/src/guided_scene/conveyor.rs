use crate::contact_scene::conveyor::{Bed, rotate};
use oip_guided_layout::host::{guard, level_deck, pitched_deck};
use oip_part_geometry::belt_path::BeltCollider;
use serde_json::{Value, json};

/// Rows accepted by the same level and inclined deck compiler as the editor.
pub(super) fn deck(row: &mut Value, bed: &Bed, y: f64) -> Option<()> {
    let pitched = bed.incline != 0. || bed.segments.iter().any(|s| s.tilt_deg != 0.);
    let mut data = Vec::with_capacity(9 * bed.colliders.len());
    if bed.segments.is_empty() {
        let [x, h, _] = bed.tilted([0., -0.02, 0.]);
        data.extend([
            0.,
            x,
            h + y,
            bed.length / 2.,
            0.02,
            0.,
            0.,
            libm::cos(bed.incline),
            libm::sin(bed.incline),
        ]);
    } else {
        for collider in &bed.colliders {
            data.extend(match *collider {
                BeltCollider::Box {
                    cx,
                    cy,
                    length,
                    height,
                    tan_x,
                    tan_y,
                    ..
                } => [
                    0.,
                    cx,
                    cy + if pitched { y } else { 0. },
                    length / 2.,
                    height / 2.,
                    0.,
                    0.,
                    tan_x,
                    tan_y,
                ],
                BeltCollider::Hull {
                    points: [a, lower, b, _],
                    tan_x,
                    tan_y,
                } => [1., a[0], a[1], b[0], b[1], lower[0], lower[1], tan_x, tan_y],
            });
        }
    }
    if pitched {
        let count = data.len() / 9;
        data = pitched_deck(&data, y);
        let panels = data.get(4..4 + 6 * count)?.as_chunks::<6>().0;
        row["panels"] = Value::Array(
            panels
                .iter()
                .map(|&[x, y, hx, hy, c, s]| json!({ "x":x,"y":y,"hx":hx,"hy":hy,"c":c,"s":s }))
                .collect(),
        );
    } else if !bed.segments.is_empty() && !level_deck(&mut data) {
        return None;
    }
    if pitched || !bed.segments.is_empty() {
        row["hx"] = data[0].into();
        row["hy"] = data[1].into();
        row["x"] = data[2].into();
        row["y"] = data[3].into();
    } else {
        row["hx"] = (bed.length / 2.).into();
    }
    row["hz"] = (bed.width / 2.).into();
    row["friction"] = bed.friction.into();
    Some(())
}

pub(super) fn guards(solids: &mut Vec<Value>, bed: &Bed, part: &Value) -> Option<()> {
    let id = part["id"].as_str()?;
    let yaw = part["rotationY"].as_f64()?;
    for (i, wall) in bed.placed.iter().enumerate() {
        let [x, y, z] = wall.pos;
        let [dx, dy, dz] = rotate(wall.quat, [1., 0., 0.]);
        let spans = bed
            .spans(i, wall)
            .unwrap_or_else(|| vec![[-wall.half_len, wall.half_len]]);
        for [lo, hi] in spans {
            let mut d = [x, y, z, dx, dy, dz];
            if guard(&mut d, lo, hi) {
                solids.push(
                    json!({"id":id,"x":d[0],"y":d[1],"z":d[2],"hx":d[3],"hy":wall.hy,
                    "hz":wall.hz,"pitch":d[4],"yaw":yaw,"friction":0}),
                );
            }
        }
    }
    Some(())
}

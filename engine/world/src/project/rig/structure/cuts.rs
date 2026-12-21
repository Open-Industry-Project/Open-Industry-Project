//! Split only marked links. Generated link order and names are part of
//! the recorded rig, including non-colliding railing posts.
use super::{Cut, EDGES, Param, Range, Rect, Value, Vec3, json, vector};
use oip_part_geometry::guard_junction::kept_segments;

fn strips(hl: f64, hw: f64, notches: &[Rect]) -> Option<Vec<Rect>> {
    const EPS: f64 = 1e-3;
    let mut strips = vec![Rect {
        x: [-hl, hl],
        z: [-hw, hw],
    }];
    for &Rect {
        x: [x0, x1],
        z: [z0, z1],
    } in notches
    {
        let mut next = Vec::new();
        for r in strips {
            let [a, b] = r.x;
            let [c, d] = r.z;
            if x1 <= a + EPS || x0 >= b - EPS || z1 <= c + EPS || z0 >= d - EPS {
                next.push(r);
                continue;
            }
            if x0 > a + EPS {
                next.push(Rect { x: [a, x0], ..r })
            }
            if x1 < b - EPS {
                next.push(Rect { x: [x1, b], ..r })
            }
            let x = [a.max(x0), b.min(x1)];
            if z0 > c + EPS {
                next.push(Rect { x, z: [c, z0] })
            }
            if z1 < d - EPS {
                next.push(Rect { x, z: [z1, d] })
            }
        }
        if next.len() > crate::bridge::body_limit() {
            return None;
        }
        strips = next;
    }
    strips.retain(|r| r.x[1] - r.x[0] > EPS && r.z[1] - r.z[0] > EPS);
    Some(strips)
}

fn copy(link: &Value, suffix: &str, offset: Vec3) -> Option<Value> {
    let mut row = link.clone();
    row.as_object_mut()?.remove("array");
    row["name"] = format!("{}_{}", link["name"].as_str()?, suffix).into();
    row["offset"] = json!(offset);
    Some(row)
}

fn posts(
    out: &mut Vec<Value>,
    link: &Value,
    axis: usize,
    gaps: &[Range],
    params: Param,
) -> Option<()> {
    let offset = vector(&link["offset"]).ok()?;
    let deltas = if params.shown(&link["showParam"]) {
        params.copies(&link["array"]).ok()?
    } else {
        Vec::new()
    };
    let base = deltas.first().copied().unwrap_or_default();
    let (mut lo, mut hi) = (base[axis], base[axis]);
    let mut positions = Vec::new();
    let placed = |d: Vec3| std::array::from_fn(|i| offset[i] + d[i]);
    for d in deltas {
        let x = d[axis];
        lo = lo.min(x);
        hi = hi.max(x);
        if gaps.iter().any(|&[a, b]| x >= a - 1e-4 && x <= b + 1e-4) {
            continue;
        }
        out.push(copy(link, &format!("i{}", positions.len()), placed(d))?);
        positions.push(x);
    }
    let kept = positions.len();
    for &edge in gaps.iter().flatten() {
        if edge < lo - 1e-4 || edge > hi + 1e-4 || positions.iter().any(|x| (x - edge).abs() < 0.06)
        {
            continue;
        }
        let mut d = base;
        d[axis] = edge;
        out.push(copy(
            link,
            &format!("b{}", positions.len() - kept),
            placed(d),
        )?);
        positions.push(edge);
    }
    Some(())
}

fn rail(
    out: &mut Vec<Value>,
    link: &Value,
    axis: usize,
    gaps: &[Range],
    params: Param,
) -> Option<()> {
    let half = params.half(&link["shape"]).ok()?[axis];
    let segments = kept_segments(-half, half, gaps);
    if 2. * half <= 1e-4
        || matches!(segments.as_slice(),[[lo,hi]] if (lo+half).abs()<1e-4 && (hi-half).abs()<1e-4)
    {
        out.push(link.clone());
        return Some(());
    }
    for (i, [lo, hi]) in segments.into_iter().enumerate() {
        let mut offset = vector(&link["offset"]).ok()?;
        offset[axis] = (lo + hi) / 2.;
        let mut row = copy(link, &format!("seg{i}"), offset)?;
        let shape = &mut row["shape"];
        shape["size"][axis] = (hi - lo).into();
        if let Some(refs) = shape.get_mut("sizeParams").and_then(Value::as_array_mut) {
            refs.retain(|field| field["axis"] != axis);
            if refs.is_empty() {
                shape.as_object_mut()?.remove("sizeParams");
            }
        }
        out.push(row);
    }
    Some(())
}

pub(super) fn platform(links: &[Value], cut: Cut, params: Param) -> Option<Vec<Value>> {
    let deck = links
        .iter()
        .find(|l| l["notchable"] == true && l["shape"]["kind"] == "box");
    let strips = if let Some(link) = deck
        && !cut.notches.is_empty()
    {
        let [hl, _, hw] = params.half(&link["shape"]).ok()?;
        Some(strips(hl, hw, &cut.notches)?)
    } else {
        None
    };
    let mut out = Vec::with_capacity(links.len());
    for link in links {
        let is_box = link["shape"]["kind"] == "box";
        if let Some(strips) = &strips
            && link["notchable"] == true
            && is_box
        {
            let thick = link["shape"]["size"][1].as_f64()?;
            let y = link["offset"][1].as_f64()?;
            for (
                i,
                &Rect {
                    x: [a, b],
                    z: [c, d],
                },
            ) in strips.iter().enumerate()
            {
                let mut row = copy(link, &format!("strip{i}"), [(a + b) / 2., y, (c + d) / 2.])?;
                row["shape"] = json!({"kind":"box","size":[b-a,thick,d-c]});
                out.push(row);
            }
            continue;
        }
        if let Some(i) = EDGES.iter().position(|edge| link["onEdge"] == *edge)
            && !cut.openings[i].is_empty()
        {
            let axis = if i < 2 { 2 } else { 0 };
            let gaps = &cut.openings[i];
            if ["grid", "distribute", "count", "copies"]
                .iter()
                .any(|k| link["array"].get(*k).is_some())
            {
                posts(&mut out, link, axis, gaps, params)?;
                continue;
            }
            if is_box {
                rail(&mut out, link, axis, gaps, params)?;
                continue;
            }
        }
        out.push(link.clone());
    }
    Some(out)
}

pub(super) fn flight(links: &[Value], lift: f64) -> Option<Vec<Value>> {
    let mut out = Vec::with_capacity(links.len());
    for link in links {
        if link["dropWhenMounted"] == true {
            continue;
        }
        let mut row = link.clone();
        if lift.abs() < 1e-4 {
            out.push(row);
            continue;
        }
        let foot = link["anchor"] == "floor" && link["shape"]["kind"] == "box";
        let [x, y, z] = vector(&link["offset"]).ok()?;
        if foot && !link["array"].is_object() {
            row["shape"]["size"][1] = (link["shape"]["size"][1].as_f64()? + lift).max(0.02).into();
            row["offset"][1] = (y + lift / 2.).into();
            out.push(row);
            continue;
        }
        let mut driven = false;
        for field in row.get_mut("offsetParams")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .filter(|o| o["axis"] == 1)
        {
            field["add"] = (field["add"].as_f64().unwrap_or(0.) + lift).into();
            driven = true;
        }
        if !driven {
            row["offset"][1] = (y + lift).into();
        }
        out.push(row);
        if foot && lift > 0.003 {
            let mut filler = copy(link, "foot", [x, lift / 2., z])?;
            filler["shape"]["size"][1] = lift.into();
            filler["collision"] = "none".into();
            out.push(filler);
        }
    }
    Some(out)
}

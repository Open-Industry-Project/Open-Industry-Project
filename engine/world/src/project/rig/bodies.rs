//! Contact rows retain the double precision placement until the scene
//! compiler has applied the part transform. Only the solver words are f32.
use super::{Param, Value, Vec3, json, links::Bindings, rotate, vector};
use oip_motion::rig::{IDENTITY, Pose};
use oip_part_geometry::guard_walls::GuardWall;

/// Match a guard by its collision cross-section, including the outward
/// thickness correction applied to the visible sheet.
pub(crate) fn side_walls(
    geometry: &Value,
    params: &Value,
    part: &Value,
) -> Option<(f64, Vec<GuardWall>)> {
    let links = geometry["links"].as_array()?;
    let params = Param(params);
    let fk = super::links::bind(geometry, links, params).ok()?;
    let root = crate::contact_scene::Placement::new(part)?;
    let mut walls = Vec::new();
    for (index, link) in links.iter().enumerate() {
        let Some(side) = link["sideGuard"].as_str() else {
            continue;
        };
        let Some(mut shape) = Shape::collider(link, params).ok()? else {
            continue;
        };
        let grow = shape.guard_offset(side);
        let local = fk.poses[index];
        let (origin, quat) = root.link(local.p, local.q);
        let shift = rotate(quat, grow);
        walls.push(GuardWall {
            side: if side == "left" { -1 } else { 1 },
            index,
            quat,
            pos: std::array::from_fn(|j| origin[j] + shift[j]),
            half_len: shape.half[0],
            hy: shape.half[1],
            hz: shape.half[2],
        });
    }
    Some((fk.incline, walls))
}

fn spans(row: &Value, link: &Value, half: f64) -> Result<Option<Vec<[f64; 2]>>, String> {
    if let Some(runs) = row["guardRuns"].get(link["name"].as_str().ok_or("Missing link name")?) {
        return serde_json::from_value(runs.clone())
            .map(Some)
            .map_err(|_| "Invalid guard spans".into());
    }
    if let Some(side) = link["sideRail"].as_str() {
        let bounds = &row["railBounds"][usize::from(side == "right")];
        let lo = bounds[0].as_f64().unwrap_or(-half);
        let hi = bounds[1].as_f64().unwrap_or(half);
        if lo != -half || hi != half {
            return Ok(Some(oip_part_geometry::guard_junction::kept_segments(
                lo,
                hi,
                &[],
            )));
        }
    }
    Ok(None)
}

#[derive(Default)]
pub(super) struct Bodies {
    mounts: Vec<usize>,
    offsets: Vec<f64>,
    labels: Vec<Option<String>>,
}

impl Bodies {
    pub(super) fn packet(self, links: usize, rays: Vec<f64>) -> Vec<Value> {
        // The placement pass shifts integer body ids before the target solver
        // reads this packet as f64.
        let mut packet = vec![
            self.offsets.len().into(),
            links.into(),
            self.count().into(),
            (rays.len() / 7).into(),
            1.into(),
        ];
        packet.extend(self.mounts.into_iter().map(Value::from));
        packet.extend(rays.into_iter().map(Value::from));
        packet.extend(self.offsets.into_iter().map(Value::from));
        packet
    }

    pub(super) fn count(&self) -> usize {
        self.mounts.len() / 4
    }

    fn push(
        &mut self,
        row: &mut Value,
        pose: Pose,
        shape: &Shape,
        moving: bool,
        label: Option<&str>,
    ) -> Result<usize, String> {
        let Pose {
            p: [x, y, z],
            q: [a, b, c, d],
        } = pose;
        let [hx, hy, hz] = shape.half;
        let packed = [
            x,
            y,
            z,
            a,
            b,
            c,
            d,
            if moving { 2. } else { 0. },
            f64::from(moving),
            shape.friction,
            0.,
            0.,
            0.,
            0.,
            0.,
            0.,
            0.,
            0.,
            1.,
            0.,
            f64::from(shape.cylinder),
            hx,
            hy,
            hz,
            0.,
        ]
        .map(|n| n as f32);
        if packed.iter().any(|v| !v.is_finite())
            || packed[21..24].iter().any(|v| *v <= 0.)
            || packed[9] < 0.
        {
            return Err("Invalid rig collider".into());
        }
        let list = row["layout"]["bodies"]
            .as_array_mut()
            .ok_or("Expected contact layout")?;
        list.push(json!({"pieces":1,"words":packed.map(f32::to_bits)}));
        let id = list.len();
        row["poses"]
            .as_array_mut()
            .ok_or("Expected body placements")?
            .push(json!([x, y, z, a, b, c, d]));
        self.labels.push(label.map(str::to_owned));
        Ok(id)
    }

    pub(super) fn bind(
        row: &mut Value,
        links: &[Value],
        params: Param,
        fk: &Bindings,
    ) -> Result<Self, String> {
        let deck = links.iter().position(|l| l["conveys"] == true);
        let mut bodies = Self::default();
        for &i in &fk.order {
            let l = &links[i];
            let Some(mut spec) = Shape::collider(l, params)? else {
                continue;
            };
            let mut pose = fk.poses[i];
            if let Some(array) = l.get("array") {
                if spec.cylinder || l["bed"] == true || l["sideGuard"].is_string() {
                    return Err("Unsupported rig array shape".into());
                }
                let magazine = l["magazine"].is_object();
                // Each copy of a posable array has a place of its own.
                let posed = magazine || array["posable"] == true;
                let moving = posed || fk.moving[i];
                let deltas = if posed {
                    params.deltas(array)?
                } else {
                    params.copies(array)?
                };
                for (instance, delta) in deltas.into_iter().enumerate() {
                    let offset = rotate(pose.q, delta);
                    let p = std::array::from_fn(|j| pose.p[j] + offset[j]);
                    let id = bodies.push(
                        row,
                        Pose { p, ..IDENTITY },
                        &spec,
                        moving,
                        moving.then_some(fk.names[i]),
                    )?;
                    // Rotate the copy inside the placed link. Combining these
                    // offsets first changes solver words at right angles.
                    row["poses"][id - 1] =
                        json!({"origin":pose.p, "rotation":pose.q, "delta":delta});
                    if moving {
                        row["poses"][id - 1]["copy"] = true.into();
                    }
                    if posed {
                        bodies.posed(row, fk.names[i], [i, id, instance], delta)?;
                    } else if moving {
                        // A fixed offset follows its link from the first sweep.
                        // Only independently posed copies need the magazine table.
                        bodies.mounts.extend([i, id, 1, bodies.offsets.len()]);
                        bodies.offsets.extend(delta);
                    }
                }
                continue;
            }
            let mut mount = [i, 0, 0, 0];
            let guard = l["sideGuard"].as_str();
            let offset = guard.map_or([0.; 3], |side| spec.guard_offset(side));
            if let Some(runs) = spans(row, l, spec.half[0])? {
                // Only fixed decks can be cut. A split span stays at its
                // assembled pose, outside the link's joint target table.
                for [lo, hi] in runs {
                    spec.half[0] = (hi - lo) / 2.;
                    let id = bodies.push(row, pose, &spec, true, None)?;
                    row["poses"][id - 1] = json!({"origin":pose.p,"rotation":pose.q,"guardOffset":offset,"delta":[(lo+hi)/2.,0.,0.]});
                    if guard.is_none() && deck.is_some() && l["bed"] == true {
                        row["layout"]["decks"]
                            .as_array_mut()
                            .ok_or("Missing bed table")?
                            .push(json!([id, 0, 0]));
                    }
                }
                continue;
            }
            if offset[2] != 0. {
                let shift = rotate(pose.q, offset);
                pose.p = std::array::from_fn(|j| pose.p[j] + shift[j]);
                mount[2] = 1;
                mount[3] = bodies.offsets.len();
                bodies.offsets.extend(offset);
            }
            let id = bodies.push(row, pose, &spec, true, Some(fk.names[i]))?;
            mount[1] = id;
            bodies.mounts.extend(mount);
            if deck.is_some() && l["bed"] == true {
                row["layout"]["decks"]
                    .as_array_mut()
                    .ok_or("Missing bed table")?
                    .push(json!([id, 0, 0]));
            }
        }
        let decks: Vec<usize> = (0..links.len())
            .filter(|&i| links[i]["conveys"] == true && links[i]["array"]["posable"] != true)
            .collect();
        for (i, link) in links.iter().enumerate() {
            if link["conveys"] == true && link["array"]["posable"] == true {
                bodies.belts(row, link, params, fk, i)?;
            }
        }
        for &i in &decks {
            if !links[i]["array"].is_null()
                || !matches!(links[i]["shape"]["kind"].as_str(), Some("box" | "frame"))
            {
                return Err("Expected non-repeated box or frame conveyors".into());
            }
            bodies.deck(row, &links[i], params, fk, i, decks.len() == 1)?;
        }
        let mut cells = Vec::new();
        for (i, link) in links
            .iter()
            .enumerate()
            .filter(|(_, l)| l["loadCell"] == true)
        {
            let name = fk.names[i];
            // The conveyor body follows the other colliders. Use the actual
            // body order, with the floor at one, regardless of link order.
            let index = bodies
                .labels
                .iter()
                .position(|label| label.as_deref() == Some(name))
                .ok_or_else(|| format!("Missing load cell collider {name}"))?;
            cells.push(json!({"name":name, "body":index+2, "half":params.half(&link["shape"])?}));
        }
        if !cells.is_empty() {
            row["parts"][0]["loadCells"] = cells.into();
        }
        let multiple = bodies.labels.len() > 1;
        let solids = row["cargo"]["solids"]
            .as_array_mut()
            .ok_or("Expected solid table")?;
        solids.splice(
            0..0,
            bodies.labels.iter().enumerate().map(|(i, label)| {
                let text = match label {
                    Some(name) if multiple => format!("unit ({name})"),
                    _ => "unit".to_owned(),
                };
                json!([i + 2, text])
            }),
        );
        Ok(bodies)
    }

    fn belt_shape(row: &Value, link: &Value, params: Param) -> Result<Shape, String> {
        let mut shape = Shape::new(link, params)?;
        let surface = &row["conveyor"];
        if surface["bed"].as_str().is_some_and(|n| n != "straight") {
            return Err("Unsupported conveyor bed".into());
        }
        shape.friction = match surface["frictionParam"]
            .as_str()
            .and_then(|key| params.0[key].as_f64())
        {
            Some(mu) if mu >= 0. => mu * mu / 0.5,
            _ if surface["surface"] == "belt" => 0.7,
            _ => 0.35,
        };
        Ok(shape)
    }

    /// Each item of the row is a deck that the script places and drives.
    fn belts(
        &mut self,
        row: &mut Value,
        link: &Value,
        params: Param,
        fk: &Bindings,
        i: usize,
    ) -> Result<(), String> {
        if !matches!(link["shape"]["kind"].as_str(), Some("box" | "frame")) {
            return Err("Expected box or frame conveyors".into());
        }
        if !params.shown(&link["showParam"]) {
            return Ok(());
        }
        let shape = Self::belt_shape(row, link, params)?;
        let pose = fk.poses[i];
        let mut belts = Vec::new();
        for (instance, delta) in params.deltas(&link["array"])?.into_iter().enumerate() {
            let offset = rotate(pose.q, delta);
            let p = std::array::from_fn(|j| pose.p[j] + offset[j]);
            let id = self.push(row, Pose { p, ..IDENTITY }, &shape, true, Some(fk.names[i]))?;
            row["poses"][id - 1] =
                json!({"origin":pose.p, "rotation":pose.q, "delta":delta, "copy":true});
            self.posed(row, fk.names[i], [i, id, instance], delta)?;
            let facets = row["layout"]["facets"]
                .as_array_mut()
                .ok_or("Missing facet table")?;
            let slot = facets.len();
            facets.push(json!([1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0]));
            row["layout"]["decks"]
                .as_array_mut()
                .ok_or("Missing deck table")?
                .push(json!([id, slot, 1]));
            belts.push(json!([id, slot]));
        }
        let rows = row["parts"][0]["rig"]
            .get_mut("rows")
            .and_then(Value::as_array_mut);
        let own = rows
            .and_then(|rows| rows.iter_mut().find(|r| r["name"] == fk.names[i]))
            .ok_or("Missing row of belts")?;
        own["belts"] = belts.into();
        Ok(())
    }

    /// A copy that moves on its own takes its pose from the copy table.
    fn posed(
        &mut self,
        row: &mut Value,
        name: &str,
        [link, id, instance]: [usize; 3],
        delta: Vec3,
    ) -> Result<(), String> {
        let at = self.offsets.len();
        row["parts"][0]["rig"]["copies"]
            .as_array_mut()
            .ok_or("Missing copy table")?
            .push(json!({"name":name,"id":id,"row":self.count(),"at":at,"instance":instance}));
        self.mounts.extend([link, id, 2, at]);
        self.offsets.extend(delta);
        self.offsets.extend(IDENTITY.q);
        Ok(())
    }

    fn deck(
        &mut self,
        row: &mut Value,
        link: &Value,
        params: Param,
        fk: &Bindings,
        i: usize,
        single: bool,
    ) -> Result<(), String> {
        let shape = Self::belt_shape(row, link, params)?;
        let pose = fk.poses[i];
        let moving = fk.moving[i];
        let id = self.push(row, pose, &shape, moving, Some(fk.names[i]))?;
        if moving {
            self.mounts.extend([i, id, 0, 0]);
        }
        let facets = row["layout"]["facets"]
            .as_array_mut()
            .ok_or("Missing facet table")?;
        let slot = facets.len();
        facets.push(json!([1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0]));
        row["layout"]["decks"]
            .as_array_mut()
            .ok_or("Missing deck table")?
            .push(json!([id, slot, 1]));
        let part = &mut row["parts"][0];
        append(&mut part["bodies"], id.into());
        append(&mut part["slots"], json!([slot]));
        append(&mut part["rig"]["conveyLinks"], fk.names[i].into());
        if moving && !single {
            append(&mut part["movingDecks"], fk.names[i].into());
            append(
                &mut part["deckPlan"],
                json!([0, null, null, null, null, null, null]),
            );
            return Ok(());
        }
        if moving {
            // Both the incline and the joint rotation come from the body pose.
            part["movingDeck"] = true.into();
            part["deckPlan"] = json!([[0, null, null, null, null, null, null]]);
            row["ends"] = json!([]);
            return Ok(());
        }
        let tangent = (fk.incline != 0.).then(|| (libm::cos(fk.incline), libm::sin(fk.incline)));
        append(
            &mut part["deckPlan"],
            json!([
                1,
                null,
                null,
                null,
                null,
                tangent.map(|t| t.0),
                tangent.map(|t| t.1)
            ]),
        );
        if row["conveyor"]["bed"] == "straight" && row["ends"].as_array().is_none_or(Vec::is_empty)
        {
            let axis = rotate(pose.q, [1., 0., 0.]);
            let length = libm::hypot(axis[0], axis[2]);
            if length <= 1e-9 {
                return Err("Vertical conveyor".into());
            }
            row["ends"] = json!([1., -1.].map(|sign| {
                let p = rotate(pose.q, [shape.half[0] * sign, shape.half[1], 0.]);
                [
                    pose.p[0] + p[0],
                    pose.p[1] + p[1],
                    pose.p[2] + p[2],
                    sign * axis[0] / length,
                    sign * axis[2] / length,
                ]
            }));
        }
        Ok(())
    }
}

fn append(list: &mut Value, item: Value) {
    match list.as_array_mut() {
        Some(rows) => rows.push(item),
        None => *list = json!([item]),
    }
}

/// Guided motion uses unrounded obstacle bounds. Keep the contact shape,
/// visibility and copy rules, then orient before narrowing any solver words.
pub(super) fn obstacles(
    links: &[Value],
    params: Param,
    fk: &Bindings,
    part: &Value,
    out: &mut Vec<Value>,
) -> Result<(), String> {
    let placement = crate::contact_scene::Placement::new(part).ok_or("Invalid placement")?;
    let yaw = part["rotationY"]
        .as_f64()
        .ok_or("Missing placement angle")?;
    let id = &part["id"];
    for &i in &fk.order {
        let l = &links[i];
        let Some(shape) = Shape::collider(l, params)? else {
            continue;
        };
        if l.get("sideGuard").is_some() || l.get("bed").is_some() {
            return Err("Conveyor needs a deck binding".into());
        }
        let Shape {
            half: [hx, hy, hz],
            friction,
            ..
        } = shape;
        let (p, q) = placement.link(fk.poses[i].p, fk.poses[i].q);
        if let Some(array) = l.get("array") {
            for delta in params.copies(array)? {
                let d = rotate(q, delta);
                out.push(json!({"id":id,"x":p[0]+d[0],"y":p[1]+d[1],"z":p[2]+d[2],
                    "hx":hx,"hy":hy,"hz":hz,"yaw":yaw,"friction":friction}));
            }
        } else {
            let mut data = [hx, hy, hz, q[0], q[1], q[2], q[3]];
            let tilted = oip_guided_layout::host::oriented(&mut data);
            let mut row = json!({"id":id,"x":p[0],"y":p[1],"z":p[2],
                "hx":data[0],"hy":data[1],"hz":data[2],"yaw":data[3],"friction":friction});
            if tilted {
                row["shape"] = json!({"q":q,"half":[hx,hy,hz]});
            }
            out.push(row);
        }
    }
    Ok(())
}

/// An authored product keeps every collider at its rest pose, including
/// round cylinders. All pieces belong to one moving body.
pub(crate) struct CargoPiece {
    pub center: Vec3,
    pub rotation: [f64; 4],
    pub half: Vec3,
    pub cylinder: bool,
}

pub(crate) fn cargo_pieces(geo: &Value, values: &Value) -> Result<Vec<CargoPiece>, String> {
    let links = geo["links"].as_array().ok_or("Missing cargo links")?;
    let params = Param(values);
    let bindings = super::links::bind(geo, links, params)?;
    let mut pieces = Vec::new();
    for i in bindings.order {
        let link = &links[i];
        if link.get("array").is_some() {
            continue;
        }
        if let Some(shape) = Shape::collider(link, params)? {
            let pose = bindings.poses[i];
            pieces.push(CargoPiece {
                center: pose.p,
                rotation: pose.q,
                half: shape.half,
                cylinder: shape.cylinder,
            });
        }
    }
    if pieces.is_empty() {
        return Err("A product needs at least one solid link".into());
    }
    Ok(pieces)
}

struct Shape {
    half: Vec3,
    cylinder: bool,
    friction: f64,
}

impl Shape {
    fn guard_offset(&mut self, side: &str) -> Vec3 {
        let grow = (0.025 - self.half[2]).max(0.);
        self.half[2] = self.half[2].max(0.025);
        self.friction = 0.;
        [0., 0., if side == "left" { -grow } else { grow }]
    }

    fn collider(l: &Value, params: Param) -> Result<Option<Self>, String> {
        if l["conveys"] == true || !params.shown(&l["showParam"]) || l["collision"] == "none" {
            return Ok(None);
        }
        let shape = &l["shape"];
        match shape["kind"].as_str() {
            Some("frame" | "mesh") if !l["collision"].is_object() => return Ok(None),
            Some("label" | "leg" | "surface" | "cone") => return Ok(None),
            _ => {}
        }
        Self::new(l, params).map(Some)
    }

    fn new(link: &Value, params: Param) -> Result<Self, String> {
        let shape = &link["shape"];
        let cylinder = shape["kind"] == "cylinder";
        let half = match shape["kind"].as_str() {
            Some("box") => params.half(shape)?,
            Some("mesh" | "frame") if shape.get("sizeParams").is_none() => {
                vector(&link["collision"]["box"])?.map(|x| x / 2.)
            }
            Some("cylinder") => {
                let mut radius = shape["radius"].as_f64().ok_or("Invalid cylinder radius")?;
                let mut height = shape["height"].as_f64().ok_or("Invalid cylinder height")?;
                for field in shape["sizeParams"].as_array().into_iter().flatten() {
                    let value = if field["axis"] == 1 {
                        &mut height
                    } else {
                        &mut radius
                    };
                    params.apply(value, field, true);
                }
                [radius, height / 2., radius]
            }
            _ => return Err("Unsupported rig collider shape".into()),
        };
        Ok(Self {
            half,
            cylinder,
            friction: link["friction"].as_f64().unwrap_or(0.6),
        })
    }
}

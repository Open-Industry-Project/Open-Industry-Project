use super::*;
use oip_motion::rig::Link;

// The guard's 5 mm sheet grows outwards to its 50 mm collision thickness.
const GUARD_SHIFT: f64 = 0.025 - 0.0025;

impl Bed {
    pub(crate) fn tilted(&self, pos: [f64; 3]) -> [f64; 3] {
        rotate(yaw_tilt_quat(0., self.incline), pos)
    }

    fn offset(&self, name: &str) -> [f64; 3] {
        let side = if name.ends_with('L') { -1. } else { 1. };
        let edge = self.width / 2.;
        match name {
            "wallL" | "wallR" => [0., -self.height / 2. - 0.005, side * (edge + 0.005)],
            "flangeL" | "flangeR" => [0., -0.0025, side * (edge + 0.015)],
            "guardL" | "guardR" => [0., self.guard_height / 2. - 0.0025, side * (edge + 0.0125)],
            "lipL" | "lipR" => [0., self.guard_height - 0.0025, side * (edge + 0.025)],
            _ => unreachable!(),
        }
    }

    pub(super) fn roller_walls(&self, origin: [f64; 3], yaw: f64) -> Vec<GuardWall> {
        let quat = yaw_tilt_quat(yaw, self.incline);
        let mut walls = Vec::new();
        for (i, name) in ["guardL", "guardR"].into_iter().enumerate() {
            if !self.guards[i] {
                continue;
            }
            let side = if i == 0 { -1 } else { 1 };
            let p = rotate(yaw_tilt_quat(yaw, 0.), self.tilted(self.offset(name)));
            let dz = rotate(quat, [0., 0., side as f64 * GUARD_SHIFT]);
            walls.push(GuardWall {
                side,
                index: i,
                quat,
                pos: std::array::from_fn(|j| origin[j] + p[j] + dz[j]),
                half_len: self.length / 2.,
                hy: (self.guard_height + 0.005) / 2.,
                hz: 0.025,
            });
        }
        walls
    }

    pub(super) fn contact_roller(&self, row: &mut Value, part: &Value) -> Option<()> {
        if row["parts"][0]["drive"]["surface"] != "roller" {
            return None;
        }
        let old = row["layout"]["bodies"].as_array()?;
        let mut bodies = vec![old.first()?.clone()];
        let mut poses = vec![row["poses"].get(0)?.clone()];
        let mut solids = Vec::new();
        let mut mounts = Vec::<usize>::new();
        let mut deck_rows = Vec::new();
        let mut next = 2;
        let mut local = Vec::new();
        let mut device = row["parts"][0].clone();
        let rig = &mut device["rig"];
        let links = rig["links"].as_array()?;
        if links.len() != 11 || links.first()? != "deck" || links[10] != "legs" {
            return None;
        }
        let stride = std::mem::size_of::<Link>() / 4;
        let mut plan = rig["plan"].as_array()?.clone();
        if plan.len() != links.len() * stride {
            return None;
        }
        let q = yaw_tilt_quat(0., self.incline);
        let mut add = |mut body: Value, pos: [f64; 3], half: [f64; 3], name: &str| -> Option<()> {
            words(&mut body, 21, &half)?;
            let [x, y, z] = pos;
            poses.push(json!([x, y, z, q[0], q[1], q[2], q[3]]));
            bodies.push(body);
            let label = if name.is_empty() {
                String::from("unit")
            } else {
                format!("unit ({name})")
            };
            solids.push(json!([bodies.len(), label]));
            Some(())
        };
        for (i, name) in [
            "wallL", "wallR", "flangeL", "flangeR", "guardL", "guardR", "lipL", "lipR", "legs",
        ]
        .into_iter()
        .enumerate()
        {
            let link = i + 2;
            if links[link] != name {
                return None;
            }
            let pos = if name == "legs" {
                [
                    0.,
                    -part["params"]["standHeight"]
                        .as_f64()
                        .unwrap_or(rig["params"]["standHeight"].as_f64()?),
                    0.,
                ]
            } else {
                self.offset(name)
            };
            // The parent-first rig table stores each rest position in f64 words.
            for (axis, value) in pos.iter().enumerate() {
                let j = link * stride + 2 * axis;
                plan[j] = (value.to_bits() as u32).into();
                plan[j + 1] = ((value.to_bits() >> 32) as u32).into();
            }
            if link == 2 || link == 3 {
                let [a, b] = self.bounds[link - 2];
                let lo = a.unwrap_or(-self.length / 2.);
                let hi = b.unwrap_or(self.length / 2.);
                let cut = lo != -self.length / 2. || hi != self.length / 2.;
                if hi - lo <= 1e-4 {
                    continue;
                }
                if !cut {
                    mounts.extend([link, next, 0, 0]);
                }
                deck_rows.push([next, 0, 0]);
                next += 1;
                add(
                    old.get(link - 1)?.clone(),
                    self.tilted([(lo + hi) / 2., pos[1], pos[2]]),
                    [(hi - lo) / 2., self.height / 2., 0.005],
                    if cut { "" } else { name },
                )?;
            }
        }
        for (i, wall) in self.walls([0.; 3], 0.).into_iter().enumerate() {
            let index = wall.index;
            if let Some(spans) = self.spans(i, &wall) {
                for [lo, hi] in spans {
                    let d = rotate(q, [(lo + hi) / 2., 0., 0.]);
                    add(
                        old.get(3 + index)?.clone(),
                        std::array::from_fn(|k| wall.pos[k] + d[k]),
                        [(hi - lo) / 2., wall.hy, wall.hz],
                        "",
                    )?;
                    next += 1;
                }
                continue;
            }
            mounts.extend([index + 6, next, 1, local.len()]);
            next += 1;
            local.extend([0., 0., wall.side as f64 * GUARD_SHIFT]);
            add(
                old.get(3 + index)?.clone(),
                wall.pos,
                [wall.half_len, wall.hy, wall.hz],
                if index == 0 { "guardL" } else { "guardR" },
            )?;
        }
        let mut deck = old.get(5)?.clone();
        words(&mut deck, 9, &[self.friction])?;
        add(
            deck,
            self.tilted([0., -0.02, 0.]),
            [self.length / 2., 0.02, self.width / 2.],
            "deck",
        )?;
        let deck_id = bodies.len();
        solids.push(json!([1, "floor"]));
        let mut packet = vec![
            local.len().into(),
            links.len().into(),
            (mounts.len() / 4).into(),
            0.into(),
            1.into(),
        ];
        packet.extend(mounts.iter().copied().map(Value::from));
        packet.extend(local.into_iter().map(Value::from));
        rig["packet"] = Value::Array(packet);
        rig["count"] = (mounts.len() / 4).into();
        rig["plan"] = plan.into();
        rig["inclineRad"] = self.incline.into();
        device["drive"]["cos"] = libm::cos(self.skew).into();
        device["drive"]["sin"] = libm::sin(self.skew).into();
        device["bodies"] = json!([deck_id]);
        if self.incline != 0. {
            device["deckPlan"][0][5] = libm::cos(self.incline).into();
            device["deckPlan"][0][6] = libm::sin(self.incline).into();
        }
        row["parts"][0] = device;
        row["poses"] = poses.into();
        row["layout"]["bodies"] = bodies.into();
        deck_rows.push([deck_id, 0, 1]);
        row["layout"]["decks"] = json!(deck_rows);
        row["cargo"]["solids"] = solids.into();
        Some(())
    }
}

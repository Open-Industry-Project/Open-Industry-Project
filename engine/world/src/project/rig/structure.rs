//! Resolve deck crossings in world space before building either solver's
//! rig. The editor uses the same declarations to cut its visible links.
mod cuts;
use super::{Param, Value, Vec3, json, vector};
use std::collections::HashMap;

const TOLERANCE: f64 = 0.15;
const MIN_OPENING: f64 = 0.05;
const EDGES: [&str; 4] = ["posX", "negX", "posZ", "negZ"];

/// Keep this projection identical to structureSnap in nativeScene.ts.
/// Other snap features affect placement in the editor only.
pub(crate) fn snap(value: &Value) -> Option<Value> {
    let mut snap = json!({});
    if let Some(deck) = value["surfaces"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|s| s["kind"] == "deck" && s["heightParam"].as_str().is_some_and(|k| !k.is_empty()))
    {
        snap["surfaces"] = json!([deck]);
    }
    let edge = &value["edgeMount"];
    if ["opens", "lift", "notch"].iter().any(|k| edge[*k] == true) {
        snap["edgeMount"] = edge.clone();
    }
    if let Some(mounts) = value["mounts"].as_array() {
        let open: Vec<_> = mounts
            .iter()
            .filter(|m| m["opens"] == true && m["accepts"] == "conveyorGuard")
            .collect();
        if !open.is_empty() {
            snap["mounts"] = json!(open);
        }
    }
    (!snap.as_object()?.is_empty()).then_some(snap)
}

type Range = [f64; 2];
#[derive(Clone, Copy)]
struct Rect {
    x: Range,
    z: Range,
}

#[derive(Default)]
struct Cut {
    openings: [Vec<Range>; 4],
    notches: Vec<Rect>,
}

struct Placement<'a> {
    id: &'a str,
    part: &'a Value,
    row: &'a Value,
    pos: Vec3,
    c: f64,
    s: f64,
}

impl<'a> Placement<'a> {
    fn new(part: &'a Value, row: &'a Value) -> Option<Self> {
        let yaw = part["rotationY"].as_f64()?;
        Some(Self {
            id: part["id"].as_str()?,
            part,
            row,
            pos: vector(&part["position"]).ok()?,
            c: libm::cos(yaw),
            s: libm::sin(yaw),
        })
    }

    fn bounds(&self, radius: f64, rise: f64) -> [f64; 6] {
        let [x, y, z] = self.pos;
        [
            x - radius,
            x + radius,
            z - radius,
            z + radius,
            y.min(y + rise),
            y.max(y + rise),
        ]
    }

    fn params(&self) -> Option<Value> {
        let mut params = self.row["defaults"].clone();
        params
            .as_object_mut()?
            .extend(self.part["params"].as_object()?.clone());
        Some(params)
    }

    fn local(&self, guest: &Self, x: f64, z: f64) -> [f64; 2] {
        let xw = guest.pos[0] + (x * guest.c + z * guest.s) - self.pos[0];
        let zw = guest.pos[2] + (-x * guest.s + z * guest.c) - self.pos[2];
        [xw * self.c - zw * self.s, xw * self.s + zw * self.c]
    }

    fn replace(&self, links: Vec<Value>) -> Value {
        let mut row = self.row.clone();
        row["geometry"]["links"] = Value::Array(links);
        row["cut"] = true.into();
        row
    }
}

struct Guest<'a> {
    placement: Placement<'a>,
    at: Vec3,
    half: f64,
    into: bool,
}

fn mm(v: f64) -> f64 {
    let n = v * 1000.;
    let low = n.floor();
    (low + f64::from(n - low >= 0.5)) / 1000.
}

fn span(points: &[[f64; 2]], axis: usize, half: f64) -> Range {
    let (lo, hi) = points
        .iter()
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(a, b), p| {
            (a.min(p[axis]), b.max(p[axis]))
        });
    [lo.max(-half), hi.min(half)]
}

fn merge(ranges: &mut Vec<Range>) {
    ranges.sort_by(|a, b| a[0].total_cmp(&b[0]));
    ranges.dedup_by(|b, a| {
        if b[0] > a[1] {
            return false;
        }
        a[1] = a[1].max(b[1]);
        true
    });
}

impl Cut {
    fn connect(&mut self, host: &Placement, [hl, hw]: [f64; 2], guest: &Guest) -> Option<f64> {
        let g = &guest.placement;
        let edge = &g.row["snap"]["edgeMount"];
        let [x, rise, z] = guest.at;
        let half = guest.half;
        let y = host.pos[1];
        let top = g.pos[1] + rise;
        let point = |x, z| host.local(g, x, z);
        // A flight descending through the deck can cut a stairwell even
        // when neither of its endpoints is seated against a railing.
        if edge["notch"] == true && g.pos[1] < y - TOLERANCE && top >= y - TOLERANCE {
            let corners = [
                point(0., -half),
                point(0., half),
                point(x, -half),
                point(x, half),
            ];
            let x = span(&corners, 0, hl);
            let z = span(&corners, 1, hw);
            if x[1] - x[0] > MIN_OPENING && z[1] - z[0] > MIN_OPENING {
                self.notches.push(Rect {
                    x: x.map(mm),
                    z: z.map(mm),
                });
            }
        }
        if (top - y).abs() > TOLERANCE {
            return None;
        }
        let c = point(x, z);
        let points = if guest.into {
            [c, point(x, z - half), point(x, z + half)]
        } else {
            [c, point(-half, 0.), point(half, 0.)]
        };
        let xr = span(&points, 0, hl);
        let zr = span(&points, 1, hw);
        let mut met = false;
        for (i, (dist, range)) in [
            (c[0] - hl, zr),
            (c[0] + hl, zr),
            (c[1] - hw, xr),
            (c[1] + hw, xr),
        ]
        .into_iter()
        .enumerate()
        {
            let width = range[1] - range[0];
            if dist.abs() < TOLERANCE && width > 0.01 {
                met = true;
                if edge["opens"] == true && width > MIN_OPENING {
                    self.openings[i].push(range.map(mm));
                }
            }
        }
        (met && edge["lift"] == true).then(|| mm(y - top + 0.001))
    }
}

/// Only affected placements acquire a private template. Connection
/// discovery uses authored parameters, the same ones available to snapping.
pub(crate) fn resolve<'a>(
    rows: impl Iterator<Item = (&'a Value, &'a Value)>,
) -> Option<HashMap<&'a str, Value>> {
    let mut decks = Vec::new();
    let mut guests = Vec::new();
    for (part, row) in rows {
        let Some(snap) = row.get("snap") else {
            continue;
        };
        let params = &part["params"];
        let positive = |key: &Value| params.get(key.as_str()?)?.as_f64().filter(|v| *v > 0.);
        let deck = &snap["surfaces"][0];
        if let (Some(length), Some(width)) = (
            positive(&deck["lengthParam"]),
            positive(&deck["widthParam"]),
        ) {
            decks.push((Placement::new(part, row)?, [length / 2., width / 2.]));
        } else if let Some(edge) = snap.get("edgeMount")
            && let Some(width) = positive(&edge["alongParam"])
        {
            let into = edge["facing"] == "into";
            let mut at = [0.; 3];
            if into {
                if let Some(v) = edge.get("at") {
                    at = vector(v).ok()?;
                }
                for term in edge["atParams"].as_array().into_iter().flatten() {
                    if let Some(value) = Param(params).resolve(term) {
                        *at.get_mut(term["axis"].as_u64()? as usize)? += value;
                    }
                }
            }
            guests.push(Guest {
                placement: Placement::new(part, row)?,
                at,
                half: width / 2.,
                into,
            });
        }
    }
    let mut result = HashMap::new();
    if decks.is_empty() || guests.is_empty() {
        return Some(result);
    }
    let mut lifts = HashMap::new();
    let deck_bounds: Vec<_> = decks
        .iter()
        .map(|(p, [hl, hw])| p.bounds(hl + hw, 0.))
        .collect();
    let guest_bounds: Vec<_> = guests
        .iter()
        .map(|g| {
            let [x, rise, z] = g.at;
            g.placement.bounds(x.abs() + z.abs() + g.half, rise)
        })
        .collect();
    let mut cuts: Vec<_> = decks.iter().map(|_| Cut::default()).collect();
    // Keep source order for overlapping stairwells. The exact height test
    // accepts equality, so allow a small margin on the spatial query.
    oip_part_geometry::spatial::visit_contacts(
        &deck_bounds,
        &guest_bounds,
        TOLERANCE + 1e-9,
        TOLERANCE + 1e-9,
        |i, j| {
            let (host, size) = &decks[i];
            let guest = &guests[j];
            if let Some(lift) = cuts[i].connect(host, *size, guest) {
                lifts.insert(guest.placement.id, lift);
            }
        },
    );
    for ((host, _), mut cut) in decks.into_iter().zip(cuts) {
        if cut.notches.is_empty() && cut.openings.iter().all(Vec::is_empty) {
            continue;
        }
        for ranges in &mut cut.openings {
            merge(ranges);
        }
        if let Some(links) = host.row["geometry"]["links"].as_array() {
            let links = cuts::platform(links, cut, Param(&host.params()?))?;
            result.insert(host.id, host.replace(links));
        }
    }
    for guest in guests {
        let g = guest.placement;
        if let Some(&lift) = lifts.get(g.id)
            && let Some(links) = g.row["geometry"]["links"].as_array()
        {
            result.insert(g.id, g.replace(cuts::flight(links, lift)?));
        }
    }
    Some(result)
}

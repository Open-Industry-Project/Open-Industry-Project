//! The solver uses lane order for contact and creation order for published poses.
use super::Body;
use super::controls::Stop;
use oip_guided::{Pass, Solver, edit};
use oip_recording::state::digest;
use serde::Deserialize;

const LANE: usize = 22;
const CASE: usize = 12;

pub(super) enum Advance {
    Settled,
    Published,
    Transfer,
}

#[derive(Clone, Copy, Deserialize)]
struct Join {
    lane: usize,
    sign: f64,
}

#[derive(Clone, Deserialize)]
struct Feed {
    lane: usize,
    sign: f64,
    joins: Vec<Join>,
}

#[derive(Clone, Deserialize)]
struct Placement {
    lane: usize,
    s: f64,
    y: f64,
    sinks: Vec<usize>,
}

#[derive(Clone, Copy, Deserialize)]
struct StopRow {
    lane: usize,
    index: usize,
    y: f64,
}

#[derive(Clone, Default, Deserialize)]
struct Order {
    poses: Vec<u32>,
    rows: Vec<u32>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Layout {
    initial: Vec<u32>,
    feeds: Vec<Feed>,
    placements: Vec<Placement>,
    #[serde(default)]
    order: Order,
    bodies: usize,
    segments: usize,
    eyes: usize,
    hits: usize,
    junctions: usize,
    join_count: usize,
    outlets: usize,
    bounds: usize,
    spawn_count: usize,
    stops: Vec<StopRow>,
    stop_rows: usize,
}

#[derive(Clone)]
pub(super) struct Queues {
    layout: Layout,
    solver: Solver,
    // One private tail word per lane precedes the recorded solver image.
    image: Vec<f64>,
    poses: Vec<f32>,
    settled: bool,
    count: usize,
    pub steps: u64,
}

impl Queues {
    pub fn new(
        mut layout: Layout,
        belts: usize,
        feeds: usize,
        authored: usize,
        eyes: usize,
        sinks: usize,
        stops: usize,
    ) -> Result<Self, String> {
        let lanes = layout.feeds.len();
        let words = layout.initial.len() / 2;
        let order = &layout.order;
        if layout.bodies != words
            || layout.initial.len() != words * 2
            || lanes > words / LANE
            || layout.eyes != eyes
            || layout.hits != lanes * LANE + layout.segments.saturating_mul(7).min(words + 1)
            || layout.hits + eyes * 2 > words
            || layout.bounds > words
            || layout.spawn_count != feeds
            || layout.stop_rows > words
            || layout.stop_rows + layout.stops.len() * 6 > words
            || layout
                .stops
                .iter()
                .any(|s| s.lane >= lanes || s.index >= stops)
            || layout.placements.len() != feeds + authored
            || layout
                .placements
                .iter()
                .any(|p| p.lane >= lanes || p.sinks.iter().any(|&s| s >= sinks))
            || layout
                .feeds
                .iter()
                .any(|f| f.lane >= belts || f.joins.iter().any(|j| j.lane >= belts))
            || layout.join_count != layout.feeds.iter().map(|f| f.joins.len()).sum::<usize>()
            || layout.junctions > words
            || layout.junctions + layout.join_count * 3 > words
            || order.poses.len() != order.rows.len()
            || (!order.poses.is_empty() && order.poses.len() != authored)
            || order
                .poses
                .iter()
                .enumerate()
                .any(|(i, &slot)| order.rows.get(slot as usize).copied() != Some(i as u32))
        {
            return Err("Invalid guided layout".into());
        }
        let mut image = Vec::with_capacity(lanes + words);
        image.resize(lanes, 0.);
        let initial = std::mem::take(&mut layout.initial);
        image.extend(
            initial
                .as_chunks::<2>()
                .0
                .iter()
                .map(|v| f64::from_bits(v[0] as u64 | ((v[1] as u64) << 32))),
        );
        Ok(Self {
            layout,
            image,
            count: 0,
            solver: Solver::default(),
            poses: Vec::new(),
            settled: false,
            steps: 0,
        })
    }

    pub fn sinks(&self, i: usize) -> &[usize] {
        &self.layout.placements[i].sinks
    }

    pub fn pin(&mut self, slot: usize, frozen: bool) -> Result<(), String> {
        let l = &self.layout;
        let row = l.order.rows.get(slot).map_or(slot, |&i| i as usize);
        edit(
            &mut self.image,
            l.feeds.len(),
            l.bodies,
            self.count,
            if frozen { 3 } else { 2 },
            row,
        )
        .ok_or("Invalid guided pin")?;
        self.settled = false;
        Ok(())
    }

    fn end(&self) -> usize {
        self.layout.feeds.len() + self.layout.bodies + CASE * self.count
    }

    pub fn append(&mut self, bodies: &mut [Body]) -> Result<(), String> {
        if self.count == bodies.len() {
            return Ok(());
        }
        let l = &self.layout;
        let n = bodies.len();
        let old = self.count;
        self.image
            .truncate(l.feeds.len() + l.bodies + CASE * self.count);
        self.image.resize(l.feeds.len() + l.bodies + CASE * n, 0.);
        for (i, body) in bodies.iter().enumerate().skip(self.count) {
            let slot = l
                .order
                .poses
                .get(i)
                .map_or(body.feed, |&row| l.spawn_count + row as usize);
            let p = &l.placements[slot];
            self.image.extend([p.lane as f64, p.s, p.y]);
        }
        self.count = edit(
            &mut self.image,
            l.feeds.len(),
            l.bodies,
            n,
            0,
            n - self.count,
        )
        .ok_or("Invalid guided append")?;
        // A release can leave the guided range on its first step.
        for (i, body) in bodies.iter_mut().enumerate().skip(old) {
            body.motion = self.motion(i);
        }
        self.settled = false;
        Ok(())
    }

    pub fn compact(&mut self, removed: &[bool]) -> Result<(), String> {
        let at = self.end();
        self.image.truncate(at);
        let l = &mut self.layout;
        let order = &mut l.order;
        for i in 0..self.count {
            let slot = order.poses.get(i).map_or(i, |&n| n as usize);
            self.image.push(f64::from(removed[slot]));
        }
        self.count = edit(&mut self.image, l.feeds.len(), l.bodies, self.count, 1, 0)
            .ok_or("Invalid guided removal")?;
        if !order.poses.is_empty() {
            let mut kept = 0;
            for (slot, row) in order.rows.iter_mut().enumerate() {
                if !removed[slot] {
                    *row = kept;
                    kept += 1;
                }
            }
            order.poses.retain_mut(|slot| {
                if removed[*slot as usize] {
                    return false;
                }
                *slot = order.rows[*slot as usize];
                true
            });
            if order
                .poses
                .iter()
                .enumerate()
                .all(|(i, &v)| v as usize == i)
            {
                *order = Order::default();
            } else {
                order.rows.truncate(order.poses.len());
                for (i, &slot) in order.poses.iter().enumerate() {
                    order.rows[slot as usize] = i as u32
                }
            }
        }
        self.settled = false;
        Ok(())
    }

    pub fn move_stops(&mut self, stops: &[Stop], dt: f64) {
        let l = &self.layout;
        let data = &mut self.image[l.feeds.len()..];
        for (i, row) in l.stops.iter().enumerate() {
            let stop = &stops[row.index];
            let at = l.stop_rows + i * 6;
            data[at + 1] = row.y + stop.before;
            data[at + 5] = (stop.after - stop.before) / dt;
            if stop.before != stop.after {
                data[row.lane * LANE + 21] = 0.;
            }
        }
    }

    pub fn advance(
        &mut self,
        bodies: &mut [Body],
        speeds: &[f64],
        dt: f64,
        changed: bool,
        sample: bool,
    ) -> Result<Advance, String> {
        if self.settled && !changed && !sample {
            return Ok(Advance::Settled);
        }
        let end = self.end();
        let l = &self.layout;
        let lanes = l.feeds.len();
        self.image.truncate(end);
        if l.outlets != 0 {
            self.image.resize(end + 1 + self.count, 0.)
        }
        self.image.extend(l.order.poses.iter().map(|&n| n as f64));
        self.image.extend(l.order.rows.iter().map(|&n| n as f64));
        let data = &mut self.image[lanes..];
        if changed && !sample {
            let mut joint = l.junctions;
            for (i, feed) in l.feeds.iter().enumerate() {
                let at = i * LANE;
                let speed = speeds[feed.lane] * feed.sign;
                if data[at + 10] != speed {
                    data[at + 10] = speed;
                    data[at + 21] = 0.;
                }
                for join in &feed.joins {
                    let speed = speeds[join.lane] * join.sign;
                    if data[joint + 2] != speed {
                        data[joint + 2] = speed;
                        data[at + 21] = 0.;
                    }
                    joint += 3;
                }
            }
        }
        let counts = [
            lanes,
            l.segments,
            l.eyes,
            self.count,
            l.join_count,
            l.outlets,
        ];
        self.poses.resize(7 * self.count, 0.);
        let pass = if sample { Pass::Sample } else { Pass::All };
        self.settled = match self.solver.run(data, counts, dt, &mut self.poses, pass) {
            Ok(settled) => settled && !sample,
            Err(0) => return Err("Invalid guided queue".into()),
            Err(_) if sample => return Err("Initial placement requires contact simulation".into()),
            Err(_) => return Ok(Advance::Transfer),
        };
        self.steps += u64::from(!sample);
        let (positions, quats) = self.poses.split_at(3 * self.count);
        for (i, b) in bodies.iter_mut().enumerate() {
            b.pose[..3].copy_from_slice(&positions[i * 3..i * 3 + 3]);
            b.pose[3..].copy_from_slice(&quats[i * 4..i * 4 + 4]);
            b.motion = self.motion(i);
        }
        Ok(Advance::Published)
    }

    pub fn candidates(&mut self) -> &[f64] {
        if self.layout.outlets == 0 || self.count == 0 {
            return &[];
        }
        let at = self.end();
        let n = self.image[at] as usize;
        let rows = &mut self.image[at + 1..at + 1 + n];
        if !self.layout.order.poses.is_empty() {
            rows.sort_unstable_by(f64::total_cmp)
        }
        rows
    }

    pub fn hit(&self, eye: usize) -> [f64; 2] {
        let at = self.layout.feeds.len() + self.layout.hits + eye * 2;
        [self.image[at], self.image[at + 1] - 1.]
    }

    fn motion(&self, slot: usize) -> [f32; 6] {
        let l = &self.layout;
        let data = &self.image[l.feeds.len()..];
        let row = l.bodies + l.order.rows.get(slot).map_or(slot, |&i| i as usize) * CASE;
        let axis = data[row] as usize * LANE;
        let dx = data[axis + 2];
        let dz = data[axis + 3];
        let speed = data[row + 5];
        let spin = data[row + 10];
        [
            (speed * dx) as f32,
            data[row + 6] as f32,
            (speed * dz) as f32,
            (-spin * dz) as f32,
            0.,
            (spin * dx) as f32,
        ]
    }

    pub fn hash(&self) -> u32 {
        let l = &self.layout;
        let data = &self.image[l.feeds.len()..];
        let mut hash = digest(0x811c9dc5, bytemuck::cast_slice(&data[..l.bounds]));
        hash = digest(hash, bytemuck::cast_slice(&l.order.poses));
        digest(
            hash,
            bytemuck::cast_slice(&data[l.bodies..l.bodies + self.count * CASE]),
        )
    }
}

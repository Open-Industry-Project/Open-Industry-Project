use super::*;

pub type Bounds = [[f64; 2]; 2];
pub struct Cell {
    pub bounds: Bounds,
    pub belts: Vec<usize>,
    pub feeds: Vec<usize>,
    pub eyes: Vec<usize>,
    pub sinks: Vec<usize>,
    pub walls: Vec<usize>,
}
impl Cell {
    pub fn all(p: &Project) -> Self {
        Self {
            bounds: [[f64::NEG_INFINITY, f64::INFINITY]; 2],
            belts: (0..p.belts.len()).collect(),
            feeds: (0..p.feeds.len()).collect(),
            eyes: (0..p.eyes.len()).collect(),
            sinks: (0..p.sinks.len()).collect(),
            walls: (0..p.walls.len()).collect(),
        }
    }
}

fn footprint(x: f64, z: f64, hx: f64, hz: f64, c: f64, s: f64) -> Bounds {
    let rx = hx * c.abs() + hz * s.abs();
    let rz = hx * s.abs() + hz * c.abs();
    [[x - rx, x + rx], [z - rz, z + rz]]
}

struct Projections {
    belts: Vec<Bounds>,
    eyes: Vec<Bounds>,
    sinks: Vec<Bounds>,
    walls: Vec<Bounds>,
}

impl Projections {
    fn new(p: &Project) -> Self {
        let belts = p
            .belts
            .iter()
            .map(|belt| {
                let b = belt.b;
                let (c, s) = heading(b.yaw);
                let hx = belt.panels.iter().fold(b.hx, |h, p| {
                    h.max(p.x.abs() + p.hx * p.c + p.hy * p.s.abs())
                });
                footprint(b.x, b.z, hx, b.hz, c, s)
            })
            .collect();
        let eyes = p
            .eyes
            .iter()
            .map(|&[x, _, z, dx, _, dz, range]| {
                let x1 = x + dx * range;
                let z1 = z + dz * range;
                [[x.min(x1), x.max(x1)], [z.min(z1), z.max(z1)]]
            })
            .collect();
        let sinks = p
            .sinks
            .iter()
            .map(|&[x, z, hx, hz, c, s]| footprint(x, z, hx, hz, c, s))
            .collect();
        let walls = p
            .walls
            .iter()
            .map(|w| {
                let b = w.b;
                let (c, s) = heading(b.yaw);
                let hx = b.hx * w.pitch.cos() + b.hy * w.pitch.sin().abs();
                footprint(b.x, b.z, hx, b.hz, c, s)
            })
            .collect();
        Self {
            belts,
            eyes,
            sinks,
            walls,
        }
    }

    // Choose the most balanced cut that leaves every transfer chain intact.
    fn divide(&self, beds: &mut [usize]) -> Option<(usize, f64)> {
        let mut best = None;
        let mut score = 0;
        for axis in 0..2 {
            beds.sort_by(|&a, &b| self.belts[a][axis][0].total_cmp(&self.belts[b][axis][0]));
            let mut end = self.belts[beds[0]][axis][1];
            for (i, &bed) in beds.iter().enumerate().skip(1) {
                let [start, hi] = self.belts[bed][axis];
                let weight = i.min(beds.len() - i);
                if start - end > 1e-6 && weight > score {
                    score = weight;
                    best = Some((axis, (start + end) / 2.));
                }
                end = end.max(hi);
            }
        }
        best
    }
}

// A ray or a zone can reach both sides. Each feed belongs to one cell.
pub fn split(p: &Project) -> Vec<Cell> {
    let projections = Projections::new(p);
    let mut todo = vec![Cell::all(p)];
    let mut cells = vec![];
    while let Some(mut cell) = todo.pop() {
        let Some((axis, point)) = projections.divide(&mut cell.belts) else {
            cells.push(cell);
            continue;
        };
        for right in [true, false] {
            let mut bounds = cell.bounds;
            bounds[axis][usize::from(!right)] = point;
            let reaches = |items: &[usize], boxes: &[Bounds]| {
                items
                    .iter()
                    .copied()
                    .filter(|&i| {
                        if right {
                            boxes[i][axis][1] >= point
                        } else {
                            boxes[i][axis][0] <= point
                        }
                    })
                    .collect()
            };
            todo.push(Cell {
                bounds,
                belts: reaches(&cell.belts, &projections.belts),
                feeds: cell
                    .feeds
                    .iter()
                    .copied()
                    .filter(|&i| {
                        let f = p.feeds[i].b;
                        ([f.x, f.z][axis] >= point) == right
                    })
                    .collect(),
                eyes: reaches(&cell.eyes, &projections.eyes),
                sinks: reaches(&cell.sinks, &projections.sinks),
                walls: reaches(&cell.walls, &projections.walls),
            });
        }
    }
    cells
}

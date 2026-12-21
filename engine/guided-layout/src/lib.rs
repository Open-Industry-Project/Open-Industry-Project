//! Compile a project into the lane, contact and transfer rows consumed by oip-guided.
mod cells;
mod geometry;
pub mod host;
mod image;
mod lanes;
mod profile;
#[cfg(test)]
mod tests;
use std::cell::RefCell;

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "motion")]
unsafe extern "C" {
    fn cos(x: f64) -> f64;
    fn sin(x: f64) -> f64;
}

fn heading(yaw: f64) -> (f64, f64) {
    #[cfg(target_arch = "wasm32")]
    // The motion module and the host use the same trigonometry.
    unsafe {
        (cos(yaw), sin(yaw))
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        (libm::cos(yaw), libm::sin(yaw))
    }
}

thread_local! {
    static DATA: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn layout_data(n: usize) -> *mut f64 {
    DATA.with_borrow_mut(|d| {
        d.resize(n, 0.);
        d.as_mut_ptr()
    })
}

const EPS: f64 = 1e-7;

#[derive(Clone, Copy, Debug)]
struct Body {
    x: f64,
    y: f64,
    z: f64,
    hx: f64,
    hy: f64,
    hz: f64,
    yaw: f64,
    friction: f64,
}
impl Body {
    fn read(d: &[f64]) -> Self {
        Self {
            x: d[0],
            y: d[1],
            z: d[2],
            hx: d[3],
            hy: d[4],
            hz: d[5],
            yaw: d[6],
            friction: d[7],
        }
    }
}

#[derive(Default, Clone, Copy, Debug)]
struct Panel {
    x: f64,
    y: f64,
    hx: f64,
    hy: f64,
    c: f64,
    s: f64,
}
impl Panel {
    fn read(d: &[f64]) -> Self {
        Self {
            x: d[0],
            y: d[1],
            hx: d[2],
            hy: d[3],
            c: d[4],
            s: d[5],
        }
    }
    fn words(self) -> [f64; 6] {
        [self.x, self.y, self.hx, self.hy, self.c, self.s]
    }
}

struct Belt {
    b: Body,
    sign: f64,
    panels: Vec<Panel>,
}
struct Wall {
    b: Body,
    belt: usize,
    pitch: f64,
}
struct Feed {
    b: Body,
    mass: f64,
}
struct Stop {
    b: Body,
    base_hx: f64,
    base_top: f64,
    y: f64,
    stroke: f64,
}
struct Project {
    belts: Vec<Belt>,
    walls: Vec<Wall>,
    eyes: Vec<[f64; 7]>,
    sinks: Vec<[f64; 6]>,
    feeds: Vec<Feed>,
    spawners: usize,
    stops: Vec<Stop>,
    floor: f64,
    ground_mu: f64,
}

impl Project {
    fn read(d: &[f64]) -> Self {
        let mut rows = &d[9..];
        let mut take = |n: usize| rows.split_off(..n).unwrap();
        let belts = (0..d[0] as usize)
            .map(|_| {
                let r = take(10);
                let panels = take(6 * r[9] as usize)
                    .as_chunks::<6>()
                    .0
                    .iter()
                    .map(|p| Panel::read(p))
                    .collect();
                Belt {
                    b: Body::read(r),
                    sign: if r[8] < 0. { -1. } else { 1. },
                    panels,
                }
            })
            .collect();
        let walls = (0..d[1] as usize)
            .map(|_| {
                let r = take(10);
                Wall {
                    b: Body::read(r),
                    belt: r[8] as usize,
                    pitch: r[9],
                }
            })
            .collect();
        let eyes = take(7 * d[2] as usize).as_chunks::<7>().0.to_vec();
        let sinks = take(6 * d[3] as usize).as_chunks::<6>().0.to_vec();
        let feeds = (0..d[4] as usize)
            .map(|_| {
                let r = take(9);
                Feed {
                    b: Body::read(r),
                    mass: r[8],
                }
            })
            .collect();
        let stops = (0..d[6] as usize)
            .map(|_| {
                let r = take(12);
                Stop {
                    b: Body::read(r),
                    base_hx: r[8],
                    base_top: r[9],
                    y: r[10],
                    stroke: r[11],
                }
            })
            .collect();
        Self {
            belts,
            walls,
            eyes,
            sinks,
            feeds,
            spawners: d[5] as usize,
            stops,
            floor: d[7],
            ground_mu: d[8],
        }
    }
}

// The host adds the part name to the diagnostic for this row.
#[derive(Debug, Clone, Copy)]
#[repr(u32)]
enum Failure {
    NoBelt = 1,
    Parallel,
    Alignment,
    Adjoining,
    Level,
    Ends,
    Missing,
    Angle,
    Fit,
    TooLong,
    Guard,
    Edge,
    Multiple,
    Cases,
    Slope,
    Blade,
    Intersects,
    Overlap,
    InvalidBlade,
    Invalid,
}
use Failure::*;
type Check<T> = Result<T, (Failure, usize)>;

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn guided_layout() -> usize {
    DATA.with_borrow_mut(|d| {
        let project = Project::read(d);
        d.clear();
        d.push(0.);
        if let Err((code, index)) = image::compile(&project, d) {
            d.clear();
            d.extend([code as u32 as f64, index as f64]);
        }
        d.len()
    })
}

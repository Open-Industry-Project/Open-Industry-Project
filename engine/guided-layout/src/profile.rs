use super::*;
use lanes::Section;

impl Panel {
    fn left(self) -> f64 {
        self.x - self.s * self.hy - self.c * self.hx
    }
    fn top(self) -> f64 {
        self.y + self.c * self.hy
    }
    fn height(self, x: f64) -> f64 {
        self.top() + ((x - self.left()) / self.c - self.hx) * self.s
    }
}

/// Coalesce adjacent flat runs, retaining the exact box dimensions.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn level_deck() -> bool {
    DATA.with_borrow_mut(|d| {
        let Some(&[_, x, y, hx, hy, ..]) = d.first_chunk::<9>() else {
            return false;
        };
        let lo = x - hx;
        let mut hi = lo;
        for &[bend, at, top, half, height, _, _, _, sin] in d.as_chunks::<9>().0 {
            if bend != 0. || sin != 0. || top != y || height != hy || at - half > hi + EPS {
                return false;
            }
            hi = at + half;
        }
        d[..4].copy_from_slice(&[(hi - lo) / 2., hy, (hi + lo) / 2., y]);
        true
    })
}

/// A bend uses the top chord of the drawn collider and the same chord
/// one slab thickness lower. Straight colliders have a single box face.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pitched_deck(y: f64) -> bool {
    DATA.with_borrow_mut(|d| {
        let mut panels: Vec<_> = d
            .as_chunks::<9>()
            .0
            .iter()
            .map(|&[bend, x, a, b, c, lx, ly, cos, sin]| {
                if bend == 0. {
                    Panel {
                        x,
                        y: a,
                        hx: b,
                        hy: c,
                        c: cos,
                        s: sin,
                    }
                } else {
                    // Native and WebAssembly must agree on the last bit of a panel's dimensions.
                    let hx = libm::hypot(b - x, c - a) / 2.;
                    let hy = libm::hypot(x - lx, a - ly) / 2.;
                    Panel {
                        x: (x + b) / 2. + sin * hy,
                        y: (a + c) / 2. + y - cos * hy,
                        hx,
                        hy,
                        c: cos,
                        s: sin,
                    }
                }
            })
            .collect();
        panels.sort_by(|a, b| a.left().total_cmp(&b.left()));
        let Some(&first) = panels.first() else {
            return false;
        };
        let lo = first.left();
        let start = first.top() - first.s * first.hx;
        let (mut hi, mut top) = (lo, start);
        for &p in &panels {
            let rise = p.hx * p.s;
            if !(p.c > 0. && p.hx > 0. && p.hy > 0. && p.y - rise.abs() - p.c * p.hy >= 0.)
                || (p.left() - hi).abs() > EPS
                || (p.top() - rise - top).abs() > EPS
            {
                return false;
            }
            hi = p.left() + 2. * p.c * p.hx;
            top = p.top() + rise;
        }
        let mid = (hi + lo) / 2.;
        d.clear();
        d.extend([(hi - lo) / 2., first.hy, mid, start - first.hy - y]);
        for mut p in panels {
            p.x -= mid;
            d.extend(p.words());
        }
        true
    })
}

pub fn profile(p: &Project, sections: &[Section]) -> Check<Vec<Panel>> {
    let mut faces: Vec<Panel> = vec![];
    if sections.iter().all(|s| p.belts[s.belt].panels.is_empty()) {
        return Ok(faces);
    }
    for (i, sec) in sections.iter().enumerate() {
        let belt = &p.belts[sec.belt];
        let mid = (sec.start + sec.end) / 2.;
        let first = faces.len();
        if belt.panels.is_empty() {
            let b = belt.b;
            faces.push(Panel {
                x: mid,
                y: b.y,
                hx: b.hx,
                hy: b.hy,
                c: 1.,
                s: 0.,
            })
        } else {
            let sign = belt.sign;
            for j in 0..belt.panels.len() {
                let pane = belt.panels[if sign > 0. {
                    j
                } else {
                    belt.panels.len() - j - 1
                }];
                faces.push(Panel {
                    x: mid + sign * pane.x,
                    s: sign * pane.s,
                    ..pane
                });
            }
        }
        // Overlapping end drums must agree at both edges of the overlap.
        if i > 0 {
            for x in [sec.start, sections[i - 1].end] {
                if (faces[first - 1].height(x) - faces[first].height(x)).abs() > EPS {
                    return Err((Ends, sec.belt));
                }
            }
        }
    }
    Ok(faces)
}

// A level box must clear the entire footprint, including any interior crest.
pub fn support(faces: &[Panel], x: f64, hx: f64, blade: bool) -> Check<f64> {
    let mut high = f64::NEG_INFINITY;
    for &p in faces {
        let left = p.left();
        let lo = (x - hx).max(left);
        let hi = (x + hx).min(left + 2. * p.hx * p.c);
        if lo > hi {
            continue;
        }
        if blade && p.s != 0. {
            return Err((Slope, 0));
        }
        high = high.max(p.height(if p.s > 0. { hi } else { lo }));
    }
    Ok(high)
}

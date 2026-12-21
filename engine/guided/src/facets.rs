//! Optional deck and stop rectangles, indexed once per lane.
//! The first four values are center and half sizes. The last two are
//! the tangent for a deck, or grip and rise speed for a blade.
use super::{index, rows};

pub(super) type Facet = [f64; 6];

pub(super) struct Facets<'a> {
    ends: &'a [f64],
    rows: &'a [Facet],
}

impl<'a> Facets<'a> {
    pub(super) fn read(
        data: &'a mut [f64],
        lanes: usize,
        count: usize,
        valid: impl Fn(f64, f64) -> bool,
    ) -> Result<(Self, &'a mut [f64]), usize> {
        let (ends, rest) = data
            .split_at_mut_checked(if count == 0 { 0 } else { lanes })
            .ok_or(0usize)?;
        let (rows, rest) = rows::<6>(rest, count).ok_or(0usize)?;
        let mut first = 0;
        for &end in ends.iter() {
            let last = index(end)?;
            if last < first || last > count {
                return Err(0);
            }
            first = last;
        }
        if first != count
            || rows.iter().any(|r| {
                !r.iter().all(|v| v.is_finite()) || r[2] <= 0. || r[3] <= 0. || !valid(r[4], r[5])
            })
        {
            return Err(0);
        }
        Ok((Self { ends, rows }, rest))
    }

    pub(super) fn lane(&self, lane: usize) -> &[Facet] {
        if self.ends.is_empty() {
            return &[];
        }
        let start = if lane == 0 {
            0
        } else {
            self.ends[lane - 1] as usize
        };
        &self.rows[start..self.ends[lane] as usize]
    }
}

#[derive(Clone, Copy)]
pub(super) struct Surfaces<'a> {
    pub joins: &'a [[f64; 3]],
    pub stops: &'a [Facet],
    pub panels: &'a [Facet],
    pub floor: bool,
}

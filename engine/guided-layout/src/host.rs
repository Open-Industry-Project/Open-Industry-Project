//! The native compiler accepts the same project rows as Wasm. A layout
//! command finishes before the worker can begin another one.
use super::{DATA, geometry, profile};

fn submit(rows: &[f64]) {
    DATA.with_borrow_mut(|data| {
        data.clear();
        data.extend_from_slice(rows);
    });
}

fn result() -> Vec<f64> {
    DATA.take()
}

fn update(rows: &mut [f64], compute: impl FnOnce() -> bool) -> bool {
    submit(rows);
    let ok = compute();
    DATA.with_borrow(|data| rows.copy_from_slice(data));
    ok
}

pub fn guided_layout(rows: &[f64]) -> Vec<f64> {
    submit(rows);
    super::guided_layout();
    result()
}

pub fn seams(rows: &[f64]) -> Vec<f64> {
    submit(rows);
    geometry::seams();
    result()
}

pub fn pitched_deck(rows: &[f64], y: f64) -> Vec<f64> {
    submit(rows);
    if profile::pitched_deck(y) {
        result()
    } else {
        Vec::new()
    }
}

pub fn level_deck(rows: &mut [f64]) -> bool {
    update(rows, || profile::level_deck())
}

pub fn oriented(rows: &mut [f64]) -> bool {
    rows.len() == 7 && update(rows, || geometry::oriented())
}

pub fn guard(rows: &mut [f64], lo: f64, hi: f64) -> bool {
    rows.len() == 6 && update(rows, || geometry::guard(lo, hi))
}

pub fn hull(rows: &[f64], x: f64, y: f64, z: f64, yaw: f64) -> Vec<f64> {
    submit(rows);
    geometry::hull(x, y, z, yaw);
    result()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compilation_can_grow_and_shrink_the_scratch_between_calls() {
        let mut deck = [0., 2., 1., 2., 0.1, 0., 0., 1., 0.];
        let pitched = pitched_deck(&deck, 1.);
        assert_eq!(pitched.len(), 10);
        assert!(level_deck(&mut deck));
        assert_eq!(&deck[..4], &[2., 0.1, 2., 1.]);
        let ends = [2., 4., 1., 0., 1., 0., 3., 4., 1., 0., -1., 0.];
        assert_eq!(seams(&ends), [2., 3.]);
        assert!(seams(&ends[..6]).is_empty());
        let empty = guided_layout(&[0.; 9]);
        assert_eq!(empty.len(), 12);
        assert_eq!(empty[0], 0.);
        assert_eq!(empty[11], 12.);
    }
}

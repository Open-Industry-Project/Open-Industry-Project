//! A stop rides a vertical actuator. Its housing stays below the support
//! plane. The blade can arrest a queue or lift a case that is already above it.
use super::{Belt, Case, contact::SKIN, facets::Facet};

// Only nearby cases need planar contact. Include the next step's possible
// translation and the full reach of a corner if a case tips.
pub(super) fn near(blades: &[Facet], belt: &Belt, body: &Case, dt: f64) -> bool {
    blades.iter().any(|blade| reaches(blade, belt, body, dt))
}

pub(super) fn reaches(blade: &Facet, belt: &Belt, body: &Case, dt: f64) -> bool {
    let &[s, y, hx, hy, _, vy] = blade;
    let travel = dt * (body.v.abs() + body.vy.abs() + super::GRAVITY * dt);
    let reach = belt.hx + belt.hy + SKIN + travel;
    (s - body.s).abs() <= hx + reach && y + hy + vy.max(0.) * dt >= belt.deck - SKIN
}

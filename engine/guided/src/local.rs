//! Planar contacts in a local strip of the 3D factory. The caller selects a
//! fully supported group with the same mass, footprint and transverse axis.
use super::{Belt, Case, Scratch, contact, facets::Surfaces};

#[derive(Default)]
pub struct Strip {
    scratch: Scratch,
    rows: Vec<Case>,
}

#[derive(Clone, Copy)]
pub struct Product {
    pub x: f64,
    pub y: f64,
    pub speed: f64,
    pub rise: f64,
    pub qw: f64,
    pub qz: f64,
    pub spin: f64,
    pub pinned: bool,
}

pub struct Support {
    pub half: [f64; 2],
    pub top: f64,
    pub start: f64,
    pub end: f64,
    pub thickness: f64,
    pub speed: f64,
    pub grip: f64,
    pub friction: f64,
}

impl Strip {
    pub fn clear(&mut self) {
        self.rows.clear()
    }

    /// Add products from the front of the row to the back.
    pub fn push(&mut self, p: Product) {
        self.rows.push(Case {
            previous: self.rows.len() as f64,
            s: p.x,
            y: p.y,
            v: p.speed,
            vy: p.rise,
            qw: p.qw,
            qz: p.qz,
            spin: p.spin,
            pin: p.pinned as u8 as f64,
            ..Default::default()
        })
    }

    pub fn solve(
        &mut self,
        deck: Support,
        joins: &[[f64; 3]],
        stops: &[[f64; 6]],
        dt: f64,
    ) -> bool {
        let mut belt = Belt {
            hx: deck.half[0],
            hy: deck.half[1],
            deck: deck.top,
            end: deck.end,
            length: deck.end - deck.start,
            thickness: deck.thickness,
            speed: deck.speed,
            mu: deck.grip,
            carton_mu: deck.friction,
            tail: self.rows.len() as f64,
            ..Default::default()
        };
        let surfaces = Surfaces {
            joins,
            stops,
            panels: &[],
            // The factory owns the floor. A low deck must not see a second surface at zero.
            floor: false,
        };
        contact::solve(&mut belt, surfaces, &mut self.rows, dt, &mut self.scratch).is_ok()
    }

    pub fn products(&self) -> impl Iterator<Item = Product> + '_ {
        self.rows.iter().map(|p| Product {
            x: p.s,
            y: p.y,
            speed: p.v,
            rise: p.vy,
            qw: p.qw,
            qz: p.qz,
            spin: p.spin,
            pinned: p.pin != 0.,
        })
    }
}

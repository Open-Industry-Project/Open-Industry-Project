//! Assembly order follows the cargo rows. A seat can rebuild a compound
//! contact body. Resume with its actual poses or try the next candidate.
use super::{
    DATA,
    assembly::{facing, reaches},
    geometry::{Pose, V, vec},
    run,
};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
};

type Key = u32;
const ASSEMBLED: Key = 1;
const OCCUPIED: Key = 2;

#[derive(Clone)]
struct Slot {
    name: Key,
    part: Key,
    hold: bool,
    local: Pose,
    symmetry: f64,
    tolerance: f64,
    reach: f64,
    turn: f64,
    after: Vec<Key>,
}

#[derive(Clone)]
struct Recipe {
    loose: bool,
    product: Key,
    becomes: Key,
    offset: Pose,
    slots: Vec<Slot>,
}

#[derive(Clone, Copy)]
struct Row {
    id: Key,
    part: Key,
    anchor: Key,
    parent: Key,
    seat: Key,
    held: bool,
    pose: Pose,
    half: V,
}

impl Row {
    fn root(&self) -> Key {
        if self.anchor == 0 {
            self.id
        } else {
            self.anchor
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Station {
    recipes: BTreeMap<Key, Recipe>,
    bases: BTreeSet<Key>,
    pieces: BTreeSet<Key>,
    rows: Vec<Row>,
    index: BTreeMap<Key, usize>,
    base: usize,
    attempt: Option<(usize, usize)>,
    marks: Vec<(usize, Key, bool)>,
    mark_index: BTreeMap<(usize, Key), usize>,
    finished: Vec<usize>,
}

thread_local! {
    pub(super) static STATION: RefCell<Station> = RefCell::new(Station::default());
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn station_bind() -> u32 {
    STATION.with_borrow_mut(|s| {
        run(|data| {
            s.recipes.clear();
            let mut d = &data[..];
            while !d.is_empty() {
                let key = d[0] as Key;
                let mut recipe = Recipe {
                    loose: d[1] != 0.,
                    product: d[2] as Key,
                    becomes: d[3] as Key,
                    offset: Pose::read(&d[4..]),
                    slots: Vec::new(),
                };
                let count = d[11] as usize;
                d = &d[12..];
                for _ in 0..count {
                    let n = d[14] as usize;
                    recipe.slots.push(Slot {
                        name: d[0] as Key,
                        part: d[1] as Key,
                        hold: d[2] != 0.,
                        local: Pose::read(&d[3..]),
                        symmetry: d[10],
                        tolerance: d[11],
                        reach: d[12],
                        turn: d[13],
                        after: d[15..15 + n].iter().map(|&v| v as Key).collect(),
                    });
                    d = &d[15 + n..];
                }
                s.recipes.insert(key, recipe);
            }
            s.bases.clear();
            s.pieces.clear();
            let mut slots = false;
            for (&part, recipe) in &s.recipes {
                slots |= !recipe.slots.is_empty();
                for slot in &recipe.slots {
                    if recipe.loose && !slot.hold {
                        continue;
                    }
                    s.bases.insert(part);
                    s.pieces.insert(slot.part);
                    if slot.hold
                        && let Some(next) = s.recipes.get(&slot.part)
                        && next.becomes != 0
                    {
                        s.pieces.insert(next.becomes);
                    }
                }
            }
            slots as u32 | ((u32::from(!s.bases.is_empty())) << 1)
        })
    })
}

// The held piece layer takes precedence when a product is itself a base.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn station_layer(held: bool) -> u32 {
    STATION.with_borrow(|s| {
        run(|parts| {
            if held && s.pieces.contains(&(parts[0] as Key)) {
                2
            } else if parts.iter().any(|&p| s.bases.contains(&(p as Key))) {
                1
            } else {
                0
            }
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn station_keys() -> usize {
    STATION.with_borrow(|s| {
        DATA.with_borrow_mut(|d| {
            let mut keys = BTreeSet::new();
            for &part in d.iter() {
                if let Some(recipe) = s.recipes.get(&(part as Key)) {
                    keys.extend(recipe.slots.iter().map(|slot| slot.name));
                    keys.extend([ASSEMBLED, OCCUPIED]);
                    if recipe.product != 0 {
                        keys.insert(recipe.product);
                    }
                }
            }
            d.clear();
            d.extend(keys.into_iter().map(f64::from));
            d.len()
        })
    })
}

// A seated piece gains a collider only when its product is complete.
// Follow nested seats as far as the first fixture or unseated member.
fn colliders(recipes: &BTreeMap<Key, Recipe>, rows: &[[f64; 4]]) -> Vec<bool> {
    let mut index = BTreeMap::new();
    let mut filled = BTreeSet::new();
    for (i, &[id, _, parent, seat]) in rows.iter().enumerate() {
        index.insert(id as Key, i);
        if seat != 0. {
            filled.insert((parent as Key, seat as Key));
        }
    }
    let whole: Vec<_> = rows
        .iter()
        .map(|&[id, part, _, _]| {
            recipes.get(&(part as Key)).is_none_or(|r| {
                r.loose
                    || r.slots
                        .iter()
                        .all(|slot| slot.hold || filled.contains(&(id as Key, slot.name)))
            })
        })
        .collect();
    (0..rows.len())
        .map(|mut i| {
            for _ in 0..rows.len() {
                let [_, _, parent, seat] = rows[i];
                if i == 0 || parent == 0. || seat == 0. {
                    return true;
                }
                if !whole[i] {
                    return false;
                }
                let Some(&p) = index.get(&(parent as Key)) else {
                    return true;
                };
                let slot = recipes
                    .get(&(rows[p][1] as Key))
                    .and_then(|r| r.slots.iter().find(|slot| slot.name == seat as Key));
                if slot.is_none_or(|slot| slot.hold) {
                    return true;
                }
                if !whole[p] {
                    return false;
                }
                i = p;
            }
            true
        })
        .collect()
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn station_collisions() {
    STATION.with_borrow(|s| {
        run(|d| {
            let solid = colliders(&s.recipes, d.as_chunks::<4>().0);
            for (dest, flag) in d.iter_mut().zip(solid) {
                *dest = f64::from(u8::from(flag));
            }
        })
    })
}

// The registry sends product and seat metadata on layout changes, then a
// contiguous pose column when it moves and the ids of currently held rows.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn station_rows(start: bool, count: usize, layout: bool, poses: bool) {
    STATION.with_borrow_mut(|s| {
        run(|d| {
            if start {
                s.base = 0;
                s.attempt = None;
                s.marks.clear();
                s.mark_index.clear();
                s.finished.clear();
            }
            let (metadata, d) = d.split_at(if layout { count * 8 } else { 0 });
            let (motion, held) = d.split_at(if poses { count * 7 } else { 0 });
            if layout {
                s.index.clear();
                s.rows.clear();
                for (r, pose) in metadata
                    .as_chunks::<8>()
                    .0
                    .iter()
                    .zip(motion.as_chunks::<7>().0)
                {
                    let id = r[0] as Key;
                    s.index.insert(id, s.rows.len());
                    s.rows.push(Row {
                        id,
                        part: r[1] as Key,
                        anchor: r[2] as Key,
                        parent: r[3] as Key,
                        seat: r[4] as Key,
                        held: false,
                        pose: Pose::read(pose),
                        half: vec(&r[5..]),
                    });
                }
            } else {
                for row in &mut s.rows {
                    row.held = false;
                }
                for (row, pose) in s.rows.iter_mut().zip(motion.as_chunks::<7>().0) {
                    row.pose = Pose::read(pose);
                }
            }
            for &id in held {
                if let Some(&i) = s.index.get(&(id as Key)) {
                    s.rows[i].held = true;
                }
            }
        })
    })
}

impl Slot {
    fn fit(&self, base: Row, piece: Row, recipes: &BTreeMap<Key, Recipe>) -> Option<Pose> {
        let mut local = self.local;
        if self.hold
            && let Some(recipe) = recipes.get(&self.part)
            && recipe.becomes != 0
            && recipe.becomes == piece.part
        {
            local = local.compose(recipe.offset);
        } else if piece.part != self.part {
            return None;
        }
        local.q = facing(base.pose.q, local.q, piece.pose.q, self.symmetry);
        reaches(
            base.pose.compose(local),
            piece.pose,
            piece.half,
            self.tolerance,
            self.reach,
            self.turn,
        )
        .then_some(local)
    }
}

impl Recipe {
    fn marks(&self, filled: impl Fn(Key) -> bool, mut mark: impl FnMut(Key, bool)) -> bool {
        let mut state = super::assembly::SlotState::default();
        for slot in &self.slots {
            let present = filled(slot.name);
            mark(slot.name, present);
            state.observe(slot.hold, present);
        }
        if state.holds {
            mark(OCCUPIED, state.occupied);
        }
        if state.parts {
            mark(ASSEMBLED, state.complete());
            if self.product != 0 {
                mark(self.product, state.complete());
            }
        }
        state.complete()
    }
}

impl Station {
    fn load_marks(&self, rows: &[[f64; 4]]) -> BTreeMap<Key, bool> {
        let mut marks = BTreeMap::<Key, bool>::new();
        for &[id, part, _, _] in rows {
            if let Some(recipe) = self.recipes.get(&(part as Key)) {
                recipe.marks(
                    |name| rows.iter().any(|r| r[2] == id && r[3] == name as f64),
                    |key, value| *marks.entry(key).or_default() |= value,
                );
            }
        }
        marks
    }

    fn next(&mut self, accepted: bool, d: &mut Vec<f64>) -> u32 {
        let mut previous = self.attempt.take();
        while self.base < self.rows.len() {
            let bi = self.base;
            let base = self.rows[bi];
            let Some(decl) = self.recipes.get(&base.part) else {
                self.base += 1;
                continue;
            };
            let mut filled = BTreeSet::new();
            for (i, piece) in self.rows.iter().enumerate() {
                if piece.parent != base.id {
                    continue;
                }
                if base.anchor != 0 && piece.anchor == base.anchor {
                    filled.insert(piece.seat);
                } else if decl.loose && piece.root() == piece.id {
                    // A loose piece occupies its slot only while their boxes overlap.
                    let present = decl
                        .slots
                        .iter()
                        .find(|slot| slot.name == piece.seat)
                        .is_some_and(|slot| {
                            base.pose
                                .compose(slot.local)
                                .bounds(piece.half, slot.tolerance)
                                .overlaps(piece.pose.bounds(piece.half, 0.))
                        });
                    if !present {
                        self.rows[i].parent = 0;
                        self.rows[i].seat = 0;
                        d.clear();
                        d.push(i as f64);
                        return 1;
                    }
                    filled.insert(piece.seat);
                }
            }
            let tried = previous.take();
            if !(accepted && tried.is_some()) && (base.root() == base.id || base.seat != 0) {
                for (j, slot) in decl.slots.iter().enumerate() {
                    if filled.contains(&slot.name)
                        || !slot.after.iter().all(|name| filled.contains(name))
                    {
                        continue;
                    }
                    let join = !decl.loose || slot.hold;
                    for (i, &piece) in self.rows.iter().enumerate() {
                        if tried.is_some_and(|last| (j, i) <= last)
                            || i == bi
                            || piece.seat != 0
                            || piece.held
                            || (piece.anchor != 0
                                && (!join
                                    || piece.anchor == base.anchor
                                    || piece.anchor != piece.id))
                        {
                            continue;
                        }
                        let Some(local) = slot.fit(base, piece, &self.recipes) else {
                            continue;
                        };
                        self.attempt = Some((j, i));
                        let to = if join {
                            local
                        } else {
                            // Loose placement always succeeds and keeps the same registry layout.
                            self.rows[i].parent = base.id;
                            self.rows[i].seat = slot.name;
                            base.pose.compose(local)
                        };
                        d.clear();
                        d.extend([
                            bi as f64,
                            i as f64,
                            slot.name as f64,
                            (slot.hold && piece.anchor == 0) as u8 as f64,
                        ]);
                        d.extend(to.p);
                        d.extend(to.q);
                        return if join { 2 } else { 3 };
                    }
                }
            }
            let root = self.index[&base.root()];
            let mark = |key, value| {
                let index = self.mark_index.entry((root, key)).or_insert_with(|| {
                    self.marks.push((root, key, false));
                    self.marks.len() - 1
                });
                self.marks[*index].2 |= value;
            };
            if decl.marks(|name| filled.contains(&name), mark) && !decl.loose && decl.becomes != 0 {
                self.finished.push(bi);
            }
            self.base += 1;
        }
        d.clear();
        d.extend([self.marks.len() as f64, self.finished.len() as f64]);
        for &(root, name, value) in &self.marks {
            d.extend([root as f64, name as f64, value as u8 as f64]);
        }
        d.extend(self.finished.iter().map(|&i| i as f64));
        // Joined seats must still belong to the same load. A loose seat
        // survives until the base disappears or its declaration changes.
        for i in 0..self.rows.len() {
            let piece = self.rows[i];
            if piece.parent == 0 {
                continue;
            }
            let valid = self.index.get(&piece.parent).is_some_and(|&j| {
                let parent = self.rows[j];
                if piece.root() != piece.id {
                    parent.anchor == piece.anchor
                } else {
                    self.recipes
                        .get(&parent.part)
                        .is_some_and(|r| r.loose && !r.slots.is_empty())
                }
            });
            if !valid {
                self.rows[i].parent = 0;
                self.rows[i].seat = 0;
                d.push(i as f64);
            }
        }
        0
    }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn station_next(accepted: bool) -> usize {
    STATION.with_borrow_mut(|s| {
        DATA.with_borrow_mut(|d| {
            d.clear();
            let action = s.next(accepted, d);
            d.push(action as f64);
            d.len()
        })
    })
}

// A gripper closing on a fixture takes its whole load. If all contacts are
// on held products, lift each product once in first contact order.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_targets(members: usize) -> usize {
    DATA.with_borrow_mut(|d| {
        let (rows, picked) = d.split_at(members * 3);
        let mut targets = Vec::new();
        let mut whole = BTreeSet::new();
        for &pick in picked {
            let mut i = pick as usize;
            let anchor = rows[i * 3] as usize;
            let mut held = None;
            // A malformed parent cycle cannot leave the member table.
            for _ in 0..members {
                if i == anchor || rows[i * 3 + 1] < 0. {
                    break;
                }
                if rows[i * 3 + 2] != 0. {
                    held = Some(i);
                    break;
                }
                i = rows[i * 3 + 1] as usize;
            }
            if held.is_none() {
                whole.insert(anchor);
            }
            targets.push((anchor, held));
        }
        d.clear();
        let mut seen = BTreeSet::new();
        for (anchor, held) in targets {
            let target = if whole.contains(&anchor) {
                anchor
            } else {
                held.unwrap_or(anchor)
            };
            if seen.insert(target) {
                d.extend([target as f64, (target != anchor) as u8 as f64]);
            }
        }
        d.len()
    })
}

// Removing a loose member splits its load. A seated member carries the
// subassembly built on it, and the anchor of a seated load takes it whole.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn take_action(index: usize) -> u32 {
    run(|d| {
        if !d.iter().any(|&v| v != 0.) {
            return 1;
        }
        if index == 0 {
            0
        } else if d[index] != 0. {
            2
        } else {
            1
        }
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn station_finish(
    part: Key,
    unit: usize,
    riders: usize,
    nested: bool,
    held: bool,
    parent: Key,
    seat: Key,
) -> usize {
    STATION.with_borrow(|s| {
        DATA.with_borrow_mut(|d| {
            let Some(recipe) = s.recipes.get(&part) else {
                return 0;
            };
            d.clear();
            d.resize(14, 0.);
            if nested {
                let Some(slot) = s
                    .recipes
                    .get(&parent)
                    .and_then(|r| r.slots.iter().find(|p| p.name == seat))
                else {
                    return 0;
                };
                slot.local.compose(recipe.offset).write(&mut d[7..]);
            } else if held || (unit > 0 && unit != riders + 1) {
                return 0;
            }
            recipe.offset.write(d);
            recipe.marks(
                |_| true,
                |key, value| d.extend([key as f64, value as u8 as f64]),
            );
            d.len()
        })
    })
}

// Preserve marks shared by two subassemblies. When the product leaves a
// fixture, remove the fixture's own keys from the product altogether.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn station_split(left: usize, fixture: bool) -> usize {
    STATION.with_borrow(|s| {
        DATA.with_borrow_mut(|d| {
            let (a, b) = d.as_chunks::<4>().0.split_at(left);
            let stays = s.load_marks(a);
            let goes = s.load_marks(b);
            d.clear();
            for (&key, &value) in &stays {
                d.extend([0., key as f64, value as u8 as f64]);
                if !goes.contains_key(&key) {
                    d.extend([1., key as f64, if fixture { -1. } else { 0. }]);
                }
            }
            for (&key, &value) in &goes {
                d.extend([1., key as f64, value as u8 as f64]);
                if !fixture && !stays.contains_key(&key) {
                    d.extend([0., key as f64, 0.]);
                }
            }
            d.len()
        })
    })
}

// A zone transformation keeps a held body or unit intact.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn become_rows() -> usize {
    run(|d| {
        let mut n = 0;
        for i in 0..d.len() / 4 {
            if d[4 * i..4 * i + 4].iter().all(|&v| v == 0.) {
                d[n] = i as f64;
                n += 1;
            }
        }
        n
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_product_gains_colliders_only_after_its_last_component() {
        DATA.with_borrow_mut(|d| {
            d.clear();
            // Fixture 3 holds product 5. Product 5 takes two parts and becomes 10.
            d.extend([3., 0., 0., 0., 0., 0., 0., 0., 0., 0., 1., 1.]);
            d.extend([4., 5., 1., 0., 0., 0., 0., 0., 0., 1., 0., 0., 1., 180., 0.]);
            d.extend([5., 0., 11., 10., 0., 0., 0., 0., 0., 0., 1., 2.]);
            for name in [6., 7.] {
                d.extend([
                    name, 8., 0., 0., 0., 0., 0., 0., 0., 1., 0., 0., 1., 180., 0.,
                ]);
            }
        });
        assert_eq!(station_bind(), 3);
        DATA.with_borrow_mut(|d| *d = vec![5.]);
        assert_eq!(station_layer(false), 1);
        assert_eq!(station_layer(true), 2);
        assert_eq!(station_keys(), 5);
        run(|d| assert_eq!(d, &[1., 2., 6., 7., 11.]));
        DATA.with_borrow_mut(|d| *d = vec![10.]);
        assert_eq!(station_layer(true), 2);
        assert_eq!(station_layer(false), 0);
        let pieces = [
            1., 3., 0., 0., 2., 5., 1., 4., 3., 8., 2., 6., 4., 8., 2., 7.,
        ];
        DATA.with_borrow_mut(|d| *d = pieces[..12].to_vec());
        station_collisions();
        run(|d| assert_eq!(&d[..3], &[1., 0., 0.]));
        DATA.with_borrow_mut(|d| *d = pieces.to_vec());
        station_collisions();
        run(|d| assert_eq!(&d[..4], &[1., 1., 1., 1.]));
    }

    #[test]
    fn contacts_lift_distinct_loads_in_pickup_order() {
        // Anchor, two fixture slots and a piece riding in the second.
        let members = [0., -1., 0., 0., 0., 1., 0., 0., 1., 0., 2., 0.];
        DATA.with_borrow_mut(|d| {
            d.clear();
            d.extend(members);
            d.extend([3., 1., 2.]);
        });
        assert_eq!(grip_targets(4), 4);
        run(|d| assert_eq!(d, &[2., 1., 1., 1.]));
        DATA.with_borrow_mut(|d| {
            d.clear();
            d.extend(members);
            d.extend([3., 0., 1.]);
        });
        assert_eq!(grip_targets(4), 2);
        run(|d| assert_eq!(d, &[0., 0.]));
    }

    #[test]
    fn stable_layout_updates_holds_and_keeps_loose_seats_until_motion() {
        DATA.with_borrow_mut(|d| {
            d.clear();
            d.extend([3., 1., 0., 0., 0., 0., 0., 0., 0., 0., 1., 1.]);
            d.extend([4., 5., 0., 0., 0., 0., 0., 0., 0., 1., 0., 0., 1., 180., 0.]);
        });
        station_bind();
        let pose = [0., 0., 0., 0., 0., 0., 1.];
        DATA.with_borrow_mut(|d| {
            d.clear();
            for (id, part) in [(11., 3.), (52., 5.)] {
                d.extend([id, part, 0., 0., 0., 1., 1., 1.]);
            }
            d.extend(pose);
            d.extend(pose);
            d.push(52.);
        });
        station_rows(true, 2, true, true);
        station_next(false);
        run(|d| assert_eq!(d.last(), Some(&0.)));
        DATA.with_borrow_mut(Vec::clear);
        station_rows(true, 2, false, false);
        station_next(false);
        run(|d| assert_eq!(d.last(), Some(&3.)));
        station_next(true);
        DATA.with_borrow_mut(Vec::clear);
        station_rows(true, 2, false, false);
        station_next(false);
        run(|d| assert_eq!(d.last(), Some(&0.)));
        DATA.with_borrow_mut(|d| {
            d.clear();
            d.extend(pose);
            d.extend(pose);
            d[7] = 10.;
        });
        station_rows(true, 2, false, true);
        station_next(false);
        run(|d| assert_eq!(d, &[1., 1.]));
    }

    #[test]
    fn rejected_seat_continues_at_the_next_piece() {
        DATA.with_borrow_mut(|d| {
            d.clear();
            d.extend([3., 0., 0., 0., 0., 0., 0., 0., 0., 0., 1., 1.]);
            d.extend([4., 5., 0., 0., 0., 0., 0., 0., 0., 1., 0., 0., 1., 180., 0.]);
        });
        station_bind();
        DATA.with_borrow_mut(|d| {
            d.clear();
            for (id, part) in [(1., 3.), (2., 5.), (3., 5.)] {
                d.extend([id, part, 0., 0., 0., 1., 1., 1.]);
            }
            for _ in 0..3 {
                d.extend([0., 0., 0., 0., 0., 0., 1.]);
            }
        });
        station_rows(true, 3, true, true);
        station_next(false);
        run(|d| assert_eq!(d[1], 1.));
        station_next(false);
        run(|d| assert_eq!(d[1], 2.));
        station_next(false);
        run(|d| assert_eq!(d.last(), Some(&0.)));
    }
}

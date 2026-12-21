use std::cell::RefCell;

// A slot can have thousands of readers. Link each subscription both ways
// so a wake can unlink a whole row without searching every slot it reads.
#[derive(Default, Clone, Copy)]
struct Slot {
    first: usize,
    last: usize,
}

#[derive(Clone, Copy, Default)]
struct Link {
    row: usize,
    slot: usize,
    prev: usize,
    next: usize,
    sibling: usize,
}

#[derive(Clone, Default)]
pub struct Subscriptions {
    slots: Vec<Slot>,
    rows: Vec<usize>,
    links: Vec<Link>,
    free: usize,
    ready: Vec<u32>,
}

impl Subscriptions {
    pub fn watch(&mut self, slot: usize, row: usize) {
        if slot >= self.slots.len() {
            self.slots.resize(slot + 1, Slot::default());
        }
        if row >= self.rows.len() {
            self.rows.resize(row + 1, 0);
        }
        // Both lists contain the pair if it exists. Stop at the shorter
        // list so a wide input image and a shared command each bind linearly.
        let mut i = self.rows[row];
        let mut other = self.slots[slot].first;
        while i != 0 && other != 0 {
            if self.links[i].slot == slot || self.links[other].row == row {
                return;
            }
            i = self.links[i].sibling;
            other = self.links[other].next;
        }
        let list = &mut self.slots[slot];
        let link = Link {
            row,
            slot,
            prev: list.last,
            next: 0,
            sibling: self.rows[row],
        };
        if self.free == 0 {
            // Link zero denotes the end of each list.
            if self.links.is_empty() {
                self.links.push(Link::default());
            }
            i = self.links.len();
            self.links.push(link);
        } else {
            i = self.free;
            self.free = self.links[i].next;
            self.links[i] = link;
        }
        self.rows[row] = i;
        if list.last != 0 {
            self.links[list.last].next = i;
        } else {
            list.first = i;
        }
        list.last = i;
    }

    pub fn forget(&mut self, row: usize) {
        let Some(head) = self.rows.get_mut(row) else {
            return;
        };
        let mut i = std::mem::take(head);
        while i != 0 {
            let Link {
                slot,
                prev,
                next,
                sibling,
                ..
            } = self.links[i];
            if prev != 0 {
                self.links[prev].next = next;
            } else {
                self.slots[slot].first = next;
            }
            if next != 0 {
                self.links[next].prev = prev;
            } else {
                self.slots[slot].last = prev;
            }
            self.links[i].next = self.free;
            self.free = i;
            i = sibling;
        }
    }

    /// Fixed bindings can wake readers without materializing a list.
    pub fn readers(&self, slot: usize) -> impl Iterator<Item = usize> + '_ {
        let first = self.slots.get(slot).map_or(0, |s| s.first);
        std::iter::successors((first != 0).then_some(first), |&i| {
            let next = self.links[i].next;
            (next != 0).then_some(next)
        })
        .map(|i| self.links[i].row)
    }

    pub fn matching(&mut self, slot: usize, out: &mut [u32]) -> usize {
        self.collect(slot);
        if out.len() >= self.ready.len() {
            out[..self.ready.len()].copy_from_slice(&self.ready);
        }
        self.ready.len()
    }

    fn collect(&mut self, slot: usize) {
        // Waking one reader may unsubscribe it from several slots.
        self.ready.clear();
        let Some(list) = self.slots.get(slot) else {
            return;
        };
        let mut i = list.first;
        while i != 0 {
            self.ready.push(self.links[i].row as u32);
            i = self.links[i].next;
        }
    }
}

thread_local! {
    static READERS: RefCell<Subscriptions> = RefCell::new(Subscriptions::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn watch(slot: usize, row: usize) {
    READERS.with_borrow_mut(|readers| readers.watch(slot, row));
}

#[unsafe(no_mangle)]
pub extern "C" fn forget(row: usize) {
    READERS.with_borrow_mut(|readers| readers.forget(row));
}

#[unsafe(no_mangle)]
pub extern "C" fn collect(slot: usize) -> usize {
    READERS.with_borrow_mut(|readers| {
        readers.collect(slot);
        readers.ready.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ready() -> *const u32 {
    READERS.with_borrow(|readers| readers.ready.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wide_reader_and_shared_drive_keep_each_subscription_once() {
        let mut watchers = Subscriptions::default();
        for n in 1..=10_000 {
            watchers.watch(n, 0);
            watchers.watch(0, n);
        }
        for _ in 0..2 {
            watchers.watch(0, 0);
            watchers.watch(123, 0);
            watchers.watch(0, 456);
        }
        assert_eq!(watchers.readers(0).count(), 10_001);
        assert_eq!(watchers.readers(123).collect::<Vec<_>>(), [0]);
        watchers.forget(0);
        assert_eq!(watchers.readers(0).count(), 10_000);
        assert_eq!(watchers.readers(123).next(), None);
    }

    #[test]
    fn rewiring_preserves_subscription_order_and_reuses_links() {
        let mut index = Subscriptions::default();
        for row in [3, 100, 7, 3] {
            index.watch(0, row);
            index.watch(8, row);
        }
        index.collect(0);
        index.forget(100);
        assert_eq!(index.ready, [3, 100, 7]);
        index.collect(8);
        assert_eq!(index.ready, [3, 7]);
        index.forget(3);
        index.forget(7);
        index.watch(8, 100);
        index.watch(0, 1);
        index.collect(0);
        assert_eq!(index.ready, [1]);
        index.collect(8);
        assert_eq!(index.ready, [100]);
        assert_eq!(index.links.len(), 7);
    }
}

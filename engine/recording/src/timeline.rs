//! The oldest retained packet is always a complete frame. Sequence numbers
//! survive eviction so a cursor can keep decoding while recording continues.
use std::cell::RefCell;
use std::collections::VecDeque;

const OVERHEAD: usize = 192;
const KEY_SECONDS: f64 = 5.;
const HISTORY_SECONDS: f64 = 600.;

struct Packet {
    time: f64,
    key: usize,
    gap: bool,
    data: Vec<u8>,
}

#[derive(Default)]
pub struct History {
    packets: VecDeque<Packet>,
    first: usize,
    used: usize,
    segment_bytes: usize,
}

impl History {
    fn get(&self, id: usize) -> &Packet {
        &self.packets[id - self.first]
    }

    fn append(
        &mut self,
        time: f64,
        len: usize,
        key: bool,
        gap: bool,
        budget: usize,
    ) -> Option<&mut [u8]> {
        let size = len.checked_add(OVERHEAD)?;
        let previous = self.packets.back();
        if !time.is_finite() || time < previous.map_or(0., |p| p.time) || size > budget || len == 0
        {
            return None;
        }
        let index = if key {
            self.segment_bytes = 0;
            self.first + self.packets.len()
        } else {
            let parent = previous?.key;
            if self.segment_bytes > budget - size || time - self.get(parent).time > HISTORY_SECONDS
            {
                return None;
            }
            parent
        };
        while self
            .packets
            .front()
            .is_some_and(|p| self.used > budget - size || time - p.time > HISTORY_SECONDS)
        {
            let oldest = self.first;
            while self.packets.front().is_some_and(|p| p.key == oldest) {
                self.used -= self.packets.pop_front()?.data.len() + OVERHEAD;
                self.first += 1;
            }
        }
        self.segment_bytes += size;
        self.used += size;
        self.packets.push_back(Packet {
            time,
            key: index,
            gap,
            data: vec![0; len],
        });
        Some(&mut self.packets.back_mut()?.data)
    }

    /// Drop every packet after `time`. The next packet has to be a key.
    pub fn forget(&mut self, time: f64) {
        while self.packets.back().is_some_and(|p| p.time > time) {
            self.used -= self.packets.pop_back().unwrap().data.len() + OVERHEAD;
        }
        self.segment_bytes = 0;
    }

    pub fn upper(&self, t: f64) -> usize {
        self.first + self.packets.partition_point(|p| p.time <= t)
    }

    pub fn lower(&self, t: f64) -> usize {
        self.first + self.packets.partition_point(|p| p.time < t)
    }

    pub fn store(&mut self, t: f64, data: &[u8], key: bool, gap: bool, budget: usize) -> bool {
        let Some(bytes) = self.append(t, data.len(), key, gap, budget) else {
            return false;
        };
        bytes.copy_from_slice(data);
        true
    }

    pub fn first(&self) -> usize {
        self.first
    }
    pub fn count(&self) -> usize {
        self.packets.len()
    }
    pub fn used(&self) -> usize {
        self.used
    }
    pub fn time(&self, id: usize) -> f64 {
        self.get(id).time
    }
    pub fn gap(&self, id: usize) -> bool {
        self.get(id).gap
    }
    pub fn key(&self, id: usize) -> usize {
        self.get(id).key
    }
    pub fn packet(&self, id: usize) -> Vec<u8> {
        self.get(id).data.clone()
    }
}

// A Wasm instance belongs to a single history. The codec has separate scratch
// memory so decoding cannot detach the source packet.
thread_local! {
    static HISTORY: RefCell<History> = RefCell::new(History::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn needs_key(start: f64, time: f64, size: usize, len: usize, budget: usize) -> bool {
    time - start >= KEY_SECONDS || size + len + OVERHEAD > budget
}

#[unsafe(no_mangle)]
pub extern "C" fn packet_size(len: usize) -> usize {
    len + OVERHEAD
}

#[unsafe(no_mangle)]
pub extern "C" fn append_packet(
    t: f64,
    len: usize,
    key: bool,
    gap: bool,
    budget: usize,
) -> *mut u8 {
    HISTORY.with_borrow_mut(|h| {
        h.append(t, len, key, gap, budget)
            .map_or(std::ptr::null_mut(), |data| data.as_mut_ptr())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn forget_packets(time: f64) {
    HISTORY.with_borrow_mut(|h| h.forget(time));
}

#[unsafe(no_mangle)]
pub extern "C" fn first_packet() -> usize {
    HISTORY.with_borrow(|h| h.first)
}

#[unsafe(no_mangle)]
pub extern "C" fn packet_count() -> usize {
    HISTORY.with_borrow(|h| h.packets.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn history_bytes() -> usize {
    HISTORY.with_borrow(|h| h.used)
}

#[unsafe(no_mangle)]
pub extern "C" fn packet_after(t: f64) -> usize {
    HISTORY.with_borrow(|h| h.upper(t))
}

#[unsafe(no_mangle)]
pub extern "C" fn packet_before(t: f64) -> usize {
    HISTORY.with_borrow(|h| h.lower(t))
}

#[unsafe(no_mangle)]
pub extern "C" fn packet_time(id: usize) -> f64 {
    HISTORY.with_borrow(|h| h.get(id).time)
}

#[unsafe(no_mangle)]
pub extern "C" fn packet_gap(id: usize) -> bool {
    HISTORY.with_borrow(|h| h.get(id).gap)
}

#[unsafe(no_mangle)]
pub extern "C" fn packet_key(id: usize) -> usize {
    HISTORY.with_borrow(|h| h.get(id).key)
}

#[unsafe(no_mangle)]
pub extern "C" fn packet_ptr(id: usize) -> *const u8 {
    HISTORY.with_borrow(|h| h.get(id).data.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn packet_len(id: usize) -> usize {
    HISTORY.with_borrow(|h| h.get(id).data.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evicts_whole_segments_and_keeps_seek_ids() {
        let mut h = History::default();
        for i in 0..20 {
            h.append(i as f64, 8, i % 3 == 0, false, 1000).unwrap()[0] = i;
        }
        assert_eq!(h.first, 15);
        assert_eq!(h.used, 1000);
        assert_eq!(h.get(h.upper(16.5) - 1).key, 15);
        assert_eq!(h.get(h.upper(18.)).data[0], 19);
        h.append(620., 8, true, true, 1000).unwrap();
        assert_eq!(h.first, 20);
        assert_eq!(h.used, 200);
    }

    #[test]
    fn records_again_from_an_earlier_time() {
        let mut h = History::default();
        for i in 0..6 {
            h.append(i as f64, 8, i % 3 == 0, false, 1000).unwrap();
        }
        h.forget(4.);
        assert_eq!((h.count(), h.used()), (2, 400));
        h.append(4.5, 8, true, false, 1000).unwrap();
        assert_eq!(h.get(h.upper(9.) - 1).key, h.first + 2);
    }

    #[test]
    fn rejects_an_invalid_append_without_changing_the_history() {
        let mut h = History::default();
        assert!(h.append(0., 8, false, false, 256).is_none());
        h.append(1., 8, true, false, 256).unwrap();
        assert!(h.append(2., 8, false, false, 256).is_none());
        assert!(h.append(602., 8, false, false, 512).is_none());
        assert!(h.append(f64::NAN, 8, true, false, 256).is_none());
        assert!(h.append(0., 8, true, false, 256).is_none());
        assert_eq!(h.used, 200);
        assert_eq!(h.first, 0);
    }
}

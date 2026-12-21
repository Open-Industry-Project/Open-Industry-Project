//! Sample the last completed outputs before any controller scans. A fault
//! during a scan must not affect the other controllers until the next step.
use std::{collections::VecDeque, rc::Rc};

const STOPPED: u8 = 1;
const FAULTED: u8 = 2;
const DISCONNECTED: u8 = 4;

#[derive(Clone, Debug, PartialEq, Eq)]
enum Value {
    Bool(bool),
    Number(u64),
    Text(Rc<Vec<u16>>),
}

impl Value {
    fn new(kind: u8, value: f64, text: &[u16]) -> Self {
        match kind {
            1 => Self::Bool(value != 0.),
            2 => Self::Number(if value.is_nan() { f64::NAN } else { value }.to_bits()),
            3 => Self::Text(Rc::new(text.to_vec())),
            _ => unreachable!(),
        }
    }

    fn save(&self, out: &mut Vec<u64>) {
        match self {
            Self::Bool(b) => out.push(u64::from(*b)),
            Self::Number(n) => out.extend([2, *n]),
            Self::Text(s) => {
                out.push(3 + s.len() as u64);
                out.extend(s.iter().copied().map(u64::from));
            }
        }
    }

    fn read(words: &mut impl Iterator<Item = u64>) -> Option<Self> {
        Some(match words.next()? {
            n @ 0..=1 => Self::Bool(n != 0),
            2 => Self::Number(words.next()?),
            len => {
                let count = usize::try_from(len - 3).ok()?;
                let text: Vec<_> = words.take(count).map(|c| c as u16).collect();
                if text.len() != count {
                    return None;
                }
                Self::Text(Rc::new(text))
            }
        })
    }
}

#[derive(Clone)]
struct Channel {
    source: usize,
    target: usize,
    delay: f64,
    zero: Value,
    sent: Value,
    received: Value,
    changes: VecDeque<(f64, Value)>,
    // Retain one delivered buffer per channel, independent of the delay.
    spare: Option<Rc<Vec<u16>>>,
}

impl Channel {
    fn clear(&mut self) {
        self.sent = self.zero.clone();
        self.received = self.zero.clone();
        self.changes.clear();
        self.spare = None;
    }

    fn sample(&mut self, now: f64, value: Value) {
        if self.delay == 0. {
            self.received = value;
            return;
        }
        if value != self.sent {
            self.sent = value.clone();
            self.changes.push_back((now + self.delay, value));
        }
        while self
            .changes
            .front()
            .is_some_and(|(due, _)| *due <= now + 1e-7)
        {
            let next = self.changes.pop_front().unwrap().1;
            if let Value::Text(previous) = std::mem::replace(&mut self.received, next)
                && Rc::strong_count(&previous) == 1
            {
                self.spare = Some(previous);
            }
        }
    }
}

#[derive(Clone, Default)]
pub struct Network {
    peers: Vec<u8>,
    channels: Vec<Channel>,
    now: f64,
    text: Vec<u16>,
    image: Vec<u64>,
}

impl Network {
    fn action(&mut self, peer: usize, action: u8) {
        let status = &mut self.peers[peer];
        // Keep the cable state across a restart. Only a restart clears a fault.
        match action {
            0 if *status & FAULTED == 0 => *status |= STOPPED,
            1 => *status &= !STOPPED,
            2 => *status &= DISCONNECTED,
            3 => *status |= DISCONNECTED,
            4 => *status &= !DISCONNECTED,
            _ => return,
        }
        if *status != 0 || action == 2 {
            for c in &mut self.channels {
                if c.source == peer || c.target == peer {
                    c.clear()
                }
            }
        }
    }

    fn sample(&mut self, index: usize, kind: u8, value: f64) {
        let c = &mut self.channels[index];
        if self.peers[c.source] | self.peers[c.target] != 0 {
            c.clear();
        } else {
            // A delayed transition needs its own value until delivery. Equal
            // samples share that value and still advance the pending queue.
            let v = if kind == 0 {
                c.zero.clone()
            } else if kind == 3 {
                if c.delay == 0.
                    && let Value::Text(s) = &mut c.received
                {
                    if **s != self.text {
                        Rc::make_mut(s).clone_from(&self.text);
                    }
                    return;
                }
                if let Value::Text(s) = &c.sent
                    && **s == self.text
                {
                    c.sent.clone()
                } else if let Some(mut spare) = c.spare.take() {
                    Rc::make_mut(&mut spare).clone_from(&self.text);
                    Value::Text(spare)
                } else {
                    Value::new(kind, value, &self.text)
                }
            } else {
                Value::new(kind, value, &self.text)
            };
            c.sample(self.now, v);
        }
    }

    // This image is private to a local branch. Layout comes from the same
    // run descriptors. The clock and every pending delivery belong to the copy.
    fn capture(&mut self) {
        let out = &mut self.image;
        out.clear();
        out.push(self.now.to_bits());
        out.extend(self.peers.iter().copied().map(u64::from));
        for c in &self.channels {
            c.sent.save(out);
            c.received.save(out);
            out.push(c.changes.len() as u64);
            for (due, value) in &c.changes {
                out.push(due.to_bits());
                value.save(out);
            }
        }
    }

    fn restore(&mut self) -> Option<()> {
        let mut words = self.image.iter().copied();
        self.now = f64::from_bits(words.next()?);
        for p in &mut self.peers {
            *p = words.next()? as u8
        }
        for c in &mut self.channels {
            c.sent = Value::read(&mut words)?;
            c.received = Value::read(&mut words)?;
            c.changes.clear();
            c.spare = None;
            for _ in 0..words.next()? {
                let due = f64::from_bits(words.next()?);
                c.changes.push_back((due, Value::read(&mut words)?));
            }
        }
        words.next().is_none().then_some(())
    }

    pub fn sample_text(&mut self, index: usize, value: &str) {
        self.text.clear();
        self.text.extend(value.encode_utf16());
        self.sample(index, 3, 0.);
    }

    pub fn received_text(&self, index: usize) -> &[u16] {
        match &self.channels[index].received {
            Value::Text(s) => s,
            _ => &[],
        }
    }

    pub fn set_text(&mut self, chars: &[u16]) {
        self.text.clear();
        self.text.extend_from_slice(chars);
    }

    pub fn get_text(&self, index: usize, out: &mut [u16]) {
        if let Value::Text(s) = &self.channels[index].received {
            out.copy_from_slice(s);
        }
    }

    pub fn snapshot(&mut self) -> Vec<u8> {
        self.capture();
        self.image
            .iter()
            .flat_map(|word| word.to_le_bytes())
            .collect()
    }

    pub fn restore_bytes(&mut self, bytes: &[u8]) -> bool {
        let (words, tail) = bytes.as_chunks::<8>();
        if !tail.is_empty() {
            return false;
        }
        self.image.clear();
        self.image
            .extend(words.iter().copied().map(u64::from_le_bytes));
        self.restore().is_some()
    }
}

signal_methods! {
    Network, NET,

    fn net_init(&mut self, count: usize) {
        self.peers.resize(count, 0);
    }
    fn net_link(&mut self, source: usize, target: usize, delay: f64, kind: u8) {
        let zero = Value::new(kind, 0., &[]);
        self.channels.push(Channel {
            source, target, delay, sent: zero.clone(), received: zero.clone(),
            zero, changes: VecDeque::new(), spare: None,
        });
    }
    fn net_status(&mut self, peer: usize) -> u8 {
        self.peers[peer]
    }
    fn net_fault(&mut self, peer: usize) {
        self.peers[peer] |= FAULTED;
    }
    fn net_action(&mut self, peer: usize, action: u8) {
        self.action(peer, action);
    }
    fn net_sample(&mut self, index: usize, kind: u8, value: f64) {
        self.sample(index, kind, value);
    }
    fn net_advance(&mut self, dt: f64) {
        self.now += dt * 1000.;
    }
    fn net_kind(&mut self, index: usize) -> u8 {
        match &self.channels[index].received {
            Value::Bool(_) => 1,
            Value::Number(_) => 2,
            Value::Text(_) => 3,
        }
    }
    fn net_value(&mut self, index: usize) -> f64 {
        match &self.channels[index].received {
            Value::Bool(b) => f64::from(*b),
            Value::Number(bits) => f64::from_bits(*bits),
            Value::Text(s) => s.len() as f64,
        }
    }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn net_text(len: usize) -> *mut u16 {
    NET.with_borrow_mut(|n| {
        n.text.resize(len, 0);
        n.text.as_mut_ptr()
    })
}
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn net_string(index: usize) -> *const u16 {
    NET.with_borrow(|n| match &n.channels[index].received {
        Value::Text(s) => s.as_ptr(),
        _ => std::ptr::null(),
    })
}
#[cfg(any(target_arch = "wasm32", test))]
#[unsafe(no_mangle)]
pub extern "C" fn net_capture() -> usize {
    NET.with_borrow_mut(|n| {
        n.capture();
        n.image.len()
    })
}
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn net_image(words: usize) -> *mut u64 {
    NET.with_borrow_mut(|n| {
        n.image.resize(words, 0);
        n.image.as_mut_ptr()
    })
}
#[cfg(any(target_arch = "wasm32", test))]
#[unsafe(no_mangle)]
pub extern "C" fn net_restore() -> bool {
    NET.with_borrow_mut(|n| n.restore().is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variable_text_changes_survive_delay_and_restore_and_clear_on_disconnect() {
        let open = || {
            let mut net = Network::default();
            net.net_init(2);
            net.net_link(0, 1, 0., 3);
            net.net_link(0, 1, 20., 3);
            net
        };
        let labels = [&[0xd83d, 0xde80, 0, 0xd800][..], &[65], &[], &[66, 67]];
        let send = |net: &mut Network, tick: usize| {
            let text = labels[tick % labels.len()];
            net.set_text(text);
            net.net_sample(0, 3, 0.);
            net.net_sample(1, 3, 0.);
            net.net_advance(0.01);
            assert_eq!(net.received_text(0), text);
            let expected = tick
                .checked_sub(2)
                .map_or(&[][..], |i| labels[i % labels.len()]);
            assert_eq!(net.received_text(1), expected);
        };
        let mut net = open();
        for i in 0..12 {
            send(&mut net, i);
        }
        let mut restored = open();
        assert!(restored.restore_bytes(&net.snapshot()));
        for i in 12..24 {
            send(&mut net, i);
            send(&mut restored, i);
            assert_eq!(restored.snapshot(), net.snapshot());
        }
        net.net_action(1, 3);
        net.net_action(1, 4);
        net.net_advance(0.1);
        assert!(net.received_text(0).is_empty());
        for i in 0..5 {
            send(&mut net, i);
        }
    }

    #[test]
    fn checkpoint_preserves_delayed_edges_and_disconnect_discards_them() {
        net_init(2);
        net_link(0, 1, 20., 2);
        net_sample(0, 2, -0.);
        net_advance(0.01);
        net_sample(0, 2, f64::NAN);
        net_capture();
        for _ in 0..2 {
            net_restore();
            net_advance(0.01);
            net_sample(0, 2, f64::NAN);
            assert!(net_value(0).is_sign_negative());
            net_advance(0.01);
            net_sample(0, 2, 10.);
            assert!(net_value(0).is_nan());
            net_action(1, 3);
            net_action(1, 4);
            net_advance(0.03);
            net_sample(0, 2, 10.);
            assert_eq!(net_value(0), 0.);
        }
    }
}

//! Typed samples shared by breakpoints and project assertions. Only the requested
//! watch slots cross the boundary.
use std::rc::Rc;

// The native driver owns an Observer directly. Wasm forwards each scalar
// call to the single observer that belongs to its module instance.
macro_rules! observer_methods {
    ($(
        fn $name:ident(&mut $this:ident $(, $arg:ident: $kind:ty)* $(,)?) $(-> $result:ty)? $body:block
    )*) => {
        impl crate::Observer {
            $(pub fn $name(&mut $this $(, $arg: $kind)*) $(-> $result)? $body)*
        }
        $(
            #[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
            #[unsafe(no_mangle)]
            pub extern "C" fn $name($($arg: $kind),*) $(-> $result)? {
                crate::OBSERVER.with_borrow_mut(|state| state.$name($($arg),*))
            }
        )*
    };
}

mod checks;
mod conditions;
mod schedule;

const EPS: f64 = 1e-9;

#[derive(Clone, Default, PartialEq, Debug)]
enum Value {
    #[default]
    Missing,
    Bool(bool),
    Number(f64),
    Text(Rc<[u16]>),
}

impl Value {
    // A monitor can retain the previous value for edge detection. Reuse
    // only unshared storage, never a snapshot held by a running rule.
    fn store_text(&mut self, units: &[u16]) {
        if let Self::Text(text) = self {
            if text.as_ref() == units {
                return;
            }
            if text.len() == units.len()
                && let Some(dst) = Rc::get_mut(text)
            {
                dst.copy_from_slice(units);
                return;
            }
        }
        *self = Self::Text(units.into());
    }

    fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Number(a), Self::Number(b)) => {
                a.to_bits() == b.to_bits() || a.is_nan() && b.is_nan()
            }
            _ => self == other,
        }
    }

    // Watch values outside the safe integer range arrive as decimal text.
    // Keep the subtraction exact, including across the signed/unsigned boundary.
    fn wide(&self) -> Option<i128> {
        let Self::Text(text) = self else { return None };
        let negative = text.first() == Some(&45);
        let digits = &text[usize::from(negative)..];
        if digits.len() < 16 {
            return None;
        }
        let mut value = 0i128;
        for &c in digits {
            if !(48..=57).contains(&c) {
                return None;
            }
            value = value.checked_mul(10)?.checked_add((c - 48) as i128)?;
        }
        Some(if negative { -value } else { value })
    }

    fn difference(&self, rhs: &Self) -> Option<f64> {
        if let (Self::Number(a), Self::Number(b)) = (self, rhs) {
            return Some(a - b);
        }
        let parts = |v: &Self| match v {
            Self::Number(n) => Some((
                *n,
                (n.fract() == 0.0 && n.abs() < i128::MAX as f64).then_some(*n as i128),
            )),
            _ => v.wide().map(|n| (n as f64, Some(n))),
        };
        let (x, a) = parts(self)?;
        let (y, b) = parts(rhs)?;
        Some(
            a.zip(b)
                .and_then(|(a, b)| a.checked_sub(b))
                .map_or(x - y, |d| d as f64),
        )
    }
}

#[derive(Clone, Default)]
pub struct Observer {
    text: Vec<u16>,
    slots: Vec<Value>,
    conditions: conditions::Monitor,
    tests: checks::Tests,
    schedule: schedule::Schedule,
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
thread_local! { static OBSERVER: std::cell::RefCell<Observer> = Default::default(); }

observer_methods! {
    fn init(&mut self, count: usize) {
        self.slots.resize(count, Value::Missing);
    }

    fn write(&mut self, slot: usize, kind: u32, n: f64) {
        self.slots[slot] = match kind {
            1 => Value::Bool(n != 0.0),
            2 => Value::Number(n),
            3 => return self.slots[slot].store_text(&self.text),
            _ => Value::Missing,
        };
    }
}

impl Observer {
    pub fn write_text(&mut self, slot: usize, chars: &[u16]) {
        self.slots[slot].store_text(chars);
    }

    pub fn write_str(&mut self, slot: usize, text: &str) {
        self.text.clear();
        self.text.extend(text.encode_utf16());
        self.slots[slot].store_text(&self.text);
    }
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
#[unsafe(no_mangle)]
pub extern "C" fn text_buffer(len: usize) -> *mut u16 {
    OBSERVER.with_borrow_mut(|o| {
        o.text.resize(len, 0);
        o.text.as_mut_ptr()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monitors_keep_private_edges_and_preserve_utf16_history() {
        let mut monitor = Observer::default();
        let mut other = Observer::default();
        for observer in [&mut monitor, &mut other] {
            observer.init(1);
            observer.add_rule(usize::MAX, 2, 0, 0., 0., false, false);
        }
        let mut previous = [0xd83d, 0xde80, 0xd800];
        monitor.write_text(0, &previous);
        assert_eq!(monitor.monitor(0.), 0);
        previous[0] = 0;
        other.write_text(0, &previous);
        assert_eq!(other.monitor(0.5), 0);
        monitor.write_text(0, &previous);
        assert_eq!(monitor.monitor(1.), 1);
        assert_eq!(monitor.before_kind(0), 3);
        monitor.read_text(0, &mut previous);
        assert_eq!(previous, [0xd83d, 0xde80, 0xd800]);
        assert_eq!(other.monitor(1.), 0);
    }

    #[test]
    fn branch_resumes_test_state_on_borrowed_rows() {
        let mut first = Observer::default();
        let mut second = Observer::default();
        for observer in [&mut first, &mut second] {
            observer.init(2);
            observer.check(3, 0, 0, 1, 1, 0., 0., 0., 3., 0.1, 0.5);
            observer.write(0, 1, 1.);
            observer.write(1, 1, 1.);
        }
        first.sample(1.5);
        let mut rows = [0.; 13];
        first.read_results(f64::NAN, &mut rows);
        second.restore_rows(&rows);
        for observer in [&mut first, &mut second] {
            observer.write(0, 1, 0.);
            observer.sample(2.5);
        }
        first.read_results(3., &mut rows);
        let mut resumed = [0.; 13];
        second.read_results(3., &mut resumed);
        assert_eq!(rows.map(f64::to_bits), resumed.map(f64::to_bits));
    }
}

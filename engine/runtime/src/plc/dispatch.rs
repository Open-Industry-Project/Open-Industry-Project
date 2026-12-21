//! The bindings for one release and the dispatch of several controllers use
//! the same synchronous host boundary. External ports and compiled bodies
//! stay at the host. Decisions about order and fault isolation stay here.

#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(u32)]
pub enum Op {
    Bind = 1,
    Link = 2,
    Parameter = 3,
    Force = 4,
    Hold = 5,
    Body = 6,
    Network = 7,
    Running = 8,
    Controller = 9,
    Fault = 10,
    Publish = 11,
}

pub struct Scan {
    pub bound: bool,
    pub links: usize,
    pub parameters: usize,
    pub forces: usize,
    pub held: bool,
}

impl Scan {
    pub fn cycle(&self, release: bool, mut call: impl FnMut(Op, usize)) {
        if release {
            self.run(call);
        } else {
            self.force(&mut call);
        }
    }

    fn force(&self, call: &mut impl FnMut(Op, usize)) {
        for i in 0..self.forces {
            call(Op::Force, i);
        }
        if self.held {
            call(Op::Hold, 0);
        }
    }

    fn run(&self, mut call: impl FnMut(Op, usize)) {
        // Feedback observes the previous release even when several releases
        // share a field input image. A held value overrides both writers.
        if self.bound {
            call(Op::Bind, 0);
        } else {
            for i in 0..self.links {
                call(Op::Link, i);
            }
            for i in 0..self.parameters {
                call(Op::Parameter, i);
            }
        }
        self.force(&mut call);
        call(Op::Body, 0);
        self.force(&mut call);
    }
}

const MACHINE: u8 = 1;
const NETWORK_ONLY: u8 = 2;
const CHANGED: u32 = 1;
const PLC_FAULT: u32 = 2;
const HOST_ERROR: u32 = 3;

pub fn group(
    roles: &[u8],
    network: bool,
    initial: bool,
    mut dirty: bool,
    mut call: impl FnMut(Op, usize) -> u32,
) -> bool {
    // The first parts phase supplies the first input image.
    if initial {
        return !dirty || call(Op::Publish, 0) != HOST_ERROR;
    }
    // Advance all peer images before any controller publishes this step.
    if network && call(Op::Network, 0) == HOST_ERROR {
        return false;
    }
    for (i, &role) in roles.iter().enumerate() {
        if role == NETWORK_ONLY {
            continue;
        }
        if role == MACHINE {
            match call(Op::Running, i) {
                0 => continue,
                HOST_ERROR => return false,
                _ => {}
            }
        }
        match call(Op::Controller, i) {
            0 => {}
            CHANGED => dirty = true,
            PLC_FAULT if role == MACHINE => {
                // A faulted machine goes offline. A local program fault or
                // a host exception stops the step at the failing controller.
                if call(Op::Fault, i) == HOST_ERROR {
                    return false;
                }
                dirty = true;
            }
            _ => return false,
        }
    }
    !dirty || call(Op::Publish, 0) != HOST_ERROR
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm {
    use super::*;
    use std::cell::RefCell;

    #[link(wasm_import_module = "env")]
    unsafe extern "C" {
        fn phase(op: u32, index: f64, arg: f64) -> u32;
    }

    fn invoke(op: Op, index: usize) -> u32 {
        unsafe { phase(op as u32, index as f64, 0.) }
    }

    // No Rust state is borrowed across a scan. A positioned error can
    // unwind straight back to the caller, before any subsequent write.
    #[unsafe(no_mangle)]
    pub extern "C" fn plc_cycle(
        bound: bool,
        links: usize,
        parameters: usize,
        forces: usize,
        held: bool,
        release: bool,
    ) {
        let plan = Scan {
            bound,
            links,
            parameters,
            forces,
            held,
        };
        plan.cycle(release, |op, i| {
            invoke(op, i);
        });
    }

    thread_local! {
        static ROLES: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_members(count: usize) -> *mut u8 {
        ROLES.with_borrow_mut(|roles| {
            roles.resize(count, 0);
            roles.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_group(network: bool, initial: bool, dirty: bool) -> bool {
        ROLES.with_borrow(|roles| group(roles, network, initial, dirty, invoke))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Op::*;

    #[test]
    fn every_release_refreshes_feedback_then_parameters_and_forces() {
        for bound in [false, true] {
            let plan = Scan {
                bound,
                links: 2,
                parameters: 1,
                forces: 1,
                held: true,
            };
            let mut calls = vec![];
            plan.run(|op, i| calls.push((op, i)));
            let mut expected = if bound {
                vec![(Bind, 0)]
            } else {
                vec![(Link, 0), (Link, 1), (Parameter, 0)]
            };
            expected.extend([(Force, 0), (Hold, 0), (Body, 0), (Force, 0), (Hold, 0)]);
            assert_eq!(calls, expected);
        }
    }

    #[test]
    fn peers_see_the_same_boundary_when_a_machine_faults() {
        let mut calls = vec![];
        assert!(group(
            &[NETWORK_ONLY, MACHINE, MACHINE, 0],
            true,
            false,
            false,
            |op, i| {
                calls.push((op, i));
                match (op, i) {
                    (Running, 1) => 1,
                    (Controller, 1) => PLC_FAULT,
                    _ => 0,
                }
            }
        ));
        assert_eq!(
            calls,
            [
                (Network, 0),
                (Running, 1),
                (Controller, 1),
                (Fault, 1),
                (Running, 2),
                (Controller, 3),
                (Publish, 0)
            ]
        );
    }

    #[test]
    fn the_first_parts_phase_precedes_every_peer_and_local_release() {
        assert!(group(&[0, MACHINE], true, true, false, |_, _| panic!()));
        assert!(group(&[0, MACHINE], true, true, true, |op, _| {
            assert_eq!(op, Publish);
            0
        }));
    }

    #[test]
    fn a_local_fault_aborts_before_the_next_controller_or_publication() {
        let mut calls = vec![];
        assert!(!group(&[0, 0], false, false, true, |op, i| {
            calls.push((op, i));
            PLC_FAULT
        }));
        assert_eq!(calls, [(Controller, 0)]);
    }
}

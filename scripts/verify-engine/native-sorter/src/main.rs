//! Time an isolated sorter logic edit on native Rust. The VM receives a
//! pre-existing tag layout. No project, physics world, or editor is started.
use oip_signals::{devices::Plan, reload};
use serde_json::Value;
use std::{collections::HashMap, io, time::Instant};

const N: usize = 10_000;
const LANE: usize = 0;
const RESET: usize = 1;
const DIVERT: usize = 2 * N + 2;
const LOGIC: u8 = 13;
const MIGRATE_LOGIC: u32 = 4;

struct Bus {
    names: HashMap<String, usize>,
    values: Vec<f64>,
}

impl Bus {
    fn new() -> Self {
        let mut names = HashMap::from([("Lane".into(), LANE), ("Reset".into(), RESET)]);
        for (base, label) in ["Eye", "Block", "Divert"].into_iter().enumerate() {
            for i in 0..N {
                names.insert(format!("{label}[{i}]"), 2 + base * N + i);
            }
        }
        let mut values = vec![0.; names.len()];
        values[2..N + 2].fill(1.);
        Self { names, values }
    }

    fn check(&self, offset: usize) {
        for (i, value) in self.values[DIVERT..].iter().enumerate() {
            assert_eq!(*value, f64::from(i == offset || i == N - 1), "Divert[{i}]");
        }
    }
}

#[derive(Default)]
struct Sorter {
    declaration: Value,
    inputs: Vec<usize>,
    outputs: Vec<usize>,
    plan: Plan,
}

fn list<'a>(obj: &'a Value, key: &str) -> &'a [Value] {
    obj[key].as_array().unwrap()
}

impl Sorter {
    fn bind(&mut self, def: &Value, bus: &Bus) {
        let params: Value = def["params"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v["default"].clone()))
            .collect();
        let ops = oip_components::bind(def, &params).unwrap();
        assert_eq!(ops.len(), 1);
        let op = &ops[0];
        assert_eq!(op["kind"], "logic");
        let slots = |key| {
            list(op, key)
                .iter()
                .map(|port| bus.names[port["tag"].as_str().unwrap()])
                .collect()
        };
        self.inputs = slots("inputs");
        self.outputs = slots("outputs");
        assert_eq!(self.inputs.len(), 2 * N + 2);
        assert_eq!(self.outputs.len(), N);
    }

    // For this fixture all parameters are tags. A match on the compact
    // declarations lets the placement keep its 30,002 resolved slots.
    fn compatible(&self, def: &Value) -> bool {
        let old = &self.declaration;
        old["params"] == def["params"]
            && ["kind", "name", "inputs", "outputs", "fields", "modes"]
                .iter()
                .all(|k| old["program"][k] == def["program"][k])
    }

    fn edit(&mut self, source: &str, bus: &mut Bus, reuse: bool, offset: usize) -> [f64; 7] {
        let start = Instant::now();
        let def = oip_script::compile_value(source);
        assert!(def.get("error").is_none(), "{}", def["error"]);
        let compiled = Instant::now();
        // With no value parameter substitutions, the compiler's registers
        // and instructions are already the ones passed to Plan::bind_logic.
        assert!(list(&def, "bindings").is_empty() && def.get("components").is_none());
        let program = &def["program"];
        let fields = list(program, "fields");
        assert_eq!(fields.len(), N);
        assert!(list(program, "modes").is_empty());
        if reuse {
            assert!(self.compatible(&def), "fixture changed its interface");
        } else {
            self.bind(&def, bus);
        }
        let bound = Instant::now();
        let mut state = vec![0.; N];
        if !self.declaration.is_null() {
            assert!(self.plan.logic_state(0, &mut state));
            // The fast path already checked identical typed fields in order.
            if !reuse {
                let before = list(&self.declaration["program"], "fields");
                let mut names = HashMap::from([("machine", 1)]);
                let mut data = Vec::with_capacity(4 + 4 * N);
                data.extend([N as f64, N as f64, 0., 0.]);
                for field in before.iter().chain(fields) {
                    let next = names.len() + 1;
                    data.push(*names.entry(field.as_str().unwrap()).or_insert(next) as f64);
                }
                data.extend_from_slice(&state);
                data.extend(
                    list(program, "registers")[..N]
                        .iter()
                        .map(|v| v.as_f64().unwrap()),
                );
                assert_eq!(reload::plan(MIGRATE_LOGIC, &mut data), N as i32);
                state.copy_from_slice(&data[4 + 3 * N..]);
            }
        }
        let migrated = Instant::now();
        let registers = list(program, "registers");
        let code = list(program, "code");
        let mut image = Vec::with_capacity(2 + registers.len() + code.len());
        image.extend([N as f64, registers.len() as f64]);
        image.extend(registers.iter().chain(code).map(|v| v.as_f64().unwrap()));
        if !self.declaration.is_null() {
            image[2..N + 2].copy_from_slice(&state);
        }
        self.plan.component_bind(0, LOGIC, false, 0., 0., 0., 0.);
        assert!(
            self.plan
                .bind_logic(0, &image, self.inputs.len(), self.outputs.len())
        );
        self.declaration = def;
        drop(image);
        drop(state);
        let installed = Instant::now();
        self.step(bus);
        let stepped = Instant::now();
        if offset > 0 {
            bus.check(offset);
        }
        let end = Instant::now();
        [
            compiled - start,
            bound - compiled,
            migrated - bound,
            installed - migrated,
            stepped - installed,
            end - stepped,
            end - start,
        ]
        .map(|d| d.as_secs_f64() * 1e3)
    }

    fn step(&mut self, bus: &mut Bus) {
        for (dst, &slot) in self
            .plan
            .logic_inputs(0)
            .unwrap()
            .iter_mut()
            .zip(&self.inputs)
        {
            *dst = bus.values[slot];
        }
        self.plan.logic_step(0, 0.01).unwrap();
        for (src, &slot) in self
            .plan
            .logic_outputs(0)
            .unwrap()
            .iter()
            .zip(&self.outputs)
        {
            bus.values[slot] = *src;
        }
    }
}

fn main() {
    let sources: Vec<String> = serde_json::from_reader(io::stdin().lock()).unwrap();
    assert!((2..N).contains(&sources.len()));
    let mut bus = Bus::new();
    let mut sorters = [Sorter::default(), Sorter::default()];
    for sorter in &mut sorters {
        sorter.edit(&sources[0], &mut bus, false, 0);
    }
    for (offset, source) in sources.iter().enumerate().skip(1) {
        for arm in [offset % 2, 1 - offset % 2] {
            let sorter = &mut sorters[arm];
            // The previous program still adds offset - 1. Retain its last
            // latch across the edit and require a second, newly selected one.
            bus.values[RESET] = 1.;
            sorter.step(&mut bus);
            bus.values[RESET] = 0.;
            bus.values[LANE] = (N - offset) as f64;
            sorter.step(&mut bus);
            bus.check(N - 1);
            bus.values[LANE] = 0.;
            bus.values[DIVERT..].fill(f64::NAN);
            let ms = sorter.edit(source, &mut bus, arm == 1, offset);
            println!("[{arm},{offset},{ms:?}]");
        }
    }
}

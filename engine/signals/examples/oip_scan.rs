//! Native half of scripts/bench-oip-script.mjs. Feed the exact same bound
//! image and input changes to both targets. Exclude setup and result checking.
use oip_signals::devices::Plan;
use std::{
    alloc::{GlobalAlloc, Layout, System},
    hint::black_box,
    io::Read,
    sync::atomic::{AtomicUsize, Ordering::Relaxed},
    time::Instant,
};

struct Count;
static ALLOCATIONS: AtomicUsize = AtomicUsize::new(0);

#[global_allocator]
static ALLOCATOR: Count = Count;

// Forward each request to the system allocator with its original layout.
// The counter does not allocate and cannot re-enter the allocator.
unsafe impl GlobalAlloc for Count {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.fetch_add(1, Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

const PRESENCE: u8 = 1;
const LOGIC: u8 = 13;
const WIDTH: usize = 10;

fn main() {
    let args = std::env::args()
        .skip(1)
        .map(|v| v.parse::<usize>().unwrap())
        .collect::<Vec<_>>();
    let &[rows, ports, steps, repeats] = args.as_slice() else {
        panic!("Run node scripts/bench-oip-script.mjs");
    };
    let sensor = ports == 0;
    let mut input = Vec::new();
    std::io::stdin().read_to_end(&mut input).unwrap();
    let (words, tail) = input.as_chunks::<8>();
    assert!(tail.is_empty(), "Incomplete instruction image");
    let image: Vec<_> = words.iter().copied().map(f64::from_le_bytes).collect();
    let mut plan = Plan::default();
    let mut batch = vec![0.; rows * WIDTH];
    for row in 0..rows {
        batch[row * WIDTH] = row as f64;
        batch[row * WIDTH + 1] = 1.;
        plan.component_bind(
            row,
            if sensor { PRESENCE } else { LOGIC },
            false,
            2.,
            0.,
            0.,
            0.,
        );
        if !sensor {
            assert!(plan.bind_logic(row, &image, ports, ports));
            for (i, slot) in plan.logic_inputs(row).unwrap().iter_mut().enumerate() {
                *slot = f64::from((i + row) % 3 == 0);
            }
        }
    }
    let mut ns = vec![0.; repeats];
    let mut hashes = vec![0_u32; repeats];
    for pass in 0..=repeats {
        let allocations = ALLOCATIONS.load(Relaxed);
        let start = Instant::now();
        for step in 0..steps {
            if sensor {
                for (row, d) in batch.as_chunks_mut::<WIDTH>().0.iter_mut().enumerate() {
                    d[1] = 1.;
                    d[2] = -1.;
                    d[4] = ((step + row) & 1) as f64;
                    d[5] = 0.25;
                    d[6] = 1.;
                }
            } else {
                // Flip the last channel every tick, including the highest array index.
                plan.logic_inputs(rows - 1).unwrap()[ports - 1] = (step & 1) as f64;
            }
            assert!(plan.execute(black_box(&mut batch), rows, 1. / 60.));
        }
        let elapsed = start.elapsed();
        assert_eq!(ALLOCATIONS.load(Relaxed), allocations, "scan allocated");
        if pass == 0 {
            continue;
        }
        let mut hash = 0_u32;
        for row in 0..rows {
            let cells = if sensor {
                &batch[row * WIDTH + 1..row * WIDTH + 2]
            } else {
                plan.logic_outputs(row).unwrap()
            };
            for value in cells {
                hash = hash.wrapping_mul(16777619) ^ (*value as u32);
            }
        }
        hashes[pass - 1] = hash;
        ns[pass - 1] = elapsed.as_secs_f64() * 1e9 / steps as f64;
    }
    println!("{{\"timings\":{ns:?},\"hashes\":{hashes:?}}}");
}

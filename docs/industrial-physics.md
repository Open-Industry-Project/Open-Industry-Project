# Industrial rigid body solver

The [factory world](../engine/contact/src/lib.rs) used by Play and headless
tests owns the bodies, contacts, joints, conveyors, soft shells and pose
samples. The [compatibility record](physics-migration.md) describes guided
conveyor transport, mixed layouts, recording and historical references.
The editor exposes one simulation. No project setting selects the solver.

## What the palletizer measures

The [palletizer benchmark](../scripts/bench-factory/pallet.bench.ts) samples 10,800
physics ticks at 120 Hz. It runs the project's PLC, parts, sensors, flow and
checks, retaining 2,701 visualization frames. Its layer error is horizontal
distance **at pickup**, relative to the layer pattern on the forming deck.
Final placement uses the inverse pallet rotation at 90 seconds and the authored
stack pattern, including the 13 mm load offset. Mixing the two frames of
reference obscures which mechanism moved a case.

In an earlier Rapier experiment the largest error in the 65 Hz contact build was already present
when the first layer was picked. The two front cases closed their gap before
the second row arrived. On tick 2,856 the second case's X velocity changed
from -0.004 to -0.272 m/s while the incoming row moved along Z at 1 m/s.
Two incoming cases contacted it off centre against a stationary rail. The deck
was still sliding beneath it. The gap between the front cases rose from about
8 to 36 mm in 0.3 s. The lead case returned to the stop. The second did not
fully catch up. The gripper then carried that error almost unchanged. This
does not establish that 15 mm is a physical lower bound.

| Same project | Worst at pickup | Worst after 90 s | Mean after 90 s | Worst height error | Cases stacked |
| --- | ---: | ---: | ---: | ---: | ---: |
| Archived OIP Jolt 1.1.1-oip.24 | 15.0 mm | 14.9 mm | 14.7 mm | 0.1 mm | 15 |
| Rapier contacts on every carton | 33.0 mm | 32.8 mm | 18.2 mm | 0.5 mm | 15 |
| Rapier with OIP transport | 48.9 mm | 48.7 mm | 20.8 mm | 0.5 mm | 15 |

Changing only the friction law is risky. Removing the local slip correction
increased maximum pickup error to 52.3 mm. Rapier's simplified friction model
with central friction and separate twist resistance produced zero completed
layers in this comparison. Counting the twelve project checks alone missed
that failure. The benchmark also requires three layers of five with the right
orientations and fifteen unique cases still on the pallet.

A 250 microsecond sampling profile of the 65 Hz Wasm build attributed 48.7%
of samples to the Rust contact step, 33.2% to island preparation and velocity
constraints, 10.1% to collision detection and 3.7% to local transport. The
latter three are included in the contact step. These are sampled stacks
across the whole run including setup, with optimized Wasm and symbols.
The first tick had 237 awake dynamic bodies and 5,950 active solver points.
Many authored loads on shelving settled during the first second. The
five-case transfer had six awake dynamic bodies, 16 active manifolds and 64
points at tick 2,857. A fast steady-state solver also needs a strategy for
startup, disturbance and long chains of contact.

## Palletizer results with the industrial solver

The measurements below isolate the body store and solver migration. They
precede the shared parcel surface and drive write tracking. The host was
a Ryzen 7 PRO 8840HS with Node 24.13. Four builds ran on the same project,
factory clock, PLC period, materials and machine program. The two Rapier
controls used a 75 Hz contact frequency. Each result is the median of six
runs after warmup, including the median of the per-run percentiles.
The project checker reads synchronous cargo samples.

| Configuration | Mean step ms | p95 ms | p99 ms | Solver ms | Wasm MiB | Real time | Pickup mm | Final mm |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Rapier general contacts | 0.600 | 1.030 | 1.724 | 0.402 | 11.56 | 13.9x | 41.9 | 41.6 |
| Rapier with OIP transport | 0.616 | 1.039 | 1.829 | 0.405 | 11.69 | 13.5x | 44.0 | 43.7 |
| OIP general contacts | 0.305 | 0.714 | 1.164 | 0.151 | 5.06 | 27.4x | 15.0 | 15.0 |
| OIP with transport | 0.345 | 0.786 | 1.468 | 0.170 | 5.06 | 24.2x | 15.0 | 14.9 |

With transport enabled, the mean step fell 44% and the solver fell 58%.
All runs passed twelve checks and stacked fifteen cases. OIP's mean final
horizontal error was 14.56 mm and its worst height error was 0.14 mm.
The solver averaged 4.17 groups, 25.42 contact patches and 179.45 patch
solves per tick. On average 0.35 groups per tick reached the iteration
limit. The maximum was 48. The pressure accelerator accepted 0.24 updates
per tick. This scene has few eligible riders. The extra transport checks
cost more than they saved here. The factory benchmark covers long runs
of supported loads and accumulation under power.

These builds precede the conjugate search, the authored bearing edges and the
slip rule described below. With all three, the same project stacks fifteen
cases with a worst error of 17.1 mm at pickup and 14.0 mm after 90 seconds. It
averages 203.0 patch solves per tick. Its step time has not been measured on
an idle machine.

### Historical Jolt comparison

A separate comparison rotated and reversed five configurations in one
process. All requested full frame output. Jolt used the archived
1.1.1-oip.24 simulation host with the same project and sampling callbacks.
One warm and four measured cycles per configuration reproduced each
configuration's own trajectory hash. Both Jolt modes agreed with each
other. CPU includes process work outside the measured steps. One core is
100%. Linear memory measures allocated Wasm pages. Process RSS includes
all five instances, worker pools and retained traces.

| Configuration | Mean step ms | p95 ms | p99 ms | Solver ms | CPU | Wasm MiB | Mean step range ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Jolt single | 0.209 | 0.373 | 0.717 | 0.087 | 107% | 128 | 0.199 to 0.255 |
| Jolt eight | 0.289 | 0.468 | 0.700 | 0.114 | 170% | 128 | 0.260 to 0.303 |
| Rapier general contacts | 0.487 | 0.785 | 1.284 | 0.350 | 102% | 11.56 | 0.477 to 0.592 |
| Rapier with OIP transport | 0.512 | 0.851 | 1.383 | 0.359 | 103% | 11.69 | 0.465 to 0.547 |
| OIP with transport | 0.281 | 0.683 | 1.125 | 0.155 | 104% | 5.06 | 0.253 to 0.300 |

Single-threaded Jolt was faster in all four comparisons. OIP and threaded
Jolt had overlapping ranges. Both Jolt configurations had shorter p99
steps. Worst final horizontal errors were 14.86 mm with Jolt and 14.89 mm
with OIP. Cycle times, arrivals and flow facts differ between models.

### Shared motion and contact world

A separate run measured the worker's Rust module in Node after the sensor
grid, joined loads, driven solids and frame reader started sharing motion.
Each row gives medians from six cycles. Compare rows within this table.
CPU and GPU power varied substantially between measurement sessions.

| Contact work | Mean step ms | p95 ms | p99 ms | Solver ms | PLC ms | Real time | Max final error |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Play | 0.704 | 1.639 | 2.532 | 0.334 | 0.063 | 11.84x | 14.89 mm |
| General contact control | 0.650 | 1.515 | 2.348 | 0.304 | 0.057 | 12.81x | 15.03 mm |

Both instances used 5.06 MiB of linear memory. Each repeated its own
2,701-frame digest. The control took less time for this cycle. The benefit
of coasting depends on how many products can stay on a powered surface
undisturbed. The [browser measurement](world-motion.md) includes display
and publication on independently scheduled clocks.

## How to reproduce the measurement

`npm run bench-industrial` verifies the linked simulation module and binds
the demo as a self-contained project. The Rust project test runner checks
the twelve acceptance conditions. A second instance steps through the same
inputs and collects solver counters. The next six instances measure the run.
Set `PALLET_REPS` to a positive integer to change the number of measured runs.

Every instance must reach the test runner's final world hash, PLC hash and
scan count. Each measured run must also reproduce the sampled trajectory
of the instrumented instance. The digest covers 2,701 binary cargo frames
and 90 one-second inspections. [Layer measurements](../scripts/lib/palletMeasurement.ts)
follow the fifteen cases by ID and check three layers of five, three turned
cases in each and the position and orientation of each case on the moving
pallet. The middle layer on the forming deck is rotated half a turn.

Step timing includes the fixed-step call into WebAssembly. The solver and
PLC columns come from the Rust engine's cumulative clocks. Reading the
counters, sampling frames and checking the trajectory happen outside the
timed step. CPU covers the full loop. RSS measures the process.

- `npm run bench-industrial -- test` runs the simulation suite against the
  installed module. A following Vitest filter selects specific tests.
- `npm run bench-industrial -- verify` runs native unit tests, builds the
  native trace tool and compares native and WebAssembly motion, including
  moving machinery and deformable parcels.
- `npm run bench-industrial -- factory` runs the same generated factory,
  warmup, scans, body counts, publication and motion checks as
  `npm run bench-factory`. Set `FACTORY_PARTS=10000` for the 2,500-carton
  plant. `FACTORY_GENERAL=1` disables local transport for the control.
- The reports are `.bench-sim/palletizer.jsonl`,
  `.bench-sim/palletizer-work.jsonl` and `.bench-sim/factory.jsonl`.
  Timings under contention can change by more than a factor of two.
  Compare alternating runs on the same machine.

## Contact model

The [rigid solver](../engine/rigid/src/lib.rs) uses SI units, single precision
and deterministic scalar math. The [contact step](../engine/contact/src/industrial.rs)
reads [OIP body and surface storage](../engine/contact/src/storage.rs),
assembles active groups and writes velocities and poses back to those bodies.
OIP integrates each body once per interval. It owns the contact law, joint
solver, sleeping, swept motion, deck transport, query selection and wake rules.
Parry supplies shape representations, mass properties, a bounding volume
hierarchy, casts and general contact geometry. No GPU is required.

- The broad phase bounds both ends of a moving pair. The velocity of a
  prescribed tool comes from its pose change. A free load travels at the
  mean of its initial and final velocity under constant gravity. A load
  gripped by its support uses the solved velocity. Recovery for existing
  overlap changes the pose only.
- A slipping load also travels at the mean of its initial and final
  velocity. The final velocity alone stops a slide of 2 m/s about 17 mm
  short at 60 Hz. Loads gripped to a slipping one share its motion, so a
  stack does not creep while its base slides. A gripped contact holds the
  speed of its surface, so an unsettled solve does not creep at rest. The
  transport planner and the guided lanes use the same rule. A group struck
  in this step keeps the solved velocity, as does one with joints. In a
  guided lane's pile, only a carton that touches no other uses the rule.
- Flat contacts between compound pieces can transmit one resultant over
  their convex support polygon. Only actual contacts enter the polygon.
  An empty fork opening carries no load. The normal solver has three
  coordinates per patch, one normal impulse and two moments. It checks
  that the pressure centre stays inside the face and that no sample has
  inward motion beyond its target. A load can balance on a corner or edge.
  A line cannot support pitch. Repeated points do not enlarge the face.
- The geometric centre integrates area over the hull. During sliding, a
  tangential impulse acts through the **pressure centre**, which may differ
  from the geometric centre even on a flat sheet. The solver shifts the
  effective mass and slip velocity there and translates the resulting
  moment back. Sliding and residual twist share a Coulomb limit. On a
  narrow pop-up chain deck, applying traction through the geometric centre
  alone introduced yaw before the back row hit the front row.
- Bearing between two flat boxes reaches their authored edges. The rounded
  collision edge only lets a carton ride over a lip of up to 3 mm at a
  joint. A higher ledge on equipment stops the carton at its square edge,
  at any approach angle. A fast or tall carton can still tip over such a
  stop. Two loose loads meet with rounded edges. Mass
  and inertia also come from the authored solid. Using the inset core for
  either makes a tall carton tip too early and turn too easily.
- Friction against spin acts at the mean distance from the centre under even
  pressure. The transport planner uses the same lever arm.
- An impact with restitution closes its gap in the current step and leaves at
  the rebound speed. The impact speed excludes the gravity added after the
  instant of contact, so a bounce has the same height at every tick rate.
- A drum, can or ball on its round side has rolling resistance. The
  coefficient of 0.015 is our choice for packaged goods, not a measurement.
- A pusher or a fast load can close several gaps in a row within one step.
  Each load ahead is searched as far as the one behind it could drive it.
- Independent dynamic groups share neither an iteration budget nor a
  sleep decision. A common fixed floor does not connect them. Cached
  reactions are keyed by collider and piece, checked against the current
  body generations and contact geometry. A carton crossing a seam shares
  its warm pressure by overlap area even while another carton pushes it.
  Sleeping groups retain their contact and impulse reports. Editing a
  support wakes affected loads independently of any intervening query.

## Deformable cargo

Each parcel has a body in the factory and a deformable surface in the same
contact step. The [elastic solve](../engine/contact/src/parcel/elastic.rs)
updates stretch, shear and enclosed volume constraints. Repeated products
share immutable rest coordinates, faces and constraint order. Four parcels
can solve the same constraint simultaneously without changing the order of
constraints on any one parcel. Contacts between parcels still use their
individual coordinates. Only enabled parcels receive results. The browser
build uses standard WebAssembly SIMD128 for this work.

On a 500-part production line with eight soft parcels and 92 rigid cases,
the same PLC, body poses and vertex samples produced these costs in Node.
The comparison alternated implementations on the same tick at 60 Hz.
Each value is the median of three runs of 180 steps after 60 warmup steps.
The total includes publication. The last column counts committed Wasm pages
expressed in MiB, separate from the JavaScript heap.

| Parcel constraints | Physics ms | Step ms | Step p99 ms | Wasm MiB |
| --- | ---: | ---: | ---: | ---: |
| Individual parcels | 7.785 | 8.426 | 11.572 | 1.625 |
| Individual parcels with hardware square root | 4.722 | 5.338 | 7.468 | 1.625 |
| Four parcels per batch with shared geometry | 2.171 | 2.677 | 4.138 | 1.438 |

Batches share the constraint indices. Rest lengths and masses can differ
by parcel. For a mix of parcel sizes on the same line, allowing compatible
sizes to share a batch reduced the median physics step from 5.022 to
2.288 ms and the whole step from 5.639 to 2.868 ms. The Wasm heap fell
from 1.750 to 1.500 MiB. This comparison used three runs of 120 measured
steps. A single parcel still leaves three lanes unused.

Five additional traces at 60, 90, 120 and 240 Hz compared pose
and surface bytes on each of 600 samples, including grip changes, mixed
sizes, compaction and heap growth. All matched the individual solver.

## What transfers from NeDO

[NeDO](https://zhoujingyu.com/nedo/) optimizes an implicit deformable step
iteratively, keeping numerical contact safeguards in the loop. The
[paper](https://zhoujingyu.com/nedo.pdf) uses the history of earlier
updates and group-level scaling. The [experimental Newton extension](https://github.com/newton-physics/newton-neural/pull/8)
also proposes a rigid optimizer. Its implementation uses GPU kernels and
trained weights. The cloth results do not measure OIP's tiny contact
islands, conveyor commands or deterministic branch replay.

OIP uses a numerical variant of the update idea. After each local sweep the
solver takes the change in every patch of a connected group as a search
direction. It removes the part that repeats the previous direction, then
finds the length that minimizes the work of the whole group. This is a
nonsmooth conjugate gradient step with an exact line search. It carries a
load down a stack in a few sweeps, where local sweeps alone move it one
body at a time. Groups with joints or one moving body use local sweeps only.
So does a load on supports that tilt differently, such as a carton crossing a
grade change. Friction can wedge it between them, and a long step finds the
wedge. The [seam tests](../src/sim/seamRide.test.ts) check these crossings.
No network, training set, GPU dispatch or new download is required.

The next sweep rechecks unilateral contact, friction and tipping. A load
jammed between a floor and a wall couples friction to pressure, which the
quadratic model leaves out. The solver follows a direction only while the
residual falls. Otherwise it runs a plain sweep and starts again. The second
half of the budget has plain sweeps only. A long row pushed slightly askew can
jam so that the directions never settle, and the last one could throw a carton.

The solver stops on the change in the last sweep. That includes excess
pressure on surfaces that are parting. Closing speed alone misses it, and
the excess throws a resting stack upwards. A group that uses the search may
take up to 16 blocks of 12 sweeps, and any other group up to four. A 3,000 kg
load on a 20 kg pallet sinks into a roller deck if it stops after four.
The cap bounds cost but does not prove convergence.
The work report distinguishes groups at the limit, additional sweeps and
accepted directions.

The roller test removes the broad supporting face. A 20 kg base transmits
an 8,000 kg load in either contact order within twelve sweeps. The test
checks load, angular speed and vertical drift.

## Invariants

- A support reaction can only push. Its centre of pressure must stay
  inside the supporting face. An unloading face can reduce to an edge
  or a point. An aggregate must retain the ability to tip.
- The active rows preserve stable body identities. Edits, removals,
  layer changes and teleports invalidate affected pairs. Kinematic
  velocities derive from the commanded pose change.
- Transport preserves both velocities, sensor visibility, impulse
  accounting and product identity across handoffs. A changed adjacent
  deck invalidates clear travel at a seam. Each commanded slot has one
  write flag in the physics heap. The planner checks those flags before
  reusing clear space or accepting an unchanged queue.
- Native and Wasm traces cover moving machinery, queues, free motion
  and deformable cargo. A repeatable trajectory is necessary alongside
  independent placement, energy, support, penetration and timing checks.

## Reference implementations and literature

- [Jolt 5.7.0](https://github.com/jrouwe/JoltPhysics/tree/v5.7.0/Jolt/Physics)
  uses separate broad phase layers, trees with four-way traversal, cached
  pairs and reduced manifolds. Its [contact implementation](https://github.com/jrouwe/JoltPhysics/blob/v5.7.0/Jolt/Physics/Constraints/ContactConstraintManager.cpp)
  applies friction near the centre of a patch and limits angular resistance
  by the normal loads and their distances to that centre. It separates
  velocity and position passes, warm starts by matching nearby points, and
  uses both speculative contacts and linear casts. The job system can split
  large islands. Sorted constraints, deterministic math and bounded point
  motion for sleeping matter to replay. The archived OIP build adds surface
  rules, assembly handling and a 5 mm penetration tolerance. It is an isolated
  migration reference under the MIT license.
- [Rapier's pipeline](https://docs.rs/crate/rapier3d/0.36.1/source/src/pipeline/physics_pipeline/solve.rs)
  uses a BVH, persistent narrow-phase pairs and a maintained graph of
  solver contacts. Its [staged solver](https://docs.rs/crate/rapier3d/0.36.1/source/src/dynamics/solver/staged_island_solver/)
  groups substeps, batches constraints by color and applies warm starts and
  stabilization. Dynamic contacts can carry different tangent velocities at
  each point. Motion clamping handles fast bodies. OIP uses enhanced determinism,
  four base substeps and two internal projected Gauss-Seidel passes. Thin and
  compound loads request extra substeps. Rapier and Parry are Apache-2.0
  dependencies. No fork or private API is required for the reference.
- [Catto on temporal coherence](https://box2d.org/files/ErinCatto_IterativeDynamics_GDC2005.pdf)
  and [Solver2D](https://box2d.org/posts/2024/02/solver2d/) motivate testing
  accumulated impulses and substeps against a block solve. The
  [stacking study by Guendelman, Bridson and Fedkiw](https://www-graphics.stanford.edu/papers/rigid_bodies-sig03/)
  motivates ordered support propagation. Treating the lower level as fixed
  requires special scrutiny for moving pallets, impacts and load cells.
  [Baraff's contact formulation](https://www.cs.cmu.edu/~baraff/papers/sig89.pdf)
  motivates a complementarity check on every candidate support region.

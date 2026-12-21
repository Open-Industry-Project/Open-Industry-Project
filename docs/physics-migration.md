# Rust physics and compatibility

The browser, Windows desktop app and project tests share the [same fixed step](unified-engine.md#one-fixed-step)
and [automatic physics plan](unified-engine.md#project-physics). Compatible
conveyor layouts start with [guided motion](guided-physics.md). When a
machine, edit or interaction needs general contacts, the worker transfers
the current state and continues the run.

The [contact world](../engine/contact/) owns bodies, motion, material response,
mechanical constraints, contacts and spatial queries. Its [rigid solver](../engine/rigid/)
runs in native builds and WebAssembly. Parry 0.31.1 with enhanced determinism
supplies shapes, mass properties, a bounding volume hierarchy (BVH), casts
and general collision geometry. The [historical comparisons](#historical-comparisons)
include archived Rapier measurements.

The [linked world](unified-engine.md#browser-worker-selection) includes both
solvers in a single Wasm module. The script worker can defer loading
the [contact module](../src/sim/contactLoader.ts) while a guided line runs.
The [script-capable project runner](../src/sim/projectPhysics.ts) loads it
during setup so a test can step synchronously. In the archived size comparison,
the standalone contact module measured 1,202,568 bytes, or 342,521 bytes
with quality 11 Brotli. The archived Rapier module measured 2,351,909
and 662,008 bytes respectively. These are artifact sizes. The runtime heap depends on the project and its
highest simultaneous body and contact counts.

The [Windows desktop app](native-desktop.md#simulation-and-plc-execution) links
the [conveyor solver](../engine/guided/),
[layout compiler](../engine/guided-layout/), [cargo operations](../engine/world/src/)
and [contact world](../engine/contact/) directly into the Rust worker.
The [headless check](native-desktop.md#verification) compares the
palletizer's world and PLC hashes with Wasm. The [guided test](../apps/native/headless/guided.test.mjs)
checks live edits and recording checkpoints on Jam Detection.

## Integration and regression checks

| Area | Integration | Checks |
| --- | --- | --- |
| World and workers | contactWorld, physicsStep, world, worker startup, thread hints and worker client | world tests, Play, step, pause, Stop, restart |
| Body lifetime | bodyFactory, partBodies, cargoRegistry, layer masks, motion, holds and pilot capsule | live scene edits, pinned, held, adopted and released cargo |
| Drives and rig motion | conveyorFacets, conveyorSeams, deckDrive, rigConveyors, rigDriver and kinematicTargets | handoff, curve, spur, incline, flex, AGV, plow and palletizing |
| Readers | body snapshots, wake bounds, nativeGrid, nativeSensors, cargoContacts, drivenContacts and loadCells | beams, curtains, zones, stalls, load measurement and flow |
| Parcels | softParcel, parcelBodies, parcelTransport and surface reads | compression, rebound, coupling, sensors, seek |
| Execution | simulation engine, lineTransfer, projectPhysics, projectTestKit, trials and all CLI factories | project tests, Jam Detection and the 90-second demo |
| Recovery | Rust review cursor, physics checkpoints, run logs and replay worker | world and controller hashes, branch continuation, visual playback |
| Distribution | npm manifest, lock, vendor sources, licensing, Vite worker assets, service worker, headers, package builder | clean build, bundle inventory, packaged runner and desktop launch |
| Reference cases | [project tests](../examples/projects/), [palletizer](../engine/world/src/guided_scene/tests/palletizer.rs), [conveyor fixtures](../scripts/verify-world-conveyors.mjs) | compare placements, solver choice, checkpoints and cargo behavior |

The palletizing comparison uses the shipped test, all twelve checks, the pickup
orientation and position of each layer, and the fifteen distinct slots on the
departing pallet. A matching PLC verdict alone cannot establish this result.

## Physics ownership

OIP owns the [body and surface registries](../engine/contact/src/registry.rs).
A body holds its current and commanded poses, mass, velocities, sleep state,
layered collision pieces and optional published motion row. A bit set visits
mobile bodies in slot order. A stationary machine link joins that set on its
first command. The high bits of a body ID distinguish recycled slots. A
separate generation on a surface protects contacts from stale geometry.

The worker uses the same Factory as native callers. The renderer consumes
[motion rows](world-motion.md) by borrowing the native sample or binding
the immutable pose columns published by the worker. Rendering and recording
do not advance the world.

A registered product can use analytical support for one tick or participate
in a general contact island. Direct contacts use the actual faces. The belt
beneath a stack is the reference plane for the upper cartons too, but only
the bottom carton touches the belt. A projection outside the initially
checked area requires a second sweep or a return to general contact.
The planner tests the start and end of support,
available friction, the centre of pressure and the swept neighbourhood
before applying any plans. A plan moves the existing body once. Losing
support, encountering an obstacle, picking up a product or applying an
impulse releases that body with its linear and angular velocity. Nearby
sensors see the same identifier. Mixed surface commands use distributed
traction only where the footprint spans different speeds. The pressure
gradient transfers load during acceleration. A compound load or a product
at risk of tipping uses the general solver.

A carton placed flat at rest on a stationary level deck stays at rest
while the support and sweep checks hold. A settling impulse could clear
a beam tangent to the front face and start a discharge timer. Sleeping
cargo on a stopped surface wakes when the drive or support changes. A
queue held against a powered belt can sleep in the solver while still
reporting traction to the application.

Passive loads made of aligned boxes with a plate covering the top use a
shared compound shape. The solver can then group parallel contacts between
two loads. A pallet in the middle of the demo stack has two adjacent
pallet pairs instead of 80 pairs of individual boards and blocks.
Fork openings and the surfaces of each piece remain available to casts,
overlap queries and parcel contact. Open containers keep independent
contacts on their walls and locating rims. Grouping those contacts
allowed a stack of five totes to slide 9.35 mm in the 60 Hz test.

At a joined incline the contact calculation distinguishes the running
surface from a rounded end, an exposed edge and a tilted product. A swept
neighbourhood includes the first commanded motion of a stationary link.
The solver uses speculative contacts for impending impacts. A regression
checks that a fast small load cannot pass through a thin stop.

When two loads fall together, the lower one can land before the step
ends. The contact search also checks how far the upper load could travel
if the lower one stopped. A faster load can push the one below it down,
so the search passes the remaining travel down the stack after each gap.
The solver uses the actual speeds and gaps. An extra contact that carries
no impulse leaves free fall unchanged and reports no touch.

### Mechanical constraints and moving links

[Joint descriptions](../engine/contact/src/joint.rs) bind two OIP body
identifiers to local frames. Fixed, ball, prismatic and revolute joints
use the general solver. A motor on a hinge or slide can supply target
position and speed, stiffness, damping and an effort limit. Removing an
endpoint retires the constraint. Constrained cargo stays in the contact
solve. Existing SDK rig joints specify commanded transforms. They remain
kinematic, including on robots and grippers, and impart motion to dynamic
bodies along their sweep. A newly created array member starts at its resolved
pose, so its first placement cannot act as a high speed stroke.

### Cargo lifetime and grippers

The contact world assigns logical product IDs and tracks body membership and
holder kind. [CargoRegistry](../src/sim/cargoRegistry.ts) keeps the matching
project objects in solver row order. The worker resolves catalog entries and
installs bodies. [Rust](../engine/cargo-geometry/src/spawn.rs) computes spawn
poses in request order. Each world's [lifecycle](../engine/cargo-geometry/src/lifecycle.rs)
tracks arrival times and completed trips. A product that replaces a finished
assembly inherits its start time. The sink skips pilot-held loads and returns
rows in descending order so removal leaves pending indices valid.

The [assembly station](../engine/cargo-geometry/src/station.rs) retains
product and seat metadata between samples. The host refreshes it when the
catalog or cargo list changes, supplies a packed pose column on motion, and
reports held body IDs. Each placement waits for the contact host to confirm
that it created the requested body before accepting the next placement.

Velocity snapshots use a single solver read for the cargo list. The
[recording digest](../src/sim/replayState.ts) consumes the anchor index and
both linear and angular velocity for each unit in the original product order.
An active physics region supplies its own velocities for its products.

The [grip planner](../engine/cargo-geometry/src/grips.rs) reads a rig's
commands together. It keeps the local pose and clamp reach of each load.
The worker applies pickups in command order and publishes feedback after
transfers. A parked closed hand waits for cargo. Taking its load leaves an
empty latch until the hand opens. Checkpoints retain both the captured offsets
and empty latches. The linked [cargo runtime](../engine/world/src/cargo.rs)
calls Rust directly. The script worker uses a Wasm instance per
[cargo session](../src/core/cargoGeometry.ts).

### Where acceleration applies

The [layout compiler](../engine/guided-layout/src/lib.rs) works on numeric
rows for conveyor lanes, handoff seams, deck profiles and obstacles.
The [guided scene compiler](../engine/world/src/guided_scene.rs) and the
[script worker](../src/sim/layoutKernel.ts) use the same heading calculations.

A compatible line can run without a full contact registry. On a change
requiring an unrestricted layout, the [transfer](../engine/world/src/guided/transfer.rs)
creates the registry and stops the fixed layout. The general world contains
the same [local lane calculations](../engine/guided/src/local.rs). It keeps
using those calculations for isolated aligned rows. Parts outside a grab
or collision can retain support without a shadow simulation. A local sweep
checks moving links, stops, other products and exposed edges. Heterogeneous
queues can share compression forces in proportion to mass. Out-of-plane
contacts, unsupported orientations and tipping use the full contact solver.
The sweep for a level carton at belt speed can check up to 15 cm of
extra space. Its usable distance stops at the deck edge or nearest
collider. On each tick the planner deducts the actual travel of the
carton and the maximum translation of any other moving load. Changes
to the scene or unsupported motion require fresh queries. The support,
drive and current pose must still agree. A motionless queue can reuse
its plan while the time step and every drive command are unchanged.

When all movable bodies ride compatible surfaces, the planner can translate
them and refit their leaves in the same BVH used by the sensors. A sleeping
dynamic body can wake on contact and prevents that shortcut. In mixed
scenes a falling carton and the products it reaches can join a contact
island while other rows still use local support.

The registry can grow after the initial scene allocation. The low 18 bits
address up to 262,143 slots. A high generation count retires a slot instead
of reviving the ID of a removed object. Available memory limits practical
scene size.

## Deformable parcels

The [parcel solver](../engine/contact/src/parcel.rs) integrates the same
closed mesh used for rendering and beam tests. Its particles have equal
mass. Neighbour links resist stretch, shear and bending. Volume and elastic
packing resist crushing. Small displacements are relative to the moving
centre. A best-fit rotation carries the rest shape and the pickup frame.
The shape can change while the centre remains stationary.

A parcel owns one registry entry. Its fitted frame carries a refitted Parry
triangle mesh for raycasts, shape casts and ride clearance. The contact
filter prevents the rigid solver from applying the same collision twice.
A product pressing on the parcel receives a reaction at the contact point.
A jaw narrower than the particle spacing can press on a triangle directly.
Two parcels test vertices against the other surface in both directions.
Forces are reported on both participants. A held or joined parcel has a rigid
transform. Release creates a fresh shell with the same cargo ID and carries
linear and angular velocity into it.

The host still advances once per tick. The shell takes short steps at
360 Hz or higher. With a moving tool or dynamic body close enough to make
contact, rigid motion and particle impulses interleave at the same rate.
Static supports and isolated parcels need only one rigid pass. This still
makes unrelated general contacts more expensive during a coupled press.

## Geometry and spatial queries

The [geometry library](../engine/contact/src/geometry.rs) interns immutable
primitives, hulls and compounds. Each occurrence has its own transform,
material and drive. Deforming meshes refit as their particles move.
The renderer retains triangle and visibility indices for picking, including
surfaces that have no collision shape. The physics tree includes hidden
colliders, swept machinery and simplified guards. Sharing motion and
identity lets each use the geometry relevant to its queries.

Parry 0.31.1's bulk BVH builder numbers its one- and two-leaf cases
consecutively. Collider keys can be sparse after an edit. Using its public
incremental insert and remove operations for small trees keeps the original
keys. The regression queries the surviving body after deletion and reuse.

### Historical parcel comparison

On an AMD Ryzen 7 PRO 8840HS, Node 24.13, one rigid box and one 130-vertex
parcel travelled on parallel six-metre roller beds at 1 m/s. After half
a second of settling, the harness timed the next 1.5 simulated seconds
three times. The table shows the median of the three mean step times
in milliseconds. These are headless Wasm totals including the parts.

| Solver | 120 Hz | 60 Hz |
| --- | ---: | ---: |
| Jolt reference | 0.246 | 0.390 |
| Rapier 0.36.1 soft mesh, four extra solver iterations | 1.597 | 1.576 |
| OIP particle shell, Rapier rigid contacts | 0.242 | 0.417 |

The stock trial kept the original topology and used public APIs for the
material and particle velocities. Its best configuration still penetrated
the floor by 4.4 mm during the 120 Hz press test. Shape matching also caused
lateral drift in free fall away from the origin. Removing it fixed the drift.
The OIP implementation passes the 1 mm limit at both rates. At 120 Hz it
took the parcel 1.880 m in two seconds, versus 1.828 m with the reference.
It applies traction at the actual support, including lever arms and spin.
The two results are close in cost at 120 Hz. At 60 Hz the six local steps
are slightly more expensive. The stock implementation is excluded from
the application. No source modification to the dependency was required.

## Historical comparisons

The shipped palletizing scenario runs 10,800 steps at 120 Hz in a headless
host. The test records 2,701 snapshots at 30 Hz and checks every layer.
All configurations picked and stacked 15 cases, passed the twelve project checks and
lost no cases. The first change of each of nine PLC signals agreed to the
sampling interval, including RowReady at 5.87 s and Shift at 9.47 s.

| 90 s demo | Layer times (s) | Largest pickup offset | Cases admitted | Flow facts |
| --- | --- | ---: | ---: | ---: |
| Jolt reference | 25.84, 52.59, 79.56 | 15.0 mm | 17 | 19 |
| OIP with 65 Hz dynamic contacts | 25.51, 51.46, 77.45 | 48.9 mm | 18 | 16 |
| Rapier with 75 Hz dynamic contacts | 25.50, 51.45, 77.44 | 44.0 mm | 18 | 17 |
| OIP industrial solve on Rapier storage | 25.70, 51.83, 77.94 | 15.0 mm | 18 | 16 |

Later cycles differ. The larger placement scatter affects clearance on
tightly constrained loads. Treat timing and the state of the next row
at the 90 s cutoff as model-dependent.

A paired comparison of the Rust builds ran four complete cycles per build
in one Node process in ABBA order twice. A used separate colliders. B
shared compound shapes on flat loads and used 65 Hz dynamic contact
stiffness. Each build repeated its own frame, layer, check and flow hash.
These are medians of four runs, including the first run for each build.
CPU is simulation thread time divided by elapsed time, with one core at
100%. The Wasm column measures the contact module's linear memory.

| Rust contacts | Mean step | p95 step | Mean solver | CPU | Wasm | Real time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Separate | 1.166 ms | 2.308 ms | 0.937 ms | 99% | 14.13 MiB | 7.15x |
| Compound | 0.804 ms | 1.307 ms | 0.576 ms | 100% | 11.69 MiB | 10.37x |

This reduces mean step time by 31%. The archived Jolt runs on this machine
averaged 0.577, 0.492 and 0.472 ms per step. They were timed separately.
The Rust demo remains slower. At 60 Hz the stack compression and transfer
tests constrain contact stiffness together. At 100 Hz a stopped queue
differed from the guided run by 93 mm and had a brief extra clear beam.
At 65 Hz the difference was 41 mm and both runs had two beam edges.

The [reference samples](../src/sim/fixtures/contactReference.json) are
60 Hz positions in micrometres from the 1.1.1-oip.24 build of the previous
solver. The [trace reader](../src/sim/fixtures/contactReference.ts) converts
them to metres for migration comparisons. The regression suite measures
crossings, lift and support directly on live Rust runs.

- The crest trace covers the three yaw angles in seamRide with seam handling
  disabled, within 0.64 m of the joint. The slope trace records X and Y
  from 0.95 m before to 0.65 m after the joint for each of four starts
  with links disabled. Live tests require a full crossing before checking speed and lift.
- The speed-step trace records the centre of the multiDeckFriction control
  with the pressure model off. The independent patch integration supplies
  the reference position.
- The load traces record the pallet height after the placement interval in
  palletLoad with the old solver's mass multiplier disabled. Rust uses the
  specified masses. The live control removes the supporting deck to check
  the loss of support in both load configurations.

The [rigid body study](industrial-physics.md#palletizer-results-with-the-industrial-solver)
compares the current contact world with the archived configurations and
separates pickup error from final placement.

### Large factory comparison with the archived Rapier build

The factory benchmark used 10,000 installed parts, 2,500 cartons and
23,501 bodies on the same AMD Ryzen 7 PRO 8840HS with Node 24.13. Each run
warmed up for 60 steps and measured the following 120 steps at 60 Hz with
200 controller scans. These are medians of three runs per configuration.
The reference was the 1.1.1-oip.24 Wasm build with zero or eight job workers.
CPU is process CPU time divided by elapsed time. One core is 100%. The
real-time factor divides the tick budget by the mean step time. RSS measures
the entire Node process and can vary with collection timing.

| Load | Engine | Mean ms | p95 ms | Physics ms | CPU | Wasm MiB | RSS MiB | Real time |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Idle | Jolt single | 0.931 | 1.833 | 0.006 | 91% | 128 | 570 | 17.9x |
| Idle | Jolt eight | 0.621 | 0.903 | 0.005 | 86% | 128 | 774 | 26.9x |
| Idle | General | 0.961 | 1.917 | 0.011 | 156% | 46.4 | 612 | 17.3x |
| Idle | OIP | 0.706 | 1.343 | 0.009 | 117% | 52.9 | 614 | 23.6x |
| Production | Jolt single | 17.454 | 25.035 | 13.278 | 103% | 128 | 662 | 0.95x |
| Production | Jolt eight | 7.631 | 10.196 | 3.431 | 411% | 128 | 860 | 2.18x |
| Production | General | 22.120 | 30.193 | 18.109 | 113% | 54.6 | 658 | 0.75x |
| Production | OIP | 4.946 | 8.404 | 2.679 | 108% | 52.9 | 698 | 3.37x |
| Accumulating | Jolt single | 17.453 | 22.305 | 12.485 | 104% | 128 | 669 | 0.96x |
| Accumulating | Jolt eight | 7.309 | 9.626 | 2.550 | 322% | 128 | 875 | 2.28x |
| Accumulating | General | 26.001 | 33.212 | 21.532 | 102% | 54.6 | 670 | 0.64x |
| Accumulating | OIP | 1.854 | 4.102 | 0.122 | 122% | 59.9 | 704 | 8.99x |

In this comparison both Rust variants used the same Rapier and Parry
build. General used `FACTORY_GENERAL=1` to solve every carton in a
general island. OIP allowed local support on compatible surfaces.
The OIP production runs ranged from 4.32 to 5.89 ms. Their real-time
factors include controller scans, sensors, flow and publication. They
exclude rendering and worker transport. Idle physics costs below 0.02 ms
mean most idle variation comes from other work.

Every product moved on the producing line. Mean displacement over two
seconds was 1.1999 m in OIP and Jolt, and 1.2007 m with general contacts.
Idle and production controller hashes agreed. OIP settled the opposing
queues. Jolt still moved 616 cases with a mean displacement of 35.9 mm
across the line. General contacts moved 1,290 cases with a mean of
53.4 mm. These differences change sensor inputs and the final controller
hash. Each configuration repeated its own world and controller hashes.
Treat the different jam state as a behavior change when comparing traces.

A separate paired measurement used two builds of OIP in the same Node
process. After warmup, each build ran twelve blocks of 30 steps, alternating
order. The local sweep reuse and direct translation reduced mean production
step time from 12.64 to 9.93 ms, with matching controller and world hashes.
The machine ran slower during that experiment. Compare the paired values
with each other, separately from the table. A 500-part, 100-carton check
compared every tick for 1,270 steps in each of the three scenarios. The
hashes matched through the first 25 cartons leaving the last conveyor.

### Compatibility

The [archived parts](part-sources.md#gates) retain their original digests.
In the reference comparison 43 versions from the corpus produced nine
distinct changed records. The differences were confined to cargo positions.
The resting centre of a 400 mm case is now 200 mm above the floor instead
of 195 mm. A pair reaches 600 mm instead of 590 mm. A container dispensed
below the floor seats above it. Tight magazines need products sized for
their slots. The magazine regression uses 150 mm products at a 152 mm pitch.
The old fixture placed a 400 mm product inside the support.

Visual playback reads frames and mesh data from the file and needs no
physics implementation. To simulate the recorded inputs again,
the [Rust review cursor](../engine/world/src/review.rs) and the
[compatibility replay host](../src/sim/replayRecording.ts) use the
recorded step rate and starting layout.
The physics identifier describes the initial world, even if the run later
switched to general contacts.

| Recorded identifier | Starting layout for input replay |
| --- | --- |
| `rust` | The general contact world. |
| `industrial` | A compiled conveyor line. Replay requires the original layout to compile. |
| `guided` | The standalone guided line. |

Input replay requires a supported solver name. Frame playback reads the saved packets directly.

[Local checkpoints](unified-engine.md#direct-physics-and-plc-checkpoints)
retain private solver state within the current process. A recording carries
the input log and the saved frames.

`npm run build-engine -- --test` compares native and Wasm traces through
the shared [contact example](../engine/contact/examples/contact_trace.rs).
Run `npm run bench-factory` for the current workload and
`node scripts/check-test-project-package.mjs` for standalone Node versus
in-repository project tests. The [browser check](../e2e/verify-rust-factory.mjs)
uses normal Play, operates the robot, edits and grabs live cargo, and checks
all fifteen placements after 90 simulated seconds.

Run `node e2e/contact-determinism.mjs` with and without `--webkit` on
the development server to compare two Wasm heaps and a reused heap.
`node e2e/verify-reproduce.mjs` captures the demo with an independent
controller worker, performs live interventions, and checks 3,600 steps
against inline headless replay. Both use the same recording inputs.
After a desktop release build, run `node e2e/verify-native-editor.mjs --simulation`
to [compare the desktop and browser](native-desktop.md#verification) on
the palletizer. The check samples 90 simulated seconds and verifies a
recording seek.

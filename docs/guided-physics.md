# Compiled conveyor physics

Play, headless tests, sweeps and flow analysis use the same fixed-step engine.
The [factory compiler](../src/sim/factoryPhysics.ts) checks the project library
and layout at load time. It gives Rust direct access to the cases, rays, drives
and outlet bounds of supported lines. Machines that need general 3D contact
start with the [Rust contact module](physics-migration.md). There is no solver setting.

```sh
npm run test-project -- examples/projects/jam-detect --trace Eye,JamAlarm --cargo 3,6,11
npm run check-flow -- examples/projects/jam-detect --test jam
```

The [standalone runner](../packages/test-project/README.md) and
[parameter sweeps](cli.md) follow the same rules. Flow facts are observations
and never affect the test verdict.

## Which projects fit

- Empty lanes keep their devices, drives and feedback without allocating
  cargo. An active lane has a fixed-rate box feed, placed cases or both. They
  share dimensions, mass and initial orientation. Placed cases can differ in
  colour and document order. Their edges must align with the lane
  and their full footprint must start over the deck. A feed can use an
  enable signal, a conveyor interlock, a release clock and a count output.
- A lane can contain adjoining belts and straight roller conveyors with a
  common centre line, width and travel direction. It can climb and descend
  along a multi-segment belt or an inclined roller. End drums may overlap
  on the same plane. A box can bridge one joint at a time. Drives retain
  individual ramps, friction,
  setpoints, enable signals, feedback and encoders. The PLC can brake, stop,
  reverse and restart a section. A case that leaves the infeed end during
  reversal tips and falls under the same rules as one at the discharge.
- A vertical [blade stop](../src/sim/beltStops.ts) across a level section can
  arrest a queue, lift a case or release it. Its actuator drives the collider
  and the published joint pose from the same command. A manual toggle and a
  controller command follow the device's ownership rules.
- Parallel lanes can travel in opposite directions. Their transverse extents
  stay separate. Independent groups can point in different directions if
  [their travel bounds](../engine/guided-layout/src/cells.rs) stay separate.
- A diffuse eye, distance sensor or colour sensor can see more than one lane.
  The nearest box determines the reading. The [guided host](../src/sim/beltEngine.ts)
  binds each distinct colour palette, range and tolerance once. The Rust sensor
  returns the nearest colour's one-based index within tolerance, or zero for
  no match. The lamp still lights for an unmatched box. Normally closed inputs invert the
  signal while the lamp still shows the actual hit. A light curtain reports
  every individual ray, its lamps and the closest hit across the curtain.
  An initial Rust sample lets the first parts phase see placed boxes
  without advancing time.
- A despawner removes cargo when its centre enters the unblocked zone.
  Product filtering controls the device's count. The line's completion and
  cycle measurements include every exit. A jam fault pins the selected box
  by its stable ID until release.
- Buildings bound the travel path. The solver rejects a path through a wall,
  an intersecting guard or a box reaching the edge of the simulated floor.
  Steps, gaps, merges, side transfers, variable products, soft parcels,
  custom scripts and other machines require general contact.

[Project compilation](../src/sim/beltProject.ts) checks the implementation,
geometry and parameter definitions of the packages in the project. A package
ID alone cannot establish those properties. A revised definition needs its
own comparison before the compiler can accept it. The [Rust layout compiler](../engine/guided-layout/src/lib.rs)
groups independent cells, aligns lanes and validates deck profiles, transfers,
obstacle bounds and seams. It packs accepted lanes into the [solver image](../engine/guided-layout/src/image.rs).
The browser and CLI use the same checked-in WebAssembly bytes.

A presence sensor or curtain can display a controller command instead of
a measured state. The scene compiler selects contact physics if an attached
PLC or external controller drives one of those sensors at startup. If a
running line gains such an output through a PLC
attachment, a wiring edit or an external controller, Rust switches the line
to contact physics before the next sample. Replay follows the same rule.
A distance or colour reading remains a measurement even if a controller
writes the same tag.

## Native execution

The [Rust world](../engine/world/src/guided.rs) binds a line to the indexed
signal bus on desktop and in the linked browser worker. It samples the panel,
drive and sensor commands once per tick. The [solver](../engine/guided/src/native.rs)
retains scratch capacity between steps. Branches own independent state.
If a step needs general contacts, [transfer](../engine/world/src/guided/transfer.rs)
keeps the device and controller results for that tick. The script
worker uses its [own transfer adapter](../src/sim/lineTransfer.ts).

After `npm run native:headless:build`, run
[`node --test apps/native/headless/guided.test.mjs`](../apps/native/headless/guided.test.mjs)
to compare conveyor edits and checkpoints with the browser solver on Jam
Detection. [`node scripts/verify-world-conveyors.mjs`](../scripts/verify-world-conveyors.mjs)
compares solver selection, body layouts and checkpoints on a wider range of
conveyors, including authored straight beds alongside catalog equipment.

## One step

1. The [project runner](../src/sim/projectTestRunner.ts) applies inputs and
   faults through the [test bus](../src/sim/projectTestBus.ts) on Play's fixed
   clock. The [drive batch](../src/sim/beltDrives.ts)
   binds the controller outputs to the same ramp kernel used by Play.
2. The [binding](../src/sim/beltCargo.ts) supplies gates, previous conveyor
   speeds for interlocks and the solver's rows near outlets. Each line has a
   [Rust scheduler](../engine/cargo-geometry/src/outlets.rs) with its own
   [feed clocks](../engine/cargo-geometry/src/handling.rs), cargo IDs, birth
   times, outlet totals and free tracker slots. It checks exact zones for the
   supplied rows and for new releases, summing cycle times in descending
   removal order within each outlet. The [Rust ray queries](../engine/cargo-geometry/src/outlets/eyes.rs)
   resolve releases and exits in attachment order before the host compacts rows.
   An eye can see a box released earlier in the step. If an earlier outlet
   removed the previous target, Rust requests poses to find the next box.
3. The engine publishes tags, updates drive speeds and compacts surviving
   boxes in creation order. [Row maps](../src/sim/guidedOrder.ts) let Rust solve
   a queue in travel order while retaining public IDs and pose order. Stable
   slots retain their flow history. The
   tracker reads the same poses the parts saw, including fresh releases.
4. The [solver](../engine/guided/src/lib.rs) integrates motion and clips rays
   to the new poses. The next parts phase sees those hits. A bound motion
   reader can publish poses, lamps and distances after the step without
   building a complete editor frame. PLC scans, probes and verdicts follow
   the same project-test schedule under both layouts. At 60 Hz the largest observed centre difference while
fully supported was 2.72 mm. After discharge the layouts differ in when
they start simulating full 3D rotation. The delayed alarm fails its check
at seven seconds with either layout.

The transfer tests compare exits separately from sensor transitions. In
the stopped-belt test both layouts complete five boxes and trip the alarm
after a two-second blockage. The first blocking edge can differ by a PLC
scan or more. Changing a sensor's location or counting rising edges can
therefore affect a project's recorded sequence.
These measurements apply only to the tested layouts and input sequences.

`npm run bench:guided` builds continuous lines in memory. Each lane has a
feed, belt, eye and outlet. One PLC starts the facility and supervises the
first lane. The 32-lane comparison alternates engines. The 1,024-lane sample
uses the automatic Play plan. Each continuous run covers 24 simulated seconds at 60 Hz. Two
warmups precede five measured runs. The median is the median of the five
mean step costs including simulation and scans. The loop p95 includes test
evaluation. Both exclude rendering and setup. Compilation time is separate.
The benchmark checks repeated hashes within a solver, plus counts and cycle
times across solvers on the smaller line. A state hash describes one solver's
internal state and can only be compared with the same engine and layout.

The stopped-hall case loads 1,024 lanes, stops the belts and feeds, and keeps
the PLC, flow tracking and input recording active. It reports the median of
ten one-second blocks after two warmups. The original run and a copy taken at
rest must agree on the first three restart steps, later exits and flow facts.

The publication comparison samples every third step over eight measured
seconds after six seconds of simulation warmup. It alternates worker frames
and retained snapshots. It includes the encoder and excludes message transfer,
client decoding and drawing. The readings must agree on final state,
measurements and flow fact counts.

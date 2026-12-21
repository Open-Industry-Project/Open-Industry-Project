# Building industrial equipment with OIP Script

The ten projects use OIP Script for the equipment, manifests for the rigs and Structured Text
for PLC control. They run on the linked engine and use SDK 63.

Two examples check physical behavior alongside PLC outputs.

* The rotary table must carry the carton to its target during a 90° turn. The test compares carton
  positions with repeated guides and individually named guides. A correct angle alone would miss
  a guide that failed to move.
* The filling station commands a 0.500 L dose into a carton with a starting mass of 0.100 kg.
  The test compares the scale reading to the mass on the identified product, including overfill
  and a clogged nozzle.

## Run the examples

Use the working tree with the linked OIP runtime, the Node dependencies, the built world Wasm module and the
native release tools. See the [runtime guide](../../docs/oip-runtime.md) and [Core API](../../docs/core-api.md).
Rebuild the shared modules and native tools before verifying the examples.

```sh
npm run build-engine
npm run native:headless:build
cargo build --locked --manifest-path apps/native/Cargo.toml -p oip-headless --release --example replay_core
node examples/equipment-evaluation/verify.mjs
node examples/equipment-evaluation/limitations.mjs
node examples/equipment-evaluation/verify.mjs --general
node examples/equipment-evaluation/limitations.mjs --general
```

Open any generated `.oip` in the editor and press Play. The projects run automatically. Try
`.bench-sim/equipment-evaluation/10-line.oip` and watch `Phase`, `GrossKg`, `Wrapping`, `Verified` and `Shipped`
for 35 simulated seconds. The generated `equipment.zip` contains all ten projects, the ten edited recordings
and `report.json` with measured values, timing summaries, final world and PLC hashes and checkpoint counts.
An archive holds the original source. Recordings preserve run-local edits separately.

For a focused loop, run `node examples/equipment-evaluation/verify.mjs 03 08 --skip-bench`.
Use `--probe` to print observations while developing a fixture. That mode skips assertions, edits and replay.
The two-digit selectors run in numerical order. Use `--general` for the nominal checks on the general worker
backend without writing archives. Each numbered directory contains four files.

| File | Role |
|---|---|
| `manifest.json` | The project's rig, colliders, sensors, grippers, joints and limits |
| `behavior.oips` | Geometry, parameters, physical components, state and PLC signals |
| `control.st` | The 10 ms PLC program, including the fault stimulus selected by `FaultCode` |
| `trial.mjs` | Placement data, measured checkpoints, assertions and the live source change |

[verify.mjs](verify.mjs) compiles the authored packages, validates the project, saves it through Core and reopens
the archive before testing it. JavaScript supplies fixtures, drives Core and checks results. All equipment runs
inside the linked engine. The general checks use the same sources. No equipment uses a JavaScript behavior.
The projects share a [metering belt](belt/behavior.oips). The reader reuses the catalog scanner and spawner.
The line uses a [project-local film arm](wrapper/behavior.oips) with the existing `wrapper` controller. The
catalog supplies cargo and the dispatch sink. These dependencies travel with the saved projects.

## What each experiment checks

The normal run uses `FaultCode = 0`. Tests hold that PLC input at 1, 2 or 3 from step zero using Core `fieldInput`.
Fault 3 on the reject station sets marginal pressure. Each fault has its own fresh run.
A failed sensor or command is a deterministic stimulus. An overload or dropped carton
is checked against its physical consequences where the engine exposes them.

| Experiment | Nominal observations | Fault 1 | Fault 2 | Live edit and step |
|---|---|---|---|---|
| [01 Pneumatic reject](01-reject/trial.mjs) | A beam detects the stopped carton. A 0.64 m stroke pushes it 0.561 m sideways by 0.9 s. The pusher returns home. | 2 bar inhibits extension | A failed reed switch trips the travel watchdog | Raise the pressure switch threshold by 2 bar at 40 |
| [02 Rotary indexing](02-index/trial.mjs) | One pocket visits 0°, 90°, 180°, 270° and returns in reverse. Seven settled positions and the carton's X/Z coordinates are checked. | Target command stays at zero | Detent signal fails at the first index | Move the clear-of-home switch from 30° to 60° at 75 |
| [03 Scissor lift](03-lift/trial.mjs) | A 20 kg carton rises with the deck from 0.477 m to 1.156 m and returns. Independent height and support-force checks pass. | A derated 16 kg limit blocks lift-off | Missing upper switch times out and returns the lift | Change guard clearance from 0.2 to 0.5 rad at 150 |
| [04 Telescopic conveyor](04-telescope/trial.mjs) | The boom extends 0.9 m, enables the infeed and transfers the carton over a powered sliding belt to X = 1.420 m. It retracts after delivery. | Actuator fails to extend | Dock switch stays low at full extension | Move the slow-zone signal from 0.6 to 0.8 m at 150 |
| [05 Barcode and RFID](05-reader/trial.mjs) | Three cartons give one matching ID, one mismatch and one missing tag. The optical text preserves `001`. A downstream beam confirms one acceptance mark. | Carrier loss gives three no-reads | Missing optical pulse gives three no-reads | Exclude ID 1 from matches at 202 |
| [06 Liquid filling](06-fill/trial.mjs) | The valve closes on a 0.500 L dose into a stationary carton. The physical scale settles at 0.600 kg. | A stuck valve fills 0.55 L and spills 0.196 L by 3.25 s | A clogged nozzle trips on low delivery | Lower the overfill threshold from 0.52 to 0.35 L at 180 |
| [07 Heated tank](07-tank/trial.mjs) | The 5 kg bath reaches 44.968 °C at 200 s on a 45 °C demand. Heating power settles near the 1 kW loss. | Open heater leaves the bath at ambient | Frozen probe stays at 20 °C while the independent 52 °C cutout trips | Lower the warm indication from 42 to 35 °C at 6,000 |
| [08 Six-axis robot](08-arm/trial.mjs) | A real grip lifts a carton from X = 0.95 m, carries it at Y = 0.604 m and releases it at Z = −0.95 m. All six axes move. | Vacuum never engages | Vacuum drops during transfer | Require a higher shoulder angle for clearance at 110 |
| [09 Storage and retrieval](09-store/trial.mjs) | The same 5 kg load rests ungripped at upper A and lower B, returning to the dock after each trip. | Occupancy signal forced high | Failed fork limit leaves the load held and trips the sequence | Change the rack approach indication from 0.2 to 0.48 m at 265 |
| [10 Packaging line](10-line/trial.mjs) | Two pallets with four loose cases weigh 40 and 44 kg. The line wraps, inspects and dispatches both. No cargo remains. | Wrapper fails to start | Film inspection fails and blocks shipping | Reduce the gross limit from 46 to 39.5 kg at 550 |

### Scope of the models

* **Motion.** Joint positions are kinematic. The pusher senses cargo contact and reads the case mass.
  At 4.1 bar its scripted thrust margin falls below the assumed sliding resistance,
  `mass × 9.81 × friction`. The command holds at 0.128 m until the watchdog trips.
  The indexer follows one PLC angular target. The lift drives three pivots through
  angles `q`, `−2q` and `q` so the platform stays level. Its independent check uses
  `height = 0.18 + arm × sin(0.25 + q)` in metres. The powered belt follows the slider. Its two beams are fixed to the station.
* **Handling.** The robot uses a custom six-revolute-joint chain and a vacuum zone. The shoulder and elbow
  counter-rotate, the wrist spins under load, and the other two wrist axes cycle after release. The holding bit checks actual attachment.
  A short tool beam independently checks proximity. The crane uses two horizontal stages, vertical travel, a short lift-off stroke
  and a telescoping fork. Its tines are visual and a grip zone carries the load. These trials cover fixed routes,
  with two of four storage locations exercised. The carton pose and rack beams independently check handoffs.
* **Identity.** The reader samples a numeric ID after a dwell, keeps the optical pulse and writes a Boolean
  acceptance mark to matching cargo. It tests a four-digit mismatched ID and an incompatible
  mark to represent a missing readable tag. A clear interval separates reads.
* **Process.** The filler slews the valve, scales flow with the square root of pressure and integrates delivered
  volume and loss at the fixed step. The script captures the empty mass on arrival, adds density times volume
  and writes the gross mass to the same product. A separate load cell checks the result. The tank integrates heater power less linear heat loss using 4.18 kJ/(kg·K) and
  a first-order temperature probe. The PLC implements a saturated PID with conditional integration and derivative
  on measurement. An analytical constant-power solution checks the early transient independently.
* **Line.** This is an end-of-line pallet packaging process. Its boundary runs from loosely stacked pallets
  through feed, centering, weighing, stretch wrapping, film verification and discharge. The wrapping controller
  joins the pieces. A downstream mark-filtered beam and the independent dispatch count check its result.
  The line accepts a weight only after the drive stops and consecutive readings differ by less than 20 g for
  0.35 s. The two loads are spaced 3.85 m apart. The line doesn't make the cartons or palletize them.

## Determinism and editing

[Replay verification](replay.mjs) covers 41 recordings, including every nominal run, 21 fault runs
and every edited run. All **669 one-second checkpoints** and 41 final world and PLC hash pairs matched.
The Wasm replay reconstructs the complete frame. The native verifier also compares the final placement tags and
scan count. At 100 Hz the first step publishes the sensor image, so step N has N − 1 completed PLC scans.

Each live trial branches from a checkpoint. Malformed source and a geometry change must both fail with the frame
unchanged. A compatible `reloadPackage` changes one Boolean output on the next step. The test compares cargo
positions and selected PLC values to the unchanged branch, then verifies the new signal on the following PLC scan.
Only the successful edit enters the recording. In the line, the PLC already committed the first weight decision.
The stricter limit therefore allows that wrap to finish and holds the second 44 kg load at the scale with one dispatch.

The [regression checks](limitations.mjs) compare repeated and named guides, link both fixed
and sliding powered surfaces, and measure base and belt movement separately and together.
They also accept a stock controller speed override and verify that linked validation
reports the unsupported stand height. Both the linked and general paths gave the
following physical results.

| Physical check | Measured value |
|---|---:|
| Named guides at 90 degrees, horizontal position error | 8.909 mm |
| Repeated guides at 90 degrees, horizontal position error | 8.909 mm |
| Carton travel in one second with belt alone | 0.1975 m |
| Carton travel in one second with sliding base alone | 0.4809 m |
| Carton travel in one second with both moving | 0.6613 m |

The combined distance is shorter than the sum because the carton slips as it accelerates.
These three runs use a horizontal deck to isolate the two sources of motion.

All 12 authored parts pass the manifest and behavior checks in `check-part --no-trial`. All ten saved
projects pass `check-wiring --strict`. The barcode test also checks that the PLC retains leading zeros in
`LastLabel`.

## Measurements

Windows release binaries and Node 24.13.0 on an AMD Ryzen 7 PRO 8840HS. Values are **median / p95**.
The first two timing columns are microseconds per world step. The last two are milliseconds per live edit in
the linked Core API on Node. These observations come from one full run with other compilation work
active on the same machine. Compare only runs with matching fixtures, builds and load conditions.

| Project | Steps per batch | Native µs | Wasm µs | Install ms | Through frame ms |
|---|---:|---:|---:|---:|---:|
| Reject | 6 | 3.367 / 7.233 | 8.933 / 29.750 | 0.344 / 0.469 | 0.572 / 0.743 |
| Indexer | 39 | 18.162 / 27.369 | 23.118 / 49.505 | 0.299 / 0.459 | 0.544 / 0.885 |
| Lift | 26 | 4.704 / 7.058 | 6.158 / 9.765 | 0.392 / 0.463 | 0.679 / 0.851 |
| Telescope | 34 | 2.374 / 6.203 | 4.815 / 10.188 | 0.204 / 0.235 | 0.425 / 0.500 |
| Reader | 24 | 2.767 / 9.554 | 3.946 / 12.908 | 0.211 / 0.244 | 0.407 / 0.454 |
| Filler | 11 | 3.736 / 5.564 | 5.009 / 9.664 | 0.306 / 0.492 | 0.550 / 0.910 |
| Tank | 948 | 0.744 / 1.328 | 1.284 / 2.111 | 0.166 / 0.186 | 0.294 / 0.336 |
| Robot | 34 | 4.979 / 6.997 | 7.453 / 10.138 | 0.383 / 0.633 | 0.595 / 0.923 |
| Storage | 129 | 2.948 / 4.731 | 3.944 / 6.049 | 0.329 / 0.482 | 0.537 / 0.738 |
| Packaging | 162 | 25.348 / 72.150 | 33.075 / 89.189 | 0.287 / 0.384 | 0.552 / 0.795 |

[The benchmark](bench.mjs) loads the same archive on both targets. Five fresh runs each warm up for 100 steps,
then execute 21 consecutive batches sized to cover the remaining nominal trial. The 105 samples per target and
project include PLC and physics, including any dwell or idle time in that interval. All **1,050 batch boundaries**
match across targets and repeats on both hashes, scan count and live product count. These percentiles describe
batch means. Short batches are especially sensitive to scheduling and JIT warmup. The first second includes the
reject's outward stroke, so this timing mainly covers retraction. These small workloads establish neither
worst-case deadlines nor large-line capacity.

Edit measurements alternate source versions on a separate restored branch, with four warmups and 20 timed
samples per example. Installation includes compilation. The cumulative time through frame also includes one
step and the full Core frame read. Project startup, replay, renderer, model inference and transport are excluded.

The measured artifacts have SHA-256 prefixes `00603a532ea20770` (world Wasm),
`3058a7cb41a318d9` (catalog), `8406ff947aa72958` (native CLI) and
`42995a409700659c` (native replay).

## Regression coverage

| Component | What to check |
|---|---|
| [Rig binding](../../engine/world/src/project/rig/bodies.rs) | Repeated and individually named guides keep the same parent-relative offset. The quarter-turn test checks both against the target and each other. |
| [Moving surface](../../engine/world/src/project/rig/tests.rs) | A sliding deck contributes its own motion to local belt motion. The telescope checks receipt, retraction and loss of drive permissives. |
| Joint motion and grip | `positionDrive` publishes position and arrival for a bounded REAL target. `holdingTagParam` distinguishes an attached load from a nearby carton that blocks the beam. |
| Cargo marks | `cargoMark` reads or changes a typed mark on a beam hit. A second beam checks the decision. Cases include false, zero, mismatched types and a missing hit. |
| Mass and contact | The filler compares the scale against the gross mass set by `cargoMass`. The reject station checks shoe contact with loose cargo. |
| Compiler and Core API | Event order follows dependencies. Checks cover cycles, scalar controller overrides, linked bindings and diagnostics for rejected structural edits. |

### Remaining model boundaries

The linked moving surface supports a single non-repeated box or frame and a linear or roller drive.
Allow mechanical clearance for its full travel. A position command is rate-limited and
kinematic. Contact sensing measures touching. The reject example estimates a stall
from pressure, mass and friction in script. A compliant actuator would need a
force-limited motor bound to the existing joint solver. Numeric and Boolean marks cover scalar
identifiers and decisions. Use the scanner for text. Multiple simultaneous RF tags
and arbitrary EPC payloads would need a bounded multi-hit interface. The current mass
update assumes uniform density at fixed shape and rejects joined, held and deformable
bodies. Live structural changes require a fresh plan. Use calibrated inputs or specialist models for
toolpaths, stresses, pneumatic transients, field strength, fluid surfaces and temperature gradients.

The sensor, process and failure parameters are example assumptions. The tests establish behavior of these models
at the stated settings. Physical commissioning, machine safety validation and empirical calibration remain separate work.

# Standalone Rust simulation

Build the palletizer with `npm run native:headless:build`. The resulting
`apps/native/target/release/oip-headless` (`oip-headless.exe` on Windows) runs by itself. It writes
a JSON summary to standard output and exits. The desktop release also places
a copy next to `oip-native`. The [desktop editor](native-desktop.md)
launches that same binary with `--worker` for supported Play sessions.

```powershell
npm run native:headless
apps/native/target/release/oip-headless.exe --steps 5400
apps/native/target/release/oip-headless.exe --steps 180 --use 75:pt_156 --use 102:pt_156 --state end.json
```

The application numbers steps from one. `--use STEP:PART` pulses a control.
`--input STEP:TAG=VALUE` applies a JSON boolean, number or string before the
scan at that boundary. A text port requires a string, including its JSON
quotes. A value stays in effect until changed. Repeat either
option to schedule more actions. `--program FILE.st` compiles replacement
Structured Text at launch. Include any configuration required by the
program and retain the bound port names. A missing port or compilation error
stops the run. The implementation supports a subset of IEC 61131-3 and has
no certification.

## Projects and saved tests

The executable accepts a project folder, a zipped `.oip` file or a JSON
snapshot. A portable `.oipmachine` file is an archive of one machine and
opens the same way. The loader resolves the manifest in order, including PLC files, part
sources and tests, and selects the active machine of a multi-scene file.
No stage executes a project's JavaScript.

```powershell
apps/native/target/release/oip-headless.exe --validate-project examples/projects/jam-detect
apps/native/target/release/oip-headless.exe --project examples/projects/jam-detect --steps 720 --input 31:Start=true --input 37:Start=false
apps/native/target/release/oip-headless.exe --test-project examples/projects/jam-detect
apps/native/target/release/oip-headless.exe --test-project examples/projects/gantry-motion --case 1
apps/native/target/release/oip-headless.exe --test-project examples/machines/CartonTransfer.oip
apps/native/target/release/oip-headless.exe --project examples/machines/Feeder.oipmachine --steps 120
apps/native/target/release/oip-headless.exe --project examples/projects/jam-detect --test examples/projects/jam-detect/tests/flow.test.json
```

`--validate-project` checks the project structure, file references, asset
hashes, part identifiers and package references. It rejects missing parents
and parent cycles on the active machine. Saved tests are checked for invalid
timing windows, fault fields, TIME literals and incompatible probe operands.
A run additionally checks whether the scene, its part versions and the
controller can be bound by the native compiler. A project requiring the
script host can pass structural validation and still require the editor.

Group membership and child placement are independent. The compiler uses
the saved world coordinates for each part, including nested assemblies.
It retains the direct parent of each member for event tracking. A live edit
that changes only membership preserves the existing contact bodies.

`--test-project` runs the saved tests in manifest order. Select one with
`--case N` (starting at one) or supply a separate test file with `--test`.
The latter can also run against a compiled `--world` file. World probes
read the simulated bodies, joints and lamps. Between physics steps, a
change to a checked PLC variable supplies another sample at its scan time.
A jam pins the first free body to enter its zone until the fault clears.
The run rejects a jam that never caught anything.

Add `--experiment variants.json` to a single test to run its baseline and
each variant in a fresh world. Each variant appends inputs, uses, actions
or faults. The simulation rate and checks stay the same for all runs.

```json
[
  {"name":"Stop the line", "inputs":[{"at":5.1,"tag":"Stop","value":true}]},
  {"name":"Block the eye", "faults":[{"at":3,"until":6,"kind":"sensorStuck","part":"eye","value":true}]}
]
```

The JSON result includes each assertion's verdict and the final world
and PLC hashes. A failing assertion sets the process exit code to one.
The [project tests guide](project-tests.md) describes the test format.

### Sampling a single part

Use `oip-headless --project panel.oip --sample-part intervals.json` on a project
containing one part and no PLC. It runs the same
[component sequence](../engine/world/src/project/file/sequence.rs) as the
browser worker. The result contains `hz` and one object per interval in
`samples`. A layout that needs the script host produces an error.

```json
[
  {"steps": 2, "inputs": {"Eye[9999]": true}, "select": ["tags.Lamp[9999]"]},
  {"steps": 3, "params": {"eyes": "Next"}, "inputs": {}, "select": ["tags.Lamp[9999]"]}
]
```

These are the [prepared intervals](../src/sim/componentTrial.ts). Each
`params` object replaces the placement's complete set of overrides.
The project supplies the initial placement. Each interval gives a positive
integer step count and a complete external input image. Omitted inputs
disconnect. Omit `select` to request all published tags, joints, lamps and
values. The native interval file and the combined samples each have a
64 MiB budget. The sampler checks input names and types against the current
binding, including after a parameter change. Only declared parameter names
of the right type are accepted. The total number of steps must be a safe
integer.
For authoring, [check-part](part-authoring-guide.md#component-checkpoints)
accepts parameter patches, resolves defaults and checks assertions.

## Reuse a bound project

The [Core API](core-api.md) selects this backend with `plan` and
`backend: 'linked'`. Native Rust clients and dedicated workers can also
use the same instance operations directly.

For OIP Script projects supported by the linked engine,
[`ProjectPlan`](../engine/world/src/project/file.rs) owns the bindings for
one project revision. Its first test or fixed-step run decodes the solver
layout, validates the [OIP instruction images](oip-runtime.md#storage-and-execution)
and compiles the controller images. Further runs reuse those inputs.
Each [instance](../engine/world/src/instance.rs) gets new bodies, part state,
PLC memory, task clocks and signal buffers. A test's scan period applies
only to its scheduler. Share the plan across native threads and create
each instance on the thread that will step it. The solver lives on that
thread. A checkpoint can outlive its originating instance.

This Rust example uses `examples/projects/jam-detect`. Pass the bytes of
[`catalog.json`](../engine/world/web/catalog.json) as `catalog`.

```rust
use oip_world::Project;
use serde_json::json;

fn verify(catalog: &[u8]) -> Result<(), String> {
    let plan = Project::open(catalog, "examples/projects/jam-detect")?.bind(None)?;
    let mut run = plan.start()?;
    run.step(30)?;
    run.input(json!({"type":"fieldInput","name":"Start","value":true}))?;
    let saved = run.checkpoint()?;
    let mut branch = saved.restore()?;
    branch.step(6)?;
    branch.input(json!({"type":"fieldInput","name":"Start","value":false}))?;
    branch.step(684)?;
    let result = plan.run(plan.case(1)?)?;
    assert_eq!(branch.world().checkpoint()?, result["final"]);
    println!("{}", branch.inspect(&["BeltRun", "JamAlarm"])?);
    Ok(())
}
```

An input takes effect at the current boundary, before the next step.
Inputs at the same step retain submission order. `fieldInput` sets a
declared PLC input until changed. `setTags` replaces the external link
image. The [typed input list](../src/sim/webProjectInstances.ts) also
includes operator pulses, variable writes, forces, machine PLC controls,
scan periods and body edits. The linked engine rejects an unsupported
operation. After a failed step or PLC command, restore a prior checkpoint
or start another instance.

A checkpoint holds a [snapshot](../engine/world/src/snapshot.rs) of the world: solver
bodies and contacts, guided lines, cargo, rigs, devices, sensors, events and PLC memory
with its task clocks and forces. Scene geometry and compiled programs are shared with
the run. Restoring builds a new world from the snapshot and checks both hashes without
running a step. On an 800-part line a snapshot takes about 9 ms and 1.4 MB, and a
restore about 9 ms. `checkpoint.replay()` builds the same state from the recorded
inputs. A run that cannot be copied restores that way, and its time grows with
the step number. The input history uses the live recording's 64 MiB allowance. `inspect` reads only requested
tags, omits unavailable names and returns both hashes, step, frequency and
scan count. To skip hashing, native clients can call `world().read_tags`
or borrow `world().motion()` directly.

The [restart benchmark](../engine/world/tests/project_plan.rs) alternates
51 pairs of 60-step runs with fresh and retained bindings and checks the
final digests for every pair. The second benchmark runs the first saved
case 31 times and compares the complete report each time.

```powershell
cargo test --manifest-path engine/world/Cargo.toml --locked --release --test project_plan -- --ignored --nocapture --test-threads=1
```

### Run an archive in WebAssembly

In a dedicated worker, [openWebProject](../src/sim/webProject.ts) takes a
`Uint8Array` containing an exported .oip archive or a UTF-8 JSON snapshot.
The worker loads the catalog and passes the file bytes to the same
[project loader](../engine/project/src/lib.rs) and
[scene compiler](../engine/world/src/project/file.rs) as the native CLI.
The file and its decoded entries must each fit the host budget. The browser
allows 256 MiB for the file and 256 MiB in total for decoded entries.
The native loader allows 512 MiB for each budget.

```ts
import { openWebProject } from './webProject'

const project = await openWebProject(bytes)
for (let i = 1; i <= project.summary.tests; i++) {
  const result = project.test(i)
  postMessage({ name: result.name, ok: result.ok, checks: result.checks })
}
```

The compiled plan stays in Rust. Each call to `test` runs synchronously
in a new world. An optional second argument supplies a named variant
in the same format as `--experiment`. The same plan supports independent
fixed-step instances. Binary motion results contain one unsigned 32-bit
body id per row and seven 32-bit floats per pose in XYZ and quaternion
XYZW order. The arrays belong to the caller.

```ts
const run = project.instance()
try {
  run.step(30)
  const saved = run.checkpoint()
  try {
    const branch = saved.restore()
    try {
      branch.step(60)
      const { ids, poses } = branch.motion()
      postMessage({ state: branch.inspect(['BeltRun']), ids, poses })
    } finally { branch.dispose() }
  } finally { saved.dispose() }
} finally { run.dispose() }
```

Dispose all fixed-step runs and checkpoints before entering live playback.
The call to `project.start(receive, { paused: true, recordInputs: true })` consumes the
plan for a live session. The host receives ordinary world packets and uses
the returned `send(message)` and `pump()` methods to drive the session.
Open another instance for more tests.

This interface runs a saved file. In the editor, Play and Review use the
current document so unsaved edits and collaboration updates take effect.
Normal editor import still handles format migration, custom assets,
validation and JavaScript parts in the sandbox.

## Other layouts

Prepare a project folder with the same library and scene compiler the
editor uses. A build embeds the chosen factory. A separate export lets a
single executable run multiple layouts.

```powershell
node scripts/native-world.mjs --project examples/projects/jam-detect --out apps/native/target/jam.world.json
apps/native/target/release/oip-headless.exe --world apps/native/target/jam.world.json --steps 720 --input 31:Start=true --input 37:Start=false
```

The world file is a generated, version-specific cache. Use only trusted
build outputs. Edit the source project with the existing tools and regenerate
the cache after editing the scene, part definitions, wiring or engine.
A plain Cargo build uses the browser's [project catalog](../engine/world/web/catalog.json)
for project loading, validation, tests, sampling and review. Pass `--project`
to load a saved project or `--world` to run a prepared layout.
The npm build sets `OIP_BUILTIN_WORLD` to embed a complete factory with its
catalog. That executable can also run the embedded layout without a file.

## Ownership

[The exporter](../scripts/native-world.mjs) loads a project under the part
sandbox. The [shared binding pass](../src/sim/nativeWorldPlan.ts) produces
contact body descriptors, deck slots, beam and zone definitions, rig bindings,
initial cargo and controller source. The export also includes the authored
placements, signatures of their package definitions and a catalog of verified
conveyor components. [The catalog builder](../scripts/lib/nativeContactCatalog.ts)
also captures each installed part at the origin before its first physics
step. The compiler verifies port substitutions against a second binding to
exclude tags that change the device layout.

At Play the desktop and [linked browser worker](unified-engine.md#browser-worker-selection)
send the current placements, package signatures and the editor's checked I/O
names once. They include the source of OIP Script packages outside the
installed catalog. [Rust](../engine/world/src/scene.rs)
uses the current program and scan period and checks output ownership. It
reuses the embedded contact layout when the definitions, placements and
physics frequency match. Independent cases can start at new positions.
For supported conveyor lines, [Rust](../engine/world/src/guided_scene.rs)
builds a new solver layout from the catalog and the live scene. A rebuilt
layout uses the requested simulation frequency, from 60 through 1,000 Hz.
[The component compiler](../engine/components/) binds drive parameters,
local feedback, tags and logic for each placement.

The shared lane planner also handles scenes without conveyors. Play and
replay compile a controller-only project directly, even when it has no
package library. Unfiltered sensor rays need no cargo.
A box on the floor, a tilted case or a sensor that reads product marks
requires contact physics. [Lane sources](../engine/world/src/guided_scene/product.rs)
use the same dimensions, mass, color and shape keys as the contact world.
Compatible cartons can share a lane. Different sizes on the same lane or a
case outside the supporting deck select contact physics.

[The contact compiler](../engine/world/src/contact_scene.rs) places verified
stock definitions in authored order. It transforms the local collision bodies,
beams, zones, mount points, drives and cargo, remaps body and facet indices,
and connects adjacent decks through the shared seam resolver. It accepts yaw
and translation, the catalog geometry and supported parameter and tag changes.
The contact compiler defers to the shared planner if all parts could run on
the guided solver but its direct binding was inconclusive.
If a new layout cannot be bound, the [diagnostic pass](../engine/world/src/contact_scene/diagnose.rs)
checks the supplied parts for missing definitions, unsupported placements,
invalid parameters and rig errors. It only runs after assembly fails.

Both solvers [resolve stairs and platforms](../engine/world/src/project/rig/structure.rs)
before placing collision bodies. A stair meeting a deck opens the rail and
adjusts its landing. A flight passing through a deck can cut a stairwell.
Moving or removing either part rebuilds the affected bodies together.
If a mounted device changes an active conveyor's merged guard spans, the
edit passes to the host before any drive or collision body changes.

For an authored OIP Script part, [the rig compiler](../engine/world/src/project/rig.rs)
builds the parent hierarchy, joint commands, contact bodies, rays, zones
and gripper bindings from the resolved placement parameters. The running
pose solver also places the bodies at rest. A straight, fixed conveyor deck
gets a surface slot and endpoints for the seam resolver. Straight beds with
length and width face handles participate in guard openings and merged rails
alongside stock conveyors. Project-local `button`, `camera`, `scanner` and
`agv` controllers bind to the links, sensors and joints in their own rigs.
The [controller binder](../engine/world/src/project/oip/controls.rs) checks
required targets and parameter types before starting the run.
An unchanged copy of a catalog machine can keep its own package ID and reuse
the full catalog binding. Edited OIP controllers resolve their own parameter
defaults, placement overrides and tag names. The Rust binder rebuilds
box and pallet feeds, wrapper beams and zones, gantry servo limits and the
six-axis robot's joint limits, mimic commands and tool solver. The dispenser,
turntable and flex conveyor keep the controller's contact slots, joints and
sensor layout. Their box colliders can change size and offset.

[Passive products](../engine/world/src/contact_scene/stock/products.rs) bind
directly from project sources. Each cargo rig becomes one moving body with
a compound shape. The rig's solid links in their rest poses determine both
the collider and its sensor volumes. Cylinders stay round. The open tote uses
the same [foot, floor and wall dimensions](../engine/cargo-geometry/src/tote.rs)
in the editor and in standalone projects. `node scripts/native-catalog.mjs --containers`
compares the three container fixtures at default and edited settings across hosts.

Box and pallet feeds support fixed and randomized intervals. A rate of zero
holds the feed and keeps its count output available. Variable feeds use
contact physics and the [shared feed controller](../engine/signals/src/builtin_feed.rs).
Each placement has a clock and random stream seeded from its resolved parameters.
Boxes can cycle or shuffle palettes and typed marks together, vary yaw and sample
new dimensions. The sampled dimensions follow the product through wrapping and
splitting. Each published layout carries references for the sampled shapes
still present in that layout.

Set `cargoModel` to `"softParcel"` in an authored Box's parameters or in
a Box spawner's `productSettings` JSON. Both use contact physics.
The [stock binder](../engine/world/src/contact_scene/stock/parcel.rs)
scales a common 130-vertex shell to the dimensions of each box. The solver
builds a [polybag's](cargo-bodies.md#polybags) mesh from its size and fill. Spawners
take dimensions from the feed, including a random size sampled at release.

[Detection zones](../engine/world/src/sensors.rs) use the rest pose of their
link and its parents at zero deck incline. The placement supplies the world
position and rotation. The default `counts: "centre"` uses the product's
center. With `counts: "overlap"`, the [shared geometry kernel](../engine/cargo-geometry/src/sensing.rs)
tests the two oriented boxes. Touching counts. Candidates stay in creation
order and exclude products carried by the pilot. A load cell and a gripper
use their own measurements.

The [rig binder](../engine/world/src/project/rig/links.rs) orders joints
by their `mimic` dependencies, independently of link and joint declarations.
Each follower reads its leader's limited value. A link with an `aim` target
and its children update after the first pose pass. An attached beam and
repeated colliders use those same poses. The [moving sensor test](../src/sim/fixtures/aimedSensor.ts)
checks a two-follower chain that aims at a box and returns to rest.

A [magazine](../engine/world/src/project/rig/magazines.rs) can share a
part with a spawner or controller. Rigid stock follows the parent joints
and the pose of a moving vehicle. Each part has one cargo creation budget.
The spawner or feed runs first, then the magazines in link order.
The queue retains items that did not fit.

A fixed station with additional links, a custom feed product, a magazine on
a scaled robot or an independent servo outside a supported controller can
require an editor binding. Compare the editor and Rust bindings with these commands.

```powershell
cargo test --manifest-path engine/world/Cargo.toml project::rig::tests -- --include-ignored
cargo test --manifest-path engine/world/Cargo.toml compare_edited_controller_bindings -- --ignored
```

Compare automatic solver selection, the contact layout and simulation
checkpoints with `node scripts/verify-world-conveyors.mjs`. This includes
renamed catalog controllers, guard openings, overlapping stairwells,
roller skew, encoder settings and rates above 60 Hz.

If an edit needs a fresh binding, the same process waits while a temporary
[sandbox worker](../src/sim/nativePlan.worker.ts) compiles the layout. The
worker exits after transferring those bytes. A feature outside the native
world's capabilities selects the script-capable host. The frame flag
`stepStats.nativeSceneCompiled` identifies sessions whose scene was bound in
Rust. The port names used during setup stay out of the recording.

[The world](../engine/world/src/lib.rs) owns the selected solver, live
products, device state, kinematics, sensor grid, PLC and fixed step.
The executable compiles the PLC through the shared Rust compiler and
executes its modules with Wasmtime. The first scan uses the first completed
parts step. Each following step releases due tasks against the previous
outputs, samples the live world, runs the devices, wakes products on
started conveyors, moves rigs and grippers, solves contacts and refreshes
the product poses. Before a PLC write, force, period change or accepted
scene edit, `World::settle_scans` finishes the releases already due. The
next tick reuses the outputs. This preserves the boundary at which an
operator command takes effect when replaying a paused edit.

The [contact solver](../engine/contact/src/industrial.rs) derives a moving
link’s angular velocity from the shorter rotation between successive poses.
A yaw change from 179° to −179° moves the link by 2°. This affects how the
pallet truck picks up its load. The [60 Hz test](../src/editor/demo/demoScenesSim.60hz.test.ts)
checks the load’s clearance, lateral offset, heading and tilt as it leaves
the staging lane.

[Live scene edits](../engine/world/src/contact_scene/edit.rs) use the same
placement compiler in the desktop app and in the browser. Moving a supported OIP
device with unchanged parameters rebuilds its collision bodies and rebinds
its sensors. The device keeps its running code, including a compatible source
reload, its registers, local feedback and manual controls. A blade stop
that was up stays up. In contact physics an actuator can also keep its stroke
when the joint, travel, hand control and initial state still match.

A part that consists entirely of sensors loses its reading when moved.
Its old sample describes the old pose. The sensors publish again on the next
parts step, even if the values repeat. A compatible wiring edit at the same
pose keeps the completed sample visible until the next parts step publishes
the new tag names. The device stays in its original slot, so a later writer
to the same PLC input still wins.

An ordinary edit can add or remove loose, single-body products such as
boxes and pallets. The first placement can supply a missing catalog definition.
Rust checks the package signature, ownership, body limit and collision shapes
for the batch before removing a body or assigning an ID. Adopting a spawned
product preserves its ID. Removing it and placing a new one assigns a fresh ID.
While paused, the next frame shows the new bodies and poses at the same
simulation time. Replay can recover a first placement's signature from the
recorded package. Held products, unit assemblies and edits that also change
equipment can require the script host to reconcile the scene.
[These tests](../src/sim/webCargoEdits.test.ts) compare linked review with
replay on the script host.

The guided and contact solvers bind numeric PLC inputs and outputs to
[indexed slots](../engine/world/src/bus.rs) when the wiring changes.
For a guided line this includes feed and sink gates, panel controls, stops,
drive settings, beam signals and encoders. Sparse part frames keep their
names for inspection and recording. Rebinding restores the sample awaiting
the next scan, including on a switch from guided to contact physics.

An online tag edit sends `rebindProgram` for each affected controller.
The [binding pass](../engine/world/src/plc/group/rebind.rs) resolves the
new ports against the compiled scalar slots and array strides, then finishes
the pending scan with the old wiring. Each controller keeps its memory,
forces and clock. Its last published image remains visible until its next
release. Replays apply the same edit at the recorded step. Changes to
controller links or fixed machine inputs require a new connection.

For a controller with explicit wiring lists, `VAR_INPUT` and `VAR_OUTPUT`
arrays expose just the selected elements. A single-instance alias and its
qualified path address the same cell. Wiring one spelling leaves the other
off the signal bus. A standalone controller with no wiring lists keeps
its declared I/O, and a machine link retains its endpoints.

World and PLC fingerprints use the same recording
algorithms and field order as the editor. There is no per-step IPC.

[Contact devices](../engine/world/src/devices.rs) bind compiled OIP Script
logic to the [same signal plan](../engine/signals/src/devices/logic.rs) as
the browser. Each step reads the current PLC inputs and the part's local
outputs from the last completed step. Unbound inputs remain distinct from
zero or false. A local drive reads the same previous outputs as the logic.
Its sampled speed controls the contacts and encoder. Indicators, grippers
and timed spawners can require a cylinder to finish extending. On a part
with both a spawner and a sink, the counter samples the zone before the
release. A removal requested for that zone includes newly released cargo.
One source and one sink can share a device.

The desktop and the browser's WebAssembly worker use the same
[Rust replay cursor](../engine/world/src/review.rs). It verifies each
requested sample through the following checkpoint before returning poses.
A seek to step `n` shows the state after `n` completed steps, before inputs
recorded at that boundary. A branch replays only the inputs whose step
is less than `n`. A branch at zero therefore starts without a controller
when the recording attaches it with `runProgram` at zero.

The cursor keeps a [keyframe](../engine/world/src/keyframes.rs) of the worlds it passes,
up to 48 MiB. A backward seek or a new branch restores the nearest one at or before the
step and runs the inputs from there. A full store thins out the older ones, so recent
steps keep the closest keyframes and a long run still has some along its whole length.

A recorded live run keeps keyframes too, at most one per simulated second and spaced
so that copying takes under 1% of the time. `rewind` takes a paused run back to
an earlier step: it restores a keyframe, runs the inputs up to the step and compares the
hashes with the ones the replay found. If they differ, the run stays where it was.
Otherwise the later inputs, checks, events and tag changes are dropped and the
run records on from there. The reply lists the forces, held cargo and events
of that step. Bodies held by a pointer or the walking pilot are released.
An edit of the authored scene after the step is kept and applied again at the step.

A recorded [instance](../engine/world/src/instance.rs) keeps keyframes the same way, up to 16 MiB,
and `restore(step)` starts a second instance from them. It works on a failed instance for
every step that completed.

When a fault ends input capture, the log stores the error as `cutoffMessage` beside `cutoff`,
and the frame's `replayCut` carries it as `message`. The Replay panel and the errors about
an incomplete recording show it.

Review prepares the initial port map once and uses it at the
recorded attachment, including after a backward seek. A standalone plan
with its own PLC and no recorded attachment starts with that PLC active.
Retesting checks recorded writes and holds against the new program's
declared types. Exact 64-bit integers and nanosecond timestamps can travel
as decimal strings. Unsupported plans use the script-capable review worker.

For eligible conveyor lines the [guided binding](../src/sim/nativeGuided.ts)
preserves the lane image, authored cargo order, drive and sensor definitions.
The [guided world](../engine/world/src/guided.rs) uses the same Rust queue
solver as the browser. It updates drives, encoders, barriers, feeds, outlets
and PLC inputs, and skips settled queues. The number of solver calls can
therefore differ from elapsed ticks. A guided line creates a contact world
when cargo leaves the supported range, an input requires free motion or
the operator changes the layout during a run.
The contact solver receives the last published poses and velocities, including
any releases or removals from this tick. It completes the declined motion once.
Device commands, PLC inputs and flow observations still run once per tick.
Standalone project plans retain the necessary contact templates. The editor
and replay workers use the scene and catalog they already hold, including
when seeking or branching across the transition. An editor scene that cannot
bind the contact layout resumes on the script-capable host from the last
completed tick.

The supported subset covers the palletizer, including the robot's taught
moves, AGVs, the dispenser, wrapper, turntable, flex conveyor, sensors and
operator controls. It also handles gantry motion, interlocked feeds and
live cargo commands. A project can run several local controllers with independent periods,
program instances and namespaced I/O, as well as distributed machine PLCs connected through
the Rust signal network with stop, start, restart, disconnect, connect and fault containment.
A main program [scan fault](../engine/world/src/plc/fault.rs) detaches the
local controller group. Both live hosts keep the factory running and send
the editor the cause and source position. The recording ends at the last
completed tick. A later transfer to the script worker replays the detach at
that boundary. A machine PLC fault stays on its own device and the other
controllers continue scanning. Headless stepping and project tests return
the main fault to the caller.

The desktop supplies external tags as one input image and tracks output ownership from the first step.
The controller group publishes scan histories and trace samples. Compatible online
and warm `applyProgram` edits update a single local controller in place, preserving
live or retained state and held forces. An online edit can add variables. Replay review can fork a branch in Rust
to edit code and advance steps without leaving `oip-headless.exe`. Conditions on time,
changes, expression values, zone boundaries, ignore rules, and all eight flow event
kinds (`inside`, `through`, `dropped`, `lost`, `tipped`, `flicker`, `stalled`, and
`failed`, global or part/link-scoped) can log or pause in Rust. Standard single-controller
editor checks (`check`, `surface`, `facts`, and `organizer`) also run directly on
`oip-headless.exe --program-worker` without starting V8. The [controller bindings](../engine/world/src/plc/wiring.rs)
resolve same-controller links and fixed machine inputs by name. Each PLC
release samples the part inputs, copies linked outputs from the preceding
release, applies the configured inputs, then applies any forces.

Posable conveyor arrays keep their own mounted contact facets. A belt command
on the main deck does not drive those copies. Independently commanded
carriers using JavaScript and standalone device wrappers still require
the script host.

Loose [soft parcels](cargo-bodies.md#soft-parcels) use the same contact mesh
and pressure solver as the browser. The worker appends vertex columns to its
editor sample and hashes world-space points in insertion order. The
[Rust cargo runtime](../engine/world/src/cargo/parcels.rs) substitutes a rigid
box when a gripper, pin, drag or joined load constrains a parcel. At the next
free step it restores the shell with the same cargo ID, dimensions, pose
and velocities.

For pattern and straight-line moves, the [native robot controller](../engine/world/src/rig/robot.rs)
uses the shared Rust planner with the tool and joint limits bound at load.
A move to a pattern slot along a line solves both requests in the same scan.
An unreachable slot or unsolvable path fails the move and updates the fault tag.
The CLI reports unsupported
plans as errors. In the editor, an unsupported binding selects the
script worker before the clock starts. An unexpected failure
during a Rust step is a simulation error.

## Verification

```powershell
npm run native:headless:verify
node --test apps/native/headless/worker.test.mjs
node --test apps/native/headless/guided.test.mjs
node scripts/native-catalog.mjs
node scripts/native-settings.mjs
node scripts/verify-oip-bus.mjs
node scripts/native-projects.mjs
node scripts/native-controls.mjs
node scripts/native-world.mjs --verify --exe apps/native/target/release/oip-headless.exe --project examples/projects/jam-detect --steps 720 --input 31:Start=true --input 37:Start=false
node scripts/native-factory-bench.mjs 5 4 --world
cargo test --manifest-path engine/world/Cargo.toml --locked --release
```

Keep the world and desktop workspaces in their separate Cargo target
directories. They build some libraries with the same file names and
different dependency sets. Sharing the directory can replace a library
while Rust is running documentation tests. If the release linker runs
out of memory, append `-j 1` to the Cargo command to link one test
executable at a time.

The first command builds the standalone executable and runs the embedded
demo. It compares every one-second checkpoint and the final step against
two hosts in Node. The linked Wasm world reads the project archive and
builds its own scene. The script worker runs the editor plan with the
individual Wasm modules. A second run checks Start, Stop, emergency stop,
reset and two gate operations. The pipe test also checks paused
publication and host transfer. The guided test checks Jam Detection against
the Wasm engine before and after moving the eye and changing belt speed.
It also checks that an unknown parameter or edited package requests a fresh
binding. The catalog test places each of the 39 default definitions and
all [OIP Script examples](../examples/oip-script/) individually and compares world hashes at 60 and
120 ticks. It also compares live and replayed checkpoints before and after
a backward seek for an accumulating line and interlocked feeders with a
separate or shared sink. A fourth line moves a box with the gripper.
The project test compares native folder runs with archived and JSON
snapshots opened in Wasm. It checks assertion times, simulation and PLC
hashes, and experiment results against the editor runner. It also opens
the shipped Jam FBD, Gantry SFC and Carton Transfer archives on both targets
and compares all five saved tests. Feeder and Receiver also run separately
from their machine files for 120 steps. The experiments exercise a
deliberately failing check. The controls test
checks dynamic cargo, tag I/O and sensors alongside the exact ordered input
log. Jam Detection exercises the guided layout with a Start pulse. The
executable itself never loads a reference run.

To include an existing browser capture and repeat the timing comparison,
run the following from the repository root. Each trial gets a fresh Rust
process and a freshly constructed Wasm world in the same Node process.

```powershell
npm run native:headless:verify -- --reference e2e/out/native/simulation/browser.json --repeat 5
```

The Rust API exposes borrowed product poses through `World::motion`, device
outputs through `World::frames` and PLC outputs through `World::outputs`.
Consumers can read those between steps without requesting the JSON dump.

`loadMs` includes native world construction and PLC compilation.
`runMs`, `linkedMs` and `scriptMs` measure the fixed steps and checkpoint
generation in the executable, linked Wasm and script worker respectively.
The linked measurement advances in batches ending at each input or check.
The check compares scan counts too. With `--project`, this command
compares the exported layout to the script worker. Use
`node scripts/native-projects.mjs` for direct project file comparisons.
Timing excludes final dumps, printing, process launch, rendering, editor
work and real-time pacing. For the factory benchmark,
`totalMs` excludes the PLC and checkpoints. Add `plcTotalMs` for the complete
step cost. With `--world`, the separate `bindMs` covers preparing the native
plan. The default comparison includes project loading on all three hosts.
The script worker acknowledges a cargo inspection at step zero after it
finishes building the world and installing the PLC. Its `loadMs` includes
that request.

### Factory measurements

Run `node scripts/native-factory-bench.mjs 4 3 --station-arrays` to compare
Windows, linked Wasm and the script worker. Each sample starts a fresh process
for 240 ticks at 60 Hz. The benchmark discards the warm-up round and rotates
the host order. World and PLC hashes must agree every second. It records
every sample and the medians in `e2e/out/native/world/factory-headless-4s.json`.

Use `--case=reference` for the editor's 500-station program. It declares 500
arrays of 170 records, updates every record on each scan and runs the station
blocks and ladder rungs. `--case=factory` runs the same 1,000 parts idle.
`--station-arrays --case=stationArrays` shares one compiled loop among the
500 station blocks. `--case=dense` exercises 400 idle conveyors. The
`--case=production` line runs general contacts and the PLC with 200 moving
loads. The script worker checks each load for forward travel and height.

### Palletizer measurements

On Windows with a Ryzen 7 PRO 8840HS, five trials of 90 simulated seconds
at 60 Hz produced these timings. The release executable read the compiled
world from disk with `--world`. The comparison used the browser engine in
Node. Each trial checked all 90 pairs of world and PLC fingerprints against
both the Wasm run and a saved browser recording.

| Interval | Median | Range |
| --- | ---: | ---: |
| Native world load and PLC compilation | 34 ms | 30–43 ms |
| Native simulation and checks | 1.112 s | 1.078–1.240 s |
| Wasm simulation and checks | 2.389 s | 1.882–2.602 s |

Both completed 5,400 physics steps and 8,998 scans. The final world hash
was `-1749815389` and the PLC hash was `-871038775`. The ratio of median
run times was 2.15. This measures the complete change in simulation host,
including orchestration, bindings and the PLC execution engine. It cannot
isolate Wasm overhead or predict editor frame rates.

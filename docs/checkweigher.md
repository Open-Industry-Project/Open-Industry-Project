# Inline checkweigher

Import [the example folder](../examples/oip-script/checkweigher) as a project part.
The [manifest](../examples/oip-script/checkweigher/manifest.json) defines the
conveying box, three photoeyes and the center indicator. The
[OIP Script](../examples/oip-script/checkweigher/behavior.oips) draws the drums,
frame, feet, compression cells and sensor housings. It drives the belt, samples
the load, settles the measurement and grades each case.

## Running the line

Place the origin at the belt surface, 1 m above the floor. Material travels
along local +X. Butt level infeed and takeaway conveyors against the ends
at the same speed. The default deck is 1.2 m long and 1 m wide. At 0.4 m/s,
0.6 m cases on 2.1 m centers leave about 0.75 s of clear deck between them.
Run one case at a time. Cases touching one another can appear as a single
load. Separate them upstream.

The beams cross the belt 60 mm above it. The center beam must be blocked
and both end beams clear. The end beams sit 40 mm in from each end, so a
case resting across a seam cannot qualify just by standing still. For a
rectangular case of length `c` aligned with a deck of length `L`, the usable
travel is `min(c, L - 0.08 - c)` metres. Choose a speed that leaves at least
the settling time plus a few steps within that distance. A case too low to
break the beams, too long or too fast can pass without a decision.

The raw signal uses the actual support contacts, mass and change in vertical
velocity. A stack loads the deck through its base. The existing scale model
samples the underside and uses the stack's center of gravity to apportion
weight across supports. A case can overhang and still weigh its full mass
if the scale is its only support. The model estimates support forces and
does not simulate load-cell electronics, calibration drift or noise.

## PLC interface

| Default tag | PLC direction | Type | Meaning |
| --- | --- | --- | --- |
| `Run` | Output | BOOL | A driven false stops the belt. An undriven belt runs at the configured speed. |
| `Running` | Input | BOOL | Belt moving |
| `Centered`, `AtSeam` | Inputs | BOOL | Center eye blocked, either end eye blocked |
| `RawKg` | Input | REAL | Current deck load in kg, including transients and partial support |
| `MeasuredKg` | Input | REAL | Latched mean in kg, zero between cases |
| `Valid` | Input | BOOL | A result is available. Read it on the rising edge. |
| `Underweight`, `InRange`, `Overweight` | Inputs | BOOL | Exactly one is true while valid. The default accepted interval is 8 through 10.5 kg inclusive. |
| `Count` | Input | DINT | Number of decisions since the run began |

Local logic reads the previous step's sensor values. The first eligible
sample of at least 0.1 kg starts a window. A deviation greater than 0.05 kg
from that sample restarts it. A loss of eligibility empties the window.
After `settle` seconds (default 0.15), the part latches the mean and grade
together. Neither changes while that case leaves the platform. Both clear
after 0.08 s with all beams clear and less than 0.1 kg on the belt.

To change the upper limit during a linked run, replace `kg > 10.5` with
`kg > 9.5` in `weigh`. Send the complete updated source with the package
ID via [Core API](core-api.md) `input` / `reloadPackage`. Advance a step
and inspect the placement's `frame.tags`. A completed grade remains latched.
An unfinished measurement keeps its samples and uses the new limit when
it settles. A run edit enters its recording. Save the source separately
to make the change permanent.

## Engine support

The reusable primitive is a load-cell link bound to a REAL component output.
The linked rig requires a solid box. A weighing deck follows the same placement
rules as other [rig conveyors](native-world.md). No equipment name or grade
enters the engine.

| Area | Change |
| --- | --- |
| [Compiler](../engine/script/src/components.rs) and [schema](../engine/script/src/components/schema.rs) | Declare `component loadCell`, check its rig name and scalar REAL output, [retain source locations](../engine/script/src/physical.rs) for diagnostics and expose the field schema through capabilities. |
| [Placement binder](../engine/components/src/lib.rs) and [project compiler](../engine/world/src/project/oip.rs) | Resolve the output tag, allow REAL wiring, validate the target against a marked link and preserve the existing single-writer and local feedback rules. |
| [Rig loader](../engine/world/src/project/rig/links.rs) and [body builder](../engine/world/src/project/rig/bodies.rs) | Accept a single solid box, resolve its half extents and bind its actual physics body, including a conveying deck. [Placement](../engine/world/src/contact_scene.rs) and [scene edits](../engine/world/src/contact_scene/edit.rs) remap that ID. |
| [Cargo](../engine/world/src/cargo/weighing.rs), [sensors](../engine/world/src/sensors.rs) and [world step](../engine/world/src/lib.rs) | Query nearby unheld bodies before device evaluation, including sleeping bodies. Pass solver contacts, poses, masses, centers and vertical velocities to the existing [scale calculation](../engine/cargo-geometry/src/scale.rs). Each world's cargo geometry session keeps the velocity and support history for its own decks. |
| [Linked devices](../engine/world/src/devices/component.rs) and [publication](../engine/world/src/devices.rs) | Resolve each cell index at bind time and write the sampled kg to the physical output frame. The existing bus supplies the PLC and `previous` feedback. |
| [Signals](../engine/signals/src/devices/execute.rs) and [component migration](../engine/signals/src/reload/components.rs) | Recognize component code 15 and pass the live sample through the command batch on each tick, including ticks without a tag change. |
| [Part SDK](../src/core/parts/partApi.ts) and [component metadata](../src/core/parts/componentDefinition.ts) | Add the declared and [resolved](../src/core/parts/componentProgram.ts) types, output ownership and SDK level 62. Regenerate the SDK declarations, level record and package version. |
| [Part validation](../src/sim/validatePart.ts) | Collect [declared cell names](../src/sim/embeddedBehavior.ts), check them against the rig and advertise `unknown_loadCell` and the example through the [agent guide](../src/editor/agent/oipScriptGuide.ts). |
| [General simulation](../src/sim/componentPlan.ts) | Allow the [REAL binding](../src/sim/deviceCompiler.ts), stage the existing load readings in the compiled and [reference](../src/sim/componentReference.ts) paths and publish numeric values. |
| [Captured layouts](../src/sim/nativeWorldPlan.ts) | Export [cell bindings](../src/sim/loadCells.ts) through [initialBindings](../src/sim/world.ts) so the prepared contact plan uses the same deck IDs and dimensions. |
| [Checkpoint selection](../src/sim/simulationPlan.ts) | Use recorded replay for load-cell devices in the general host because a direct contact snapshot omits weighing history. Linked checkpoints already reconstruct from recorded inputs. |

The script compiler, component binder, signals and linked world have rebuilt
Wasm artifacts. The solver, scale equations, PLC compiler, logic instruction
set, recording format and Core API need no checkweigher-specific extensions.

## Verification

```sh
npm run check-part -- examples/oip-script/checkweigher --test examples/oip-script/checkweigher/sequence.json
npm test -- src/sim/checkweigher.test.ts src/sim/loadCell.test.ts
cargo test --manifest-path engine/world/Cargo.toml --test project_plan devices::load_cells
node scripts/verify-engine/checkweigher.mjs --save
```

The last command builds the [native replay example](../apps/native/headless/examples/replay_core.rs)
and saves two files in `.bench-sim/checkweigher/`. Open `line.oip` in the editor
and press Play to run the original thresholds. The unedited PLC totals after
23 s are one light, two accepted and one heavy. The linked Core API recording
in `recording.json` includes the threshold change, giving one light, one
accepted and two heavy. Omit `--save` to run without writing either file.
Use `--wasm-only` to skip the native comparison.

The [native load tests](../engine/world/tests/devices/load_cells.rs) check empty and
sleeping plates, pickup and release, and a 17 kg stack split evenly across
two supports. The [linked part tests](../src/sim/checkweigher.test.ts) check
both grade boundaries and reject a steady partial load. They also drop a
3 kg case onto a 7 kg case during settling. The first window must be discarded
and the only decision must read 10 kg. The
[general host tests](../src/sim/loadCell.test.ts) cover a rising platform
whose first acceleration sample depends on the velocity before a checkpoint.

The 100 Hz controller starts the conveyors and counts results. Four cases
of 7, 10, 12 and 10 kg cross the scale. The fourth arrives while the original
10.5 kg upper limit is in force. During settling the test saves a checkpoint
and lowers the limit to 9.5 kg. It compares the unchanged and edited runs
at the same step, checks the PLC totals, and verifies world and PLC hashes
on replay. A separate branch times warm Core API edits and individual step
requests. Step requests include inspection. Neither measurement includes
project setup, frame reads or replay.

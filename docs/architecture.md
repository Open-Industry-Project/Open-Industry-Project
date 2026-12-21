# Architecture: one engine, two shells

The **browser tab** and **desktop shell** (`apps/native/`) run the same simulation.
The [Rust runtime](../engine/runtime/src/lib.rs) owns the fixed clock and
phase order. The [Rust component compiler](../engine/components/src/lib.rs)
binds OIP Script and SDK component declarations to each placement. The
[OIP Script runtime](oip-runtime.md) shares code across placements and
connects the PLC and devices through indexed signals. A
[Rust kernel](unified-engine.md#rust-kernel) runs actuator and belt commands
and tests beams against deformable parcels. The browser runs its WebAssembly
build, the typed PLC engine and the Rust wgpu viewport. The [Rust scene compiler](../engine/world/src/scene.rs)
and [compatibility planner](../src/sim/projectPhysics.ts) select [compiled conveyor motion](guided-physics.md) and
[general contacts](physics-migration.md) with the same clock and motion reader.
Each run has one authoritative set of poses.

The [desktop app](native-desktop.md) runs on Windows, Linux and macOS. It links the
runtime, kernel, contacts, PLC compiler/runtime (Wasmtime) and renderer as native
Rust (`oip-native` and `oip-headless`). The renderer uses DirectX 12 on Windows,
Vulkan on Linux and Metal on macOS. The Chromium Embedded Framework
draws the editor's interface above the native viewport. Its Web Workers
host JavaScript SDK callbacks and external controller modules.

The editor runs directly in a browser, including on phones. The [desktop shell](native-services.md)
adds local TCP PLC connections, watched part and project folders, `.oip` and `.oippart`
file associations, MCP and Live link. Windows builds can be packaged as MSIX.

## Layers

The [Core API](core-api.md) composes the same project, PLC and simulation modules
in a headless session. The editor, agent tools and command-line tools can call
individual operations directly without a transport or a running editor.

`src/` is split into layers whose dependency directions are enforced by lint
(`eslint.config.js`, `no-restricted-imports`):

| Layer | May import | Job |
|---|---|---|
| `src/core/` | nothing downstream - no DOM, graphics, React or physics bindings | headless scene/simulation/PLC model; portable and deterministic |
| `src/sim/` | `core` + Rust Wasm + `plc` | world commands and snapshots, script worker and test runner |
| `src/render/` | `core`, asset decoders and [Rust wgpu](renderer-parity.md) | incremental scene tables, input and viewport |
| `src/plc/` | `core` | PLC source tools, Rust compiler bindings and WebAssembly host |
| `src/editor/` | every layer | the React UI |
| `src/collab/` | `core` + `editor` + its yjs/codemirror stack (not `plc`, `sim`, `render` or physics bindings) | Yjs live editing; it drives the editor store, and `editor` imports it in turn |

The renderer and editor tree both read the flat scene model in `core`.
Saved projects contain no renderer objects.

## Part execution

The [OIP Script compiler](../engine/script/src/lib.rs) turns a package into
checked instructions and physical component declarations. The
[binder](../engine/components/src/lib.rs) resolves parameters and ports for
each placement. The [Rust world](../engine/world/src/lib.rs) runs the code
against indexed slots on the [signal bus](../engine/world/src/bus.rs).
Placements share instructions and keep their own registers, feedback
and device state. A [compatible source edit](oip-runtime.md#live-logic-edits)
replaces code for all affected placements at a step boundary.

The [script worker](unified-engine.md#browser-worker-selection) also supports
JavaScript callbacks. A callback receives a [`PartContext`](../src/core/parts/partApi.ts)
with methods such as `setSurfaceVelocity`, `drive`, `setJoint`, `setGrip`,
`sense`, `readTag`, `writeTag`, `spawn`, `despawn` and `zone`. The host
supplies observations, applies commands to the Rust physics module and
manages the [sandbox](part-sandbox.md).

## Determinism

The fixed clock drives PLC releases, device updates and motion. A loader
or editor can take longer on one machine without changing their order.
[Randomized feeds](../engine/signals/src/builtin_feed.rs) keep a seed
per placement. The [SDK generator](../src/core/rng.ts) uses the same
Mulberry32 algorithm. [Replay](#recording) compares world and PLC
fingerprints at the same simulation steps in native builds and in Wasm.

## One simulation run

The [Rust session](../engine/world/src/session.rs) owns the live run on desktop
and in the [linked browser worker](unified-engine.md#browser-worker-selection).
It applies editor commands, schedules the controller and physics, records
inputs and publishes changes. The native executable and Wasm build use the
same [scene compiler](../engine/world/src/scene.rs) and
[review cursor](../engine/world/src/review.rs).

For JavaScript callbacks, external controller modules and specific profiling
modes, the [script worker](unified-engine.md#browser-worker-selection)
uses [`FixedRun`](../src/sim/fixedRun.ts) to own the world, fixed step duration, attached
controller and optional input capture. [`SimulationEngine`](../src/sim/engine.ts) adds
contact physics, scene edits and native checkpoints. [Guided lines](guided-physics.md) use the
same clock with a fixed layout and a Rust solver. Headless callers step without
a viewport or wall clock. In Play the runtime controls pacing, pause, manual
steps and publication. The [host](../src/sim/runHost.ts) supplies the project
bindings, breakpoint checks and frame encoder. The worker orders editor messages
and handles controller reuse. Disposing the engine frees the world and any
controller thread it still owns.

1. Apply inputs at the current completed step. Commands that edit controller memory or
   replace its inputs first settle scans due for that step. A paused drag does not scan.
2. Settle due scans once. Step zero has no scan, so the first scan sees the first part
   outputs. Read any PLC checkpoint before the next scan can change memory.
3. The runtime advances the world in the following order. The links here
   describe the script worker's [`SimWorld`](../src/sim/world.ts).
   - Begin the cargo snapshot, seed authored units when due and cull fallen cargo.
   - [`PartExecution`](../src/sim/partExecution.ts) visits scheduled parts in attachment
     order. Each part senses before it acts. Later sensors can see cargo edits from
     earlier parts. Only this phase can write part tags.
   - Close tag writes. The threaded PLC may now start the next scan. A paused step
     or a watched variable keeps that scan at the next step boundary.
   - Collect flow facts from the sensed rows and beams. Drive holds, the pilot and
     rigs, then align assemblies after any releases.
   - [`PhysicsStep`](../src/sim/physicsStep.ts) syncs conveyor surfaces for the parts
     called this tick. The runtime advances the Rust contact world one tick.
   - End the cargo snapshot and advance the shared step count once.
4. Checkpoint the completed world. Replay checks the PLC and world at the same two
   boundaries. A [save point](unified-engine.md#branching-live-runs) also preserves
   the controller, physics, parts and flow history needed to continue.

[Linked project trials](../src/sim/linkedTrials.ts) run eligible tests in the
[Rust world](../engine/world/src/trials.rs). The [script-capable runner](../src/sim/projectTestRunner.ts)
handles the remaining tests, including controller comparisons.

The [unified engine contract](unified-engine.md) describes typed signal ownership,
slot binding, the threaded handoff and reference execution.

### Recording

The input log starts with the scene and records ordered inputs, checkpoint hashes and
the final world hash. Capture can end early while simulation continues. Treat scene
and input messages as immutable. A headless run that needs replay must embed the
referenced part definitions in the initial scene.

The [Rust recording core](../engine/recording/src/lib.rs) is shared by timeline playback,
Live Share, headless recordings and input replay. It stores packets, tag changes and selected PLC values,
indexes snapshots, packs pose deltas, interpolates cargo and parcel vertices and checks
the replay schedule. TypeScript supplies scene metadata, program inputs and UI state.
Rebuild the standalone module with `npm run build-engine -- --recording`.

The editor encodes published frames on its recording worker. On a seek it immediately
draws a sample, then asks a separate worker to reconstruct the nearest completed step.
The [cursor](../src/sim/replayCursor.ts) holds one log for the paused run. It reuses
verified local copies or a verified engine for forward seeks. The Rust cursor keeps
bounded keyframes, so a backward seek or a branch starts from the nearest one. It can replay
from the start when scripts or the current layout prevent restoring a copy. A branch runs in
this worker with its own world and PLC. It cannot write to the live simulation.

**Resume from here** changes the live run instead. The review's verified hashes go with the
step to the live worker, which [rewinds its world](../engine/world/src/session/rewind.rs) and replies
before the next frame. [SimClient](../src/sim/client.ts) then truncates what it kept of the run, and the
[editor](../src/editor/controller/rewind.ts) restores the attached program, the run's own cargo
and the recording. Only the Rust world goes back. A project on the script worker does not
offer it, because part scripts keep private state that cannot be copied.

The controller reads selected Watch names from its arena on every completed release.
Rust compares those slots and keeps the changes between publications. The editor
indexes the resulting [intervals](../src/core/live/scanHistory.ts) by release time.
A temporary `trace_tags` request runs alongside this recording and can select other names.
When both selections are empty the controller can batch releases.

[`record-project`](../src/sim/projectRecording.ts) advances the same Rust session as Play
in batches ending at the requested frame times. The [session's tag observer](../engine/world/src/session/tags.rs)
compares each controller output and each part writer at every step. External links take precedence
over controller values. A large burst can arrive in several messages before the next frame.
Turning recording off releases the observer. Re-enabling it captures the current values.
Scenes with JavaScript callbacks or unsupported layouts use the script host.

Headless callers can create
[`EngineRecording`](../src/sim/engineRecording.ts) before stepping, call `sample()` at
their chosen cadence and call `file()` before disposal. Use one tag reader per run.
Pass selected names as the third constructor argument, for example
`new EngineRecording(engine, undefined, ['Count', 'Pulse'])`. Each `sample()`
drains the pending PLC changes even when the frame has no sampled Watch table.
Both paths use the version 1 recording writer. Including the input log is optional
because it carries the project and controller source.

### Physics capacity and conveyor contacts

[`physicsCapacity`](../src/sim/physicsStep.ts) estimates the initial
allocation for the Rust body registry and the command table. The factory
workload uses 42 bodies per 20 installed components plus one per box. Each
table can grow with live edits and spawning. If the registry cannot
allocate a body, the source refuses the spawn before publishing a product.

[`ConveyorFacets`](../src/sim/conveyorFacets.ts) indexes native slots by the command
object that drives them. A command can drive several bodies. Releasing one body
removes only its slots before reuse. This keeps surface updates proportional to the
entries driven this tick even immediately after a scene edit.

## Runtime state and publication

The linked world samples the [PLC and part images](oip-runtime.md#editor-snapshots)
at publication time. A frame can retain an unchanged bank or send a
partial update. The editor applies every update in order, even when it
skips drawing that frame. Reading an older snapshot still gives the
values at its publication.

Each simulation owns its mutable cargo. In the contact world the
[Rust cargo registry](../engine/contact/src/cargo.rs) assigns product ids,
maps them to rows and tracks free slots. In the script worker, [CargoSlots](../src/sim/cargoSlots.ts)
keeps the SDK objects in matching order. A body keeps its slot until removal. The dense
row order follows creation order for physics queries, sensor tie breaks and recordings.
Flow facts use the slot to retain state across row shifts and check the id before reuse.
On a layout change the [Rust bridge](../engine/contact/src/bridge.rs)
registers one body ID per consecutive run of rows. Each read compares pose
bits for dirty rows in that order, writes the changed runs and indicates which components
changed. Rust owns the buffers. Host readers rebind after Wasm memory growth.

Rigid queries use the same pose and change slices as the solver. Each moving
load expands to all its pieces. Grid queries, culling and flow facts
use those rows on consecutive snapshots. The Rust floor grid stores each row in a
linked bucket. Crossing a cell boundary changes only that row's membership.
The contact module caches query candidates and tracks sensor region revisions.
It returns fallen bodies in removal order so deleting a row preserves the
indices of remaining candidates.
Candidates are sorted by row before a query that depends on order. Conveyor
starts use the grid to narrow live bounds checks unless a joined load or a
pose write during the step makes the row bounds unreliable.

Flow facts locate supporting conveyors through a separate floor grid built from
the scene. Large decks that would span more than 64 cells are checked separately.
The closest surface wins, with scene order breaking ties across both lists.
The behavior bus lists sensors whose beams or tags changed during this tick in
attach order. Flow tracking checks those sensors and expiring clear gaps, with
a full pass when the reader list changes.

Publication collects movement across steps. In an isolated worker, fixed cargo columns
share one buffer per layout. Position and rotation each get an immutable buffer
when that column changes. The worker
finishes writing before posting and never reuses published memory for writes. The view
and recorder can therefore retain different frames without blocking physics. Headless
and non-isolated callers receive an independent transferable buffer. The view and
recorder each track their last publication. A reader that skips one publication
merges the two sorted row lists. A longer gap, a layout change or a different
stream requires a complete frame.

### Script worker scheduling

The behavior bus keeps tag writers and beam readers in attach order. Changes to the
part list invalidate both lists. Tag and beam revisions let flow facts skip unchanged
signals and the PLC worker reuse the input image. Scans and timers still advance on
the simulation clock, including steps with no new inputs.

After a reactive part has waited on unchanged inputs, `PartSchedule` can remove it
from the step loop. A bit per behavior preserves attach order. The scheduler watches
the tag names read on the last call, conveyor speed dependencies and rig feedback.
On waking, a part compares edges against the preceding step, including tags it starts
reading on a new branch. A layout, sensing or controller ownership change, a click or
an explicit wake puts every behavior back through the normal input checks.

The [registered beams](../src/sim/nativeSensors.ts) share the Rust pose
and query tables. Clear readers wait until a ray hits. A single beam can
also wait while the same carton stays across it at the same distance with
the same colour and marks. A new carton at the same distance must still
become the target for marking. A mark or cargo edit wakes later readers in
the same step. A pilot body or a changed layout forces a recheck. The
reference scheduler uses a floor grid to find clear beams near changed cargo.

Parts that need other sensing, motion, a closed gripper, a running travel counter or a check
of the entire tag table still get a visit each step. A visit can leave the script
asleep. The wait audit checks scheduled omissions against the full inputs.

Between worker publications the behavior bus collects the part ids that wrote commands,
changed tags, changed beam readings or changed conveyor speeds. The frame encoder updates
private output tables for those ids and compares the entries against the last values sent.
When a part starts or stops writing a field, the encoder rebuilds the tables in attach
order. Reattaching parts resets the published records because their order can change.
Cargo marks can change in place, so the encoder checks them and any beam carrying them
on every publication. Only the publishing worker drains these sets. Inspection and
recording can read a complete frame without consuming pending changes.

## Catalog and project packages

The [catalog](../examples/parts/) uses the same package format as
project parts. Each project keeps the definitions it uses in its
[own library](part-sources.md).

A part has a manifest, geometry and one behavior file. All catalog parts
use OIP Script (`behavior.oips`). The editor and both simulation hosts
resolve the same local definitions. `npm run build-parts` generates the
catalog and an exact-source cache for editor previews in
`src/core/parts/oipBuiltins.generated.ts`. Common parameter descriptions
appear once in that cache, preserving the original text and compiler output.
The [Rust compiler](../engine/script/src/lib.rs) checks edited OIP source.
Custom JavaScript callbacks (`behavior.js`) receive the SDK's `PartContext`
in the [script sandbox](part-sandbox.md).

See the [part authoring guide](part-authoring-guide.md) for examples in both languages.

## The PLC engine: one model, IEC front ends

The PLC model separates configurations, tasks, program types and instances.
The [Rust compiler](../engine/plc-compiler/src/source_build.rs) checks the program
and emits a controller image with a typed memory layout and WebAssembly bodies.
[Native and browser hosts](plc-typed-storage.md#execution-hosts) run those bodies
on the simulation clock. The [PLC source tools](../src/plc/) also support editing,
watching variables and exchanging programs.

Structured Text, [ladder](ladder.md), [SFC and FBD](plc-diagrams.md) share this
execution path. The simulator implements a subset of IEC 61131-3, a subset of
the PLCopen motion function blocks and the PLCopen XML 2.01 exchange format.
It is not certified. [Open-source oracles](st-conformance.md#how-the-claim-is-checked)
check portability and behavior. Vendor controllers are connection targets.
The exchange tools handle file format differences such as PLCopen pin aliases.

- **Share declaration edits.** The [ladder declaration pane](../src/editor/components/plc/LadderVariables.tsx)
  and the organizer use [the same declaration operations](../src/plc/tags.ts)
  to add, retype, move, delete and rename variables. Renaming respects scope and
  updates the corresponding scene wiring. Keep edit logic shared across views.
  Document why any exception is necessary and when it can be removed.
- **Preserve source positions in each front end.** A compiler diagnostic for a
  ladder contact or coil should point to the operand on its rung.
  [Ladder tests](../src/plc/ladder/ladder.test.ts) check these positions and messages.
- **Preserve unsupported source.** The [dialect marker](../src/core/dialect.ts)
  `stDialect` denotes IEC when absent or set to `"iec"`. For other dialect names,
  the editor preserves the text across [loads and saves](projects.md) and refuses
  to edit or run the program.

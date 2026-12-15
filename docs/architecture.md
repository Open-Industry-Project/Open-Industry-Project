# Architecture: one engine, two shells

oip-web is built around a single portable **TypeScript simulation core** that runs on two
shipping surfaces, the **browser tab** and an **Electron desktop shell**, over the same
Chromium/V8 + three.js + Jolt-WASM stack. There is one engine. The surfaces differ only in
what the shell around it can do.

The browser is the primary surface: it needs no install, a link opens it, and it runs on phones.
The desktop shell adds what a tab can't do: hardware I/O, filesystem access (watched
custom-part folders, project files) and OS-level packaging. It adds capabilities, not
performance. Both shells run the same physics and renderer.

## Layers

`src/` is split into layers whose dependency directions are enforced by lint
(`eslint.config.js`, `no-restricted-imports`):

| Layer | May import | Job |
|---|---|---|
| `src/core/` | nothing downstream - no DOM, three, React, Jolt | headless scene/simulation/PLC model; portable and deterministic |
| `src/sim/` | `core` + `jolt-physics` + `plc` | physics stepping, with the PLC scan interleaved in-worker |
| `src/render/` | `core` + `three` | the three.js view of the scene |
| `src/plc/` | `core` | the PLC engine (IEC 61131-3: Structured Text, IEC ladder) |
| `src/editor/` | every layer | the React UI |
| `src/collab/` | `core` + `editor` + its yjs/codemirror stack (not `plc`, `sim`, `render`, three or Jolt) | Yjs live editing; it drives the editor store, and `editor` imports it in turn |

The flat, engine-neutral scene model in `core` is the source of truth. The renderer's scene
graph and the editor's tree view are materialized views rebuilt from it. Nothing binds
project content to a renderer object.

## The `PartContext` seam

Part behavior never touches an engine API directly. It calls an abstract interface,
`PartContext` (`src/core/parts/partApi.ts`), with methods such as `setSurfaceVelocity`, `drive`,
`setJoint`, `setGrip`, `sense`, `readTag`/`writeTag`, `spawn`/`despawn` and `zone`. The sim host
implements it over Jolt-WASM on both shells. A part never raycasts or queries the scene. What it
may know arrives through `sense` and the context's other readings. Two things follow:

1. **The engines can change under the parts.** The renderer and physics change behind the seam
   (the WebGPU and WebGL renderer paths, a Jolt upgrade) without touching any part's behavior.
2. **A part can be reloaded during a run.** An edited package is swapped into the running sim, and
   the worker rebuilds only the parts that use it (`reloadSimPackage` in `src/editor/controller.ts`).

## Determinism

The simulation core is deterministic by construction. The physics worker owns the clock, and
everything else (PLC scans, motions, view animations) follows sim time, never wall-clock.
Randomness goes through a seeded `Rng` (`src/core/rng.ts`), never `Math.random`. Identical inputs
replay to identical states on both surfaces.

## One simulation run

[`SimulationEngine`](../src/sim/engine.ts) owns a world, its fixed step duration, the
attached controller and optional input capture. The caller owns pacing, package
registration and publication. Headless callers step without a viewport or a wall
clock. The live worker also handles pause, breakpoints, controller reuse and editor
messages. Disposing the engine frees the world and any controller thread it still owns.

1. Apply inputs at the current completed step. Commands that edit controller memory or
   replace its inputs first settle scans due for that step. A paused drag does not scan.
2. Settle due scans once. Step zero has no scan, so the first scan sees the first part
   outputs. Read any PLC checkpoint before the next scan can change memory.
3. Advance [`SimWorld.step`](../src/sim/world.ts) in this order.
   - Begin the cargo snapshot, seed authored units when due and cull fallen cargo.
   - [`PartExecution`](../src/sim/partExecution.ts) visits scheduled parts in attachment
     order. Each part senses before it acts. Later sensors can see cargo edits from
     earlier parts. Only this phase can write part tags.
   - Close tag writes. The threaded PLC may now start the next scan. A paused step
     or a watched variable keeps that scan at the next step boundary.
   - Collect flow facts from the sensed rows and beams. Drive holds, the pilot and
     rigs, then align assemblies after any releases.
   - [`PhysicsStep`](../src/sim/physicsStep.ts) syncs conveyor surfaces for the parts
     called this tick, steps Jolt once and keeps conveyed cargo awake.
   - End the cargo snapshot and advance the shared step count once.
4. Checkpoint the completed world. Replay checks the PLC and world at the same two
   boundaries. The hashes detect divergence. Resuming from a saved state would also
   require restoring the controller, physics and part state.

The project-test runner uses the engine for the world lifecycle and physics step. Its
test scheduler owns scan-level assertions, injected faults and controller comparisons.

### Recording

The input log starts with the scene and records ordered inputs, checkpoint hashes and
the final world hash. Capture can end early while simulation continues. Treat scene
and input messages as immutable. A headless run that needs replay must embed the
referenced part definitions in the initial scene.

The visual timeline samples frames separately and keeps exact tag changes between samples.
The editor encodes published frames on its recording worker. Headless callers can create
[`EngineRecording`](../src/sim/engineRecording.ts) before stepping, call `sample()` at
their chosen cadence and call `file()` before disposal. Use one tag reader per run.
Both paths use the version 1 recording writer. Including the input log is optional
because it carries the project and controller source.

### Physics capacity and conveyor contacts

Jolt and the native conveyor listener allocate their tables when a world is created.
[`physicsCapacity`](../src/sim/physicsStep.ts) estimates space from the initial
scene count including cargo. The factory workload uses 42 bodies per 20 installed
components plus one per box. The estimate allows 2.5 bodies, one contact constraint
and one conveyor surface per scene entry, within fixed bounds. Small worlds keep
the defaults. Live edits and spawning use the remaining space. A complex rig can
exhaust it sooner, and the next run sizes the tables from the edited scene.

[`ConveyorFacets`](../src/sim/conveyorFacets.ts) indexes native slots by the command
object that drives them. A command can drive several bodies. Releasing one body
removes only its slots before reuse. This keeps surface updates proportional to the
entries driven this tick even immediately after a scene edit.

## Runtime state and publication

The simulation worker owns mutable cargo. A body keeps its slot until removal. The dense
row order follows creation order for Jolt queries, sensor tie breaks and recordings.
Flow facts use the slot to retain state across row shifts and check the id before reuse.
On a layout change Jolt's `BodySnapshot` reads all poses and indexes the runs of
rows belonging to each body. Between solver updates it refreshes active bodies
and any bodies that went to sleep since the last read. The deactivation callback
only marks bits, so it can run on Jolt's worker threads. The reader compares pose
bits and returns changed runs in row order. Every cargo pose write outside the
solver activates the body. A build without tracking or a system with another
activation listener uses a full read and compares pose bits in TypeScript.

Each moving load expands to all its pieces. Grid queries, culling and flow facts
use those rows on consecutive snapshots. The floor grid stores each row in a
linked bucket. Crossing a cell boundary changes only that row's membership.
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
share one buffer per layout and poses share one buffer per moving frame. The worker
finishes writing before posting and never reuses published memory for writes. The view
and recorder can therefore retain different frames without blocking physics. Headless
and non-isolated callers receive an independent transferable buffer. The view and
recorder each track their last publication. A reader that skips one publication
merges the two sorted row lists. A longer gap, a layout change or a different
stream requires a complete frame.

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

When every beam on a waiting part reads clear and no cargo is nearby, `BeamSchedule`
indexes its beam bounds by floor cell. Changed cargo rows wake nearby readers before
the parts run. When many boxes move, the pose snapshot omits the changed-row list.
If there are at least as many parts with beams as cargo rows, the scheduler checks
every row against the same index. Otherwise it revisits the sensors directly.
The normal beam cast still decides what each sensor sees. A cargo list edit during
the step wakes later readers in time to see the edit. A pilot body, changed layout
or gap in pose revisions forces a recheck.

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

## Parts: the catalog is built on the public SDK

Every first-party part ships as an ordinary **Part SDK** package. The built-in catalog is
authored against the same public surface (`packages/part-sdk/`) that user-created parts
use, so the catalog doubles as a set of worked examples (`examples/parts/`).

A part is a set of portable artifacts: a manifest/rig (`rig.json`), a GLB, declarative
collision, and a behavior module (`behavior.ts`). Packages load through one registry seam
from committed data and hot-reload in dev. There is no runtime code-generation layer (the
bundled parts are built offline from their `part.js` sources and committed). Because
the artifacts are engine-neutral and behavior is sandboxed to the SDK's `PartContext`, a
part opens on web and desktop alike and can be shared across users and installs.

See `docs/part-authoring-guide.md` for the author-facing tour of the SDK.

## The PLC engine: one model, IEC front ends

The PLC engine in `src/plc/` is one model and one runtime: the IEC 61131-3 software model
(configuration, task, program instance; program TYPE kept apart from instance), a checker, two
scan engines (docs/plc-typed-storage.md), the task scheduler on sim time, and the sim link. It
implements a subset of IEC 61131-3, a subset of the PLCopen motion function blocks and the PLCopen
XML 2.01 exchange format. It is not certified. Open-source implementations (OpenPLC, MATIEC,
STruC++) are test oracles. Vendor controllers are connection targets. None is the specification.
Each language it reads is a **front end** that produces a checked program in that model's terms
(`src/plc/program.ts`): Structured Text, and IEC ladder (`docs/ladder.md`), which lowers to ST. The
runtime consumes it unchanged, so one set of oracles tests the runtime whichever language the
program was written in. Differences between IEC toolchains' file formats are held as data (the
PLCopen reader's pin aliases, `ladderExportCaveats`), not separate engines.

The rules:

- **One declaration layer, `src/plc/tags.ts`.** A variable is one declaration in the program
  text. So declare, retype, move and delete exist once, whichever surface asks (the ladder's
  declaration pane `components/plc/LadderVariables.tsx`, the organizer). So does rename, which follows
  scope and carries the scene's wiring with it.
- **Never a second copy of an edit.** Two surfaces may differ in what they show and where a
  thing is reached, but the change they make to the program is the same change. Two copies drift
  apart as each gains features the other lacks. So a fork made on purpose states what would have
  to be true to retire it, not only why it exists.
- **Checker rules for a front end sit beside the checker (`checker.ts` and its `check*.ts`
  modules), never as branches inside it**
  (ladder's `LD_ROLES` is the pattern).
- **A saved program may name a dialect this build does not have.** The program document's
  `stDialect` (`src/core/dialect.ts`) is a forward-compatibility marker. Absent means IEC. Any
  other value is refused at run time with a plain message, and the text is kept byte for byte
  through every load and save (`docs/projects.md`).

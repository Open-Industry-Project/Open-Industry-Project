# Unified simulation engine

[oip-runtime](../engine/runtime/src/lib.rs) defines the order of a factory step.
During Play it also manages the clock, manual step queue, breakpoint stops and
frame publication. The [Rust session](../engine/world/src/session.rs) connects
the runtime to a [factory world](factory-world.md) on desktop and in WebAssembly.
The [script worker](../src/sim/worker.ts) hosts JavaScript callbacks and
external controller modules. It uses [FixedRun](../src/sim/fixedRun.ts) and the
[step host](../src/sim/runHost.ts) to coordinate those callbacks with the
same Rust components, OIP instructions and PLC scan modules. The PLC can
run on a separate thread in this host.

- **Browser Play** [selects a worker](#browser-worker-selection) at the start
  of each run. The [physics plan](#project-physics)
  selects guided motion for compatible conveyor lines or general contacts.
- **Project tests and input replay** call the runtime once per requested
  tick, starting at the world's current step. A restored checkpoint can
  continue without a live timer. Tests use the same automatic plan as browser
  Play. [Replay](physics-migration.md#compatibility) uses the recorded layout.
- **[Windows desktop Play](native-desktop.md#simulation-and-plc-execution)**
  uses the [Rust factory world](factory-world.md) for supported plans, including
  headless execution. The [script worker](../src/sim/worker.ts)
  runs the shared worker logic and part SDK in Chromium when required.

Authors define machines with rig data, [OIP Script](oip-runtime.md) and
[component declarations](part-authoring-guide.md). A custom SDK part can
also supply sandboxed JavaScript callbacks. The PLC controls the machines and physics advances
the products they handle. The [Rust viewport](renderer-parity.md) reads
published [motion data](world-motion.md) independently of stepping.

## Execution paths

The desktop and browser build the same Rust libraries for different targets.
The editor sends the authored scene on startup and commands during a run.
The renderer consumes published motion independently of the simulation clock.

```mermaid
flowchart LR
    Editor[TypeScript editor] -->|commands| Session
    Session -->|snapshots| Editor
    File[Project file] --> Project
    subgraph Engine[Shared Rust engine]
      Project[Project reader] --> Scene[Scene compiler]
      Scene --> Parts[OIP Script compiler]
      Scene --> PLC[PLC compiler]
      Session[Session] -->|load and edit| Scene
      Session <--> Record[Recording and replay]
      Session -->|commands| Scheduler
      Checks[Tests and analysis] --> Scheduler
      Parts --> Devices
      PLC --> Controller
      subgraph World[Fixed-step world]
        Scheduler[Scheduler] --> Controller[PLC runtime]
        Scheduler --> Devices[Parts runtime]
        Controller <--> Bus[Signal bus]
        Devices <--> Bus
        Devices <--> Physics
      end
      World -->|state| Session
      World -->|poses| Render[Renderer]
    end
```

| Host | World commands and snapshots | PLC scan modules |
| --- | --- | --- |
| Windows | Desktop worker and native process | Wasmtime |
| Browser | Web Worker and linked Wasm world | WebAssembly instances in the worker |
| Headless | Project files, CLI and worker pipe | Wasmtime on Windows or WebAssembly in Node |

The [step contract](#one-fixed-step) defines how the PLC, parts and physics
use the [signal bus](#signal-ownership). The [OIP runtime](oip-runtime.md)
describes the instruction layout, instance state and memory limits.

## Browser worker selection

[SimClient](../src/sim/client.ts) [selects the linked Rust world](../src/sim/physicsSignature.ts)
when every placed part uses OIP Script and any attached PLC can run
from source. A PLC can run in an empty project. Buildings, groups and
annotations can accompany it. Rust checks package signatures, hierarchy
and world-space placements. Parent links determine event ownership.
The scene compiler can use project-local OIP sources for changed definitions,
including [straight conveyor beds and custom controllers](native-world.md#ownership).
If it needs more geometry information, a [temporary worker](../src/sim/nativePlan.worker.ts)
can prepare the initial layout. A plan or command outside the Rust world's
capabilities can still require the script worker. The recording keeps
the worker choice for review.

The [script worker](../src/sim/worker.ts) handles JavaScript callbacks,
external controller modules and the `plcthread`, `physicsraw` and `perfparts`
diagnostic modes. It can run the PLC on its own thread and reuse the
controller after Stop. For diagnostics, `?world=wasm` requests the linked
world and `?world=worker` selects the script worker. The
[browser test](../e2e/verify-linked-world.mjs) checks automatic selection,
forces, watch snapshots and array I/O through a real editor session. It
also [checks a flow pause and live source reload](../e2e/probes/world-handoff.mjs)
after 90 simulated seconds on the palletizer.

In the linked worker [the host](../src/sim/webWorld.ts) loads the module and
catalog on demand, delivers messages and sets a timer for the next wake
requested by Rust. [The PLC bridge](../src/plc/worldController.ts) instantiates
the compiler's scan modules in separate memories. Rust owns the run clock,
scan releases, motion and recording. The worker publishes changed rows and
binary poses, and uses an isolated session to review a recording.
The [snapshot format](oip-runtime.md#editor-snapshots) retains stable
signal banks between published frames on both platforms.

## One fixed step

[World](../engine/world/src/lib.rs) completes the PLC scans due at the
current boundary. No scan is due on step zero, so the first scan sees
the sensors set by the first parts phase. The runtime prepares cargo,
evaluates devices, samples flow, applies drives and advances physics.
The recorder checks the PLC before the step and the resulting world
after it. Breakpoints can stop the run between steps.

The script worker uses a [step host](../src/sim/runHost.ts) and
[physics adapter](../src/sim/physicsStep.ts) for the same sequence.
With a [dedicated PLC worker](../src/sim/plcThread.ts), the next scan can
start as soon as parts have written their tags.

During a deferred start, a controller can be compiled into the scene before
its attachment command arrives. The [live queue](../engine/world/src/session.rs)
and [replay cursor](../engine/world/src/review.rs) use command order to decide
whether a write has a target. [Tests](../src/sim/webRebind.test.ts) send the
same commands on either side of attachment and verify both replay paths.

The [PLC clock](../engine/runtime/src/plc.rs) releases each controller's
tasks on simulation time. The linked world uses this clock on both
targets. In the script worker and script-based project tests the
[clock adapter](../src/plc/taskClock.ts) instantiates the Rust module in
Wasm, with independent state per controller. The [PLC compiler](plc-typed-storage.md)
generates each program's scan code separately. The host runs a body
when its task is released.
See [PLC device I/O](../src/plc/DEVICE-IO.md) for the scan boundary.

A compiled belt can complete the step internally. When it needs general
contacts partway through, it transfers only the remaining physics work.
The worker serializes commands behind the module load. The runtime resumes
at the checkpoint without repeating the scan, behavior or integration.
Stop and restart invalidate pending publications and leave the completed
recording available to the caller.

## Replay and validation

The [Rust replay plan](../engine/recording/src/plan.rs) receives the input
steps, checkpoint digests and requested probe steps for the interval being
played. The [Rust review cursor](../engine/world/src/review.rs) owns an
isolated world and its controllers. The [script host](../src/sim/replayRun.ts)
supplies the corresponding script state for callback recordings. A seek validates its restored hashes before
advancing. Checks at a boundary precede the inputs recorded at that step.
Inputs at the end of a recording are delivered without taking an extra step.
During a comparison, the plan reports differences and continues so the caller
can inspect later checkpoints.

[Recording analysis](../engine/world/src/review/analysis.rs) uses the same
cursor for CLI and agent reports. Verification stops at the first failed
checkpoint. A retest checks the baseline before substituting the program.
A state query sorts and deduplicates the requested steps, captures values
before interventions on each boundary and runs through the next check.
The caller can inspect a divergent sample with `verified: false`. A hash
mismatch is a result. The [report client](../src/sim/replayAnalysis.ts)
uses the script host for recordings that require callbacks or an unsupported
binding. Requests for interventions alone read the log directly.

## Signal ownership

The linked world owns a [Rust signal bus](../engine/world/src/bus.rs).
Binding resolves scalar ports and array elements to integer slots. The
[parts runtime](oip-runtime.md) keeps local state, subscriptions and the
previous values for each placement. The script worker uses
[BehaviorBus](../src/sim/behaviorBus.ts) with the same two directional images.
A name can exist in both directions with different values.

The [Windows service](native-services.md#desktop-polling) connects the external
PLC clients. The [Modbus](../engine/modbus), [S7](../engine/s7) and
[SLMP](../engine/slmp) modules share packet validation and encoding across
the native service and WebAssembly. The network runs on wall time. The
editor exchanges sensor values and complete controller images at frame
boundaries. Replaying a command uses the recorded values without connecting
to the endpoint.

| Direction | Writer | Reader | Lifetime |
| --- | --- | --- | --- |
| Part to PLC | Part execution, in attachment order | PLC input ports | Stable from the end of the parts phase through the next input latch |
| PLC to part | Program outputs overlaid by external links | SDK reads and reactive subscriptions | Stable throughout a parts phase |

In the script worker [SignalImage](../src/core/signalImage.ts) assigns one slot per writer.
The [Rust signal module](../engine/signals/src/lib.rs) owns the typed columns, compares
each latched image and returns the changed slots in writer order. A byte selects
missing, Boolean, number or text. One float64 column holds numeric values and
Boolean 0/1, including signed zero and non-finite numbers. Text uses a separate
string array allocated on demand. Missing and text slots have a numeric value of
zero. IEC type conversion and range handling belong to the PLC ports.
A change between positive and negative zero wakes numeric readers.
Repeated NaN samples leave the slot unchanged. The same comparison
controls subscriptions, retained values and tag history.

When a script-based world has actuators or conveyor ramps, its latched PLC and link image
copies its numeric column into the [component kernel](../src/sim/factoryKernel.ts)
before the parts phase. TypeScript components and the kernel read the same
slots in Wasm memory, including in the desktop Chromium worker.
The controller retains its own scan arena and
the named snapshots still supply recording and edge history.

Controller attachment assigns slots to declared outputs and prebinds part input
parameters in schema order.
Parts can construct keys in JavaScript. Each SDK read caches the slot at that call
position and checks the key before reuse. Program and link writes latch together at
the next parts phase. Rust keeps [subscriptions](../engine/signals/src/subscriptions.rs)
by slot for scripts, actuators and conveyor drives. A layout change
invalidates the subscriptions. A part reading an edge sees the preceding tick's
named snapshot even when it slept or started reading a different input.

Part writes determine the actual PLC input layout after the first parts phase.
A change to a writer's keys, attachment or order rebuilds that layout on demand.
For value changes the [bus](../src/sim/behaviorBus.ts) queues only the slots
whose writers changed. At the end of the parts phase [Rust](../engine/signals/src/lib.rs)
commits the list in one call, before a scan can read the image. An earlier
reader or a repeated slot flushes pending writes first.
Enumerating writes preserves duplicates. PLC input binding chooses the last writer.
For a standalone OIP logic row with many distinct outputs, the script worker
queues changed cells from [numeric columns](../src/sim/signalNames.ts). A reader
requesting a named frame or checkpoint gets a snapshot that later writes cannot change.
Rows that share output names within a placement keep their declaration order during merging.
[LocalPlcLink](../src/plc/link/plcLink.ts) binds its resolved input names to an index
vector on first use and after a layout or wiring change. Named controllers scope
those lookups with their controller prefix. On a scan, the controller retains
a copy of the input columns once per revision. The worker link keeps the columns
it sent when a scan completed. Both materialize names on demand, so a monitor
shows the inputs of each controller's last scan even while parts keep changing.
Part scripts never receive the arrays. Rebuild the signal module with
`npm run build-engine -- --signals`.

### Virtual controllers

The [Rust runtime](../engine/runtime/src/plc/dispatch.rs) orders feedback,
parameter writes, forces and execution for each release. It reapplies held values
after the program runs. [Force helpers](../engine/runtime/src/plc/forces.rs)
use the same four-word records for browser and native scans. The host binds the
ports and invokes compiled code. For a group, Rust samples the network before
dispatch, skips stopped machines and isolates a failed machine before publishing.

The [network](../engine/signals/src/network.rs) samples each controller's last
completed outputs before any scans for the new step. A zero-delay link sees
that sample regardless of controller order. A delayed link queues changes
against simulated time. A stop, disconnect or restart clears traffic in both
directions. A fault during a scan leaves the other controllers' current inputs
intact until their next sample.

A [live wiring edit](../engine/world/src/plc/group/rebind.rs) replaces the
part bindings of one controller. It retains cells connected only to another
controller. When an array port moves, Rust resolves the affected endpoint
indices once. The channel and its pending deliveries remain in order.
An unchanged part binding sends no command.

[MachineNetwork](../src/sim/machineNetwork.ts) binds qualified names to these
links and copies typed values between the network and each process image.
Local branches preserve the clock, pending deliveries, run and connection
states, last outputs and forces alongside each controller's scan memory.

### Observing PLC scans

`trace_tags` binds the requested names on the worker that runs the PLC.
After each task runs, [ScanTrace](../src/sim/scanTrace.ts) passes the selected
values to the [Rust recorder](../engine/recording/src/trace.rs). It keeps
the initial values and a bounded sequence of changes. A scan can finish
between two physics steps or between two Watch updates. The recorder sees
each release, including event tasks. The trace temporarily disables native
scan batching so intermediate states remain visible.

Starting or stopping a trace adds no replay input. The same observer works
with the PLC on a dedicated worker, where the completed trace crosses the
shared buffer once. Breakpoints still pause on a physics step. Editor and
agent requests use the same change conditions and zone rules.

## Rust kernel

The [Rust workspace](../engine/Cargo.toml) builds native libraries and separate
self-contained WebAssembly modules for [component execution](../engine/kernel/src/lib.rs),
[motion and machine kinematics](../engine/motion/src/lib.rs) and [guided physics](../engine/guided/src/lib.rs).
The browser and headless project runner load the checked-in modules.
Part authors can edit declarations or sandboxed JavaScript without a Rust
toolchain. Only the host can instantiate the kernel or access its memory.

In the script worker, [FactoryKernel](../src/sim/factoryKernel.ts)
binds the command image, actuator columns and drive columns in one layout.
Each Wasm instance starts with
one 64 KiB page including a [32 KiB stack](../scripts/build-engine.mjs).
The physics module reserves a 512 KiB stack for contact generation and the
renderer reserves 1 MiB for graphics and shader translation.
All arrays that scale with the scene live after the stack. TypeScript marks work
when commands change. One call advances both queues, reports extension changes
and keeps unfinished rows for the next step. An idle tick skips the call.
Rewiring a signal layout of the same width keeps the allocation. If a column
grows, a new instance receives the live state before the old views are released.

### Built-in part execution

The project keeps its own part sources. The [Rust source compiler](../engine/world/src/project/oip.rs)
builds new OIP Script definitions from the manifest and behavior file.
A project can change the package ID, link positions and I/O of a button,
camera, barcode scanner or AGV. The [controller binder](../engine/world/src/project/oip/controls.rs)
checks the required sensor, link and joint names and resolves the placed
parameters. Controllers that need extra motion, product or assembly metadata
can still require a catalog recipe or an editor-supplied plan.

In the script worker, the host reads the
declarations and resolves parameters. Conveyor drives and device components
enter the [simulation plan](../src/sim/simulationPlan.ts) when their bindings
allow it. The flexible conveyor fits its static hinges once at attachment.
The speed controller handles its first tick and every later tick.

For other placements the [part host](../src/sim/embeddedBehavior.ts) checks
the [saved behavior digest](../src/sim/builtinRuntime.ts) after normalizing
CRLF. A matching empty callback needs no invocation. The AGV, pallet dispenser,
stretch wrapper, push button, gantry, camera tilt and variable product feeds
use [Rust controllers](../engine/signals/src/builtin.rs). Fixed feeds can
reuse a single spawn request. The robot uses the shared
[job controller](../engine/robot/src/jobs.rs). Each placement has its own
state. One placement can request servo commands or a path solve and resume
the same tick after the host supplies the result.

The host binds tags and rig names at attachment. The contact solver samples
the registered rays together. The device plan reads the signal image, motion
and sensor results. Commands that can change the next sensor reading take
effect in attachment order. The host resolves product definitions, updates
the live registry and applies rig commands. The [cargo session](physics-migration.md#cargo-lifetime-and-grippers)
keeps grip state, birth times and transfer decisions per world.

Specialized controllers use reusable numeric records for inputs, state and
outputs. The script worker stages those records in Wasm memory.
An inert placement with no rig, sensor or deck publishes once, then leaves the schedule. Changing its
definition rebuilds the plan.

A package name alone cannot select a controller. JavaScript callbacks that
require evaluation run in the [part sandbox](part-sandbox.md). The
original source also supplies the reference path for differential tests. Changing a shipped behavior requires
checking the new version before registering its digest. Keep supported older
digests so saved projects retain their behavior.

Run `npm test -- src/sim/builtinRuntime.test.ts` to check the default catalog, forks and
state restoration. `npm run profile:demo` reports source declarations
separately from the drives, devices, controllers, passive placements and
scripts attached to the palletizer. The controller times include host I/O.

### Rebuilding the engine

Install the Rust target with `rustup target add wasm32-unknown-unknown`.
[The engine build](../scripts/build-engine.mjs) compiles the runtime, kernel,
motion, guided physics, [components](../engine/components),
[PLC conversions](../engine/plc-text) and the
[PLC compiler](../engine/plc-compiler/Cargo.toml) into Wasm embedded in
generated TypeScript files. The [contact module](../engine/contact/web/oipContact.wasm)
and [linked world](../engine/world/web/oipWorld.wasm) are separate assets.
Rebuild just the linked module with `npm run build-engine -- --world`.
Rebuild the [part catalog](../scripts/build-world-catalog.mjs) and its package
signatures with `npm run build-parts`.

- `npm run build-engine` regenerates those modules. Include the generated
  files with the source change.
- `npm run build-engine -- --verify-source` checks the source and artifact
  digests without Rust.
- `npm run build-engine -- --test` builds native and Wasm targets, checks the
  exact bytes and [compares captured commands with native replay](native-replay.md).
  The native replay executable accepts drive and physics records. The
  [standalone simulator](native-world.md#projects-and-saved-tests) reads supported
  projects, runs saved tests and executes experiments.

The [renderer build](renderer-parity.md#building-the-viewport) is separate.
Run both builds after a change to [motion](../engine/motion), the shared
[workspace manifest](../engine/Cargo.toml) or its [lockfile](../engine/Cargo.lock).
Both builds include those files in their digests.

### Portable math

The last bit of a JavaScript or platform math result can depend on the host.
A mobile part that wraps its wheel angle every tick or a PLC program calling
transcendental math can accumulate that difference.
[Portable math](../src/core/motionTrig.ts) exports Rust `libm` routines
(`sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `exp`, `expm1`, `log`,
`log10`, `log1p`, `log2`, `pow`, `cbrt`, `sinh`, `cosh`, `tanh`, `asinh`,
`acosh`, `atanh`) for sandboxed part scripts, PLC transcendental builtins
([plc-host](../engine/plc-host/src/math.rs) and [scanWasmModule](../src/plc/scanWasmModule.ts)),
simulation host transforms, and rig poses. The module is instantiated on demand.
Part scripts receive frozen numeric functions. Only the host holds the instance
and its memory.

### PLC text and calendar conversions

[The Rust conversion library](../engine/plc-text/src/lib.rs) supplies the
scan imports for formatting floating-point numbers and durations, parsing
time strings and constructing calendar values. The calendar routines also
[fold constant expressions](../engine/plc-compiler/src/calendar.rs).
Short time values carry the bits of a double in milliseconds. Long times
carry signed integer nanoseconds. Calendar construction errors keep their
source positions. Invalid input text converts to zero.

The [Windows linker](../engine/plc-host/src/math.rs) calls these routines
directly. [The browser adapter](../src/plc/scanText.ts) instantiates the
same code in a separate Wasm memory on first use. It copies the bounded
UTF-16 field and returns formatted text in four packed 64-bit words per
chunk. The generated PLC body owns the destination and clips it to the
declared capacity. The adapter reuses its views while their memories stay
in place. Growing conversion scratch space cannot detach a world or PLC
view.

The [cross-host probe](../scripts/lib/verifyPlcConversions.mjs) compares
dynamic conversions, diagnostics and recording checkpoints. Run it as part
of `node scripts/verify-oip-bus.mjs` after rebuilding both hosts.

### Determinism checks

Native Rust and Wasm tests check the same sequence of 20,000 wheel rotations.
[Cross-platform determinism](../src/sim/crossPlatformDeterminism.test.ts) checks
exact `libm` bit patterns alongside pinned world and PLC hashes for contacts,
PLC transcendental math, and sandboxed `behavior.js` parts in CI.
An older input log can differ at its first rotated component. Its visual
recording still plays from the stored frames.

## Compiled execution

The linked [Rust world](../engine/world/src/lib.rs) binds devices and
controllers directly. The following sections describe how the script
worker schedules compiled components alongside SDK callbacks.

[SimulationPlan](../src/sim/simulationPlan.ts) compiles the attachment list at the
first step and after structural edits. An instruction selects a drive row, a device row or the
SDK. A pose edit retains ramp speed, manual latches and joint position. A new
instance gets fresh state. Slots bind again when the latched PLC input layout or
controller ownership changes.

The [Rust scheduler](../engine/signals/src/schedule.rs) binds these instructions
once per plan. It walks the active bitset in attachment order, returning up to
256 pairs of row and instruction per batch. A waiting encoder can count travel
without calling its script. If a script wakes a later attachment during a step,
the [host](../src/sim/partSchedule.ts) requests a fresh batch starting after the
current row. Earlier rows never run twice.

For a device made entirely of independent joints, gates, cylinders, lamps
or grippers, the [world queue](../engine/signals/src/schedule/world.rs)
holds one row per component. A changed signal or manual toggle queues a
row once. Rust keeps unfinished strokes in the queue, compares the new
commands with the previous sample and selects only attachments with changed
outputs. The worker copies just the queued samples between Wasm instances. These attachments
need no script input object, reactive sleep check or callback. A sensor,
interlock, shared output or conveying surface keeps the ordered device path.

The [command batch](../src/sim/commandBatch.ts) retains references to changed
output tables only until the end of the parts phase. The host records which
tables changed and the requested base velocities. [Rust](../engine/signals/src/schedule/commands.rs)
decides which rigs to wake and which parts need a frame patch. It turns each
mobile base before advancing along its new heading. The host projects changed
poses, grips and displays onto the live part records. It preserves the identity
of a stationary pose for reactive readers. Cargo actions see the pose at
the start of the tick. Tag writes, travel counts and cargo requests take
effect in attachment order before this batch commits.

[Drive scheduling](../engine/signals/src/schedule/drives.rs) associates each
ramp with its attachments. Starting a ramp wakes its members. Settling parks
them after the final speed has reached contacts and feedback. A running
encoder keeps its place in the order. Mixed devices keep their own wake
rules. A reverse index lets an edit move one member to another ramp without
walking the rest of the line.

[DriveCompiler](../src/sim/driveCompiler.ts) selects the drive batch for a
declared surface drive with an optional encoder. All six standard conveyors use
this route. The compiler binds the encoder to the drive's signed linear speed
so physics, feedback and travel use one ramp sample. A drive combined with
other components joins the same batch. The component plan publishes its
outputs in declaration order alongside the other instructions.

[Compiled devices](../engine/signals/src/devices.rs) use a separate Rust arena
per plan. The [adapter](../src/sim/deviceRuntime.ts) binds the instruction rows.
The [device scan](../engine/signals/src/devices/execute.rs) evaluates independent
actuators, interlocks and indicators across the active batch. Their results
remain available until the host publishes each attachment. The worker stages
PLC samples, positions, commands and change flags across separate Wasm memories. A beam,
zone, source or sink runs at its position in the order. A box spawned earlier
in the same tick must be visible to the next sensor.

For exact versions of the bundled scripts, [Rust](../engine/signals/src/devices/machines.rs)
tracks scanner counts, code and pulse duration, stack light tests and turntable
rotation, braking, grip phases and initial setpoint writes. The flex conveyor
calls the SDK once for the authored hinge angles. Rust then uses a 16-bit eye
mask and the release clock to select the moving sections and next wake time.
Edited versions execute their SDK code.

For older scripted conveyors the compiler recognizes tested, LF-normalized
sources by SHA-256. An edited script runs through the SDK. A package id alone
cannot select a kernel. Standalone calls, forced wake runs and the sleep audit
use the SDK reference.

[Component compilation](../src/core/parts/componentProgram.ts) copies declarations at
the sandbox boundary. Each registered kind checks its parameters, signals and named
outputs and produces a plain data instruction. The photo eye, laser sensor, blade
stop, safety gate, chain transfer, light curtain and color sensor use these declarations.
A custom part can combine beam readings, indicators and joint actuators. Changing geometry or comments leaves them eligible for compilation.

[Component IR](../src/core/parts/componentIR.ts) assigns stable slots to instructions.
An attachment keeps its slot list in declaration order. Numeric columns hold the operation, beam range, contact polarity
and motion slot. Beam and lamp names stay available for named rig outputs.
[ComponentPlan](../src/sim/componentPlan.ts) uses a separate motion slot for every
joint actuator. Timed joints store normalized position. Rate-driven joints store
physical position so each step rounds the same way as the SDK.
A byte holds the manual or automatic command. A pose edit keeps position and command
by instruction identity when slots move. A surface drive in a mixed part can
share a ramp with a standalone belt. A beam or joint waking that part leaves a settled
drive's published readout intact.

Single-component parts can share frozen lamp, manual readout and joint tables.
Two actuators commanding the same joint name and position can publish the same
table while keeping independent motion. A change replaces the table so earlier
frames and physics snapshots keep the values they received.

[ComponentSchedule](../src/sim/componentSchedule.ts) binds each instruction to
its PLC slots and subscribes the row directly. A changed slot wakes the owning
attachment and selects the affected rows. Rust probes beam rows without
overwriting the last published sample. Presence checks include the selected mark,
curtains check obstruction, distance sensors read the distance and color sensors
read the palette code. A clear beam is distinct from a hit with color code zero.
A controller override leaves the affected row subscribed to the PLC slot.
The frame and flow tracker still receive the full reading. A waiting attachment
can skip execution when all its beam values and other dependencies are unchanged.
Its encoder continues counting travel.

A ramp keeps its row selected until it settles. Rows that share a lamp
or hand setting run in declaration order to preserve the last writer. Each tag
writer retains its own output, so withdrawing a watched sensor's write can
expose an earlier writer.

The compiler resolves each `whenExtended` to an earlier cylinder in the same
part. This declaration order rules out cycles. When attaching the part,
`ComponentIR.connect` binds each dependent to a motion slot and records the
reverse edges. Entering or leaving full extension selects the dependent
grippers, indicators and spawners in that step. Rust checks full extension
and advances enabled source timers together, returning only due rows.
It keeps the source counters and sink totals across compatible edits.
Fixed box and pallet feeds reuse one validated product request. A conveyor
interlock reads the previous step's speed. The Rust world and script host share
[one feed controller](../engine/signals/src/builtin_feed.rs) for variable
intervals, palettes, marks, yaw and box sizes. The
[Rust binder](../engine/world/src/contact_scene/feed.rs) resolves the lists
and seeds each placement before stepping. Despawners sample their zones each step and update the rate
against simulation time. Cargo requests still run in attachment order so
later parts can observe an earlier spawn.

[NativeMotion](../src/sim/nativeMotion.ts) binds queued commands, hand toggles
and unfinished strokes to the kernel. The kernel compacts the queue in place
and returns the cylinder rows that entered or left full extension.
Continuing a stroke uses the latched command. Only the attachment loop
publishes the results.

Stopped previews, validation and comparison runs use the
[direct SDK path](../src/sim/componentReference.ts). It reads inputs and
publishes results through the public context, using the same Rust devices and
[motion kernel](../src/sim/componentReferenceMotion.ts) as indexed execution.
The first direct call binds the handle's private state. Each spawner has its
own clock so stepping one handle cannot advance another. Destroying a handle
releases its slots.

[The device compiler](../src/sim/deviceCompiler.ts) recognizes tested versions of
the scripted sensors, light curtain, blade stop, safety gate and chain transfer by
source digest. It translates them into the same instruction stream as declared
components. The compiler checks these declarations against the original parameter schema. Sensors read beams
in attachment order so they can see cargo spawned earlier in the tick.

Gates, blades and transfers share the actuator state columns. An edit rebuilds
the attachment order and checks which bindings survived. Removed components
release their slots and subscriptions before new ones bind. Surviving components
keep their slots. A change to the PLC layout rebinds all signal dependencies. A blade
or transfer retains its last automatic command on release. A gate remembers its
manual setting separately while the PLC controls the leaf.

### Component edits during a run

The editor watches the project folder, validates the save and sends a
`reloadPackage` command for one changed definition. A source-only edit carries
the package ID, script and provenance. The worker already has the models and rig.
An invalid save leaves the last valid definition running.

The editor and simulation use the same [Rust reload planner](../engine/signals/src/reload.rs).
The script worker uses the signals Wasm module. The host compares the package data and sends numeric facts about
the edit. The [package plan](../engine/signals/src/reload/package.rs) decides
whether the editor may keep the render template and whether the simulation may
keep the bodies. A change to the visual mesh can require a new template while
leaving contacts intact. A change of named drawing can affect conveyor walls.

The [placement index](../src/sim/componentReload.ts) selects just the affected parts.
They share an OIP declaration during the edit. Each placement binds its own parameters
and tags. The host validates replacement handles before releasing the originals.
A change in placement, neighbour geometry or physical writers requires a rebuild.
The same check applies when a full scene update carries a package change.

[Component definitions](../src/core/parts/componentDefinition.ts) assign instruction
codes, signal ports and state categories. On the next step Rust [matches each old
instruction to at most one successor](../engine/signals/src/reload/components.rs).
The host retains identical instructions and subscriptions, reconnects local
dependencies and publishes fresh output tables. For changed logic, Rust
[migrates typed fields and machine modes by name](../engine/signals/src/reload/logic.rs).
Each placement keeps its own live values. The recording contains the edit,
so replay makes the same decisions from the state at that step.

The [OIP Script compiler](../engine/script/src/lib.rs) and the SDK's
[logic component](part-authoring-guide.md#components) emit the same instructions
for the [Rust device plan](../engine/signals/src/devices/logic.rs). The editor
and worker cache compilation results by source, including located failures.
The [component compiler](../engine/components/src/lib.rs) binds tags, parameters,
local feedback and drive settings per placement. The [browser adapter](../src/core/parts/componentBindings.ts)
copies SDK declarations out of the sandbox. Only compiler-owned OIP Script
declarations can supply instructions or reuse a cached template. Projects
and recordings carry source.

The [SDK array compiler](../engine/components/src/logic/arrays.rs) emits a
bounded loop for each [array rule](part-authoring-guide.md#arrays-in-logic-components).
Array reads share one input load per view of a port. State updates commit
together before outputs run. Both compilers use the same placement binder to
expand a tag base into PLC cell names. Larger arrays need more storage and
scan work, while the loop body stays the same size.

The [compiler](../engine/script/src/functions.rs) inlines typed functions and
emits bounded loops. [Records and arrays](../engine/script/src/values.rs)
occupy ranges of scalar registers. Static fields have known offsets and
[dynamic subscripts](../engine/script/src/index.rs) use checked indexed
loads and stores. A placement owns its register file and port image and
shares immutable instructions with other placements. Persistent field names
include the member path and array index, so edits can migrate individual
fields. See [OIP Script execution](oip-runtime.md) for the scan phases,
storage budgets and the native and Wasm checks.
[Spatial math](../engine/script/src/spatial.rs) emits scalar instructions including
square root, sine and cosine. The [conveyor tests](../src/sim/oipConveyor.test.ts) check
the projection against an analytical result and compares motion to the catalog drive.

An [OIP Script part](part-authoring-guide.md#combining-devices-and-logic) can combine
physical declarations with one logic program. The same validator, indexed Rust
device plan and drive batch execute SDK and OIP Script components. The compiler
checks writer ownership and declaration order. The host rejects ambiguous feedback
after binding the placement's parameters.

A `previous` input and a drive's `runFrom` sample the placement's own output table
from the preceding step. A changed write queues only its local readers for the
next step. Drives controlled by local feedback have independent ramps even when
two placements share all parameter values. Checkpoints retain the output table,
pending readers, motion and encoder counts. The
[native experiment](../scripts/verify-engine/native-sorter/README.md) isolates
the Rust component costs without the controller, package validation or physics.

The [component binder](../src/core/parts/componentBindings.ts) keeps the
last wide binding, OIP Script layout and SDK logic result in each JavaScript
realm. Each entry has a size limit. Reusing a complete result requires the
same serialized declaration and resolved parameters. Every caller gets
private copies of the instructions, state fields, modes, registers and ports.

An SDK part with one logic component and a tag array of at least 128 elements
uses two stages. Rust first checks and [compiles the rule](../engine/components/src/logic.rs)
with one port per array. Input order follows the first read in the expression.
The host compares the ordered ports, including feedback flags, and every tag
declaration and resolved tag name. Matching layouts reuse the expanded ports
with the new program. A change goes through the [Rust port binder](../engine/components/src/feedback.rs)
to check aliases, writers and feedback. Smaller arrays and mixed components
use one Wasm call for compilation and binding. OIP Script logic without
parameter substitutions or physical components also reuses matching layouts.

To compare the script worker and the standalone simulator, run
`node scripts/verify-engine/benchSorterHosts.mjs` from the repository root.
The [benchmark](../scripts/verify-engine/benchSorterHosts.mjs) runs one
10,000-zone sorter and a 100 Hz controller with whole-array feedback.
The [standalone executable](../apps/native/headless/examples/sorter_bench.rs)
opens either an OIP Script project or a compiled SDK world plan. Exporting
the plan requires the script host. The executable receives only the plan,
so this case excludes export time and cannot run arbitrary SDK callbacks.
The [JavaScript host](../scripts/verify-engine/sorterStandalone.mjs) runs
both sources in the general engine under Node.

Separate verification runs check every output after each of 1,100 scans.
Timing runs prime the world, warm up for 100 scans and time 1,000 steps per
process in two opposite orders. All runs must agree on the final world and
PLC hashes. Timing includes the part, PLC and physics steps. Loading, source
edits, frame preparation, transport and rendering are excluded. The JavaScript
host reports the overlap of GC events with timed steps. The native counter
records Rust global allocator calls on the simulation thread. Results go to
`.bench-sim/sorter-standalone/`.

The [geometry compiler](../engine/script/src/geometry.rs) emits rig links with
parameter references and array specifications. The part builder appends them to
the manifest links before checking the hierarchy and joints. A saved package
holds the combined rig for rendering, collision and replay. A project folder
stores the generated links only as source in `behavior.oips`. The `scriptLinks`
list identifies which links the builder will regenerate on the next edit.
Geometry-only scripts are passive. The engine resolves sizes and array spacing
when the placement changes. A change to just color, metalness or roughness
refreshes the view and keeps the bodies of passive scripted rigs and compatible
actuators. The actuator keeps its motion and latch. A collider edit rebuilds the
affected rig.

The [conveyor and device tests](../src/sim/oipConveyor.test.ts) verify physical blade-stop holds and beam checks, and
[partHotReload.test.ts](../src/sim/partHotReload.test.ts) checks live edits.

The [draw compiler](../engine/script/src/draw.rs) emits a separate placement program.
Its typed functions and spatial expressions follow the same rules as the scan.
The compiler and [Rust executor](../engine/drawing/src/executor.rs) share the
instruction definitions. The browser runs the executor as Wasm.
The embedded solver calls it directly.

The [host](../src/core/geometry/drawKernel.ts) packs the instruction and mesh
tables once per compiled drawing. Each placement supplies fresh registers,
parameters, grid points and seam flags. One Rust call evaluates branches and
loops and writes directly into [mesh buffers](../engine/drawing/src/builder.rs).
Indexed faces refer to vertices in their own surface, even when a solid or
instance appears between two vertices. The builder appends the surface after
the solids and adjusts its indices.

Rust charges profile work and transformed vertices against the instruction
budget. Lathe rings count even if they produce no vertices. A mesh holds 200,000 vertices
and 1,200,000 indices. A placement shares limits of 800,000 vertices, 4,800,000 indices
and 65,536 instances. A failed drawing returns an error without partial meshes, and the
compiler supplies the source line of the command that failed.
The [host](../src/core/geometry/procedural.ts) copies the completed buffers
into independent arrays and applies the declared links, materials and spin.
Drawing runs outside the scan and its checkpoints.
The [roller geometry tests](../src/render/parts/rollerConveyorRigParity.test.ts) and
[built-in draw tests](../src/sim/oipBuiltins.test.ts) cover profile
vertices, surfaces, instance transforms, grids, seams and both skew directions.

The editor compares compiled drawings on script saves. A change to a helper function
used only in logic can keep the render template. A visual mesh change refreshes the
template and can keep compatible rig contacts. The validator checks all declared
links and materials, including those omitted at default parameters, and executes
the default drawing before accepting the edit.

Each catalog part declares its behavior in OIP Script. The Rust compiler checks
parameters and ports for a named `controller` and parameter types for a named
`drawing`. The host resolves a drawing to the compiled `draw` block of the catalog part
with that name, or to a Rust builder.
For the [straight belt](../engine/drawing/src/belt.rs),
[curved conveyors](../engine/drawing/src/belt/curve.rs) and
[spurs](../engine/drawing/src/belt/junction.rs), the
[host](../src/core/geometry/beltDrawing.ts) packs only the parameters each drawing
reads. Rust builds the bed, frame, guards and supports in one call per placement.
Curves use tapered rollers. Spurs clip each roller to both angled faces and
place bands only where adjacent rollers reach the grooves. The spin radius
comes from the same [roller profile](../engine/drawing/src/belt/rollers.rs)
as the mesh. A diverter gap splits the guard collider. A sensor hole changes
only the visible sheet. The [built-in draw tests](../src/sim/oipBuiltins.test.ts)
and conveyor geometry tests ([belt](../src/render/parts/beltConveyorRigParity.test.ts),
[curve](../src/render/parts/curvedConveyorRigParity.test.ts), [spur](../src/render/parts/spurConveyorRigParity.test.ts))
verify the generated mesh data and placement geometry.
A named drawing
can contribute hulls and walls. Changing the selected drawing rebuilds physical geometry. An unchanged rig and drawing can keep their bodies during a compatible
component edit.

The browser caches compiler output for exact copies of catalog scripts and the
blank part template. The production catalog reuses those source strings as the
cache keys. Development reads the live files so a save reaches the editor before
regeneration. The production build runs `npm run build-parts -- --check` to verify
the cache against compiler output. An
edited source loads the compiler on first use. Each worker prepares its own Wasm
instance before processing a message that contains OIP Script. Replay checks the
initial scene and recorded edits, since an edit can introduce the first script.
Compiler memory is separate from live signal buffers. The native simulator calls
the same Rust crate directly. Rebuild the browser compiler with
`npm run build-engine -- --script`.

Named fields, edge samples, timer progress and the active machine state belong
to each placement. Direct calls execute the same instructions through
the SDK context. The normal simulation reads the signal image and writes the
component outputs in declaration order.

The replacement belongs to one placement of the same package with one behavior.
A joint keeps its progress and manual latch when its kind, name, stroke,
manual control and initial setting match. Timing and input wiring can change.
A drive keeps its speed for the same surface kind and direction, including
when it gains or loses a companion component. An encoder also requires matching
tags and pitch to keep distance and pulse progress. A source keeps count and
remaining time for the same product and interval. A sink keeps count and timing
for the same zone and product filter. Sensors resample their surroundings.
An incompatible component starts with its normal first-step behavior. Removing
a placement discards its state even if its ID is reused before the next tick.

These rules cover compiled component state. They do not migrate arbitrary script
closures, contacts on rebuilt bodies or private state from direct SDK calls. Moving
a part without changing its package or parameters follows the existing behavior
handle reuse path.

### Typed drive instructions

[Drive IR](../src/core/parts/driveIR.ts) maps each drive to a numeric ramp row.
Drives added together share a row when their input names, coefficients, starting speed and readout
settings agree. A drive added during a run starts separately from one already
moving. The compiler stores the ramp constants in float64 columns and the mapping
between rows and attachments in integer arrays. A live edit updates this mapping
while keeping the signal bindings and progress of surviving ramp groups.

[DriveBatch](../src/sim/driveBatch.ts) binds integer signal slots when the PLC
layout changes. A typed queue holds changed readers and unfinished ramps once each.
A row wakes all its attachments when it enters the queue. Settled drives leave the
queue, with running encoders still scheduled. A change to a reported speed creates a new
readout object so earlier frames stay intact. The frame encoder can reuse its JSON snapshot for
identical entries within one publication.

The [Rust drive kernel](../engine/cargo-geometry/src/decks.rs) computes signed
speed, running feedback and the rounded imperial readout once per sampled ramp.
[DeckBatch](../src/sim/deckDrive.ts) submits the scheduled drives together for
projection onto straight, inclined, skewed and curved decks. A batch has its own
scratch column so a script can issue independent deck commands between two
publications. The host commits a start edge only when it reaches that attachment.
If a cargo change invalidates the rest of the batch, rescheduling those decks
still wakes the loads resting on them.

Publication visits the scheduled instructions in attachment order, alongside
scripts and running encoders. This preserves duplicate tag precedence, cargo wakes
and recording order. Each compiled drive writes the native contact table during publication
and updates the typed [conveyor state](../src/sim/conveyorState.ts). Linear drives
bind their contact slots when the plan compiles. They write velocity directly to
the Rust command table, projecting onto each incline's tangent. The registration entries
hold geometry and initial values. Releasing a body removes its slots from the
bound lists before reuse. Curved drives and scripts publish through the deck entries.
Flow facts,
hashing and the frame builder for rendering and recording read that state by id.
Interlocks read the previous speeds through a buffer latched before publication.
The renderer and recorder retain their own frame lifetimes across worker messages.

## Component state and scheduling

[TravelArena](../src/sim/travelCount.ts) binds the tag names of each encoder to a
[Rust counter](../engine/signals/src/travel.rs). It tracks speed, pitch, signed
distance, pulse and remainder. Stopping a command preserves the accumulated
travel. A checkpoint copies the last pulse and distance. The next tick
advances the counter once. A live edit keeps the distance and remainder and
advances on the first new command. Detaching the part releases the row.

[PartSchedule](../src/sim/partSchedule.ts) binds SDK objects to the
[Rust scheduler](../engine/signals/src/schedule.rs). Two bitsets identify the
active attachments and the subset running just an encoder. Rust finds the next
active row in attachment order. A signal or conveyor speed change wakes the
subscribed rows before dispatch. The host reports tag reads, object identities
and sensor readings. [Rust](../engine/signals/src/reactions.rs) keeps each
script's previous inputs and checks whether it can keep waiting. Detaching
a script releases its input snapshot and clock.
A waiting script with a running counter keeps its place in the step and advances
only the counter. A stopped counter needs no work. A wake restores ordinary part
execution before dispatch, so a changed command takes effect on that tick and the
counter advances once. Both paths publish through the same part tag writer.
Private script state remains in the part sandbox.

The bus indexes live attachment records by part id. Frame patches for rendering
and recording use the same index as flow facts. The tracker receives changed
sensor rows in attachment order and consults the index to finish timed gaps.
When one case takes over a beam at the same distance and color, the tracker
receives the new cargo ID even if the part can keep its previous reading.
A new sensor layout sends all readers. The step clears its list independently
of the worker's pending frame changes, which can span many steps.

[SpeedRamp](../src/sim/speedRamp.ts) stores a drive's current and starting speeds in
two float64 slots allocated on first use. The six conveyor variants share the ramp.
They supply a signed target after reading the setpoint and run gate, then apply the
sample to the surface, feedback and encoder. An unfinished ramp keeps the part
scheduled, including the zero-speed tick during a reversal. A settled drive can
leave only its encoder scheduled.

[JointMotion](../src/sim/jointMotion.ts) keeps a float64 row per declared joint on
parts that use `ctx.moveJoint`. Each row tracks position, the tick's starting position,
the last command tick and whether the joint needs another step. An actuator requests
another reactive call while travelling. Once settled it can sleep until its inputs
or measured feedback change. Scripts choose the target and handle PLC ownership and manual use.

Rig servos and PLC motion channels use the same [motion rows](motion-control.md).
[JointCommands](../src/sim/jointCommands.ts) records scripted actuator and servo
writes in order, including repeated writes. It retains the previous pose table
when the same commands recur. This lets the rig driver settle and removes redundant
command publications. A different command, a missing joint or a newly issued
pose wakes the rig. Writes beyond the rig's joint count use a fresh table.

### Reactive controllers

The robot, AGV, pallet dispenser and flex conveyor use the same reactive
scheduler as other scripted parts. The robot requests another step through
jobs, blended motion and jaw travel. A parked AGV keeps its pose arrays when
the drive calculation leaves every coordinate unchanged. A dispenser that
only reads zone counts can wait while the ages of held pallets increase.

The first time a part waits with a clock, `PartSchedule` registers its elapsed
time, period and deadline in a stable Rust clock slot. A timed part can leave
the attachment loop. One call advances the clocks and returns the due slots.
The scheduler checks deadlines before the clock wraps and wakes the part in
its original attachment slot. Changes to other inputs can wake it earlier.
Detaching a part releases its clock. Compiled spawners also keep their timers
outside the attachment loop. Indexed and direct calls use the same Rust timer.
Repeated subtraction keeps the fractional remainder between releases.

A rig magazine has a [Rust queue](../engine/signals/src/magazine.rs) for
startup stock, intake, travel and dispensing. The [world binding](../engine/world/src/project/rig/magazines.rs)
and [script worker](../src/sim/magazines.ts) supply the rig geometry and
grip feedback, then apply poses and grip commands. A component spawner
or feed takes priority over stock creation. The magazines consume the
remaining requests in link order. Custom JavaScript runs in the SDK sandbox.

### Robot planning

[The robot planner](../engine/robot/src/lib.rs) solves inverse kinematics,
pattern slots and straight moves in Rust. The [binding](../src/core/robot/robotModule.ts)
resolves joint names and limits. Each solver iteration calls
[`rigWorldPosesInto`](../src/core/rig/rigPose.ts) through `rig.forward` so the
arm follows the same link transforms as the simulated machine.

Each arm has a private Wasm instance. The [Rust controller](../engine/robot/src/jobs.rs)
runs the job, waits, safety stops, fault recovery, jaws and PLC handshake.
The [adapter](../src/core/robot/robotController.ts) loads parameters when the
arm attaches, samples tags, answers requests for cached motion plans and
publishes the outputs. The arm retains its current move and moves still
finishing through a blend. A failed straight move leaves that state untouched.

The layout check samples the same joint paths in Rust,
tests the swept bounds against nearby solids and refines only the stretches
that need a closer check. The editor caches those samples in robot coordinates
so dragging the base requires only a new placement and overlap test.

### Rig kinematics

Kinematic links start asleep. The first command places array members at their resolved pose. The solver activates a link on its first nonzero motion.
Actuator rows share the latched numeric column. The rig pass batches resolved
body targets separately because intermediate commands can change body activation.

The [linked rig](../engine/world/src/rig.rs) binds controller joints to numeric
commands and frame columns. It resolves device grippers, turntables and tools
to rig links during configuration. Each [hand](../engine/world/src/cargo/grips.rs)
binds its pickup volume on first use. Magazine copies share that volume and
keep independent grip slots. The solver retains candidate rows and pose
buffers for the next step. A closed hand keeps looking while loose cargo
is present. A parked hand with a load updates when ownership changes.

In the script worker [RigKinematics](../src/sim/rigKinematics.ts) groups rigs at attachment by geometry
identity, resolved parameters, scale and incline. Both drawing and simulation
use [the same grouping rule](../src/core/rig/poseGroups.ts). A group can reuse
the last local pose for identical joint commands without link overrides. The
group retains frozen command tables and snapshots mutable ones. Each machine
applies its own position and orientation to a private copy. The common world
pose has three position components and four quaternion components per link.
Updates to the renderer also carry the uniform scale for the attached meshes.
The driver binds the link indices for the rig's bodies and beam emitters on
first use. A replacement rig or a new emitter list gets a new binding.

A rig with no collision bodies, active grips or beam emitters can report measured
joints without composing link poses. If a film web requests a pose, the driver
uses the last applied command snapshot and keeps that buffer current on later moves.

[KinematicTargets](../src/sim/kinematicTargets.ts) groups active rigs in
attachment order. Each packet contains the bound mounts, local offsets, current
array poses and resolved link poses. The [Rust batch](../engine/cargo-geometry/src/rigs.rs)
rotates body offsets, composes scaled array copies and updates the origins and
directions of moving beams. Sensor bounds depend on vector identity, so the host
replaces only changed vectors. Both native and Wasm keep beam geometry in float64.

Each solver target contains a body ID with its sequence number and seven float32
pose values. The indexed engine submits up to 256 targets together. The reference
engine submits each one separately. The driver flushes queued work before parking
links, handling grips or leaving the rig pass. The queue is empty between steps,
so a checkpoint needs only the applied poses and the existing settle and grip state.

### Motion readers

[MotionReader](../src/sim/motionReader.ts) binds a list of links, lamp names
and beams to one run through `SimWorld.bindMotion`. A read between steps samples
the applied rig poses, the signals observed during the parts phase, the current
cargo and the simulated clock. A clear beam gives positive infinity. A
visual link can use the same pose resolver without creating a physics body.
Replacing a part invalidates its bindings. A missing owner fails the read.

Each reader has its own cursor. Samples last until its next read. A synchronous
consumer can request `borrowUntilStep` to use the [belt](../src/sim/beltMotion.ts) or
[body](../engine/motion/src/sample.rs) pose columns directly. The reader finishes
before the next step or any operation that can grow the solver heap. Joined
loads and externally driven rows use the same columns. Reading leaves other
consumers' changes available.

An empty `moved` span means no cargo poses need updates on the same layout.
An absent span requests a full pass. The identity of `ids` changes with the
layout even if a removal and spawn keep the same row count. On a layout change,
`stablePrefix` rows keep their identity and appearance. Apply any moved rows
in that prefix and rebuild the suffix. A reader that missed multiple layouts
gets a complete sample. A repeated lamp and beam image can skip publication
while a clamp continues moving toward its target. Deformable parcels supply world-space vertices in the
same read. Borrowed vertices share the lifetime of the pose views.

The [editor motion path](world-motion.md) consumes positions and rotations
in the Rust renderer. It retains immutable snapshots across threads and binds
the local transforms of a body's draw rows separately from its motion.

### Cargo publication

[OIP physics](physics-migration.md) determines each product's support and
clearance before advancing it. The Rust contact planner can solve a single
box, a queue or an isolated straight row without putting those products
through the general constraint iterations. All three publish into the same
rigid pose buffer, under the same body identifiers. Joined loads expand
into one row per piece. Beams, the spatial grid, flow tracking and frame
publication share those poses.

The [cargo motion tests](../src/sim/cargoMotion.test.ts) exercise the
optional [CargoMotion](../src/sim/cargoMotion.ts) adapter with a second
source of poses and velocities. A kinematic proxy preserves collisions.
Pins, edits and joined loads return control to the contact solver. Removing
a case discards its sample before the slot can be reused.

[CargoActivity](../src/sim/cargoActivity.ts) keeps physical sleep state separate
from pose changes. Load cells and starting decks share a lazy activity lookup by
OIP body ID. A pose write and the solver invalidate the lookup. Multiple decks
starting under the same load issue one wake or sleep timer reset per step.

[Deck commands](../engine/cargo-geometry/src/decks.rs) resolve speed, linear
velocity and rotation for compiled drives and scripted decks. Rust compares
each command with the previous moving flags for the part, individual decks,
overrides and array copies. On a start, it checks nearby cargo against the
moving surfaces. The host submits the resulting velocities to the contact
table and wakes the selected bodies. A checkpoint keeps those flags so a
moving conveyor does not trigger another start on the next tick.

[CargoWire](../src/sim/cargoWire.ts) publishes separate immutable shared blocks
for layout, positions and rotations. The worker copies each pose column on its
first changed value and sends only new buffers. A translating load can keep its
rotation column. Nonempty lists of changed rows also use shared memory. The client updates
its cached views before dropping any frame so retained recordings stay valid.
Without cross-origin isolation, the worker transfers a full buffer.

Live edits and starting decks share the [cargo bounds query](../src/sim/cargoWake.ts).
An edit checks the old bodies before removal and the replacements after creation.
Only sleeping cargo near either set of bounds wakes. The contact solver propagates the wake
through contacting stacks. Replacing the ground wakes all sleeping cargo.

The Rust bridge appends a mask to each changed-row list. Bit 0 marks
translation and bit 1 marks rotation. Bit 2 marks exclusively horizontal
translation. The frame builder combines the first two bits over skipped
sends so the renderer and recording can keep untouched columns. A rotating
load can change both the positions and the orientations of its products.

The frame builder accepts changed lists up to half the scene, with a minimum allowance
of 16 rows. On consecutive snapshots, the grid, beam scheduler, culling and load
wrapping share the changed rows through `CargoPoseChanges.since`. Local readers keep exact movement
indices even when the frame builder publishes a full frame. A layout rebuild,
missed revision or movement of every row can require a fresh scan.

Flow facts read the local movement list and keep watching bodies with pending
drops, stalls or support checks. The tracker merges those lists in cargo order
only when both contain rows. A missed snapshot requires a full pass.

The [Rust flow tracker](../engine/flow/src/lib.rs) projects the bottom of each
oriented body and tracks its last support, tipping angle, travel and stall
deadline. Stationary rows share a trail update when their sampling times
match. A save point copies the numeric arena with the event history so an
independent branch can finish a pending drop or stall. Rust also classifies
beam gaps and repeated contact episodes. The [host](../src/core/flow/flowFacts.ts)
resolves conveyor geometry and part names, requests contacts when a stall
starts and maintains the event records and their messages.

For [physical event breakpoints](../engine/flow/src/breakpoints.rs), the host
assigns numeric IDs to the part, link and product names in each rule set.
It skips ignored events. Rust matches the remaining events, gives a pause
priority over a log and remembers one-shot logs. An occupied stall can
trigger once per episode after the configured delay.

Rust tracks one row per product. Rows sharing a body form a chain so motion
can reach all members even when they lie far apart in the table. Local offsets
are bound once per layout. Sampling recomposes each moving piece at the
precision of its authored offset. The sensor grid and motion columns consume
those same rows. The frame builder accumulates pending changes before the next
native read so recording and drawing can proceed after the worker advances.

The contact world's [cargo table](../engine/contact/src/cargo.rs) owns product
IDs, ordered units and whole-body holds. A join or seat request first resolves
the bodies it replaces and the pieces it leaves loose. The host builds the new
shape and binds the resulting membership. Removing a piece during a run
splits the unit. On world disposal, the last piece releases the shared body.
[CargoSlots](../src/sim/cargoSlots.ts) connects these IDs to the host's shape,
rig and scene references. Native and Wasm builds use the same table.

The [cargo geometry crate](../engine/cargo-geometry/src/lib.rs) shares one set
of Rust calculations across the editor, guided conveyors and general contacts.
[CargoGeometry](../src/core/cargoGeometry.ts) compiles the checked-in Wasm on
first use. The stateless calls borrow one double-precision buffer. A call
that allocates can grow memory, so the caller reacquires its view before
reading the result. Each run owns its zone histories and scale readings.

The [assembly planner](../engine/cargo-geometry/src/station.rs) visits bases
and candidates in cargo order and slots in declaration order. It uses the
[slot geometry](../engine/cargo-geometry/src/assembly.rs) for symmetry and fit.
The [host](../src/sim/assemblyStation.ts) reports whether each contact body
could be built. A failed seat leaves the next candidate eligible. A successful
seat supplies the new poses before the next base runs. Rust combines slot
marks on the load and schedules finished products for replacement. It selects
the collision layer, chooses the colliders for nested seats and identifies
which marks a split must remove.

[Grippers](../engine/cargo-geometry/src/grips.rs) retain the cargo IDs, offsets,
opening width and release latch for each hand. Multiple contacts on one load
produce one target. A hand closing on a fixture takes the whole load. A hand
touching only the product lifts it out with its riders.

The [spawn planner](../engine/cargo-geometry/src/spawn.rs) resolves request
defaults, offsets, base height and unit membership. It schedules all load
fits before joins can change the bodies. The [wrapping module](../engine/cargo-geometry/src/wrap.rs)
selects supported layers and fits the film in anchor coordinates. The host
resolves SDK package data and applies the planned body and mark changes.
[Feed clocks](../engine/cargo-geometry/src/handling.rs) are shared with the
[guided line scheduler](../engine/cargo-geometry/src/outlets.rs).

[FrameTemplate](../src/sim/frameBuild.ts) replaces the published ID and shape
columns on layout changes. Load changes also replace the load column. A mark
written to a piece or assembly invalidates the published mark table, including
members that inherit unit attributes. Joining, splitting and adopting cargo
change the layout revision. Complete frames keep independent metadata copies.

[CargoDressings](../src/sim/cargoDressings.ts) keeps anchor and dressing order.
Only active film webs expire at the next tick. Replacing a dressing records
its index and leaves older snapshots intact. The encoder compares just those
indices for consecutive snapshots. Each encoder tracks its own snapshot token.
A skipped revision, changed layout or ordinary mutable array triggers a full
content comparison. The client receives the same ordered patches in both cases.

For a part with one unmarked ray, the frame encoder compares the beam name,
hit flag, distance and color channels directly. Marked hits and groups of beams
retain the content comparison so changes to live marks reach the client.

### Recording updates

The headless recorder reads pose changes with its own `PoseCursor`. It can
bridge one intervening publication. If it loses the chain or the layout changes,
it compares every body again. The editor recorder reuses a single immutable
list of changed rows directly. Both the frame builder and the recorder merge
multiple lists in a bitset when several updates precede the next sample.
Its encoding worker compares only the record fields present in the patch.
An omitted field keeps its last value, while an explicit `undefined` clears it.
The first packet initializes every record table so keyframes preserve field order.
PLC watch values and tag history advance independently of pose and record changes.

### Sensor queries

The [scale](../engine/cargo-geometry/src/scale.rs) groups pieces by rigid body,
follows stacks through support contacts and splits the force of a bridging
load between bearing points. It reads touching pairs, overlap candidates
and bounds through the contact host, using the same queries on browser
and native worlds. A sleeping stack retains its previous share. Removing
the platform clears its support and velocity history.

[Zone membership](../engine/cargo-geometry/src/sensing.rs) follows cargo IDs
between samples. Editing the watch list preserves matching histories. A
guided lane and a contact world share those histories when a run changes
solvers. The host maps transitions to log entries or breakpoints.

[NativeSensors](../src/sim/nativeSensors.ts) owns the shape and ray tables
for each world. The indexed engine calls `sense` in the [Rust contact module](../engine/contact/src/sensing.rs). It reads the shared physics pose rows directly, including expanded
pieces of joined loads. The tables grow with the cargo list.
A sensor layout revision rebuilds the ray slots and a moving rig updates its
own rays. No part retains a view into the physics heap.

The kernel tests boxes and compound pieces, including cylinders, in cargo order.
It returns a nearest row and distance per ray and lists blocked rays to wake
parked readers. While a pilot is present, beam readers stay scheduled and
the shared capsule test compares the pilot distance with the cargo hit.

Both the contact and guided solvers resolve the winning row to a cargo ID
when the beam is sampled. A light curtain also uses its nearest ray for the
combined reading. The [flow tracker](../src/core/flow/flowFacts.ts) keeps
the last blocker for each ray and combined reading through a clear interval.
Two cases can pass less than 100 ms apart. Only a repeat by the same blocker
counts as a flicker. The pilot can block a beam and has no cargo ID.
The [beam tests](../src/sim/beamFlicker.test.ts) cover both solvers and replay.

The kernel tests yaw-aligned center zones directly. Tilted and overlap zones
refine candidates with the [shared Rust geometry test](../engine/cargo-geometry/src/sensing.rs). Counts and product operations
reuse a zone's matching rows while the grid reports no motion in its footprint.
Each poll still reads holds, marks and ages and checks breakpoints. A change to
the cargo list invalidates all zones. Large queries use a shared scratch list.

The component plan indexes single unmarked presence sensors by program slot.
Active rows share a pose snapshot and floor grid in attachment order. A cargo
edit ends the batch before the next sensor runs. The box test reads the relative
origin and quaternion directly from the pose calculation. Only compound shapes
need pose tuples for the second test against their individual pieces.

[NativeGrid](../src/sim/nativeGrid.ts) owns one floor index for the world.
Beams, zones, load cells, deck starts and product operations query
the same buckets. On consecutive samples the Rust grid reads the changes
in place and relinks only rows crossing cells. Layout edits and skipped snapshots rebuild
the index. The native query scratch lasts through one call. The registry copies
ordered results into its cell cache for readers that need longer lifetimes.

### Reference sensor queries

For parity tests and independent casts, [SensorRegistry](../src/sim/sensorRegistry.ts) can reuse a beam intersection or
a static zone's matching rows before gathering and sorting candidates. The grid
stamps each affected bucket with the cargo pose revision. Translation and
rotation update the current bucket. A crossing updates both the old and new
buckets. A hash collision may cause an extra lookup. A grid rebuild, missed
snapshot or unavailable change list invalidates every region. When the grid
updates all rows without a layout change, individual rays go straight to the
candidate rows and skip the hit cache. A layout rebuild still seeds the cache
for subsequent sparse updates. A moving rig replaces its beam origin and
direction, forcing a new cast. A walking pilot also forces a new cast.

Reference beam readers stay scheduled. They test individual rays through
the [cargo geometry module](../engine/cargo-geometry/src/sensing.rs) so the
tests compare the indexed contact solver's hit table and wake list against
independently evaluated cargo rows.

Run `npm run bench:sensing` and, with Clang and wasm-ld installed, `npm run bench:beams`.
The [comparison](../scripts/verify-engine/signals.test.ts) runs the same
scenes against the batched sensor kernel and an independent C ray test
compiled to Wasm. It checks the selected body, hit distance and per-step
outputs before timing a run.

The rays on one array link share a snapshot and a floor-grid query covering
the rays' combined bounds. Each ray still tests the candidates in cargo order.
Consecutive individual rays with identical projected origins and displacements
also share a lookup within one attachment. The forced-cast path queries each ray
independently for comparison.

Each poll still reads current marks, colors, holds and ages. Zone filters and
breakpoints run in cargo row order. Product operations get a copy of the row
list so removals cannot change a later poll.

## Scan and step contract

1. The first parts phase runs before the first PLC scan. Each later boundary drains
   the scans due on the simulation clock. All scans at that boundary use the same
   input image. Even with unchanged inputs, every due task advances and every
   supplied PLC input is stored again before the scan.
2. Parts read the latched outputs. They sense and act in attachment order. A cargo
   edit can affect a later sensor in that phase. A part tag can affect the next
   controller image only.
3. Closing the parts phase prohibits further tag writes. A controller worker can
   take a copy through the shared wire and scan alongside physics. Its local reader
   binds the wire slots and checks a revision because its named table mutates in
   place. A newly announced slot invalidates its bindings.
4. Flow facts, motion, physics and publication follow the
   [world step order](architecture.md). PLC checkpoints cover the image before
   physics and world checkpoints cover the completed step.

## Verification

- `npm run bench:dependencies` compares waking compiled devices on every changed
  beam reading with waking them on changes to their declared inputs. Both runs
  use the same row evaluator. The benchmark counts part calls, swaps Wasm instances,
  alternates step order and compares physics and controller hashes every second.
- `npm run bench:timers` compares deadline scheduling with the archived reactive
  scripts that polled the dispenser lamp and conveyor gap. It checks that the
  attachment loop makes fewer calls over the same 90 seconds of simulated time.
- `npm run bench:controllers` runs the demo with the four reactive controllers
  and their archived per-step scripts. Both use the same current geometry
  and engine. It alternates execution order, swaps Wasm instances, checks
  world and PLC fingerprints every simulated second and measures through
  publication on every step.

- `npm run profile:runtime` samples JavaScript allocations over 90 simulated seconds.
  A separate replay measures garbage collection overlap and counts the slowest
  5% of ticks where the solver took more than half the time. Both passes publish
  at 60 Hz and must finish with matching physics and controller hashes.
- `npm run profile:demo` counts component definitions in the bundled catalog
  and reports how the demo actually dispatches its attached behaviors.
  The instrumented warmup groups script time by package. Device time covers
  the component output call. Dedicated drive batches, sensing, motion and
  physics are outside those two timers. Use the subsequent uninstrumented
  passes for step timings.
  The warmup counts beam and zone polls that need a candidate lookup.
  It checks sleep transitions by body ID, counts deck wakes and resets,
  and samples the machines touching awake cargo once per simulated second.
  These are geometric contacts. They do not measure time in the rigid solver.
  The report uses fixed tick numbers to group the timed passes by activity.

The default signal mode is `indexed`. Pass `signalMode: 'reference'` when creating
a headless engine to use named reads, ordered named writes and key comparisons
for reactive wakeups. In reference mode, rigs use plain servo axes and fresh
joint tables. Conveyors keep named speeds and SDK callbacks run where present.
Declared components run through the SDK context. Both modes share the Rust
device operations, encoder, scheduler, PLC motion channels and physics module.

- `npm run verify-engine` compares every tick of the demo, three factory sizes, a line with
  1,000 pulse encoders, 500 reversing drives with shared and distinct acceleration times,
  200 mixed stations, 300 blade stops and 100 gantries paired with 100 blade stops.
  It checks world and PLC hashes, scan counts, signal images, part
  outputs, beam hits and flow events. It also compares SHA-256 hashes of the
  recording header and packets at 20 Hz. The first mismatched step fails the run.
- `npm run bench:drives` compares direct slot writes with deck entry updates on 500 reversing rollers.
  It checks the full contact table through two reversal cycles before timing each pair.
- `npm run bench:ecs` checks parity and times 200 mixed stations with a drive,
  two joints and four lamps each. Both modes run the same signal changes.
  Unit tests also count signal reads, row bindings and beam queries so the
  checks do not depend on wall-clock speed.
- `npm run bench:sensing` compares the batched sensor kernel with individual
  [sensor registry](../src/sim/sensorRegistry.ts) queries that call the
  [Rust ray routines](../src/sim/cargoSensing.ts). Both use indexed components
  and the same physics. The untimed pass checks beam results, behavior call counts, published
  frame records and flow facts. Timed passes alternate step order and swap
  Wasm instances, checking final world and PLC hashes for the demo and factories
  with 2,000 and 10,000 parts.
- `npm run bench:beams` isolates individual intersections with a separate C
  query compiled by Clang and wasm-ld on PATH. Only this experiment needs
  the extra module. The grid and reading cache remain in TypeScript.
- `npm run bench:kinematics` isolates native movement batching on the demo, 300 blade stops and 200 actuators. Both sides run indexed components. It swaps Wasm instances and checks final hashes.
- `npm run bench-engine` alternates both modes in one process and reverses their
  order and Wasm instances on a second pass. It measures single-threaded Rust Wasm,
  the controller, stepping and local frame publication after one second of warmup.
  The final world and controller hashes must agree. No viewport or transport is timed.
- `npm run bench-factory` measures the broader factory matrix including congestion,
  CPU, GC and Wasm memory. See [CLI](cli.md).

### Checking SDK and OIP Script parity

After `npm run native:headless:build`, run
[`node scripts/verify-sdk-parity.mjs`](../scripts/verify-sdk-parity.mjs).
It compares a cycle counter, a prismatic stop, a loaded conveyor and a PLC
with 10,000 inputs and 10,000 outputs. Both Rust workers run the SDK parts
from plans prepared by the editor. They compile the OIP Script parts from
source. The check compares world and PLC checkpoints and replays the Wasm
recording on both targets. The array case checks all 3,990,000 changes in
each host, including batches flushed between frames. The first step writes
the part outputs. The next 199 steps each publish the PLC outputs first,
then the part outputs. `npm run verify-oip` runs this check alongside the
[signal bus tests](../scripts/verify-oip-bus.mjs).

The [standalone project loader](../engine/world/src/project/oip.rs) requires
the sandbox for custom `behavior.js` files, even ones that only declare
components. The check verifies that both standalone loaders refuse these
archives for that reason. The [browser](../src/sim/physicsSignature.ts)
selects the script worker for them by default.

SDK drawing uses a JavaScript geometry callback.
SDK logic expressions lack the step duration, sine, cosine and square
root operations available in OIP Script.

### Standalone Rust part benchmark

`npm run bench:rust-part` compiles [one Rust blade](../scripts/verify-engine/rust-part/blade.rs)
with `rustc` and the `wasm32-unknown-unknown` target. The headless test binds the
local module to a reactive SDK callback. Each placement keeps its command and
travel fraction across module swaps. A failed build or an incompatible interface
leaves the previous module running. Projects and rooms cannot load Rust files.

The edit time starts at the source write and ends after the first changed simulation
step. It includes loading the result and excludes file watching and rendering.
The test alternates normal linking, incremental compilation and a restricted
loader for self-contained functions. That loader reads function exports from
the Rust object. Relocations, data or memory access require full linking.

The [comparison](../scripts/verify-engine/rustPart.test.ts) checks the cargo trace
against OIP Script and times 1,000 cycling blades. The Rust module runs through
one callback per awake blade. OIP Script uses the engine's batched Rust actuator
implementation. These timings include both the dispatch path and physics.

## Resuming a run

The [recording writer](../engine/recording/src/state.rs) encodes component
snapshots and the single-line recording header. It hashes PLC memory, network
state, cargo poses and velocities, and published device outputs. Pieces in a
unit share one velocity and use the first observed cargo ID to identify the
unit across solver instances. The [frame codec](../src/core/live/liveFrameWire.ts)
supplies the packets that follow the header.

With input recording enabled, `SimulationEngine.checkpoint()` captures a structured-cloneable
input prefix, final PLC hash and serialized component state. The latter includes
joint positions and latches, cargo timers and counts, reader memory, drive speeds
and encoder phase. This work happens on request, outside the step loop.

[resumeCheckpoint](../src/sim/reproduce.ts) accepts internal checkpoints in an isolated
simulation realm with its own package registry and the same engine version. It
replays the prefix, including inputs at the paused boundary, to rebuild solver contacts
and SDK closures. It checks periodic hashes and the final world, PLC and component
state before returning a live engine. Historical flow events stay in the log and
are excluded from the next event drain. New commands extend the restored run.
Restore time grows with the recorded step count. A truncated input recording,
a threaded controller or an external controller module cannot supply a checkpoint.

### Branching live runs

[saveProjectRun](../src/sim/projectCheckpoint.ts) creates a reusable local save point
for a project with input recording enabled. It records the completed tick, including
commands applied while paused. A restore creates an independent run with the same
input prefix. The original and each branch can take different subsequent inputs.

Guided lines can copy the packed solver image, cargo identities, feed and exit
clocks, drive ramps, encoder phase, sensors and flow history. The last blocker
and any open gap stay with the tracker when a branch switches to general
contact. Each branch shares the immutable layout and owns all mutable events,
including the record a live stall or repeated beam flicker can still update.
Independent local PLCs with copyable arenas resume on their accepted program sources
with their individual scan phases and last published outputs.
The next tick sees any commands waiting at that boundary.

The [project checkpoint](../src/sim/projectCheckpoint.ts) can restore a
local copy for eligible guided and contact worlds. Other runs use verified input replay. Both paths check
the restored step, world hash and controller image before replacing the live run. A truncated
log cannot supply a save point. [Replay](../src/sim/replayRun.ts) requires the
recorded step rate and [solver](physics-migration.md#compatibility).

### Experiment branches

The [test series](../src/sim/apiTests.ts) binds one linked Rust project plan
for eligible saved tests. Each trial starts a fresh world. Its compiled
controllers stay with the plan. The [experiment runner](../src/sim/experiments.ts)
shares the plan across variants in the same worker while the document, layout
and controller sources match. A placement edit or a different program needs
a separate plan. Parallel workers own their own caches. Reports preserve
request order, including failed checks and invalid variants.

The [plan cache](../src/sim/apiPlans.ts) loads the script host's physics
only when a trial needs it. A linked sweep uses the Rust world's physics
throughout. Once a project binds, a failed check or runtime error stays
with that trial. The worker never retries it on another engine.

[Script-capable trials](../src/sim/projectTrials.ts) use one project, solver and
observation request per series. When several runs with a copyable world on a worker
differ only in late inputs, actions or device presses, the first run saves
a local copy just before the first intervention. Reuse requires matching
earlier events, the same checks and the same fault schedule. A future
fault can publish an idle bit or an entry in a trace from step zero.
A different layout requires a separate series. The test runner releases a saved
contact world when the series finishes or is cancelled.

Each branch restores the world, the PLC and its scan phase, then checks
the step and both state hashes. The snapshot also keeps latched inputs,
fault holds, jam targets, unfinished checks, probe crossings, trace changes
and previous cargo positions. Each result therefore covers the whole run,
including the common start. A program or solver without a local copy runs
from step zero. The [sweep command](cli.md), browser worker and
[agent tests](agent-tools.md) can use this path for a project with callbacks.

### Test observations and breakpoints

[Observations](../engine/observations/src/lib.rs) runs in an isolated Wasm instance
per test evaluator or condition monitor. The host binds each requested tag once and
passes the value of each slot at the observation boundary. Rust evaluates the
expression, including unknown values, edge transitions, hold times and one-shot rules.
It returns all log hits and the first pause. A controller replacement resets edge
baselines. Test comparisons preserve integer differences beyond the safe range
of a JavaScript number. A trial copies the assertion state and event cursors
along with the simulation.

### Direct physics and PLC checkpoints

`saveProjectRun()` and the replay cursor share the same local copy path.
For general contacts, `SimulationEngine.nativeCheckpoint()` copies the solver,
including spawned and joined cargo, assemblies and manually held bodies.
It supports fixed feeds, compiled sensors, actuators, turntables, conveyors
and recognized passive parts. Moving rigs retain their joint targets, measured
poses, sensor transforms and settling state. Robot and gantry jobs keep their
servo state. Grippers retain the attached bodies and their offsets. Buttons,
cameras, AGVs, dispensers, wrappers and variable feeds keep their controller
state, including route progress, deadlines, film history and random sequences.
Magazine snapshots include pending requests, stock retries and moving grips.
It requires input recording. The [Rust input log](../engine/recording/src/inputs.rs)
tracks the live set of controllers, accepted edits and scan period across starts
and stops. Local PLC writes, held forces, active and queued axis moves, machine
network traffic and external tag inputs survive a copy.
Call `restore()` to build a fresh branch in the same Wasm instance and
`dispose()` to release the native snapshot. Each branch owns its world and
must also be disposed. Transferable checkpoints and runs with private script
state, unsupported devices, a pilot capsule, deformable parcels or structural
edits use verified input replay.

Once an edited component plan has run a step, a direct copy binds the package
versions at the checkpoint. The original recording still starts with the
initial packages and applies each edit at its recorded tick. Recycled device
slots are saved in declaration order. Drives that acquired different speeds
during a wiring edit keep independent ramps even if their settings match again.

A local save point reports `method` and, when copying is unavailable, a
`fallback` with a reason and the affected part ID or command when known.
The replay inspector shows the reason at a verified step. A rejected copy
can still yield a verified step by replaying inputs. If reading a cached
step fails verification, the cursor discards its copies and tries the
recording from the start.

[PhysicsCheckpoint](../src/sim/physicsCheckpoint.ts) checks the fixed body IDs
and restores contacts, velocities and the Rust cargo registry. The host reconnects
each surviving cargo row to its body and reconstructs load membership, marks,
dressings and holders. The engine restores the PLC arena, task clocks, scan
remainders and process images. It binds the compiled layout and restores
the last published outputs without running a parts phase. Pending inputs,
including presses made while paused, apply on the next tick. Each branch
receives its own recording prefix, undrained tag changes, zone membership,
flow history and pending pauses. The engine verifies the controller, world and component state.
The first frame builds a fresh pose cache. No prior simulation tick runs during a
native restore.

`npm run bench:restore` alternates replay and native restoration on 100 fixed
conveyors with 30 moving boxes after 600 ticks. It times branch creation,
checks that native restoration uses no solver steps and compares both
branches again after another 60 ticks.

## Migration criteria

| Boundary | Acceptance criterion |
| --- | --- |
| Signal routing | Both modes agree through late writes, duplicate names, removals, rebinds and controller handoff. |
| Component state | A typed component must reproduce SDK outputs and state transitions on the same input sequence before it can replace a script. |
| Execution backends | Compare observable results and include data transfer, setup and steady-state memory in backend measurements. |
| Checkpoint restoration | Resuming must reproduce subsequent PLC and physics checkpoints, part state and event order. |

A replay hash detects divergence. It cannot restore script closures or solver state.
Signal images cover device I/O. Rust owns the packed conveyor state and
general contacts, the PLC owns its typed arena and SDK scripts can retain private
JavaScript state.

## Project physics

The [Rust scene compiler](../engine/world/src/scene.rs) tests a layout
for guided motion before binding a full contact world. Browser Play, the
desktop process and linked project tests share this choice. Each run owns
a fresh [guided state](guided-physics.md) or an expandable contact registry.
There is no project or session setting for choosing a solver.

The linked Wasm module includes both solvers. The script worker and
the [script-based project runner](../src/sim/projectPhysics.ts) use the
[automatic physics plan](../src/sim/factoryPhysics.ts). This worker can
start a guided line before loading the [contact module](../src/sim/contactLoader.ts).
The synchronous runner loads the module at setup. Both defer creating
a contact world until it is needed.

A live scene edit, direct manipulation or unsupported motion can
[transfer](../engine/world/src/guided/transfer.rs) cargo and device state to
general contacts. The script worker uses its own
[transfer adapter](../src/sim/lineTransfer.ts). If Rust detects a
limit during integration, it rolls back that integration alone. Parts, the PLC
scan and flow observations remain on the same tick. If the worker awaits a
module, it completes that tick before applying queued operations. A Stop or
restart suppresses the old publication and preserves the completed recording.

The conveyor compiler binds the same drive, encoder, release and exit rules as
Play. It sorts straight, adjoining sections in the direction of travel and
clips static queries to each lane. A pitched deck supplies its support
faces and surface tangents in the lane's vertical plane. A curtain shares
one controller binding across its individual rays.
Rust consumes the packed layout, integrates
guided motion and solves supported queues in travel order. A separate box
tipping at a discharge can use planar contacts on the same step. Pose
columns in the solver's memory supply the renderer, tests and the next parts
phase. Stable cargo IDs survive compaction. The [native comparison](native-replay.md)
includes a PLC-controlled transfer with a stopped downstream belt.

## Project tests and experiments

The editor and CLI use [linked project trials](../src/sim/linkedTrials.ts)
for eligible saved or separately supplied tests. [Rust](../engine/world/src/trials.rs)
evaluates checks and reports trace samples, cargo positions and flow facts.
An experiment can also request production counts for a fixed duration
without any checks. A failed check is final. A project or observation
outside the supported set can use the script-capable runner.

The [script-capable test runner](../src/sim/projectTestRunner.ts) accepts a
world factory through `runProjectTestWithEngine`. It attaches the prepared
programs to the same [controller group](../src/sim/plcGroup.ts) and fixed
clock as Play. Tests observe periodic releases between steps and sample
event and step tasks at the boundary. A comparison program reads the same
inputs through a separate host and cannot drive the parts.

The [test bus](../src/sim/projectTestBus.ts) binds scheduled inputs alongside
the live device slots. It updates the bindings when an input changes, a fault
starts or clears, or a device layout changes. Faults can override either side
of the wire. A held value is sampled when the fault starts. Unaffected sensors
keep their slot bindings and checks only request the tags they read.

For script-capable runs, `SimulationEngine` supplies frames, device I/O, physical pins
and flow facts with the same automatic layout as Play. A viewer requests pose, beam and lamp columns
once. The runner calls its motion reader after every physics step and before
disposal, independent of whether a probe requested a full frame. A test input follows the saved test clock,
independent of the operator actions in the visual capture. Its replay links
checks and signal changes to the corresponding sim times.

[Jam Detection](../examples/projects/jam-detect/) has separate tests for
signal timing and cargo flow. The [palletizer comparison](../engine/world/src/guided_scene/tests/palletizer.rs)
compares the editor's layout with a Rust binding of the same scene. The
[browser gate](../e2e/verify-rust-factory.mjs) checks the departing load
after 90 simulated seconds.

### Deformable cargo

The Box's experimental **Soft parcel** option and the
[parcel tests](../src/sim/parcelBodies.test.ts) share the
[Rust shell](../engine/contact/src/parcel.rs). A free parcel keeps its cargo row and
publishes 130 world-space vertices keyed by cargo ID. The pose describes the
shell's frame. A photo-eye tests its triangles, so a beam can change state
without the centre moving. The [surface batch](../engine/contact/src/parcel/surface.rs)
stores world vertices in insertion order. [Beam queries](../engine/contact/src/sensing/shells.rs)
read those positions alongside the solver's triangle indices and merge
nearest hits by distance, breaking ties in cargo order. The viewport,
shared sessions and recordings receive the same surface. Each sampled
shell occupies 1,560 bytes. The topology is fixed.

The [scene compiler](../engine/world/src/contact_scene/stock/parcel.rs)
builds the shell and the rigid shape for placed boxes and feeds. A feed can
vary the dimensions of each release. The [Rust cargo runtime](../engine/world/src/cargo/parcels.rs)
and the [script host](../src/sim/parcelBodies.ts) switch the parcel to a
rigid body for a pin, move, grip or joined load. The first step with no
holder or load restores a fresh shell at the current pose with the body's
linear and angular velocities. Two commands can hand the same rigid body
to a new holder at one boundary. The cargo ID stays fixed through every
change. Sensor and motion bindings follow the current solver body.

Recordings retain the commands and check the surface coordinates. Seeking
replays those commands while a parcel exists because the rigid checkpoint
omits vertex state. A cargo probe reports the shell bounds on free steps.

Free shells take collision substeps of at most 1/360 s. Isolated shells
advance independently while the rigid world takes one step. A nearby
dynamic rigid body or moving kinematic link switches the whole world to
the shorter steps for that tick. Rigid-only runs skip the proximity check.
See [cargo bodies](cargo-bodies.md#collision-steps) for the physical limitations.

`npm run bench:parcels` times eight powered belts at 120 Hz with zero, one,
four or eight soft parcels among eight products. It also compares independent
and whole-world substeps on 200 parallel belts with one soft parcel and 199
rigid boxes. It checks the solver pass count and each product's final position.
The timed section excludes startup, frame publication and rendering.

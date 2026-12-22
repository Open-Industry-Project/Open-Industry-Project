# OIP Script execution

The [authoring guide](part-authoring-guide.md#oip-script) covers syntax.
Use `npm run check-part -- --capabilities` for the compiler's current limits,
diagnostic codes and examples. The [array example](../examples/oip-script/array-io)
includes a test sequence.

## From a project to a step

1. The editor supplies an authored scene, the project's part definitions,
   PLC sources, I/O bindings and run settings. A [standalone run](native-world.md)
   can also start from a project archive or folder. A catalog signature lets
   the [scene compiler](../engine/world/src/scene.rs) reuse prepared geometry.
   Project-local definitions are compiled from the project's own source.
2. [OIP Script](../engine/script/src/lib.rs) checks types, estimates storage and
   work, then emits a declaration with physical components, parameter slots,
   register initializers and code. The [placement binder](../engine/components/src/lib.rs)
   resolves values, validates tag types and feedback writers, and lays out the ports.
   JavaScript SDK components enter through the same binder. A sandboxed
   callback can supply data declarations. Only the compiler can supply code.
3. The [world](../engine/world/src/lib.rs) binds parts to the [signal bus](../engine/world/src/bus.rs).
   The [PLC compiler](plc-typed-storage.md) supplies the scan bodies, the layout
   of each controller's arena and the scalar accessors for its ports.
   Each PLC keeps its own memory. The bus carries samples and commands at
   the fixed-step boundaries.
4. The [session](../engine/world/src/session.rs) processes queued commands.
   It schedules whole steps, emits UI snapshots and records inputs and
   checkpoint hashes. [Replay](../engine/world/src/review.rs) runs in an
   isolated world. A backward seek can recompile from the recorded source.
   Both targets use this code. Native builds run the PLC modules with Wasmtime.
   The browser's [controller imports](../src/plc/worldController.ts) use
   WebAssembly instances, each with isolated memory. Both call [the same
   Rust text and calendar routines](unified-engine.md#plc-text-and-calendar-conversions).

The [worker selection rules](unified-engine.md#browser-worker-selection)
describe how the application handles JavaScript callbacks, profiling and
scenes that require the script worker.

## Ports and time

```text
oip Invert {
    input eyes: [bool; 10000] = "Eye";
    output lamps: [bool; 10000] = "Lamp";
    for i in 0..len(eyes) { write lamps[i] = !eyes[i]; }
}
```

A part input reads a PLC output. Here `Eye[9999]` is the last command and
`Lamp[9999]` is the corresponding PLC input. An array occupies one tag field
in the Inspector. Binding the base name expands it into scalar addresses
with zero-based indices in increasing order. A scalar tag can also name
a particular PLC array element. Changing the base name rewires the entire
array. Booleans, INT, DINT and REAL are the port types. Numeric expressions
use finite double precision. The PLC converts values according to the
destination's IEC type. A missing input reads as zero or false. `driven(eyes)[i]`
distinguishes an unbound cell from a bound false value.

Startup and replay process commands in arrival order. A scene plan can
contain an already compiled PLC. When a queue includes `runProgram`, the
controller starts accepting forces, writes, wiring and scan-period changes
at that command. Earlier commands cannot change the future controller.
External images and tag ownership apply independently of PLC attachment.

At startup the parts step first. A 100 Hz world with a 10 ms scan period
has 199 releases after 200 steps. Each later tick finishes the releases
due for the previous image, then evaluates the parts and advances physics.
All releases due at that boundary see the same completed sensor image.
The held or forced values and operator actions obey the
[PLC input rules](../src/plc/DEVICE-IO.md). External commands overlay the
controller's last outputs. Removing an overlay exposes the latest underlying
command. A run with multiple controllers samples their last completed outputs
before releasing any controller at the next boundary.

Part wiring uses the declared spelling of each signal, including the program
instance and record fields. Array subscripts use decimal integers without a
leading plus sign or redundant zeroes. Watch requests follow IEC name matching
and ignore case. Live rewiring and replay use the same rules as initial binding.
A prepared PLC image requires a nonempty, unique bus name for each column
in a direction. Distinct aliases can point at the same cell. An empty tag
field on a part leaves the port disconnected.
A machine link or setting can address an array element without a wire to a
physical part. For example, a controller can take a peer's `Tx[65536]` into
`Rx[-1]` and reserve `Rx[65536]` for a machine setting. Only the selected
cells are reserved. The editor and [CLI](cli.md) check the declared bounds
before saving. A recording retains the settings and the controller inputs.

A logic scan evaluates edges and timers in dependency order, computes state changes and transitions,
commits them together, then evaluates output writes. All `next` expressions
read the old state. Indexed assignments to the same cell take effect in
source order, with the last one winning. An untouched state cell keeps its
value. An untouched output cell starts at zero or false on each evaluation.
`previous(lamps)[i]` reads this placement's last output, initially false,
even when another placement also writes the PLC tag. A physical sensor
and a feedback-controlled drive follow the same one-step rule.

An event runs once per scan. A rising edge of a timer fires on the scan when
the timer elapses. The compiler rejects cycles between events and retains
the history fields in edge then timer declaration order.

## Physical feedback and cargo writes

A position drive binds a single rig axis. Commands use metres or radians.
A local target comes from the preceding output image. The drive holds its
position without a bound command and reports a clipped demand as incomplete.
The reported position is kinematic. The binder checks each placement's joint
limits before accepting a position output. A follower cannot supply independent
position feedback. Use a contact sensor to check transfer,
and use the gripper's holding output to check attachment after the previous
physics step. Repeated rigid colliders follow their parent with the same
offsets as the drawing. On a powered moving link the local surface speed
adds to the velocity of the link at the contact point.

Cargo ports sample the identified beam hit before writes by that placement.
The host applies requests in component order, before later placements.
A mass write changes the loose rigid body's density at fixed geometry and
velocity. It rescales inertia, releases analytical support and wakes the
body. The next scale sample uses the updated mass. Replaying the same
commands reproduces the writes without additional external inputs.
See the [authoring examples](part-authoring-guide.md#motion-and-contact-feedback).

## Live logic edits

For a project part compiled from OIP Script, the editor sends a source-only
`reloadPackage` command. A fixed-step instance accepts the same input with
`pkg.id` and the new `pkg.behavior` text. The [world](../engine/world/src/reload.rs)
compiles the source once and compares its declarations with the original
binding. The single logic component can change constants and expressions.
The ordered ports, types, array lengths, local feedback, parameters, typed
state, machine modes, physical components and geometry must still match.

The world validates the new code and parameter values for every placement
before installing any of them. It finishes PLC scans due on the completed
image, keeps the persistent registers and replaces constants and scratch
space. Each placement runs on the next step even if its inputs stayed
constant. The bus, feedback samples, PLC memory, clock and physics bodies
stay in place.

A failed compile or parameter check leaves the old code running and reports
a diagnostic. A structural change or a plan without OIP source bindings
requires the script worker. Fixed-step instances return an error in those
cases. Only successful edits enter the input log. Replay and checkpoint
restore apply them in order at the recorded step.

## Storage and execution

The [instruction validator](../engine/signals/src/devices/logic/program.rs)
checks the extent of every register span, port, loop body and branch of
the work calculation before an instance can run. An instruction contains
five 32-bit words. The immutable stream is shared by reference across
placements on the same simulation thread. A hash finds candidates and a
full comparison verifies equality. The pool holds weak references so
unloading a project can release its code.

A [project plan](../engine/world/src/project/file.rs) keeps the validated
[instruction image](../engine/signals/src/devices/logic.rs), initial registers
and ordered port definitions for each scripted placement. Creating a new
trial or restoring a checkpoint reuses them even after the previous run is
released. The instance resolves its own slot indices and starts with a fresh
copy of the initial registers. A [compatible source edit](../engine/world/src/reload.rs)
prepares replacements for all live placements before changing any of them.
It retains their persistent fields, I/O images and physical state. A change
to the interface, state layout or physical components requires a new binding.

Each placement owns a preallocated register file and an input/output buffer.
The persistent prefix of the file includes state leaves, edge history, elapsed
times and machine state. Nested records and arrays are laid out as flat scalar
ranges. Indexed reads and writes use checked offsets. A fractional or out-of-range
dynamic index reads zero or false and discards a write. An invalid static
reference is diagnosed during compilation. No untrusted instruction can index
outside a validated span. Physical devices have their own compact commands.
A presence sensor needs no logic register file.

The [interpreter](../engine/signals/src/devices/logic.rs) executes counted
loops over bounded instruction spans. The compiler can specialize short loops.
The [slice operations](../engine/signals/src/devices/logic/vector.rs) handle
contiguous fills, copies, Boolean inversion and selected strided record fields
when the spans and temporaries are independent. Overlap and indirect index
expressions take the ordered scalar path. A 10,000-channel inversion uses
a constant number of instructions. Work and storage still scale with the
number of elements.

Numeric PLC endpoints bind to integer slots once. A value and a kind identify
a missing, Boolean or numeric sample. Text endpoints have separate storage.

When a PLC binds, its [transfer plan](../engine/runtime/src/plc_io.rs) groups
adjacent cells with the same representation into runs. A run records one
arena offset, one starting slot and an element count. Sparse wiring retains
individual offsets. The world samples the input image on the first release
due at a boundary. A step without a release skips the transfer. The watch
table takes ownership of the completed buffer by swapping it with the next
input buffer. The transfer also records the first and last changed
output indices. The bus commits that span after the controllers finish,
so intermediate writes cannot wake a reader. A new or restarted PLC
publishes its entire output image, including default values.

A [subscription](../engine/signals/src/subscriptions.rs) identifies each
logic reader of a drive. A changed command wakes its readers. An edge,
running timer, changing state or changing local feedback requests another
evaluation. A settled placement retains its output image. Writers that
share a slot republish in placement order, even while asleep. Each placement
keeps its own previous values. An edit or controller rebind restores the
completed sensor image before the next pending scan. Repeated external
controller images reuse their bound columns. Republishing an unchanged
effective value leaves its readers asleep, including when the column moves.
Held numeric field inputs replace only the selected cells while the PLC
samples them. The bus restores the underlying image after the releases,
including a fault. A held cell never requires its whole writer to run again.

A PLC text input can also read a Boolean or numeric sensor. At binding it
retains the matching scalar slot. Each release converts the current sample
to the destination string type and length. This includes a sleeping part's
last output. Network values and held field inputs keep their priority.
[Controller links](../engine/signals/src/network.rs) retain the capacity of
text buffers when a label gets shorter. With a delay, pending deliveries
keep their own values and each channel can reuse one delivered buffer.

Physical components bind their commands, encoder settings, lamps and actuator
outputs once. A sparse frame preserves the insertion order used for recordings.
Each bound field remembers its row and checks the row identity when a sensor
output is withdrawn or replaced. A mixed device indexes physical readers
separately. One beam can supply local feedback without scanning the
placement's other 10,000 outputs every step. Mounted beams bind their
ray indices once. Readers of the same beam bank share its closest hit
for the current step. A standalone logic component with a single
writer per output can update its frame in port order. It compares each new
sample with the retained bus value and writes just the changed fields.
Checkpoints hash the retained frame in place. A full JSON snapshot uses
the same field order. Guided lines and general contacts use the same
outlet display fields so a change of solver preserves the checkpoint.

[Project trials](../engine/world/src/trials/checks.rs) bind observations
to the controller or physical frame. A change in the set of published
tags refreshes frame indices, including when a removal and an insertion
leave the row count unchanged. A full trace discovers new tags at that
boundary. [Product probes](../engine/world/src/trials/probes.rs) bind
color, kind, product and placement filters when the cargo layout changes.
They check positions and changing marks on each sample. A passage counter
keeps crossing history by live product ID and retains its count when
products leave.

The allocation checks cover warmed numeric scans, alternating short and long
text on direct and delayed links, held overrides, grippers and physical
indicators. Binding, structural changes, growing text or queues, spawning,
snapshots and recording growth can allocate. The browser copies the used
part of a PLC arena at the module boundary. For fixed-step project instances,
a step takes a numeric handle and step count. Motion snapshots copy
aligned ID and pose columns from reusable Rust storage. Inspecting or timing an instance does not
advance it. Large watches use binary memory and a compact layout
so an inspector can read one array cell without enumerating the table.

## Editor snapshots

Both live workers request `compactIo` when starting a session. The
[PLC publisher](../engine/world/src/plc/group/stream.rs) sends initial
values, marks unchanged columns as retained and reports changes to the
last delivered frame. The [part publisher](../engine/world/src/presentation/columns.rs)
can also send individual changes inside a large tag table. It keeps a
separate copy of the last published values so several simulation steps
can elapse between UI samples.

A group publishes one image in controller order. It reads the bound input
and output slots directly, borrowing held text while comparing cells.
Duplicate input names require a merged input table. A rewired output can
retain its previous command until the next release. Stopped or faulted
machine controllers report the image they actually drive.

A main PLC fault closes the live image and ends any active scan traces.
The [session](../engine/world/src/session.rs) publishes a `plcFault` with
the message, UTF-16 offset and one-based line and column when available.
The editor uses the position for both structured text and ladder. A fault
during an online edit belongs to the code running before the edit. The
simulation keeps stepping while the operator corrects the program.

Wide banks use keyed changes when only a few values differ. When more than
half the cells change, Rust can send the values in the original key order.
A Boolean column uses one `0` or `1` character per cell. Integer-like property
names stay keyed because JavaScript can enumerate them out of insertion order.
A different width or key order requires a new complete row. A 64-cell
threshold keeps small devices on the ordinary frame path.

The [editor decoder](../src/sim/frameWire.ts) validates and applies every
frame in order, even if the view skips a draw. For an image or a part tag
row with at least 256 names, it can keep a packed column and up to 64
overrides until a reader needs the named values. More distinct edits, added
keys or removed keys produce a new complete row. Each snapshot retains its
own values without a chain of references to earlier frames. Reading the
row produces a plain record, including when a consumer clones a snapshot.
The binary PLC watch arena travels separately.

The operator interface has its own binding table. When a controller attaches
or changes, [Rust](../engine/world/src/plc/watch/cells.rs) reports writable
scalar names, instance aliases and indexed ranges with their access types.
A wired array element needs no separate descriptor when the range already
resolves the same storage address and type. Explicit aliases and globals
that mask an instance retain their own entries. The editor can identify a
writable bit or a 64-bit cell even when it has no Watch layout. An address
such as `%IX0.3` takes precedence over a bit suffix.
Wide integer writes and holds can carry an exact decimal string. Long
durations and calendar values carry integer nanoseconds, including in
multidimensional arrays and nested records. `LTIME` accepts signed counts.
`LDT` and `LDATE` start at the Unix epoch, with dates at midnight UTC.
`LTOD` must fall within one day. The host checks the complete batch before
modifying any cell or replacing a held value.

The [session](../engine/world/src/session/external.rs) records repeated external
tag images as changes from the preceding image. The receiving worker can
reconstruct them in order if it takes over a running simulation. A public
recording contains complete input commands. The recording budget counts the
size of the complete commands so that saving the log remains bounded.

The [recording encoder](../src/core/replayState.ts) preserves a REAL or
LREAL negative zero as `-0.0` in commands, frame values and replay inputs.
The controller hash includes the exact memory bytes. World hashes use the
canonical JSON spelling of zero. Tag history captures changes between
published frames, including in a controller-only project. The 128 MiB
recording limit includes both the UTF-8 header and the frame packets.
The reader checks packet lengths and sequence before verifying a replay.

## Budgets

The [compiler limits](../engine/script/src/capabilities.rs) apply together.
They bound individual resources and do not promise that every maximum fits
in the same program.

| Resource | Maximum |
| --- | ---: |
| Source size | 4 MiB |
| Tokens | 1,048,576 |
| Scalar input slots, including local feedback | 1,048,576 |
| Scalar output slots | 1,048,576 |
| Registers, persistent fields, or instructions, each | 1,048,576 |
| Resolved port name budget per direction | 32 MiB |
| Stored field name budget | 32 MiB |
| Function arguments outside `draw` | 16 |
| Simultaneous local names per function outside `draw` | 64 |
| Nested loops | 8 |
| Weighted work per scan | 16,777,216 |

A part with only physical components or a drawing can have zero outputs.
An executable logic block must write at least one output of its own.
A single array declaration counts once per element toward its direction's
slot budget.

For each slot the [binder](../engine/components/src/feedback.rs) charges
the UTF-8 byte length of the base tag plus nine bytes for an index suffix.
For example, a 10,000-element array bound to `Eye` costs
`10,000 × (3 + 9) = 120,000` bytes of the input budget. An output read by
`previous` counts toward both directions. A placement can exceed this
budget even when the program fits. Shorten its tag names or reduce the
array lengths.

The validator charges bulk transfers by element and loop bodies by their
maximum trip counts. Declaration expansion and scan work have separate
budgets. Arguments, active loop indices and local bindings count toward the
function's local name limit. A record constructor follows its declared
fields and value budget independently of function arity. Drawing values
have a separate limit of 128 scalars.

A field used by a physical component binds a scalar. Its controller
can read or write individual elements using scalar tag names. The PLC's
own source, type layout, task and memory budgets also apply.

## Verification

- `node scripts/verify-engine/checkweigher.mjs` runs a [weigh belt](checkweigher.md)
  through the public Core API. It edits a limit during a measurement, checks the
  original checkpoint branch and replays the linked recording on Wasm and native Rust.

- `node scripts/verify-engine/palletScale.mjs` tests a [pallet scale](pallet-scale.md)
  with two independent load cells. The PLC reads the measured loads and the
  release decision from the same fixed-step bus as the other parts.
- `node scripts/verify-engine/benchSorterEdits.mjs` runs the 10,000-zone
  sorter in a release build. Each timed sample changes the source, reloads
  the live package, advances one 100 Hz PLC scan and physics step, then checks
  all 10,000 outputs. Only the retained last zone and the newly selected
  offset may be high. The benchmark reports median and p95 for 24 edits
  after four warmups. It separately times 2,000 steps and counts Rust
  allocations on the simulation thread. It checks native checkpoint restore
  and compares the linked Wasm replay against native world and PLC hashes.
  Project loading, UI publication, worker messaging and replay are outside
  the timed loop.

- `npm run bench-oip-script` compiles and binds each workload once. It checks
  the final values against an independent calculation and compares hashes
  for native Rust and the signals Wasm. One warmup precedes seven timing
  samples. The report is the median time for one batch of placements.
  `-- --quick` uses shorter runs and three samples.
- `npm run bench-oip-world` measures the complete linked world on both targets,
  including the PLC, parts and physics. It loads the same project bytes, warms
  each instance for one simulated second and runs seven consecutive batches.
  Time excludes loading, verification and UI publication. Both hashes and the
  scan and body counts must match after every batch. The feedback case puts
  a normally closed sensor on the same part as 10,000 command and status
  pairs. Each status uses the sensor's preceding sample and the matching
  command. Build the release CLI first.
- `node scripts/bench-oip-frames.mjs` compares full and compact editor
  frames on the same Wasm build. Each pair includes a step, a forced
  publication and decoding. The benchmark reports the time to publish
  a compact frame separately from the cost including reads of all part
  rows and both PLC images. It checks every tag and the binary payload
  after each pair. The byte counts cover the JSON header.
  It repeats the three cases with a second independent controller and
  placement, for 20,000 inputs and 20,000 outputs in the combined image.
- `npm run verify-engine -- scripts/verify-engine/oipAddressing.test.ts`
  round-trips 65,537-element banks through project files and I/O assignment.
  A trial reads and writes indices 0 and 65,536 independently.
- `cargo test --manifest-path engine/world/Cargo.toml --test steady_scan`
  counts allocations around complete warmed numeric PLC and part steps.
- `npm run native:headless:build` then `npm run verify-oip`
  checks both 10,000 scalar pairs and two 10,000-element arrays through
  the native CLI and linked Wasm. The verifier decodes the editor's
  compact PLC images and checks every input and output on two successive
  steps, first low and then high. It compares the scan counts and both
  hashes across representations, seeks backward and forward through a
  recording and checks saved trials with a sensor fault and recovery.
  The [SDK comparison](unified-engine.md#checking-sdk-and-oip-script-parity)
  also checks every tag change through the script worker and both Rust hosts.
  A second project places one program twice with different parameters. Each
  placement reads and writes 2,500 cells per type (BOOL, INT, DINT and REAL).
  It checks independently calculated signed totals, fractional values,
  dynamic indexing, feedback and restart with fresh state.
  A ladder program alternates an indexed coil between the first and last
  commands in a 10,000-cell bank. Its rising-edge contact must count 50
  pulses in 199 scans of the inverted feedback.
  A controller-only project checks the first and last cells of a
  `DINT` array with indices from −5,000 to 4,999 at 100 Hz.
  The [review check](../scripts/lib/verifyReplayAnalysis.mjs) samples a signed
  array through index 65,536 over the desktop pipe and Wasm. It compares a
  replacement program and checks rejection of an altered PLC checkpoint.
  A [parcel recording](../src/sim/fixtures/parcelGrip.ts) checks pinning,
  movement and ownership changes on both targets and the script worker.
  A [machine network](../src/sim/fixtures/networkArrays.ts) links signed
  array elements without physical parts. The hosts compare each controller's
  result and check that the adjacent cells stay at zero.
  [Two local controllers](../src/sim/fixtures/crossedArrays.ts) use the same
  variable names. One part crosses their 10,000-cell commands and readings
  using the default bindings. Each controller must see its peer's demand
  on scan two. The Wasm recording and replay check both hashes against native at step 100.
  The [reference line](../e2e/_reference.mjs) loads 1,000 stations with
  170 records and two ladder rungs each from an archive. The check reads
  the first, middle and last arrays and replays the first second of motion.
  The [example checks](../scripts/lib/verifyPartSequences.mjs) compare all
  returned fields from [native sampling](native-world.md#sampling-a-single-part)
  and Wasm, including checkpoints after a parameter edit. A routing fixture
  compares each host and the script worker with an independent calculation
  at widths from 1 to 10,001. It reverses the input order, skips inputs,
  repeats destination indices and supplies fractional and out-of-range
  indices. The test checks retained state, feedback and unwritten outputs.
- `node scripts/native-catalog.mjs` compares each catalog part and example
  with the script worker's engine and replays source and plan fixtures.
  It also runs the six [container projects](cargo-bodies.md#loading-passive-products).
- `node scripts/native-settings.mjs` changes each setting of those parts in turn.
  It fails when a setting needs the compatibility worker, newly needs a rebuilt
  plan or ends in a different state from the script worker's engine. Use
  `--part <id>` for one part.
- `npm run audit-plc-compiler -- --wasmtime` compares the compiler images,
  diagnostics, forced values and controller memory from the native and
  Wasm hosts. Add `--generated` for the seeded expression tests.
- `node e2e/verify-linked-world.mjs` runs a real editor and worker in Chromium.
  Add `--production` after `npm run build` to use the production host rules.
  The [shared editor test](../e2e/probes/world-bus.mjs) also runs in the desktop app.
  It checks both wide I/O layouts, exact 64-bit Watch writes, numeric text,
  overflow diagnostics and a force across Stop and restart. Two controllers
  exchange 10,000-cell arrays through a part. Forcing the final element of
  one bank must change the other controller's reading on the linked world
  and the script worker.
  [The Inspector gate](../e2e/verify-oip-inspector.mjs) edits a 20,000-port
  interface and checks a draft sequence through the project test worker.
  [The magazine gate](../e2e/verify-oip-magazine.mjs) exercises a physical
  device through the browser.

## Reference measurements

The following measurements used a Windows machine with a Ryzen 7 PRO
8840HS and Node 24.13.0 for Wasm. They are medians of seven batches, in
microseconds. They measure elapsed time for simulation steps in a headless run, excluding
rendering, editor traffic and project load.

| Complete world step at 100 Hz, 10 ms PLC period | Windows release | Wasm |
| --- | ---: | ---: |
| One normally closed diffuse sensor and a scan counter | 0.54 | 0.90 |
| One settled 10,000-pair array | 57.84 | 68.73 |
| All 10,000 array pairs toggling through the PLC | 280.28 | 318.55 |
| All 10,000 separately declared scalar pairs toggling | 312.69 | 339.14 |

The sensor ran for 20,000 steps per batch. Each wide case ran for 1,000.
The settled case still runs the PLC and transfers its process image each
release. The reactive part retains the previous output. The two toggling
projects reached the same PLC and world hashes at every sample.

| Device kernel batch | Windows release | Wasm |
| --- | ---: | ---: |
| 1,024 presence sensors | 12.37 | 14.44 |
| 1,024 one-input, one-output logic parts | 27.62 | 23.23 |
| 10,000 inverted Boolean array elements | 26.22 | 28.49 |
| 10,000 individually declared Boolean inversions | 134.94 | 81.93 |
| 10,000 stateful records with Boolean input and DINT output | 720.81 | 564.65 |

The device benchmark runs the signal kernels directly. The array inversion
has eight instructions including a bounded loop. The scalar source emits
30,000. The records have an active bit and an accumulating count each.
Compare the results within each benchmark. The workloads and the number
of steps per sample differ between the two tables.

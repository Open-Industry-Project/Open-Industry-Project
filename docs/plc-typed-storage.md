# PLC typed storage

The built-in PLC compiles each program into WebAssembly bodies that share one
[typed memory arena](#layout). The [Rust compiler](#shared-rust-compiler-passes)
builds the controller from source in the editor and simulation workers.
It also supplies tokens and declarations to TypeScript for source tools.
The [simulation clock](sim-clock.md) determines when
its tasks run.

The compiler itself and the program it produces are separate. Browser
workers load [checked-in compiler Wasm](../src/plc/oipCompiler.generated.ts).
They compile the user's program in memory and run its bodies in the browser's
WebAssembly runtime. The desktop editor uses a native Rust compiler.
The native simulation gives the resulting bytes directly to
[Wasmtime](native-desktop.md#running-compiled-plc-programs-in-rust).
Scenes that need JavaScript part callbacks run on the script worker.

## Why

A real controller's memory is a fixed, typed tag image: every tag at an offset decided when the program is built, a
DINT four bytes that cannot hold anything but a DINT. Values stored as JS records keep their declared form only by a
rule: every writer coerces on the way in, and generated code trusts the rule (it reads a BOOL without `bool()`, and
stores a DINT read into a DINT without a coercion). A typed arena makes it a property. An `Int32Array` slot cannot hold
3.7, 2^40 or `true`, and a `Float32Array` slot is single precision by construction.

The WebAssembly bodies read and write this memory directly. A single buffer also
makes the controller's values cheap to copy, transfer and compare.

## Execution hosts

[The compiler](../engine/plc-compiler/src/source_build.rs) emits a controller image with field offsets,
initial values, tasks and WebAssembly bodies. An unsupported construct produces a build error. The editor
checks the same source through its program worker. No host evaluates the user's program as JavaScript.

| Host | How it executes the image |
|---|---|
| [Native Rust](../engine/plc-host/src/lib.rs) | Wasmtime runs the bodies alongside the Rust simulation. |
| [Browser Rust world](../engine/plc-host/src/web.rs) | The linked world schedules scans and [the browser bridge](../src/plc/worldController.ts) calls the generated WebAssembly modules. |
| [General worker](../src/sim/plcHost.ts) | The [typed host](../src/plc/hostedProgram.ts) binds the same compiler output to the browser WebAssembly runtime. A [shared worker connection](../src/sim/plcThread.ts) can overlap scans with physics. |

Use `npm run bench-sim -- <project> --engine linked` to measure the linked world and
`--engine worker` for the script worker. Compare the run fingerprint before comparing timings.
For the language itself, the independent checks use [open-source IEC compilers](st-conformance.md).
The [runtime invariant tests](../src/plc/scanEngineOracle.ts) check stored values against their declared
types and exercise writes and forces between scans.

## Controllers in the Rust world

[The world](../engine/world/src/scene.rs) resolves port names, output owners and the controller group for both
live scenes and exported world plans. The editor supplies the ordered controller runs and port names. Offsets
come from each controller's compiled image. Older plans with an already resolved controller or group also load.
Programs requiring unsupported native I/O, such as checked subrange inputs, use the editor's script host.
[Controller modules](controller-module.md#where-it-runs) run beside compiled programs in the same group. The standalone executable has no script host.

[Project loading](../engine/world/src/project/controller.rs) reads the source, scan time and optional controller
table from the project. An implicit program runs at the project scan time. With PROGRAM definitions and no
explicit table or CONFIGURATION, MainTask runs the top-level statements first, then the PROGRAM instances in
declaration order. A table and a CONFIGURATION in the same source are an error. A task with an untyped
instance stays on the default controller. Each connected named controller set to run in the app gets the shared
definitions and globals, with its own memory. Only the default controller runs the top-level statements.

Part writers give ordinary variables an input direction. Variables only read by parts become outputs.
Explicit I/O and direct addresses keep their declared direction. A single program instance can also use
bare names. A named controller's part addresses carry its prefix, for example `Cell::%IX2.3`.
The first PLC scan reads the first completed parts step. Each subsequent scan sees the most recent latched
inputs. Text transfers obey the receiving slot's capacity.

The [compiler image](../engine/plc-compiler/src/source_build/ports.rs) includes array column metadata
for the editor and the native program service. Each column gives the declared bounds, field suffix,
direction, type and any bare alias. A request for one element checks the column and the subscript
without expanding the full declaration. The same name can be private to each of two controllers.

### Numeric part I/O

A part tag parameter can name a scalar or the base of a zero-based array. For example, setting a three-element
output to `Cell::Panel.Readings` binds `Cell::Panel.Readings[0]` through `Cell::Panel.Readings[2]` in index order.
Use the corresponding ST indices. An element name uses its signed decimal index without padding or spaces,
such as `Rows[-1]` or `Rows[0]`. Empty brackets and `Rows[00]` do not select element zero.
A part output supplies a PLC input. A part input reads a PLC output or an
external link value. An undriven input reads zero or false while `driven` reports false.

Structured Text uses a 64 MiB arena per controller. [Aggregate lowering](../engine/plc-compiler/src/aggregate_source.rs)
stores eligible one-dimensional scalar arrays of 4,096 elements or more as one typed region. A program
can declare a 65,537-element `BOOL` input and output, index them and copy one to the other. This applies
to uninitialized numeric, bit and time arrays in a program or its globals. An indexed loop uses the
same storage as an unwired array. Declarations that need individual fields, including explicitly
initialized arrays, may expand to 32,768 scalar leaves each within the 4 MiB expansion budget.

For a computed subscript on a wide one-dimensional numeric array, the
[compiler](../engine/plc-compiler/src/aggregate_source/structured.rs) evaluates the index once and checks
both bounds before subtracting the declared lower bound. The [address binder](../engine/plc-compiler/src/source_body.rs)
checks the element width and count against the region size. An in-range literal becomes a direct offset.
An invalid access faults at the original source location.

The [record layout](../engine/plc-compiler/src/aggregate_source/columns.rs) also stores large
one-dimensional banks of numeric records in a single typed region. Each nested scalar field has a byte
offset, a stride including record padding and its own type. Accesses share one checked index for a record.
The image describes the layout once. Watch and the signal binder resolve a named element without building
an entry for every record. Text and block arrays and multidimensional selections still use bounded
expansion when indexed.

Whole-array assignments between matching scalar arrays or record banks use `memory.copy` when either side has compact
storage. A matching initialized array can supply or receive the same range. The compiler limits the
sum of these copy sizes to 64 MiB across the source. Each program invocation also has a 64 MiB
runtime budget shared by its loops and nested block calls. The watchdog faults at the assignment
before performing a copy that would exceed this budget. The emitter uses the fault detail word
for the byte count and clears it on return. A held element takes its forced value again immediately
after the copy, before the next statement reads it.

If an array appears only in a VAR declaration, the compiler can store the region compactly.
[Binding](../engine/plc-compiler/src/source_build/array_ports.rs) exposes just the wired cells. A one-dimensional
array has one range descriptor per scalar column, including text and nested record fields. For example,
`Cells[-3].LabelText` and `Cells[9999].LabelText` share a descriptor with signed bounds, the record stride,
the field offset and the declared text capacity. Part ports bind scalar fields of a one-dimensional
array. Watch, writes and forces can also address nested arrays and matrices such as
`Cells[0].History[1]`. One descriptor per scalar path records the signed bounds and byte stride of
each dimension. An online edit that changes the array name, bounds or element type requires a new
controller even if the byte count stays the same.

An assertion, trace or operator write can address an unwired cell directly. A single write to a text
field obeys its capacity. `STRING` and `WSTRING` count UTF-16 units. `USTRING` counts UTF-8 bytes and
keeps only complete characters. For example, `USTRING[5]` stores `é中x` as `é中`. Text fields cannot
hold bit forces. [Replay](../engine/world/src/review.rs) reads requested variables at the selected step
before continuing to the next verification checkpoint. Branches keep their own selection. With no selection
the replay panel receives the listed Watch keys, without expanding compact arrays.

[Saved checks](../engine/world/src/plc/watch/trace.rs) bind each watched operand to its controller and arena
offset once. Between world steps, a release updates only that controller's operands. The checks receive these
snapshots in simulated time order, with simultaneous releases in controller order. A release at the step
boundary belongs to the ordinary step sample. Rows reuse their buffers once they reach the busiest observed
step. Text samples reuse each slot's string buffer. A longer value, a recorded text transition or the
exact decimal representation of a large integer can allocate.

The contact world [binds its numeric process image](../engine/world/src/bus.rs) when it loads or rewires the
scene. PLC releases read the same completed sample until the next parts step. Each placement keeps its own
registers and feedback. `previous` reads the placement's last completed output, initially zero or false.
A link override affects what a part sees without changing the PLC output or its Watch value. Removing the override
reveals the latest PLC output. Commands retain their declared order for recording and replay.

The [steady scan test](../engine/world/tests/steady_scan.rs) counts allocations on the simulation thread after
initialization, with a 10,000-element input, a 10,000-element output, a sensor and a link override. A second
case measures two machine PLCs with a 15 ms delay between them. Loading, rewiring, text conversion, growth of
delay queues, Watch snapshots and recording checkpoints have separate costs. The [project tests](../engine/world/src/project/oip/tests.rs)
also check the highest index after each scan, checkpoint equality and independent state across placements.

### Browser controller transfers

The [browser host](../engine/plc-host/src/web.rs) gives each controller an isolated WebAssembly memory.
[At each release](../src/plc/worldController.ts) it copies the complete compiler image in and out, including the
fault guard, initializers, retained cells and scratch. A trap also copies back the fault record. Watch and
checkpoints still see the full allocation. The unused tail of the last 64 KiB page stays in the world.
Growing the world memory or moving its arena invalidates the cached view.

`node scripts/bench-world-controller.mjs` compares the two transfer lengths in one V8 process. It alternates
their order, checks every byte after each batch and measures the generated body and both copies together.
After two warmup batches, each result is the median of eleven batches of 4,000 releases. These are the medians
across three runs on an AMD Ryzen 7 PRO 8840HS with Node 24.13.0 on Windows.

| Program | Page bytes | Image bytes | Full pages, µs/release | Compiler image, µs/release |
| --- | ---: | ---: | ---: | ---: |
| DINT counter | 65,536 | 12 | 3.09 | 0.13 |
| TON with BOOL pins | 65,536 | 72 | 3.39 | 0.14 |
| Copy 10,000 BOOL inputs to outputs | 65,536 | 20,008 | 7.02 | 4.49 |
| Copy 10,000 DINT inputs to outputs | 131,072 | 80,008 | 10.05 | 7.97 |

For a whole-session comparison, run two paused 100 Hz WebAssembly projects in one process. Supply either the
page size or the image size as the third controller creation argument. Alternate nine timed step requests
after two warmups and include the final publication. A counter with one relay and a 10 ms PLC period took
3.59 and 1.31 µs per step respectively in batches of 4,000 steps. With 10,000 inputs and outputs changing
on every step, 100-step batches showed no clear overall difference. The BOOL relay took about 450 µs per step
and the DINT relay about 1.4 ms. Both variants produced the same scan counts and sampled outputs.

### Machine controllers

[Machine PLCs](../engine/world/src/project/controller/machines.rs) have independent schedulers. A machine
without its own device document takes its PROGRAMs and their helper definitions from the project. It needs
named I/O and cannot use a fixed address or VAR_EXTERNAL from the line. A device uses its own source, tasks
and scan time. Public bindings expose `Cell.Run` for a local `Main.Run`. Unbound device names stay private,
for example `East::Main.Run`. A local link copies the previous output before the next scan. Only links crossing
controllers use the simulated network and connection delay, in whole milliseconds from 0 to 60,000.
Link endpoints must be matching declared outputs and inputs. Only one writer may drive a linked input.
Numeric network endpoints bind to the same indexed storage as local part I/O. The network samples the last
published outputs before any machine runs. Machines publish their completed outputs together after all releases.

### Headless execution

Build the executable and embedded catalog with `npm run native:headless:build`. Run the
[headless executable](../apps/native/headless/src/main.rs) with `--project PATH` to compile an authored project
or `--world FILE` to load an exported plan. Omitting both selects the embedded demo. With a project,
`--program FILE.st` replaces the project source before controller composition. With a world, it replaces
the runnable source of a single default controller and retains that plan's port names and scan time.
Supply the CONFIGURATION in the replacement source when needed.

`--steps N` counts physics steps and defaults to 90 seconds at the world's step rate.
`--input STEP:TAG=VALUE` latches a JSON boolean or number for a numeric or Boolean input, or a JSON string
for a text input. The value persists until changed. `--use STEP:PART` operates a part. Both use one-based
step numbers and take effect before that step. For example, `--input 1:Start=true --input 2:Start=false`
supplies a one-step pulse. Use `--test-project PATH` to run authored tests. See [the CLI guide](cli.md)
for project tools and the [native service limits](native-services.md) for desktop hardware links.

Watch writes and forces carry exact 64-bit integer values as decimal text
when they exceed JavaScript's safe integer range. A REAL or LREAL write
preserves the sign of zero through the worker pipe and replay commands.
A change from `0` to `-0.0` changes controller memory even though the two
values compare equal in an IEC expression.

Repeat `--watch NAME` to include selected PLC values under `watch` in the final JSON summary.
For example, `oip-headless --project line.oip --steps 200 --watch Scans --watch "Eye[9999]"`
reads the counter and a single array element at the final checkpoint. This runs no extra scan and
leaves the checkpoint hashes unchanged. The keys keep the spelling supplied on the command line.
Names are case-insensitive and may include a program instance, a controller prefix such as
`East::Line.Run` or a bit number such as `Flags[9999].3`. A missing variable or invalid index
fails the command. Validation and saved tests do not take `--watch`.

## Shared Rust compiler passes

The [compiler crate](../engine/plc-compiler/src/lib.rs) builds a complete
[controller image](#building-a-controller-from-source) from ST. The desktop build
links it into `oip-headless` for program queries and live simulation.
The browser loads its Wasm build in the program and simulation workers.
The page prepares a compiler when an editor or controller first needs
one. Parser caches include the compiler identity so opening a dialog
before it loads cannot permanently hide valid declarations.

[Play and the script worker](../src/plc/compile.ts) bind the Rust
image to a private arena. The [linked engine](../engine/world/src/plc.rs)
binds the same source directly in Rust. Invalid programs report the
compiler diagnostic or the unsupported construct. Vite headless tools
install the Wasm compiler on first use.

After changing the compiler crate, run `npm run build-engine` and include the
regenerated modules with the source. The compiler, linked world and
[PLC text library](unified-engine.md#plc-text-and-calendar-conversions)
share calendar routines. For an isolated rebuild, select `--compiler`,
`--world` or `--plc-text` after `npm run build-engine --`.
`npm run build-engine -- --verify-source`
checks the source and embedded bytes without Rust. `npm run test-plc-compiler`
runs the PLC suite with the worker's Wasm compiler. The native app links the
same source during `npm run native:build`.

### Building a controller from source

[`Compiler::compile`](../engine/plc-compiler/src/lib.rs) accepts UTF-16
Structured Text in a Rust process. It returns an [image](../engine/plc-compiler/src/source_build.rs)
with the initial memory, the program base, field offsets, a main Wasm
module and the ordered function block modules. It needs no JavaScript,
editor or file system. The native [scan example](../engine/plc-host/examples/scan_st.rs)
passes this image straight to the existing Wasmtime host.

```sh
cargo run --release --locked --manifest-path engine/plc-host/Cargo.toml --example scan_st -- examples/machines/StageCarton.st 10
cargo test --release --locked --manifest-path engine/plc-host/Cargo.toml --example scan_st
```

The example advances the scheduler by the greatest common divisor of
the configured task periods, or 10 ms without a task. It prints globals
and each instance's scalar values after the final tick. Run
`npm run native:plc-demo` to export the editor's configured palletizer
and run 9,000 ticks. The export step uses Node. The resulting
`apps/native/target/release/examples/scan_st.exe` takes the ST file and tick
count directly. It runs the controller with its initial inputs. The
[simulation replay](native-desktop.md) also runs the machinery.

The [unit reader](../engine/plc-compiler/src/source.rs) groups records
from the shared incremental parser. It resolves program types, globals,
external variables, controller tags, periodic and rising-edge tasks and
program instances across resources. Task names are local to a resource.
The [connection resolver](../engine/plc-compiler/src/source_connections.rs)
binds each supported connection after all instance addresses are known.
Inputs are copied before a scheduled call and outputs after it. Arrays
and records use their scalar members. A scalar program `VAR_IN_OUT` pin
can address the writable global itself when every instance of the
program binds that pin to the same global. A write, read or force through
either name then uses the same storage. Different bindings across instances
can require an unsupported-program diagnostic. The compiler places nested instances in
dependency order and rejects recursive storage. It reuses a block module
only for matching source, resolved slots, table indices and ports. It
publishes the image after all bodies and initial values succeed.

The [source transformations](../engine/plc-compiler/src/lower_source.rs)
lower ladder, FBD and sequential charts into the same ST compiler. They
also handle supported functions, aggregates, located variables and method
calls. Namespace resolution runs before these transformations. For a numeric
`VAR_IN_OUT` argument to a function, the caller resolves the address once
before the call and clears the reference on return. Two arguments can name
the same slot, including a field selected by a subscript. Each read sees
an earlier write through either name. A force on the slot takes effect
immediately, including after a partial write. The [body compiler](../engine/plc-compiler/src/source_body.rs)
handles scalar expressions, strings, branches, loops, function blocks,
timers, counters, assertions, edge detectors and synchronization blocks.
The scheduler passes the calling task to each scan, including nested
block calls. A mutex stores the task index plus one in controller memory.
Zero means unlocked. A program with no explicit task uses task index zero.
Bit, byte, word and double-word assignments preserve adjacent bits.
Generated temporaries are private.
The scan modules carry the fault kind and relative source location in
the reserved arena prefix when an operation traps. Integer division and
remainder by a literal zero fault only when the scan executes the operation.
For a specialized function, the compiler maps arithmetic sites back to the
function that declared the result. It matches operator order within each
body when the counts agree or the original has only one such operator.
If a rewrite changes the number of repeated operators, the editor may
still report a position in the expanded code.

An instance marked `RETAIN` passes its setting to the fields it owns.
The compiler preserves each field's override in the image. The same
warm restart logic walks the bound declarations for both compilation
paths. A field marked `NON_RETAIN` starts from its initial value even
inside a retained instance. A cold restart restores the initial image.

A [single build call](../src/plc/sourceProgram.ts) can answer a successful
worker check and supply the next attach. UTF-16 spans name the fields.
The typed engine binds the supplied offsets and modules to fresh memory,
watches, I/O and a function table. On the first force the binding asks
Rust for instrumented bodies using the same source and the table slots
for applying forces and overriding standard block inputs. The compiler
uses a separate session to preserve incremental editor state. Later force
changes reuse these bodies. An online change compares the declarations
and arena shape before copying any state.
Program images stay within a worker.

An invalid or unsupported program returns `None` from the Rust entry
point. A separate [diagnostic query](../engine/plc-compiler/src/diagnostics.rs)
returns positioned errors for supported semantic checks, including type
mismatches, unknown names, invalid conditions, text conversions and
mixed time types. It also checks [literal errors](../engine/plc-compiler/src/literal_diagnostics.rs)
and [direct addresses](../engine/plc-compiler/src/located_source/issues.rs)
in simple declarations. It uses the current UTF-16 snapshot. Check and
Apply share that result. The diagnostic query also distinguishes an
invalid program from a valid construct that cannot be emitted. Configuration
errors retain their origin when the editor appends the task table.
The [Rust recovery pass](../engine/plc-compiler/src/syntax_diagnostics.rs)
can continue after an incomplete statement and locate errors at the end
of the editor text. If neither a build nor a diagnostic is available,
the controller reports an unsupported construct. This can happen for
isolated fragments, especially object, configuration and diagram text.
The standalone command exits with an error and prints the first available
diagnostic.

[Indexed expressions](../engine/plc-compiler/src/aggregate_source/structured.rs)
use private slots for computed subscripts, check each dimension and select
the addressed scalar fields. Whole-record transfers snapshot the source
before writing the destination. A function block keeps its pin values for
Watch. It resolves scalar in-out destinations again on copy-back, before
explicit outputs. A bit write reads the word, changes the bit, then
resolves the destination. The [function pass](../engine/plc-compiler/src/function_source.rs)
specializes each scalar signature once and the [body compiler](../engine/plc-compiler/src/source_body.rs)
can emit a call at the operand that consumes its result. Nested string values
use a private region after the declared arena. Cached modules that use these
buffers must agree on its address and available size.

The [source tests](../src/plc/sourceProgram.test.ts) require a direct build
for the runnable conformance cases. The [I/O tests](../src/plc/link/plcLinkCopy.test.ts) exercise
the signal image and writes between scans. The [native tests](../apps/native/headless/plc.test.mjs)
exercise live inputs and the compiled PLC on the Wasmtime
host. The [browser Apply test](../e2e/verify-plc-apply.mjs)
checks retained state, ladder edges and a manual write on the simulation
and PLC workers.

### Depth limits

The compiler walks expressions and statements recursively and stops at a fixed depth. One expression can chain
about 60 operations, such as a list of `OR` terms. Brackets, calls and statements can nest 48 levels, and each `NOT`
counts as one. A program past a limit gets an error at the token that passed it, with the way round it. The parser
finds that place again only when a build failed and no other error was found.

### Compiler and execution audit

The [audit](../scripts/audit-plc-compiler.mjs) extracts distinct ST literals
containing `END_VAR` from the PLC tests. For each source it compares a
fresh compilation with a persistent compiler session. Only the two STC5
reuse counters can differ. It checks the public ports, diagnostics,
initial state, Watch keys, memory and faults. The audit executes every
accepted source, including deliberate watchdog faults. It stops a run at
the first fault and compares the two controllers at that boundary.

| Command | Coverage |
| --- | --- |
| `npm run audit-plc-compiler` | Require a diagnostic for every rejected literal. Run up to four 10 ms steps on each image and an extra step with an eligible variable held. |
| `npm run audit-plc-compiler -- --generated` | Run eight steps on 500 expressions and 500 structured programs, including loops and seeded writes. Check the expression results against the generator's independent arithmetic. |
| `npm run native:headless:build` | Build the native executable used for native checks. |
| `npm run audit-plc-compiler -- --native` | Compare the entire incremental image, raw diagnostic records and instrumented force modules with native Rust. |
| `npm run audit-plc-compiler -- --wasmtime --generated` | Include native compilation and compare the controller arena after each step in Wasmtime and V8. Omit `--generated` for the literals. |

The [desktop probe](../apps/native/headless/src/program/probe.rs) receives source
over the headless worker pipe. It runs the normal fixed-step world at 100 Hz
without physical parts. Each comparison settles the scans due at that step
before reading the arena. `--list-diagnostics` prints the location and first
diagnostic of each rejected sample. A literal audit measures its fixtures.
The independent [IEC checks](st-conformance.md) cover language semantics.

For dynamic decimal text conversion the emitted code accumulates up to
19 significant digits. Rounding of longer inputs or powers outside
the tested range of -19 through 19 may differ at the last bit.

The [edit cache](../engine/plc-compiler/src/source_build/revision.rs)
retains one checked layout for a large, untransformed unit without a
configuration. If an edit falls inside a single function block body, the
compiler reads that block again, checks that the declarations and both
body boundaries are intact, and emits it with the retained addresses
and table slot. Each later declaration moves by the edit's UTF-16 and
line deltas. A declaration change, an edit spanning blocks or a changed
closing token goes through whole-unit checking. An invalid program
cannot install a partial controller.

An ordinary online change in an exclusively owned simulation can retain
the live memory, scheduler clocks and unchanged Wasm instances. The
[controller host](../engine/plc-host/src/controller.rs) compares every declaration, including
private offsets, flags and initial values. It prepares changed modules
without publishing them. At the boundary between scans, it replaces their
table entries, refreshes fault positions and
invalidates pending changes based on the old revision. Warm restarts,
active forces and independently shared controllers take the full attach
path. The desktop host validates the replacement with its new block table
before the change can commit. A caller of `LocalPlcLink.prepareChange`
gets an independent controller with the force table in effect at the
scan boundary, including any releases made while the edit was pending.

### Source tools and controller images

The [compiler adapter](../src/plc/compilerHost.ts) transfers source edits as
UTF-16 code units. Token spans and columns use the same unit as editor
selections, including after a supplementary character or CRLF. The
same adapter reads token records for source tools. The
[image binder](../src/plc/sourceProgram.ts) reads the typed layout, initial
bytes, compiled modules and source positions. Each controller provides its
own memory, clock, function table and runtime imports.

The compiler resolves references, arguments and declared data types in
Rust. The editor retains declaration objects for features such as the
organizer, navigation and Watch. A program cannot install raw WebAssembly
or call JavaScript by naming an import in ST.

### Edits and invalidation

The [program service](../src/editor/program/programService.ts) keeps one
worker alive across edits. It coalesces queued requests and ignores
superseded replies while retaining their acknowledged revision. Diagnostics
take priority. Requests for the same text carry only the revision and
metadata. A changed document sends one replacement range. A stale base
requires a fresh snapshot. A worker failure releases the session and
the caller can answer locally.

The organizer keeps one [document index](../src/plc/document.ts) while
the text editor is open. It locates block boundaries in the current text,
then reuses names only for exact matches. Reordering blocks preserves their
names and updates their positions. The delayed organizer refresh shares the
index and asks the same worker for the task table and whether the implicit
program has executable statements. The editor checks the revision and
controller before displaying the answer.

Rust keeps one document between 4,096 and 4,194,304 UTF-16 units.
The worker passes a validated edit directly to Rust when the sources
match. A transformed input or intervening cache hit may require computing
a new range against Rust's last accepted text. Rust splices the range
in place and saves the removed text to undo a lexical error. Equal-width
edits leave the rest of the source buffer in place. The token and syntax
packets still describe the whole document.
Small snippets leave it alone. The lexer resumes after a known semicolon.
It reuses a suffix only after reaching a shared semicolon as an operator
in both texts. Changes that swallow that boundary in a comment or string
require a fresh pass. The parser reuses complete records with intact
context and lookahead. Relative token indices allow a suffix to move.
The host only shares token objects from the exact previous revision.
On a large edit with indexed blocks the parser can read moved tokens
through a lazy view. It resolves each token it reads against the new
UTF-16 records. Skipped bodies need no new token positions in JavaScript.
The public lexer still returns ordinary token arrays.

The [scalar checker](../engine/plc-compiler/src/check.rs) checks the operand, assignment and
condition types of each body. The [source compiler](../engine/plc-compiler/src/source_body.rs)
records the locations of instructions that need a resolved expression type and patches them after
the body checks.

Scalar type plans are keyed by the entire sequence of operations, literal
values and resolved types. They contain no names, addresses or positions.
Changing a declaration changes the input to the checker even when the body
text stays the same.

Both browser hosts use the [same module cache](../src/plc/scanModule.ts)
for scan bodies and force helpers. Each worker keeps up to 2,048 modules
and 4 MiB of input bytes. It compares the complete Wasm bytes before reuse.
It copies just the module's range so the world can reuse or grow its memory.
A cache hit still creates a new instance with the controller's own imports.

[Wasmtime](../engine/plc-host/src/live.rs) also compares module bytes. It
keeps one successful revision per worker, up to 2,048 modules and 64 MiB
of inputs and compiled images. A failed attachment leaves the previous
cache available.

Each new controller gets a fresh arena and imports. The online change
protocol below owns state transfer and validation. Declarations and
checks that span the program still run on every revision.

### Incremental function block checks

The [Rust index](../engine/plc-compiler/src/blocks.rs) assigns a session-local
identity to each complete, named `FUNCTION_BLOCK` or `FUNCTION`. The lexer supplies the
keyword boundaries. A hit compares the exact UTF-16 text, including the
declarations and comments. Moving a block preserves the identity. Editing
its text replaces it. Each compiler keeps one indexed revision, up to
4,194,304 UTF-16 units. The token packet ends with the first token, last
token and identity of each block, followed by the block count.

[Source binding](../engine/plc-compiler/src/source_build.rs) resolves names in the current program.
The [dependency graph](../engine/plc-compiler/src/dependencies.rs) tracks signatures, field types,
array bounds and capacities. An edit to an unrelated global can still change a slot's address.
A cached body must agree on each slot's type, base and byte offset. Source positions use the
current revision's block origin so moving a statement also moves its reported faults.

### Execution host and online changes

Run `npm run bench-plc-compiler` for the browser host. After building
`oip-headless`, use `npm run bench-plc-compiler -- --targets --blocks --shift`
for paired measurements. Each host builds the configured palletizer, 20
and 200 station blocks and two 10,000-cell arrays. `--large` adds 1,000
blocks. The two rounds reverse host order, use 14 distinct edits apiece
and exclude four warm-ups per round. `--shift` moves later blocks by
alternating three- and four-digit constants.

The benchmark checks compiled image bytes across targets. Timers run
inside each host and exclude pipe traffic. Build measures STC5 emission
with a persistent compiler. `--blocks` also measures a fresh compiler
per revision and checks the body bytes. Check includes editor diagnostics
in the browser. Apply includes the next scheduled step and verifies a
release took place. `--image` limits the comparison to compilation.
`--native` measures only the native build.

The native [online change](../engine/world/src/plc/watch.rs) prepares a
compatible replacement, settles pending scans and commits at a step
boundary. The [controller host](../engine/plc-host/src/controller.rs) can replace
individual block entries in a live browser table. Both paths retain
the original controller when a replacement fails.

### Organizer and visible feedback

CPU profiles showed the editor lexing unchanged blocks to recover their
names on each keystroke and again during the delayed organizer refresh.
The document index now reuses these names. The worker handles the task
table and implicit program body checks.

`npm run bench-plc-compiler -- --organizer --large --shift` compares
rebuilding the document index with updating it. Both readers see the same
28 revisions in alternating order. The benchmark checks their results for
equality and times the last 20 edits. The numbers below are median / p95
milliseconds for indexing alone. They exclude worker requests and rendering.

| Input | Rebuild | Update | System CPU |
| --- | ---: | ---: | ---: |
| Palletizer | 1.20 / 1.56 | 0.90 / 2.45 | 93% |
| 1,002 lines | 3.08 / 4.95 | 0.43 / 0.91 | 89% |
| 10,002 lines | 18.94 / 28.81 | 1.62 / 3.06 | 95% |
| 50,002 lines | 70.34 / 83.13 | 4.80 / 9.95 | 65% |

The machine was busy throughout. The largest example reuses 999 block
names. The palletizer has little work to reuse and its update p95 was higher.

The editor probe replaces the declaration on line one and waits for the
reference on line two to gain or lose its underline. It uses distinct text
on each edit. The endpoint is a task after the first matching animation
frame. Physical presentation can follow later. The worker time covers
the entire diagnostic request inside the worker, including TypeScript.

At 1,000 blocks the twenty measured edits transferred 580 bytes of UTF-16
source, compared with 43,524,040 bytes for full snapshots.
This count excludes metadata, the initial document and the compiler's
internal token and syntax buffers. No edit restarted the worker, requested
another snapshot or dropped a check.

### Visible feedback in the editor

The [feedback probe](../e2e/probes/plc-feedback.mjs) compared saved
production builds in headless Chromium at 1440 × 960. Set
`OIP_FEEDBACK_DIST` to a saved build directory to run the same probe
against that build. Each run changed a declaration on line one and
observed the error underline at an unchanged reference on line two.
After one warm-up pair, it measured 20 errors and 20 fixes from the input
event to the end of the first frame with the correct underline state.
Physical display latency and the native desktop shell were outside this measurement.

| Lines | Editor | Show error, median / p95 ms | Clear error, median / p95 ms | System CPU |
| --- | --- | ---: | ---: | ---: |
| 8 | TypeScript, 250 ms delay | 276.2 / 285.4 | 279.0 / 281.3 | 36% |
| 8 | Rust in Wasm, 10 ms delay | 38.1 / 45.5 | 37.8 / 44.7 | 62% |
| 1,000 | TypeScript, 250 ms delay | 280.2 / 285.9 | 274.4 / 286.9 | 27% |
| 1,000 | Rust in Wasm, 10 ms delay | 40.6 / 43.3 | 39.3 / 43.2 | 26% |

The 240 ms reduction in the editor's wait explains most of the visible
gain. The compiler comparison above holds the editor delay out of the
measurement. Other jobs held the machine's test lease at launch, so these
timings include background load. Both samples are below the threshold
for adaptive scheduling.

The large-file probe uses the same first-line edit with one station per
function block. Run `node e2e/probes/plc-feedback.mjs --prod --large`
with `OIP_ROUNDS=10` for ten errors and ten corrections after warm-up.
Both saved production builds used the Rust compiler in Wasm. The fixed
delay build predates the layout and position changes as well as the
adaptive scheduler. The table measures the combined change.

| Lines | Build | Show error, median / p95 ms | Clear error, median / p95 ms | System CPU |
| --- | --- | ---: | ---: | ---: |
| 10,002 | Fixed 250 ms | 362.6 / 395.5 | 362.7 / 378.1 | 34% |
| 10,002 | Adaptive | 62.9 / 142.8 | 59.3 / 75.8 | 39% |
| 50,002 | Fixed 250 ms | 1,848.4 / 6,615.3 | 896.8 / 6,604.1 | 82% |
| 50,002 | Adaptive | 250.6 / 1,014.8 | 224.7 / 276.1 | 46% |

The probe flagged background load on all four samples. With ten
observations the p95 is the maximum. In the 50,002-line case machine
load differed too much to estimate a speedup. One error in the adaptive
run took over a second to appear. The scheduler bounds only its own
wait. Worker queueing, checking, editor updates and painting can still
take longer.

## WebAssembly bodies

A [complete image](#building-a-controller-from-source) contains WebAssembly modules for the controller.
[The compiler](../engine/plc-compiler/src/emit.rs) writes loads and stores against a shared arena.
A user block call uses the program's table. The host supplies memory, the scan clock, faults and motion
services. [The browser host](../src/plc/worldController.ts) binds the modules to their imports.

- **Scan time** is a whole number of nanoseconds. The host sets the clock before entering the body.
- **Timers, edges, counters and latches** update the block's record through
  [generated instructions](../engine/plc-compiler/src/standard_blocks.rs).
- **Numeric operations** use i32 instructions for BOOL and integers through 32 bits. Stores narrow
  to the declared width. REAL values occupy four bytes and LREAL values occupy eight. Arithmetic
  on LINT, ULINT and LWORD uses i64. Signedness determines division, comparisons and conversion to
  real values. JavaScript hosts transfer full-width i64 values as bigint.
- **Long times** use signed i64 nanoseconds for LTIME, LDATE, LTOD and LDT.
  [Time arithmetic](../engine/plc-compiler/src/long_time_emit.rs) preserves timestamp precision.
- **Text** occupies typed slots of known capacity. [Text emission](../engine/plc-compiler/src/text_emit.rs)
  handles copies and expression results. Program names and literals enter the module as data.

## The arena

One `ArrayBuffer` per compiled program, sized when it is compiled (a program's shape never changes after; an edit is a
new compile, and values cross by name). Ten views over it: `I8 U8 I16 U16 I32 U32 F32 F64 I64 U64`. Addresses are byte
addresses, and an access is `I32[(addr) >> 2]`. **The first 8 bytes are a guard no place occupies**, so an address that
lost its base reads and writes the guard, not a variable. Without the guard, with the globals at address 0, a bug of
exactly that kind, planted on purpose, passes silently.

| declared type | view | size / align |
|---|---|---|
| BOOL | U8, 0 or 1 | 1 |
| SINT | I8 | 1 |
| USINT, BYTE | U8 | 1 |
| INT, enumerations (an INT at run time) | I16 | 2 |
| UINT, WORD | U16 | 2 |
| DINT | I32 | 4 |
| UDINT, DWORD | U32 | 4 |
| REAL | F32 | 4 |
| LREAL, TIME, DATE, TOD, DT | F64 | 8 |
| LINT | I64, a bigint | 8 |
| LTIME, LDATE, LTOD, LDT | I64, nanoseconds | 8 |
| ULINT, LWORD | U64, a bigint | 8 |
| STRING[n], WSTRING[n], USTRING[n] | U16 length followed by n UTF-16 code units. USTRING stores also respect the UTF-8 byte limit | 2 + 2n, align 2 |
| CHAR, WCHAR, UCHAR | Same text layout with capacities of 1, 1 and 4 respectively | 4, 4 and 10 bytes, align 2 |

- **Strings live in the arena.** A side table of JS strings would read faster, but an aggregate holding a string would
  span two address spaces, and a copy, a clear and a field address would each need both. In the arena a STRING is its
  length (the U16 at its address) and its code units (the one at `+2+2i`). A STRING place stored into another
  (`a := b`, a block's VAR_IN_OUT and outputs) is copied there unit for unit (`strCopy`), with no JS string built.
  Any other read builds the text (`strAt`). A WSTRING is laid out, copied and read the same way: the two differ
  only in the checker, which keeps them apart.
- **BOOL is a byte**, read `!== 0` and written `? 1 : 0` in generated code. Every surface outside the scan (watch,
  memory, get, ports) answers `true` / `false`, as `TagValue` promises.
- **A 64-bit integer leaves the arena as a number or its digits.** `Arena.load` and the watch table answer a number
  while a number holds the value exactly, and its decimal digits in a string past 2^53 (`TagValue`, types.ts), so no
  surface hands out a bigint. `Arena.raw` answers the bigint, for the engine's own use. A port over one has no
  `cell`: no number view holds it.
- **The coercions do not disappear.** An integer view stores modulo its width, but IEC narrows a REAL by
  round-half-even, and refuses a value that does not fit: the store rules ([pou.ts](../src/plc/pou.ts)
  `coerceScalar`, `fits`) still run before a value reaches a slot. What the arena removes is the possibility of a slot
  holding something its type cannot, which is what lets the generator leave out every coercion a type already proves.

## Layout

Computed once per definition ([layout.rs](../engine/plc-compiler/src/layout.rs)), from the checked program:

- **A struct**: its fields in declaration order, each at the next offset aligned to its own alignment; the struct's
  alignment is its largest field's, and its size is rounded up to it (so an array of them strides cleanly).
- **An array**: elements contiguous, row-major, stride = the element's size. Multi-dimensional arrays are one block.
- **A POU** (PROGRAM, FUNCTION_BLOCK, FUNCTION): laid out as a struct of its declared variables (a VAR_EXTERNAL owns
  no storage). A user function-block instance is a region of its holder of the block's size; its body is generated
  once per definition (`TypedFb`) and handed the instance's base address. Every body any POU can reach is generated
  when the program is compiled, so a refusal is the program's, never a scan's.
- **The globals**: one region, first after the guard. **A CONFIGURATION**: each program instance a region.
- **A standard block** stores outputs, private state and retained inputs in its record. A TON
  holds Q and ET, the active flag and start time, then IN and PT. The Watch table uses each input's
  declared name. A trigger uses its previous CLK value directly. [The motion kernel](../src/plc/motionChannels.ts)
  runs in the host.
- **A FUNCTION** is lowered to a block for each concrete signature. Every call gets its own temporary
  result, so both arguments of `Total(MakePt(1), MakePt(2))` survive until the outer call.
  The [function compiler](../engine/plc-compiler/src/function_source.rs) and
  [aggregate result compiler](../engine/plc-compiler/src/aggregate_source/result.rs)
  place the temporaries before the arena is allocated. A call initializes its locals and result
  even when a path leaves fields unwritten.
- **VAR_IN_OUT** passes changes back to the caller. An [open array](../engine/plc-compiler/src/aggregate_source/open.rs)
  uses the dimensions of its actual argument, including nonzero lower bounds. A block retains its own
  local state across calls. The compiled access checks dynamic indices and identifies the original source
  on a bounds fault.
- **Program connections** transfer checked values before or after the corresponding program runs.
  Access aliases refer to a scalar in place. Configured initial values are applied before taking the
  cold-start image.

### Object orientation

The [object compiler](../engine/plc-compiler/src/object_source.rs) resolves the methods for each
concrete class. A method runs against the receiver's storage. A private selector and typed ports
carry its arguments and result. Inherited methods resolve overrides against the concrete class.

[References](../engine/plc-compiler/src/object_source/handles/storage.rs) use nonzero identities
for addressable declarations. Dynamic targets carry guards. A null dereference faults at the source
location. A function or method may return a reference to a lasting object, including an input,
and the compiler rejects references that would outlive a temporary. For recursive calls,
[the compiler](../engine/plc-compiler/src/object_source/handles/recursion.rs) saves and restores
the live values in private slots and enforces a depth limit of 64.

The browser loads [the controller host](../src/plc/compilerHost.ts) with the selected compiler.
[Instantiation](../engine/plc-host/src/controller.rs) binds the image to one arena and reserves the compiler's
call-table slots before the first scan. An online edit can reuse an arena after an exact declaration
check. The browser does not build method frames or evaluate a source expression during attachment.

## The watch table

The editor reads a running program's values from a copy of the arena, not from a table built out of it
([core/watchTable.ts](../src/core/watchTable.ts)).

- **Layout.** Once per compiled program, `CompiledProgram.watchPlan()` records each value's key,
  address and typed view. It uses the same traversal (`placesInto`) and key order as `watch`.
- **Frame.** The simulation worker sends the layout once per attachment and transfers an arena copy
  at `WATCH_HZ`. For a measured program with 577,725 values, copying the 8.8 MB arena took 0.4 ms.
  Building an equivalent value table took 215 ms and receiving it took 100–250 ms.
- **Table.** The client wraps the layout and bytes in a Proxy (`memoryTable`) that reads each value
  on demand. Each `Readonly<Record<string, TagValue>>` reflects one snapshot.
- **Large arrays.** For arrays larger than `WATCH_ARRAY_MAX`, `WatchLayout.ranges` stores the key,
  address and shape. Named reads such as `table['Big[700]']` and `'Recs[900].Ok' in table` work
  case-insensitively without listing the elements. If a key index misses, use `watchElementKey`
  for one element or `watchElementsUnder` for the first rows under the array. Local names take
  precedence over globals. These unlisted values require the memory-backed table.
- **Function blocks.** The table lists outputs of top-level instances. It uses ranges for inputs,
  internal variables, nested blocks and blocks inside arrays or structures. Read these by name,
  for example `table['Fill.PT']` or `table['Zones[3].Timer.Q']`.
  A block's shape is `readOnly` for `setInput`. Between scans, [operator writes](../engine/plc-host/src/controller.rs)
  can reach stored block members, including text, array elements and individual bits. A later store by the program
  can overwrite them. An input kept only as the previous edge value, such as a counter's `CU` or a trigger's `CLK`,
  refuses a one-time write because that would invent or hide an edge. A held force can override the call input.
  See `blockWatch.test.ts` and `blockWrite.test.ts`.
- **Controller groups.** The [layout planner](../src/sim/plcWatchPlan.ts)
  combines controller arenas in attachment order. The default controller
  owns a shared global name. Up to 4,096 scalar values can travel by name.
  Larger tables, compact storage and any layout with a range use indexed
  memory. Even a single timer or counter needs its block shape to tell the
  editor which inputs allow a one-time write. The transport sends the layout
  once per attachment. Local breakpoint checks read the selected cells directly.
- **Rust world frames.** [The worker](../src/sim/nativePlcPlan.ts) supplies
  each arena size to Rust for validation on attach. A Watch update appends
  the joined arenas after the poses and surface data. Recordings retain the
  program source and bindings, so replay can reconstruct the layout.
- **Script worker frames.** The [simulation worker](../src/sim/worker.ts)
  copies the current controller bytes into a transfer buffer only on Watch
  frames. A separate PLC thread can supply one controller's arena directly.

Watch edits and forces on `LINT`, `ULINT`, `LWORD` and long time types preserve all 64 bits.
Long time values use whole nanoseconds. Use decimal strings for integers outside the safe
JavaScript range. The editor looks up the declared storage type
before parsing a value. A `STRING` made of digits keeps its leading zeroes. A bit edit on a
held word updates the force, including bit 63. The Watch dock, Inspector, agent and live link
[resolve the word](../src/core/watchKeys.ts) before checking its bit width.

The controller hosts check each named whole value against the destination type and any declared
subrange before applying a batch. This covers array elements that have no individual Watch entry.
A rejected value leaves the other controllers and their previous forces unchanged. The live link
reports each request entry separately, as defined by its [protocol](live-link.md).

Listing a Proxy's keys with `Object.keys` or a spread is slow at that size, since the engine checks the list. Code
that lists a table's keys, copies it or counts it uses the helpers in core/watchTable.ts (`watchKeysOf`,
`forEachWatchValue`, `watchKeyCount`, `overlayTable`, and `withWatchValue` in core/watchKeys.ts). What is derived
from the keys alone is kept per key set (core/watchKeys.ts), not per table.

## Forces

A force (`LocalPlcLink.setForces`) holds a value through the whole scan: whatever the program writes to it, the next
statement reads the held value. It may be a variable, an element, a field, one bit of a word, or what is inside a
function block. IEC does not say what a force is, so this rule is ours.

- **Where it is applied.** Before and after each scan, after every statement that stores something (an assignment, a
  call, a FOR counter's step), and between a block call's inputs and its body. A standard block's input is held as what
  a call gives it and is not stored by itself: a block may keep an input as an edge's previous value, so a stored one
  would hide the edge, and a block that is not called has been given nothing.
- **It costs a scan nothing until there is one.** The typed engine has two sets of bodies over one memory
  ([controller.rs](../engine/plc-host/src/controller.rs)). The plain ones have no trace of forces. The first force generates the
  others, which call through the program's table after every store (about 5 ms for a program of 1,000 blocks, 70 ms for
  one of 20,000 statements), and releasing the last one puts the plain ones back. No state moves either way.
- **The held values are a module of their own**, made again when a force changes (about 0.1 ms). A scan with one force
  takes two to three times as long.
- **A statement that stores** needs a force call between writes that can observe one another.
  [The compiler](../engine/plc-compiler/src/emit.rs) inserts these calls.
  [Force tests](../src/plc/forces.test.ts) check what the next statement sees.
- **Not held through the scan**: a controller module's variables (docs/controller-module.md), which the app writes before
  and after it. A text and a constant are not forced.

## Apply PLC changes

**Apply** in the PLC editor and **Simulation → Apply PLC Changes** install compatible PLC edits while the
machine runs or is paused. **Warm restart** applies a compatible edit and restarts the PLC with retained
values. **Reload** and Ctrl/Cmd-Enter start the PLC cold. All three leave the machine in place.

Apply supports one default controller on the typed engine. It checks all declarations, including types, initial
values, private block fields, tasks and instances. Editing a statement or a function block body can pass, and so can
adding variables, below. Any other change to a declaration or a task requires Reload. On the PLC worker the encoded change command must also
fit the [worker's 64 MiB command buffer](../src/plc/DEVICE-IO.md#the-program-scans-on-a-worker-of-its-own).

An all-ladder POU can change an ordinary contact or a drive setpoint on a rung without edge memory. Keep the
same number of rungs and leave each edge contact or edge coil's entire rung in place, including any branches.
The compiler compares those rungs, labels, exits and generated variables before copying the arena. This preserves
the previous input of a contact held high across the edit. Mixed ST and ladder bodies require Reload, as do
motion channels with plans outside the arena and external modules with their own memory.

The Rust world prepares the candidate once and compares the startup bytes, task and block assignments,
configured connections and storage layout. It prepares any held code on the candidate before replacing
the live controller. Named and distributed controller groups require Reload.

### Added variables

An edit may add variables to a program, a function block or `VAR_GLOBAL`, with the types and blocks they need. An added
variable moves the ones after it, so [carry.rs](../engine/world/src/plc/carry.rs) matches every existing cell by name
and copies it to its new offset. Timers, edges, array elements and function block instances keep their state. An added
variable starts at its initial value. Then the ports, triggers, traces, breakpoints and forces bind to the new offsets.

These still require Reload:

- removing, renaming, resizing or retyping a variable, or changing its initial value, section or `RETAIN`
- adding a program or global input or output, or a variable with an address (`AT`)
- adding a member to a structure that is in use
- a program that uses `REF_TO` or an interface, since a stored reference holds the number of its target
- added variables in a project that runs on the script worker

A run that took added variables cannot move to the script worker later, for example when a JavaScript part is added. It
stops and says so.

The editor decodes the Watch from a copy of the arena. It sends the size of the layout it compiled with the edit, and
the Rust world refuses the edit when that is not the layout of the new program.

### The change itself

The simulation compiles the candidate before changing the controller. It finishes any scans due at the edit
boundary on the previous code, then copies the live values and clocks and preserves held forces, wiring, scan phase,
scan counts and the process image. The next scan executes the edited code. A refused edit leaves the previous
program running. The editor updates its record of the running source only after the worker confirms the change.

**Warm restart** has the same compatibility checks and scan boundary as Apply. After transfer, the new
controller restores only retained data over its startup image. The scheduler, scan count, process image and
clock start over. The link reapplies active forces before the first scan.

Headless callers use `SimulationEngine.applyProgram(source)` for Apply or `applyProgram(source, true)`
for a warm restart, with the same runnable ST format as `runProgram`.
It returns whether the change was accepted. The run log records accepted edits at their simulation step for replay.
Retesting with a replacement program skips recorded edits.

## Restart

`CompiledProgram.restart()` puts a program back as it was when compiled: every variable at its starting value, every
block instance as new, the clock at zero. The scans after it are the scans a newly compiled program makes. Only a
program on the typed engine has it.

A host can request `CompiledProgram.restart('warm')` or `LocalPlcLink.restarted(wired, 'warm')`.
This creates a copy of the initial arena and restores retained values from the live arena, walking the
declarations of each configured instance, global and nested block. `PROGRAM RETAIN` and a retained block
supply the default for their members. `NON_RETAIN` starts the named variables over. References, interface
bindings, temporary and in-out slots, charts, clocks, timers, locks, semaphores and motion plans restart
from their initial state. Task clocks,
edge samples for event tasks and forces reset on both kinds of restart. Nothing is saved on disk.
Ordinary Play and Stop use cold starts so replay stays deterministic.

The arena holds nearly everything a program remembers, so a restart is mostly one copy. The compiled image keeps the arena's
initial bytes, and `HostedController::restart` ([controller.rs](../engine/plc-host/src/controller.rs)) copies them back. Forces, task
clocks and motion plans live outside the arena, and the same function clears them.

**Anything new a program remembers between scans goes in the arena, or is put back in `restart`.** State kept
elsewhere and left out survives a restart, and nothing fails until a run after one differs from a first run.
[restart.test.ts](../src/plc/restart.test.ts) is the check: every corpus program is run, written to at random,
restarted and run again, and the second run must match a newly compiled program's.

A program restart restores program memory. The host reconstructs scheduler phase, the process
image, link bindings and held outputs (`PlcHost.restart`). For another run of the same program,
the simulator can [reuse the compiled controller](../src/plc/DEVICE-IO.md).

## Verification

1. [Scan invariants](../src/plc/scanEngines.test.ts) exercise the conformance corpus, the demo
   and targeted programs. Each stored value must be in its declared type's form.
2. [Layout tests](../engine/plc-compiler/src/layout.rs) check alignment, bounds and disjoint fields.
3. `npm run bench-sim -- <project>` reports a fingerprint for comparison on a real line.
4. [Watch plan tests](../src/plc/watchPlan.test.ts) compare the values and key order read from a
   copy of the arena with the controller's Watch table.
5. [Restart tests](../src/plc/restart.test.ts) compare a restarted controller with a fresh one.
6. [Large Watch tests](../src/editor/program/largeWatchBudget.test.ts) check the number of times
   readers index a table of half a million values.

These checks fail on each layout bug they exist for: wrong strides, addresses without their base, an in-out read
without its dereference, an unbound in-out at address 0, aggregate inputs copied the wrong way, results sharing the
function's region, and a standard block's edge or end a scan off. For object orientation they fail on dispatch
through an interface fixed to one class, instances without their class number, an unbound reference that does not
fault, a method keeping its temporaries, and THIS ignoring an override. Frames never given back to the method stack
are caught by the "the method stack" case in typedEngine.test.ts, which makes more calls in a scan than the stack
holds frames.

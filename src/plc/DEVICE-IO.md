# PLC device I/O

This guide describes how simulated and external controllers exchange values with parts, how the
controller scan aligns with physics and which [links the desktop app supplies](#real-plcs).

## Configured addresses and access paths

A program or structure field declared with an incomplete address such as `AT %I*` can receive a
different address in each instance through `VAR_CONFIG`, for example `Cpu.A.pair.eye AT %IX0.0 : BOOL;`.
Writes by address and reads by the program use the same scalar. Unbound variables are available by name.
A `VAR_ACCESS` name points to existing storage and defaults to read-only. The
[configuration guide](../../docs/st-conformance.md#access-paths-and-configured-initial-values) gives an example.

## Where the program runs

The [Rust world](../../engine/world/src/lib.rs) runs both the parts and their
controllers on Windows and in browser Wasm. Browser code instantiates the
compiled scan modules in a [separate memory per controller](worldController.ts).
The script worker uses [PlcHost](../sim/plcHost.ts) when a project needs
JavaScript callbacks, an external controller module or a diagnostic mode.
See [worker selection](../../docs/unified-engine.md#browser-worker-selection).

Both hosts use the [fixed step](../../engine/runtime/src/lib.rs). The parts
publish the first sensor image before the first PLC scan. At each later
boundary the controllers read that completed image, finish any scans due
in simulation time and supply outputs for the next parts phase. Rendering
and Watch refreshes have no effect on release times.

### Task releases and process images

[`TaskScheduler`](scanEngine.ts) binds the controller's task list once.
The [Rust clock](../../engine/runtime/src/plc.rs) carries each fractional
period across steps and selects releases by deadline, priority and declaration
order. It samples event tasks at the step boundary. A combined trigger and
deadline there count once. Untasked programs run last. A live edit can
transfer the clock remainders, scan count and sustained overrun history.
If a scan faults, the host retains the original exception while the clock
stops dispatching, then reports the fault after Rust returns.

The [shared signal bus](../../engine/world/src/bus.rs) resolves names when
a controller is attached. Windows and Wasm bind compatible numeric and
Boolean signals to byte offsets in the typed PLC arena. A [batch transfer](../../engine/runtime/src/plc_io.rs)
groups adjacent cells. An absent writer leaves its cell alone. The output
transfer compares the completed values with the previous image and commits
changes to the bus. [OIP Script execution](../../docs/oip-runtime.md#storage-and-execution)
describes text channels, holds, duplicate writers and rebinding.

In the script worker, [LocalPlcLink](link/plcLink.ts) also handles names,
parameters, held forces, text and special conversions. An input batch that
encounters text in a numeric slot declines before any store. The ordinary
port handlers supply that scan. Both paths execute the same compiled
program and apply forces in the same order.

The [program worker](../editor/program/programWorkerClient.ts) checks source
as the author edits. On Play the editor resolves the driven names and sends
the source and bindings through `SimClient.runProgram`. The simulation host
compiles the controller and publishes Watch data, I/O and scan telemetry in
`frame.plc`. A scan fault stops the affected controller and returns a
`plcFault` message.

### The program scans on a worker of its own

The script worker can overlap physics with scans on a second
[PLC worker](../sim/plcThread.ts). Once the parts publish, the simulation
worker requests scans for the next step. Nothing after the parts phase
can change a sensor tag. The simulation worker collects the controller
outputs before the parts run again.

What a scan reads and what it drives are the same as on one worker, and so is the run: only when the scan is made
differs. A Step taken while paused scans on its own turn, so the frame it posts shows that step's scan and no later
one. A frame's watch table is a copy of the program's memory taken between two scans.

- **When.** One default controller, in a cross-origin isolated page (`plcThreadWanted`), whatever the program's
  size. `?plcthread=0` turns it off. Several controllers scan on the simulation worker.
- **How they talk.** Two flags and a few buffers of shared memory ([`plcThreadWire.ts`](../sim/plcThreadWire.ts)).
  The sim worker asks from inside a step, where it cannot take a message, so nothing crosses by message once a run
  has started. Each name takes a stable slot on first use. The writer stores numbers in a numeric column and
  rewrites the UTF-16 text area with each image. Columns start at 64 KiB and grow on demand. Both workers see
  the same growable `SharedArrayBuffer`. A browser without growable buffers uses shared WebAssembly memory
  and refreshes views on growth. If the browser cannot share memory, the simulation worker runs ST itself.
  A compiled controller module still requires a separate worker for its watchdog.
- **Capacity.** Each direction supports 2,097,152 distinct slots over the life of the worker. UTF-8 names
  occupy up to 64 MiB including a two-byte length per name (65,535 bytes maximum per name). Text values occupy
  up to 64 MiB per image including one UTF-16 unit for each length. The 1,024-unit limit per text value also
  applies on a single worker. The command and reply buffers can each grow to 64 MiB independently.
- **What it gains.** The scan and the rest of the step overlap, so a step costs the parts plus the longer of the
  two. Measured on a 420-part line whose program scans in 1.6 ms a step: 4.4 to 3.2 ms a step. On the 2,000-part
  reference line (`e2e/_reference.mjs`), which has almost no physics to overlap with: 146 to 154 steps a second.
- **What it costs a small program.** On the reference line a 120-line program costs the sim worker 0.035 ms a step
  more (0.076 to 0.111) and a 1,900-line one 0.04 ms less. The first Play of a page takes about 0.2 s longer, while
  the second worker's code loads. A later Play takes the same time either way.
- **The rule it rests on.** Nothing after the parts phase of `SimWorld.step` may write a part's tag. A part's tags
  are written in one place, `tickBehaviors`, through `BehaviorBus.setPartTags`, which throws outside that phase.

The project-test runner and `bench-sim` scan on one thread. Gated by `plcThread.test.ts` (the hand-over, with both
ends on one thread) and `e2e/verify-plc-thread.mjs` (the two workers, in a browser).

### A second run restarts the controller it had

When a run ends without a fault, the sim worker keeps its controller: the compiled programs, and their worker when
they scan on one ([`src/sim/worker.ts`](../sim/worker.ts) `parked`). The next run of the same programs on the same
controllers restarts it (`PlcGroup.restart`): each program goes back as it was when compiled
([docs/plc-typed-storage.md](../../docs/plc-typed-storage.md), "Restart"), and the link, the controller and the
scheduler around it are made again on that run's scan time and wiring. The run is the run a newly compiled
controller makes.

- **What it gains.** Nothing is compiled, and the programs scan on the code the last run left optimised. Measured on
  a generated 6,000-line program: 336 ms to compile against 0.4 ms to restart, 35 ms for the first step's scans
  against 0.9 ms, and 0.7 to 0.8 ms a step over the first six seconds against 0.4 ms.
- **When to recompile.** After a fault, a program edit or a controller change, the next run starts
  with a fresh controller. Only one controller is kept.
- **How it shows.** `StepStats.plcKept`.

Gated by the restart cases of `plcGroup.test.ts` and `plcThread.test.ts`, and by the third run of
`e2e/verify-plc-thread.mjs`.

## The device-IO tag bridge (the whole bus)

An SDK part's behavior reads and writes PLC tags **by name**: `ctx.readTag`/`writeTag` (BOOL) and
`ctx.readNumber`/`writeNumber` (INT/REAL). `writeTag` also takes a number and writes it as `writeNumber` does. A text travels the same way through `ctx.readText`/`writeText`, to and from a `STRING` or `WSTRING` variable: it is bound by name only, since a text has no direct address, and it is cut to the variable's capacity when stored (a part's write is first cut to 1,024 characters). There is no per-type binding table: a part authored to read
`"Run"` and write `"AtEnd"` is wired as soon as a program declares those tags.

```
  each fixed step, in the worker (PlcHost.interleave, before world.step()):

  behaviors' last-step ctx.writeTag/writeNumber/writeText ─► world.behaviorSignals()
                                                                    │
  plc.setSignalInputs(signals)         ─► TaskScheduler.advance(1/hz) ─► PlcLink.step(%I, dt) ─► %Q
                                                                    │
  world.setBehaviorInputTags(%Q) ◄──────────────────────────────────┘  ─► ctx.readTag/readNumber/readText, the step about to run
```

- **part → PLC.** Part writes resolve to signal slots in the same last-writer order as `frame.tags`.
  `SimController.setSignalInputs` supplies the indexed values, or `setExternalInputs` supplies
  named values when the source has no retained signal image.
- **PLC → part.** After the scans (outputs hold in between, like a real PLC), every program output value
  is written back to the world's tag table for each behavior's next `step`, which reads them by name. Only the
  values the step's last scan left reach the parts: with a scan shorter than the step (10 ms against 1/60 s), an
  output that is TRUE for one scan can be FALSE again before any part reads it. A program that asks a part for
  something holds the request until the part answers (a count that moves, a done or busy tag), as it would with a
  real device that samples its inputs.

### The first scan follows the parts' first step

A part publishes its tags from its `step`, so before a world's first step nothing has published: a scan then
would read every input at its zero value. That breaks any program with a normally-closed input: an E-stop wired
as `EStopOK` (TRUE = healthy) would read as struck on scan 1 and latch the line on every Play and in every
project test. So our rule (IEC leaves when field inputs are first valid to the implementation): **on a world that has
not stepped, `PlcHost.interleave` does nothing**: no scan, and no PLC time. The parts take step 0 on no PLC
output, as a line does at power-up; the first scan runs before step 1 and reads what step 0 published, through
the same path as every scan after it. A program attached to a world that is already running (a live re-attach)
scans at once. Project tests use the same host for the first scan and each later scan. The PLC's clock therefore starts one step after the world's: a program output reaches the parts
one step after the first scan, and a timer started on scan 1 ends one step later in sim time.

External PLCs (Modbus, S7, SLMP, OPC UA, EtherNet/IP, ADS) are untouched by this: a real PLC scans on its own clock and
exchanges the image per frame on the main thread, and the Modbus server starts with the scene's tags in its
image so the PLC's first poll does not read zeros (`ExternalPlcSession.start` in `editor/links/externalPlc.ts`).

The monitor's %I belongs to the scan that produced %Q. On the local path, `SimController`
retains a copy of the input columns for that revision. On the worker path, `PlcThread`
retains the values sent to the worker when it acknowledges a scan. A step without a scan
leaves both images alone. The host can hand %Q to the parts without constructing a named
input table. On request the monitor reads the saved inputs, with each named controller's values
taken from its own last scan.

## Which variables cross: declared I/O, and the program's own tags by wiring

A program's **declared** scene I/O crosses on every scan. A `VAR_INPUT` is written in before each scan and
a `VAR_OUTPUT` handed back after it. A located variable and a direct operand use the same address, so
`%QX0.1 := %IX0.0;` adds an input and an output even without declarations. `CompiledProgram.inputs` and
`outputs` keep their direction whatever the scene does. Memory (`%M`), long-word addresses (`%IL`, `%QL`)
and 64-bit integer variables stay local. Use `get` or `setInput` by address for a local test, passing a
decimal string when a 64-bit integer is outside the safe range of a JavaScript number.

The program's **own tags** cross too, when a part is wired to one by name: a plain `VAR` of the code outside
every PROGRAM, a `VAR_GLOBAL`, a top-level variable (the code outside every POU beside a CONFIGURATION), or a
PROGRAM instance's variable as `Instance.Name`. Those are `CompiledProgram.bindable`: one bit or number, not a
CONSTANT, not located. They carry no direction of their own, so
the **parts** give it (`wiredBindings` in [`wiring.ts`](wiring.ts)):

- a tag a part **publishes** (a sensor's `tag`) is the program's **input**, written in before each scan;
- a tag the parts only **read** (a belt's `runTag`) is its **output**, handed back after the scan and **owned**
  by it (next section);
- a tag parts both publish and read is an input: a part drives it, so the program must not.

That is the rule the OPC UA link follows on a real controller, where a variable is found by name and
the parts decide which way it goes. The editor computes the bindings where the scene is (`editor/controller/program.ts`
`runProgram`), from the same `checkWiring` walk the Problems dock runs, and ships them with the source
(each controller's `wired`, in the `PlcRun` list `runProgram` sends); `LocalPlcLink(source, wired)` adds them to its I/O lists, ignoring any name the
program cannot bind that way, so a scene saved against another version of the program is harmless. Play, the
Problems dock, `check-wiring` and the project-test runner all bind the same way, so a program that passes a
project test runs the same in the app.

What this does not catch: with no declared direction, a program that ASSIGNS a tag a part publishes is not an error
here; its write is overwritten by the input before every scan. Declaring the direction the program means
(`VAR_OUTPUT` for a tag it commands) turns that wiring into a `contested` error, and the agent guide
(`src/core/agentGuide.ts`) tells an agent the same. A check that flags an assignment to a wired input would need the
program's assigned-variable set, which the compiled program does not expose.

### A program wholly inside one PROGRAM: bare names too

A program pasted from a PLC or another tool is usually one `PROGRAM Line ... END_PROGRAM` and nothing else. It
runs as an instance (the default controller table makes one per PROGRAM type, named after it), so its variables
are `Line.EStopOK`, `Line.Run`. Without an alias, a part wired to `Run` would see nothing while everything
validated and ran.
Our rule ([`plcLink.ts`](link/plcLink.ts) `soleInstanceAliases`): **when the controller runs exactly one program
instance, each of its variables is also the scene tag of its bare name.** `Run` and `Line.Run` are one variable,
not a copy:

- a declared `VAR_INPUT` / `VAR_OUTPUT` is an input / output under both names, so the output image carries
  `Line.Run` and `Run` and a part wired to either is driven; a part wired to `Line.Run` keeps working;
- a plain `VAR` binds by wiring (above) under either name;
- a project test's checks (and its inputs to a declared `VAR_INPUT`), a write to the running program by name, and
  the Problems dock's unbound / wiring checks take the bare name as the variable; the watch table and the OPC UA
  server keep one row per variable, under its qualified name.

**Collisions:** an alias never shadows a name the program already has. A controller tag or a `VAR_GLOBAL` called
`Run` (IEC names ignore case, so `RUN` too) keeps the bare `Run`, and the instance's variable stays reachable only
as `Line.Run`. Parts that use `Run` among themselves (not a program variable) are bound to the program, the same as
a controller tag of that name would be, so `check-wiring` reports a second writer as `contested`. Wiring one part to
`Run` and another to `Line.Run` as writers is two writers of one variable, which no check sees: wire a variable by
one name.

**No bare names** with two or more program instances (whose `Run`?), or with code outside every PROGRAM (that
code's variables are the bare tags already). A program that is two or more PROGRAMs and nothing else gets a
warning from `validate-project` / `check-wiring` ([`sceneProgram.ts`](sceneProgram.ts)), because nothing a part
is wired to by a bare name can reach it. The rule follows the controller that RUNS, so a table with one instance
or a written CONFIGURATION with one instance answers to bare names as well, however the table came to exist.

## Output ownership (`ctx.tagDriven`)

Real panels distinguish RUN from PROGRAM mode: a controller in RUN owns the outputs it declares; any other time a
device is the operator's to hand-cycle. The bus models that as a **driven set**: the tag keys the attached program
declares as outputs, or is bound to as outputs by wiring. It changes only with the program's bindings, so the controller ships it
on attach (`SimClient.setDrivenTags`, from `runProgram`), again when a scene edit re-binds the running program
(`rebindProgram`), and clears it on detach (`stopProgram`); the
worker hands it to each behavior beside the value table, as `ctx.tagDriven(name)`. Interactive devices gate
their auto mode on it (`tagDriven(tag) ? readTag(tag) : manualLatch`), so a hand Use works whenever
nothing is scanning (stopped scene, no program, undriven tag), and the program takes the device over as soon as it
attaches. The controller mirrors the same set (`plcDrivenKeys`) for the pilot crosshair's "In auto - PLC controlled"
prompt. It shows only for `'tag'` params marked `autoWhenDriven` in the part's schema, the ones the script's auto
gate reads. A driven tag the device merely publishes (a button's press) or reads as an indicator (a button's
`lampTag`) never owns the interaction, so those stay a plain "Use". Declared program *inputs* are not driven:
reading a tag isn't owning it.

## Process image + fixed-timestep scan

A real PLC solves on a steady cycle time, not "once per whatever frame the GPU produced", and within a scan it
reads a *frozen* copy of its inputs and writes its outputs once at the end. Two pieces give us that:

- **Process image.** `SimController` splits the cycle into `sampleInputs()` (the frozen %I from the latched
  external inputs), `scan(pii, dt)` (solve against that image, moving the controller's clock on by `dt`,
  producing %Q), composed by `tick(dt)`. Timers read that clock, so a timer the scan does not call still
  measures the time that passed. `processImage` exposes the latest %I/%Q for a monitor view.
- **Fixed timestep.** `TaskScheduler` ([`scanEngine.ts`](scanEngine.ts)) wraps the controller, and `PlcHost` drives
  it with the **fixed step dt** once per physics step. Each `advance(1/hz)` (the world's step rate) accrues exactly
  one step of sim time and runs as many whole `period`-sized scans (default 10 ms / 100 Hz) as it covers. So the
  scan/step interleave is a pure function of the step count: deterministic, and correct under any timeScale without
  extra work (more steps per real second → proportionally more scans). Sim time cannot backlog the way wall-clock
  frames can, so the catch-up clamp (`overrun`) only trips if the cycle time is pushed below what one step can drain
  (`MAX_SCANS_PER_STEP`); cumulative `scansRun` / `overruns` travel in each frame's `plc` payload to
  `EditorController.plcScanStats` for the PLC panel. Beside them rides each task's measured execution time
  (`scanTimes`: last, average and max in ms of real time, `PlcHost.scanTimes`), which the Watch dock and
  the agent's `get_tags` show. It is telemetry only: the interleave runs on sim time, so a slow scan slows the whole
  sim and never makes a task late or moves a fingerprint. Because that limit is a pure function of the task interval and
  the step rate (`shortestHeldIntervalSec`), the Problems dock warns about a TASK too fast to hold before Run, on
  its `INTERVAL` line. Only a TASK written in the text can be that fast, since the scan-time field and the
  controller table both floor at 1 ms. When the whole *worker* can't hold real time (heavy scene + heavy program),
  the physics loop sheds wall-clock backlog and the sim slows down as one consistent unit, so control logic and
  physics cannot shed independently. The headless project-test runner uses the same scheduler, so a test scans on
  exactly the cadence Play does.
- **Writes and forces.** A write from the Watch dock, the ladder's Toggle Bit or `write_tag` goes into the running
  program once, between scans (`LocalPlcLink.force`), so a variable the program writes is overwritten by its next
  scan. A force holds it instead (`LocalPlcLink.setForces`), through the whole scan: the program reads the held value
  whatever the scene feeds and whatever it wrote itself, and the output image and the parts get it. It holds what is
  inside a function block too, an input as what the call gives (docs/plc-typed-storage.md, "Forces"). A single write
  reaches inside a block too, until a call gives an input again or the body stores over it, but for an input the block
  only compares with the call before (a counter's `CU`), which can only be forced. A force is set from the Watch dock, a part's tag field in the Inspector, a device's tags
  dialog (the PLC panel's Devices list), or the right-click menu on a rung's operand or a variable in the code; the
  agent has `write_tag` (`mode: "force"` / `"release"`). It shows in the warning colour wherever the variable or its part appears:
  the Watch dock, the rungs (an F beside the operand), the Inspector field, the Scene tree and Devices list rows, and
  the toolbar's count, which lists them with the parts they reach and releases them. A write to a forced variable
  changes the held value. The shared reading of it is `editor/program/plcForces.ts`. A force stays until
  released, as on a controller: through Stop, a fault or a reload, and into the next run from its first scan
  (`SimClient.forces`, resent with every attach). An attach drops a force whose variable its program no longer has
  with the same type and names it in a notice; the ones still held show on the toolbar's count. Loading another scene
  releases them all. Never saved, never an undo step. Gated by `e2e/verify-plc-force.mjs`.
- **Tasks.** A program that declares a `CONFIGURATION` brings its own tasks (`CompiledProgram.tasks`), and the
  scheduler keeps one accumulator per periodic task. Each comes due when its `INTERVAL` of simulation time
  has elapsed. Scans run in release order, with ties broken by `PRIORITY` (0 first, then declaration order).
  Next each `SINGLE` task samples its BOOL once per step in priority order and runs on a rising edge.
  Finally a program instance with no task runs once per step. A scan takes no sim time, so no task
  interrupts another mid-scan: the interleaving is fixed by the periods, which keeps it reproducible, and it
  also means the sim does not reproduce a bug that depends on preemption landing between two statements. The
  scene's scan time sets the default period when there is neither a controller table nor a `CONFIGURATION`. A `PROGRAM`
  instance's variables cross the bus as `Instance.Name` (`Line1.Motor`), and as the bare `Motor` too when it is
  the only instance (above); the top-level code's are the controller's tags and keep their bare names, whichever
  table runs them.

> **Local scans follow the simulation clock.** `LocalPlcLink` interleaves them with the world's
> physics steps. A remote PLC owns its scan cadence, so the simulator cannot drive it one
> `step()` per 10 ms scan over a socket. A link to one would be a **main-thread** link that
> exchanges the process image at roughly frame rate through the direct-injection seam (`SimClient.setTags` +
> `frame.tags`), **not** through `PlcHost`. Sampling fidelity note: scans faster than the step period all see
> the same `%I` within a step (inputs only change when physics steps), so the scan samples at the sim
> rate (the world's true information rate). A shorter cycle time gives finer timer/edge resolution, not a
> higher sensor sampling rate.

## Authoring warnings (`bindings.ts`)

`bindings.ts` holds only authoring feedback over the bridge, for the ST editor:

- **`commsTags(parts)`**: every PLC tag a comms-enabled `part` wires (the values of its `tagRef`-kind params),
  offered as autocomplete so the program's VAR_INPUT/OUTPUT names match what the scene drives.
- **`unhandledProgramTags(parts, link)`** returns `{ unbound, unwired }`: a declared program tag that no part reads/
  writes (`unbound`), and a scene tag the program never declares (`unwired`), for a UI to flag. `unbound` is
  over-approximated (a part's string param equal to the tag name counts as handling it), so it works whether
  the tag is in a `tagRef` param or a plain text one (e.g. the robot's `commandTag`).

## Real PLCs

The [Windows desktop services](../../docs/native-services.md) provide Modbus TCP client and server
connections, S7 and SLMP clients, and a TCP connection for the MQTT publisher. The browser can use
MQTT over WebSocket. The TypeScript code for OPC UA, EtherNet/IP and ADS describes optional host
interfaces. The current native app provides none of those three transports.

The [editor](../editor/links/externalPlc.ts) derives the I/O table from the tags on placed parts.
For example, [externalIo.ts](../core/io/externalIo.ts) maps addresses for Modbus client and server modes.
Configure endpoints in **Controller Properties**. Confirm the address and port in the desktop prompt.
For read-only monitoring, check the [Watch only restrictions](../../docs/live-share.md#watch-only).

## External PLC: the simulator as a Modbus TCP server

Modbus TCP uses numbered points. The [address map](../core/io/externalIo.ts) associates each point
with a scene tag. In server mode, the PLC reads discrete inputs and input registers for sensors and
writes coils and holding registers for actuators. An attached controller owns those outputs.

Use this mode when the external PLC polls field I/O. If the PLC serves registers instead, use the
simulator's client mode described below. The shared
[Rust Modbus module](../../engine/modbus) owns the four data areas, checks the TCP framing
and answers requests. [`modbusServer.ts`](link/modbusServer.ts) maps scene tags to the
WebAssembly image and retains an incomplete frame for each socket. Connections share the
server image and keep separate receive buffers.

The external PLC samples the latest inputs on its own clock. Each editor exchange reuses
unchanged sensor data and checks the watchdog even when the simulation has no new values.
The server acknowledges repeated writes. Only a request that changes a coil or a holding
register advances the image revision. Repeating an unchanged value still refreshes the
watchdog. The next exchange can retain the whole output table.

`npm run openplc-loop` ([scripts/openplc-loop.mjs](../../scripts/openplc-loop.mjs)) is the end-to-end proof:

1. A program is built by OpenPLC's own editor code, with its variables bound to `%IX100.n` / `%QX100.n`.
2. It is uploaded to a real OpenPLC Runtime v4, which polls the headless simulator.
3. A box has to stop at a photo eye within 0.15 m of where it stops with the program attached in-process.

A program that ignores the eye fails two checks. CI runs the same script against
the runtime's container (`st-oracle.yml`, job `openplc-loop`).

## The other way round: the simulator as a Modbus TCP client

Some controllers are easier to set up as a Modbus SERVER than as a client polling the simulator. So there the PLC
serves and the simulator polls it, which also means the simulator, not the PLC, sets the link's pace.

This mode reads the server's registers as an image of the PLC's process image, byte-wise and low byte first. The
client WRITES holding registers to reach the PLC's inputs and READS input registers to see its outputs, so our fixed
rule ([`registerImagePointFor`](../core/io/externalIo.ts)) is: `%IXb.n` is holding register `b>>1`, bit `(b&1)*8 + n`;
`%IWn` is holding register `n`; `%IDn` is holding registers `2n, 2n+1`, low word first; `%Q` the same in the input
registers. Coils are never used. [Rust](../../engine/modbus) creates the FC16 writes and
FC4 reads and checks replies on both targets. The complete holding span travels in blocks
of at most 123 words. Reads split after 125 words. A sensor update during a split write
applies to the next cycle. A failed read leaves the last complete output image intact.
The socket host in [`modbusClient.ts`](link/modbusClient.ts) exercises the same module
against the simulator's server.

**The addresses are the PLC's own.** Which `%I`/`%Q` addresses the device's registers map to is set in the
PLC's configuration, and its I/O mapping page shows them; the ranges a device maps are that configuration's.

**In the app** (desktop only, like the server): Controller Properties' "The simulator polls the PLC" choice
(double-click the Controller node at the top of the PLC panel's organizer, or PLC > Controller Properties…). You
give the PLC's address and port, and where its server device sits in the image: "Holding register 0 is %IW..." and
"Input register 0 is %QW...", the two addresses the device's own I/O mapping page shows, both 0 when it is the PLC's
only I/O. On Play the [desktop service](../../apps/native/src/services/plc/poll.rs)
connects and polls every 20 ms. The dock reports any connection problem while the client
retries once per second. After a disconnect or one second without a complete cycle, the
watchdog hands the scene zero or false for each output until a poll succeeds.

**Assign I/O follows the choice.** For a PLC that serves, a bit and the word that holds it are one place (the image
is byte-addressed: `%IX0.3` is a bit of `%IW0`), so addresses are packed from the device's first register up, every
size at the first free spot, and Import refuses a word on a register a bit already uses. A conveyor with an eye, a
run bit and a REAL each way lands on `%IX0.0`, `%QX0.0`, `%ID1`, `%QD1`. Export I/O List names each point's register
("holding register 0 bit 0").

## By name: OPC UA

The OPC UA client session requires an `OpcUaHost` (`window.oipOpcUa`), unavailable in the native
desktop app. The [session](../editor/links/externalPlc.ts) and [mapping rules](../core/io/opcUa.ts)
are tested with a simulated host. A part's tag uses a variable name or path such as `Eye`,
`Main.Eye` or `"Conveyor".Eye`.

**Finding a node.** The session normally browses under Objects. The mapping checks the end of
each variable's browse path, so `Eye` can match `Main.Eye`. Lookup ignores case but prefers exact
spelling. Ambiguous matches return a list of candidates. Explicit NodeIds bind directly. The session
checks the data type and access permissions before using the node. An absent text value is sent
as an empty string and a null String reads as empty.

**Arrays.** If the server exposes each element as a separate node, the declared PLC index applies.
The matcher accepts paths such as `Lane[3]`, `Grid[2,3]` and `Recs[2].Ok`. When the server exposes
the entire array as one node, the link uses a zero-based index range. In this case `Lane[3]` is
the fourth element regardless of the declared lower bound. An individual node takes precedence
when both forms exist.

The link checks ValueRank and ArrayDimensions for missing indices, extra indices and bounds.
A NodeId names a whole node even if it ends in brackets. Use the tag name for an indexed range.
If the server refuses a single-element write, the session reports the tag. Rewriting the whole array
could overwrite concurrent PLC changes.

**Browse roots.** A link can restrict browsing to named paths under Objects, such as
`DeviceSet.PLC.Programs`, or to explicit NodeIds. Path-based roots preserve the full path.
NodeId-based roots begin at the node's own browse name.

**Large trees.** The host supplies browse results, progress and any truncation flag. If every tag is
a NodeId, the session requests descriptions directly.

**Tag suggestions.** The [Inspector](../editor/components/inspector/tagField.tsx) can use cached
browse results from the last run or request a fresh list with `readOpcUaTagList`. Suggestions use
the shortest unique path suffix (`opcUaTagNames`). A separately published array element appears as
`Lanes[3]`. For an array exposed as one node, type the element index after choosing the array.
The list shows the best 50 matches after typing. Unknown names trigger suggestions from
`closestOpcUaTagNames`. A browse result alone cannot establish type compatibility.

**Direction.** By default the link sends signals produced by parts and reads the signals they
consume. A read-only node cannot receive a simulated sensor value. A physical input refresh can
also overwrite the value at the next PLC scan.

**Host responsibilities.** The host connects, browses, describes nodes, and writes and reads values.
`ExternalPlcOpcUaSession` handles tag binding, retries and the watchdog. When a host reports a
discovery server, the session lists the advertised endpoints and stops retrying that address.
A server can continue replying with stale values after the program stops. The watchdog detects
lost communication but cannot infer whether a program is executing.

[Mapping tests](../core/io/opcUa.test.ts) cover array elements. The
[session tests](../editor/links/externalPlc.test.ts) use a simulated host.

## By name: EtherNet/IP to a Logix or Micro800 controller

The EtherNet/IP session requires an `EipHost` (`window.oipEip`), unavailable in the native desktop app.
It addresses tags by name, including `Eye`, `Program:MainProgram.Eye`, `Lane[3]` and `Status.3`.
The target includes an address, port (default 44818), controller family and optional CPU route.
For Logix, `1,0` selects slot 0 on the backplane. Micro800 uses a direct connection and global tags.

[Binding](../core/io/eip.ts) checks the type returned for each tag against the part's declared type.
The session handles Boolean and numeric values. It rejects structures, LINT and STRING.
If every tag fails with a missing-tag or routing status, `eipNothingAnswered` reports a possible
path problem. Check the route before renaming tags. An isolated failure stays with that tag.

If every request in a cycle fails as unreachable, the session holds simulated outputs off and
retries after one second. A controller that continues answering in Program mode does not trip
this watchdog.

## By name: ADS to a TwinCAT runtime

The [ADS session](../editor/links/adsLink.ts) requires an `AdsHost` (`window.oipAds`), unavailable in
the native desktop app. It takes an AMS Net ID, an AMS port (default 851) and symbol paths such as
`MAIN.Eye` and `GVL.Run`. The host supplies each symbol's type, size and handle.

[Type mapping](../core/io/ads.ts) accepts BOOL, SINT through UDINT, REAL and LREAL. Enumerations and
TIME travel as their base integer types. Structures, strings and 64-bit integers are rejected.
Each cycle writes the part outputs and reads PLC values. The session rebinds stale handles and
retries after communication failures. A stopped program can still return its last values.
[Session tests](../editor/links/adsLink.test.ts) use a simulated host.

## By address: S7 PUT/GET to an S7-1200 / S7-1500

The **S7 PUT/GET** client addresses I, Q and M memory and data blocks. It requires an endpoint
that permits PUT/GET. The default settings are TCP port 102, rack 0 and slot 1.

[Address mapping](../core/io/s7Io.ts) uses byte offsets. `%IX80.4` maps to I80.4 and `%QD84` to
QD84. In normal operation the simulator writes I, reads Q and uses part wiring to determine the
direction of M points. Multi-byte values are big-endian. The declared type determines whether a
double word carries DINT or REAL.

The [Rust S7 module](../../engine/s7) handles COTP framing, PDU negotiation, batching
and the process image. The [desktop service](../../apps/native/src/services/plc/poll/s7.rs)
and [WebAssembly host](link/s7Client.ts) use the same job planner and reply checks.
The connection identifies the rack and slot. Each 20 ms cycle writes the supplied points,
then reads each area's byte runs. A bit write changes only the requested bit. Each job
fits the negotiated PDU and has at most 20 items. A delayed answer must match the job
reference. Results become visible only after the last job succeeds.

The watchdog follows the Modbus client's rules. A refused job keeps the connection open
and retries once a second. The dock reports that it is waiting for the CPU and shows
where to enable PUT/GET. See [the S7 guide](../../guides/s7/) and its
[offline checks](../../e2e/guide-s7.mjs).

**Verification.** The [test CPU](link/s7FakeCpu.ts) checks rack and slot selection, PDU limits,
bit writes and refused PUT/GET. `npm run s7-loop` runs a Python conveyor controller against a snap7
server. The [checks](../../scripts/lib/conveyor-loop.mjs) require a belt stop within 500 ms of the
eye, a final position within 0.15 m of the in-process result and a slower belt when the laser
detects a box within 1 m. They also check that writing the eye's bit preserves neighboring bits.
The snap7 server does not enforce rack, slot or protection settings. The tests cannot confirm how
a physical CPU responds to a wrong slot or disabled PUT/GET.

**Data blocks** travel too, in the S7 data-block spelling but without a `%` (a `%` tag is an IEC address to the
whole scene, so `%DB10.DBW4` is refused with a hint): `DB10.DBX0.0`, `DB10.DBB2`, `DB10.DBW4`, `DB10.DBD6`. Area
0x84 with the DB number in each item's address; each block is read as its own byte run; direction follows the
wiring, as for M. The scene keeps a DB tag as the part spells it (it is not an IEC address, so nothing canonicalises
it), so the editor flags `db10.dbw4` and `DB10.DBW4` as two spellings of one address.
The mapping requires standard byte offsets. For error codes 0x05 and 0x0A, check the DB number,
offset and access mode. `npm run s7-loop -- --db` uses DB10.DBD0 for the laser and DB10.DBD4
for the speed command and applies the same conveyor checks.

## By address: SLMP to a MELSEC CPU

The **SLMP** client uses 3E frames over TCP (default port 5000). Part tags are device addresses
such as `M10`, `Y10`, `D100`, `B1A`, `W10` and `TN5`. [Address mapping](../core/io/slmpIo.ts)
derives direction and type from the wiring. In normal operation a part's output goes to the PLC.
An input refresh can overwrite values sent to X addresses assigned to physical input modules.
The device set is SH-080008's list minus the long devices (LTS/LTC/LTN, LSTS/LSTC/LSTN, LCS/LCC/LCN, LZ), which
only the extended frame names. A bit device carries a BOOL; a register carries INT (one register) or DINT/REAL
(two, low word first). X, Y, B, W, SB, SW, DX and DY count in hexadecimal, the rest in decimal. Settings: the
CPU's address and its SLMP port.

The [shared Rust SLMP module](../../engine/slmp) plans and checks 3E frames for
[Windows](../../apps/native/src/services/plc/poll/slmp.rs) and
[WebAssembly](link/slmpClient.ts). Each 20 ms cycle batches consecutive supplied writes
(1401) and device reads (0401). A request carries up to 960 register words or 1,024 bits.
A missing sensor splits a write. Read batches can span small gaps. The QnA form uses
a 24-bit device number and a one-byte code. For bit devices the first point occupies
the high nibble and the second the low nibble.

Only one request can be in flight because the reply has no transaction number. A timeout
closes the socket. A refused request keeps the connection and retries after one second.
A short answer cannot replace the last complete image. The watchdog follows the Modbus
client's rules. See [the SLMP guide](../../guides/slmp/).

**Verification.** A [test CPU](link/slmpFakeCpu.ts) and [slmpClient.test.ts](link/slmpClient.test.ts) check the route,
device-specific subcommands, frame limits and nibble packing. The protocol errors are decoded in
[`engine/slmp`](../../engine/slmp) and the iQ-R device ranges are in
[`core/io/slmpIo.ts`](../core/io/slmpIo.ts).

## Publishing simulated PLC variables over OPC UA

The editor defines an optional `OpcUaServerHost` (`window.oipOpcUaServer`). Neither the native
desktop app nor a browser tab supplies this server. The following rules describe the editor's
variable mapping, which the MQTT publisher also uses.

**What is published** ([`editor/links/opcUaServer.ts`](../editor/links/opcUaServer.ts) `publishedVariables`): every
variable of the program's watch table, under Objects / PLC, one folder per dot, so `Main.Start` is
PLC / Main / Start and a timer's outputs sit in a folder named after it. The NodeId is the name itself,
`ns=1;s=Main.Start`, so a SCADA tag reaches the same variable on every run and every machine. The type follows
the declaration (`CompiledProgram.varInfo`): BOOL a Boolean, INT an Int16, DINT an Int32, REAL a Float, LREAL a
Double, STRING a String, an enumeration an Int16, a TIME a Double of milliseconds (what the watch table shows).

**What a client may write**: what an operator would, a Start button or a setpoint. Read-only are a constant, a
function block's output (`T1.Q`), and a variable the SCENE feeds, by name or by the address it is located at,
since the next scan takes the part's value again. A write crosses to the worker as `writePlcVars` and lands
before the next scan (`LocalPlcLink.write`), so the program sees it exactly as it sees a part's tag.

**Arrays and structures.** An array's element and a structure's field are variables like any other
(`Lane[3]`, `Motor1.Run`), with the type their declaration gives and the same write rule: `varInfo` answers for
a value inside a variable by walking the steps a write by that name walks. An array of bits, numbers or strings
is also ONE node holding every element (`publishedArrays`), as a real PLC's server publishes it, with its
ValueRank and ArrayDimensions, which a client reads and writes whole or by index range. An element's own node
sits under the array's, named by the index the program declares (`[3]`, NodeId `ns=1;s=Main.Lane[3]`). An index
range counts from 0, as OPC UA defines it, so offset 0 of `ARRAY[1..4]` is `Lane[1]`. The two stay in step, and a
write to either reaches the program as a write to the element by its own name.

An array longer than the watch table lists (512 elements) has only the one node, so a client reaches its
elements by index range. Its values are not in a frame's keys: each update reads the whole array where the table
keeps it (`readUnlistedArray`) and sends what changed by element name. That needs the table to be a copy of the
program's memory. If that copy is unavailable, the array reads `BadWaitingForInitialData` and refuses a write.
The server publishes individual fields for an array of
structures or function blocks (its fields are variables), an array inside another array's element, a 64-bit one,
and one of more than 65,536 elements.

The [editor session](../editor/links/opcUaServer.ts) sends changed values from the watch table
and tells the host when the controller stops. Clients must treat the last values of a stopped
controller as stale.

## The simulated PLC's MQTT publisher: the same variables on a broker

In **Controller Properties**, enable **MQTT publisher** to send the default controller's variables
to a broker. A dashboard or historian can subscribe to these topics. MQTT does not provide the
polling cycle needed to run an external PLC link.

The publisher uses `publishedVariables` and its write rules, with a limit of 2,000 variables
(`MAX_MQTT_VARIABLES`). [Topic names](../core/io/mqtt.ts) use a configurable prefix, here `oip`.

| Topic | Payload |
|---|---|
| `oip/status` | `running` while a program runs here, `stopped` while it does not, `offline` once the simulator is gone |
| `oip/tags/Main/Start` | the variable `Main.Start`, one level per dot: `true` / `false`, a number in decimal, a string as it is |
| `oip/set/Main/Start` | publish here to write the variable, with the value as the payload |

Status and values are retained, so a client that subscribes later has the current ones at once. `offline` is the
connection's will: the broker publishes it when the simulator disappears without a goodbye. There is no "out of
service" for a value, so the values keep what they last were and `oip/status` says whether they are live. A
variable the program no longer has gets its retained message cleared.

**A write** reaches the program only while it runs, only for a variable a client may write, and only when the
payload is a value of its type (`true`, `false`, `1` or `0` for a BOOL, a whole number in range for an integer).
A refused write is shown in Controller Properties with the reason, since MQTT has no answer to send. A write
published retained is taken once, when it is published; the copy the broker hands every new subscription is
ignored, or it would be written again on every reconnect.

The [publisher](../editor/links/mqttPublisher.ts) uses the [MQTT 3.1.1 client](link/mqttClient.ts)
at QoS 0 with a clean session. `mqtt://host:1883` uses a [desktop TCP socket](../../apps/native/src/services/plc.rs)
on a [dedicated link](../editor/links/linkHosts.ts) (`MQTT_LINK`). Browsers can use WebSocket
(`ws://` or `wss://`). On an HTTPS page use `wss://`. A local `ws://` connection may require browser
permission for local network access. If it fails, check both that permission and the broker's
WebSocket listener. After a lost connection the client retries every three seconds and republishes
all values. A refused login stops retries.

`mqtt://` and `ws://` send the password in clear text. The app saves the username locally and
requests the password each session. Use `wss://` for encrypted transport. The client does not
support `mqtts://`.

`src/editor/links/mqttLive.test.ts` runs the session against a real broker when `OIP_MQTT_BROKER` names one, with
Mosquitto's own `mosquitto_sub` and `mosquitto_pub` as the other clients. `guides/mqtt/` is the step-by-step page,
followed by `e2e/guide-mqtt.mjs` with the page's own Mosquitto commands and configuration file.

## Watch only: a PLC that runs real equipment

A controller set to Watch only (`ScenePlc.watch`) reads every point from its PLC, the tags parts write included, and
writes none. Each point's direction becomes "read from the PLC" (`watchedPoints` in editor/links/externalPlc.ts), so a
sensor's tag is driven by the PLC and a part that checks `ctx.tagDriven(tag)` shows the PLC's value instead of what it
senses. The native desktop supports this mode over S7 and SLMP. Modbus cannot supply the required
input image. See [Live share and Watch only](../../docs/live-share.md#watch-only).

## When the PLC goes away: the link's watchdog

The watchdog tracks traffic. After the first Modbus server request, the [session](../editor/links/externalPlc.ts)
holds the simulated outputs at false or zero if the last client disconnects or no request arrives for
one second (`POLL_TIMEOUT_MS`). Before the first poll, the image is already zero and the dock says it
is waiting for the PLC. In client mode, the timeout applies to a complete polling cycle.

The simulation continues stepping. The controller retains ownership of the outputs (`ctx.tagDriven`)
and its last process image remains available when polling resumes. This changes only the simulated
outputs. It neither stops a physical PLC nor confirms its operating state.

## Virtual PLCs for reusable machines

Machine I/O keeps its instance name, such as `Receiver.ReadyToReceive`, when the machine changes PLCs.
At attach time [machineControllers.ts](machineControllers.ts) groups the program instances by PLC and
splits the bindings and links between them. Each group runs in its own host with its own memory and
scan schedule. All hosts advance on the simulation clock.

A machine parameter can supply one or more of the attached program's `VAR_INPUT`s. The placement
stores each configured value and the worker receives it with the wiring. The link writes these inputs
before every scan, including after a cold restart or network disconnect. A held force overrides the
setting until released. A configured input cannot also be driven by a part, link or machine port.
Use milliseconds for `TIME`, whole numbers within the declared range for integers, and text for
`STRING` or `WSTRING`. Text follows the same storage capacity rules as other device inputs.

Links within one host read the preceding scan. For links between hosts,
[machineNetwork.ts](../sim/machineNetwork.ts) samples the previous step's outputs before any host scans.
It delivers changes after the connection's configured delay. A stop, fault, restart or disconnection
clears the affected channels, including pending values. See [Virtual PLCs](../../docs/scene-composition.md#virtual-plcs)
for the operating controls and timing rules.

## Several controllers: a tag names its PLC

A line often has more than one controller: one per cell, or a line PLC beside machine PLCs. The scene lists its
controllers ([`core/scene/scenePlcs.ts`](../core/scene/scenePlcs.ts), `SceneJSON.plcs`). The first is the default
controller, PLC1 unless renamed. A part reaches another one by writing that controller's name before its tag, with two
colons: [`core/io/controllerTag.ts`](../core/io/controllerTag.ts).

| Tag | Goes to |
|---|---|
| `%IX0.0`, `Eye` | the default controller: the program in this app, or the external PLC that runs instead of it |
| `Cell2::%IX0.0` | %IX0.0 on the controller named Cell2 |
| `Cell2::MAIN.Eye` | the tag MAIN.Eye on Cell2, over a protocol that reads tags by name |

The name is written in the tag, not taken from where the part sits in the scene, so a part says which PLC it talks to
wherever it is moved or copied, and every reader of the tag (the wiring check, each link, the CLIs, the agent tools) sees
the same thing. The separator is `::` because no spelling a link carries uses it: Logix tags have single colons
(`Local:1:I.Data.0`), OPC UA and ADS names use dots.

In the sim a prefixed tag is just another name. `Cell2::%IX0.0` and `%IX0.0` are two tags, so every PLC can start its
I/O at %IX0.0. A controller's name ignores case, as IEC names do, but the sim matches tags exactly, so every place
that writes a name writes it as the controller is known (`spelledAs`), and the wiring check reports one controller
spelled two ways. What the rule changes is who reads and drives each tag:

- **The default controller** carries the tags with no name. A tag that writes its name anyway is kept apart from them by
  the sim, so the Problems dock asks for the name to come off, and the editor writes one typed that way without it. The program here never binds a prefixed tag, and the wiring
  check does not report one as undriven or unread by the program (it still checks the address behind the name, two
  writers on one tag, and a type clash). Assign I/O leaves prefixed tags alone, since it rewrites this program.
- **Any controller runs in the simulator or on a PLC outside it**, the default one included. On a PLC, Play connects
  it beside the simulator's programs or beside the default external PLC (`controller/plcLinks.ts`). Its link is
  derived from the parts as it sees them (`partsForController`): its own tags with the name taken off, so the protocol
  sessions are the same code as the default link's. [`links/linkHosts.ts`](../editor/links/linkHosts.ts)
  `controllerLink` puts the name back on what the PLC writes.
- **In the simulator, a controller runs its own tasks and the program instances on them** (`ControllerTask.plc`,
  core/controller.ts; an instance on no task names its controller itself). This is IEC 61131-3's configuration with
  several resources, each owning its tasks:
  the POUs are one program every controller compiles, so a FUNCTION_BLOCK is shared the way a library is, and each
  controller runs its own instances on memory and I/O of its own. [`plc/controller.ts`](controller.ts)
  `controllerRuns` splits the program: the default controller runs the tasks and instances that name no controller,
  the code outside every POU among them, and another one runs its own from the program with that code blanked
  (`withoutControllerTags`), since those variables and statements are the default controller's alone. Blanked, not
  cut, so a fault on another controller points at the right line. The worker runs one `PlcHost` per controller
  ([`sim/plcGroup.ts`](../sim/plcGroup.ts)), each scan on the same step: another controller reads the tags that name
  it with the name taken off, so its program sees `%IX0.0`, and its outputs go back with the name on. Their
  variables are one watch table, an instance's by its own name (`LineB.Run`), which is unique across controllers, and a
  force or a write goes to the controller that runs the instance it names. A controller with one instance answers
  to its variables by bare name too (`Cell2::Run`), as the default one does. A fault in one stops all of them and
  names the controller. Project tests run the same split
  ([`sim/projectTestRunner.ts`](../sim/projectTestRunner.ts)), so a line of several PLCs is
  built and proved here before one of them is real, and later handed to its PLC by changing what runs it, with no
  tag touched.
- **What the parts read** has two layers in the worker (`sim/behaviorBus.ts`): the simulated controllers' outputs,
  one table replaced every scan, and the links' outputs, sent from the main thread whenever a PLC writes something new, every link's together
  (`exchangeLinks`). Neither replaces the other, so the program's belts and a named PLC's belts both run.
- **Ownership** is the union: every simulated controller's outputs and every named link's (`setDriven` + `setLinkDriven` in
  `controller/program.ts`). A named link whose port will not open gives its devices back, as the default one does.
- **Optional OPC UA servers.** In desktop builds with an `OpcUaServerHost`, a simulated
  controller can publish its own program on a separate port. Configure it under **This simulator**
  in Controller Properties. Each client's writes go to the corresponding controller.
  [`syncNamedUaServers`](../editor/controller/plcLinks.ts) only publishes programs running in
  the simulator. The native desktop build does not include this server.
- **The desktop shell** keeps one link per controller in a window: link 0 is the default
  controller's, a named one is its place in the list. Every call and push carries the number, and the
  renderer's host for a link adds it and filters the pushes (`linkHosts.ts`).

What a controller is belongs to the project, and where it is belongs to the bench
([`editor/store/storePlcs.ts`](../editor/store/storePlcs.ts)). The scene keeps each controller's name, whether the
program here runs it, its protocol and whether Play connects it, so they travel with the project and through a room,
and adding, renaming or removing one is an edit that undoes. Each computer keeps the addresses (an IP address, a port, a
slot) by controller name, and the store merges the two into `state.externalPlc`, which every link reads. A controller
a computer has no address for gets the defaults, on a serving port no other link uses. A scene saved before scenes had
a list derives one as the app did before: the default runs where this computer's settings say, and a named controller
its tags use is listed when this computer had it set up. The first edit of the list writes it into the scene.

When a tag names a controller the project does not list, or one that is switched off, the Problems dock says Play
leaves its tags unconnected, and Controller Properties offers to add it. It also says when a program instance names a
controller that does not run it here (one on a PLC, or one the project does not list), and when a simulated
controller runs no instance. A simulated controller's program is checked against its own tags, as the default one's
is. Project tests run the simulated controllers; a controller on a PLC is not run in a test, so its tags read as
nothing drives them.

Where a person meets it:

- **PLC > Controller Properties…** lists the controllers in one section, the default first
  with its name, each with what runs it: This simulator or An external PLC. A simulated one lists the program
  instances it runs. A new one gets the first port after the default link's that no link uses, since two links serving on
  one port cannot both listen, and a clash is said on both links. Each folds to its status line, with one
  controller's settings open at a time. **Rename** renames it and rewrites every tag on it as one undo step; the
  computer keeps the address under both names, so the undo finds it too.
- **The Inspector's Controller row** ([inspector/controllerRow.tsx](../editor/components/inspector/controllerRow.tsx))
  shows once the project has a named controller and the part has a tag. It sits above the part's first tag field and
  names the default controller by what runs it (Program, or External PLC). A pick moves every tag of the selection,
  since a device is wired to one PLC. The tag boxes hold the tags without the name. When the part's tags are on
  different controllers the row says Mixed, and each field shows a picker of its own. Typing `Cell2::` in a box works
  too. A named controller's tag gets no suggestions from the program, which does not run it.
- **The Scene tree** names the controller on the rows off the default one
  ([program/controllerBadges.ts](../editor/program/controllerBadges.ts)): a group whose tagged parts all share one is
  named once, and a part inside is named only where it differs from its group. Its filter matches controller names,
  so typing Cell2 lists Cell2's parts.
- **Assign to Controller…** (the Edit menu, the palette and the Scene tree's right-click menu,
  `program/assignController.ts`) rewrites the name on every tag of the selection as one undo step, so a copied cell
  goes to another PLC in one step. A name the project does not list is added in the same step. An agent has
  `get_controllers` and `configure_controller` (`assign_parts`, `set_runs_on`, `run_instance`).
- **The PLC panel's organizer** has a node per controller, each owning its tasks and the instances on them, with "New
  Task on Cell2" ([plc/taskTree.ts](taskTree.ts) `groups`). The default controller's node also holds the code outside
  every POU and what concerns the whole table. The POUs follow, shared by every controller. A PLC outside the app is
  listed with no program. A controller a task names but the project does not list reads "not set up", since nothing
  runs it, and its Set up button opens Controller Properties, which offers to add it. With one controller there is one node, so adding another adds a sibling and moves nothing. **Task Properties** has a Controller choice, which moves the task with
  its instances. In **Program Properties** the Task list is grouped by controller, so picking a task picks the
  controller, with "Every step on Cell2" for an instance on no task.
- **The task that runs the code outside every POU stays on the default controller** (plc/controller.ts
  `plcOfTask`), whatever controller it names. That code is the default controller's own, so on another controller
  it would run nothing. The task tree, Play, Problems and export all follow this one rule, and the Problems dock says
  when a task's own controller is overruled. Task Properties does not offer the move.
- **Limits.**
  - Each controller keeps its own copy of the VAR_GLOBAL blocks. The watch table shows the default controller's
    copy, and a write or force to a global (an HMI's included) goes to the default controller only.
  - In a room, the controller list is one value, so two people adding or renaming controllers at the same moment
    keep only one of the two edits. The parts' tags merge part by part as always.
  - A rename keeps this computer's address for the controller under its new name. On a peer's computer, the
    address stays under the old name until it is entered again.
- **Export is per controller**, since each PLC takes a download of its own ([plc/controllerExport.ts](controllerExport.ts)).
  A controller's file holds its tasks and instances, the POUs they reach (by naming them, followed through calls),
  and every TYPE and VAR_GLOBAL block. The default controller's file also holds the code outside every POU. A POU no
  instance of that controller reaches is left out, and the receipt names it. Each controller node's menu has "Export
  Cell2's Program" as text and as PLCopen XML. Once a table names a second controller, the File menu exports the
  default controller's file and says where the others come from.

Proved by `npm run openplc-loop:cells` ([scripts/openplc-cells-loop.mjs](../../scripts/openplc-cells-loop.mjs)), which
runs a real OpenPLC as Cell2 beside the program here on the same addresses (CI: job `openplc-loop`), and
`editor/project/projectTestRunner.test.ts` for two simulated controllers in a project test.

## Analog: a REAL over two registers

Modbus registers are 16 bits, so a REAL (or a DINT) takes two, and the protocol does not say in which order they go.
Each device declares its own. This one puts the **low word first**, because that is what OpenPLC's Modbus master
reads: its plugin converts every 32-bit point with `use_big_endian=False`. A one-off probe against the real runtime
confirmed it (recorded at `modbusPointFor` in `src/core/io/externalIo.ts`): served 12.5 as a float32 pair, `Speed AT
%ID100 : REAL` computed `Speed * 2.0` and wrote back 25.0. The check that runs each time is `openplc-loop`'s "the
speeds it commanded arrived as REALs" (below).

So a double word travels: `%IDn` is the register PAIR `2n, 2n+1`, which is exactly the two words the same
double word covers in IEC memory. An overlap between a word and a double word is therefore a real
conflict. The wiring check reports it as an error before any link runs (it shows in the Problems dock and
`npm run check-wiring`), and the link itself carries only the first of the two tags and lists the other as a
problem, rather than letting both fight over one register. When the simulator polls a register image
(a PLC that serves), a bit sits inside a register too, so a bit and a word on one register conflict the same way
there; the poll table reports that one. OpenPLC keeps bits and words in separate tables, so the wiring check
does not flag it everywhere. Bytes (`%IB`), 64-bit values (`%IL`) and memory (`%M`) do not travel.

`npm run openplc-loop` proves it end to end and BEHAVIOURALLY: a laser measures the box's distance into `%ID100`,
the PLC commands the belt's speed back through `%QD100`, and the belt has to creep from the moment the laser
measures a box within a metre (`CREEP_WITHIN_M` in `scripts/lib/conveyor-loop.mjs`). The PLC must stop the belt
within 500 ms of the eye (`MAX_REACTION_MS`), and the box must come to rest within 0.15 m of where it does
in-process (`MAX_POSITION_DIFF_M`). Every speed the PLC commands must be one of the two the program writes, which a
mangled float would not be.

**A point the PLC has not polled yet reads zero.** Its first scan runs before its master's first poll, so
an analog input is 0 for a scan or two after start, and 0 looks like a plausible measurement. A latch
fed straight from one fires on that first scan and stays latched. This does not happen in-process (the
image is loaded before the first scan), so only a real PLC shows it. The openplc-loop program guards for it with
`BoxRange > 0.0`.

## Getting a scene onto I/O points: Assign I/O

A part's PLC tag holds either a program name (`Eye`) or an I/O point (`%IX100.0`), and only the second travels
to a controller outside the simulator. **Assign I/O** (right-click Top-level code in the PLC panel's organizer, the
PLC menu, or the command palette) moves a scene
from one to the other in a single edit ([`ioAssign.ts`](ioAssign.ts) plans and rewrites the program,
[`editor/program/ioAssign.ts`](../editor/program/ioAssign.ts) rewires the parts): each tag a part is wired to by name gets an
address, the program declares it there as a located variable (`Eye AT %IX100.0 : BOOL`), and every part wired
to that name is pointed at the address. It is **one undo step**, because a scene half-way through the change would
run a program driving names no part carries any more.

The addresses are deterministic, so the same scene assigns the same points on any machine: bits from `%IX0.0` /
`%QX0.0`, words from `%IW0` / `%QW0` and double words from `%ID50` / `%QD50`, skipping anything already taken, in
the program's declaration order and then the scene's. Bits and words start where OpenPLC's Editor (4.3) puts a new
remote device's first points (an IO group's points are numbered from `%IX0.0` / `%IW0` whatever its Modbus offset),
so a program assigned here runs on OpenPLC with the same addresses; the published guide at `/guides/modbus/` follows
exactly that, and `e2e/guide-modbus.mjs` clicks it through the real Editor. A scene already assigned under the
`%IX100.0` / `%IW100` / `%ID100` base (OpenPLC v3's slave-device base, which the v4 Editor does not use) keeps its
addresses, and Assign I/O fills in around them. A part publishes its value, so it is the PLC's **input** (`%I`); a
part driven by the PLC reads its **output** (`%Q`). A BOOL takes a bit, a whole number a word and a REAL a double
word; the double words start at register 100, so a hundred words fit below them without aliasing. (OpenPLC's Editor
cannot map a REAL across two registers at all; the guide says so.) That is for a PLC that polls; with "The simulator
polls the PLC" chosen, points are packed from the PLC's server device instead (the client section above).

**Export I/O List** writes the points this scene serves, as `Tag,Address,Type,Direction,Modbus
point,Device`. It is the document whoever wires the panel works from, with the part and parameter on each
point named in the last column. It lists POINTS, so a part still wired to a program NAME is not a row (Assign
I/O is what gives it one), and `Tag` is blank where the program declares nothing at that address: the address
is what travels, the name is a courtesy to the reader. **Import reads its own output unchanged**, which is
pinned by a test rather than assumed.

**Import I/O List** is the same edit with the addresses given rather than chosen: a CSV of tag names against
addresses (the list a controls engineer already has), in any column order, comma, semicolon or tab separated.
A row is refused, with its line number, rather than applied when its address is malformed, is memory (`%M`) or
64-bit, contradicts the part's direction, does not fit the declared type, collides with another row, or names
a tag neither the program nor the scene uses. The program keeps its names either way: the name stays the
point's symbol, which is what the Inspector shows beside the address and what the export carries.

What neither command touches: a PROGRAM's inputs and outputs (`Main.Run`: IEC cannot locate one), a constant,
and anything that cannot travel
(an array, a string, a byte or a 64-bit value). Each is reported by name with the reason instead of being
changed.

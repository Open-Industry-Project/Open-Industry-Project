# Simulation clock

The [Rust runtime](../engine/runtime/src/lib.rs) schedules Play independently of drawing.
The browser runs it as Wasm in a Web Worker. The [Windows desktop app](native-desktop.md)
uses native Rust in the simulation process. The runtime reads elapsed monotonic
time and chooses how many fixed steps are due.

The runtime accounts for fractional steps and time spent solving when
setting the next deadline. A fast run groups steps into batches of roughly
8 ms. Both browser workers round the remaining delay up to a whole
millisecond. Rounding down can wake the worker before a step is due and
leave it waiting for another timer.

In a [linked browser run](../src/sim/webWorld.ts) the editor's frames
also supply the viewport's poses. At up to 60 steps per real second
(`simHz × speed`), the [session](../engine/world/src/session.rs) publishes
the latest pose after each batch that advances the world. At 60 Hz, a
timer just 1 ms late can leave less than 16 ms between two completed steps.
Both poses still reach the editor. Faster runs space ordinary editor frames
at least 16 ms apart. The [desktop worker](../apps/native/headless/src/worker.rs)
waits for a command or the next deadline. It sends motion independently
through the [native ring](factory-world.md) and ordinarily spaces editor
frames at least 50 ms apart. A new motion stream reaches the editor immediately.

Both browser workers [sample two refreshes](../src/sim/workerRefresh.ts)
about once per second when worker animation frames are available. At matching
rates the runtime can delay a wake to about one third of the way between
refreshes. A 59.95 Hz display drifts by one frame every 20 seconds relative
to a 60 Hz world, so a single sample at Play would soon leave two poses in
one display interval and none in the next. The runtime ignores stale samples.

Some systems deliver even short timers in 15.6 ms increments. When a
timer is over 4 ms late, both the linked worker and the
[script worker](../src/sim/worker.ts) listen for matching refreshes for
eight seconds before trying the timer alone again. A refresh can wake
the worker first. An independent timer stays armed a quarter of a step
beyond the expected refresh so Play continues if drawing stops. Commands
and live trace deadlines can still wake the linked worker earlier.
Either wake checks elapsed time. A refresh never grants a physics step.

**Physics and the PLC share simulation time.** Each completed step represents
`1 / simHz` seconds. The [PLC scheduler](../engine/runtime/src/plc.rs) tracks
releases separately for each controller. Changing the speed multiplier changes
how often the runtime steps. Each step still covers the same interval.

## When a PLC sees an input

1. On a new world, parts run once before the PLC clock starts. A normally closed
   input can publish its healthy value before the program first reads it.
2. At each subsequent step boundary, [PlcHost](../src/sim/plcHost.ts) latches
   the previous step's part signals and advances the controller clock by one
   fixed interval. Periodic scans due within that interval read the same device
   inputs. Event and step tasks are sampled at the boundary.
3. Parts read the resulting outputs when they next run. Outputs hold between
   scans. At 60 Hz, a 10 ms period gives one or two scans per interval. A
   50 ms period gives one scan every three intervals.

In the browser, a single default controller can run on a
[dedicated PLC worker](../src/sim/plcThread.ts) when shared memory is available.
Once parts finish writing tags, the simulation worker can request the next
scans while physics advances. It waits for the result before the next step.
This is why nothing later in a step may change a part's tags. Multiple
controllers and the native Windows simulation run the built-in PLC on the
simulation thread. The [I/O rules](../src/plc/DEVICE-IO.md) are the same.

The [project test runner](../src/sim/projectTestRunner.ts) and input replay
use the same [fixed step](unified-engine.md#one-fixed-step) without waiting
for wall time. [Project tests](project-tests.md) schedule inputs and observe
outputs by step, so the display rate cannot change which scans a test sees.

## Fixed steps and publication

Rust counts completed steps, applies the speed multiplier and discards excess backlog.
While paused it processes count and time targets in arrival order, yielding after
about 40 ms of manual stepping. A burst publishes one frame before answering the
completed requests. Each reply carries its own count and the frame's simulation
time. A pause breakpoint finishes the triggering step, pauses the run and interrupts
later requests. A paused edit can publish without advancing time.

| Event | Result |
|---|---|
| Tab hidden (no window of the app on screen) | Worker paused, so no steps and no scans. |
| Slow render frame | The worker can keep stepping while the display catches up. |
| 144 Hz display with a 60 Hz simulation | The viewport can refresh between steps. Watch shows the latest published values. |
| Refocus | The runtime resets elapsed time and fractional credit on resume. Hidden time produces no physics or scan burst. |
| Step (while paused) | One fixed step with the same scan timing as Play. |
| Worker overload (heavy scene and heavy program) | The step loop sheds wall-clock backlog. Physics and control logic slow down as one unit. |

The visibility pause (`EditorController.onAppOnScreen`) saves CPU and stops a
hidden tab spawning boxes. A popped-out PLC panel counts as a visible window
even if it completely covers the editor. The panel polls values from a visible
window to avoid timer throttling (see [`setIntervalOnScreen`](../src/editor/dialogHost.ts)).

## The speed ladder: 0.5x to 8x

The toolbar's speed button cycles `0.5, 1, 2, 4, 8` (Shift+click steps back).
At 8x a 60 Hz world needs 480 steps per real second. If the worker cannot
keep up, it discards excess wall-clock backlog. Physics and control logic
slow down together.

[`SimClient.clock`](../src/sim/simClockRate.ts) measures simulation seconds per
real second over 500 ms windows. After three windows it compares an exponential
moving average with the requested speed. Below 85% the button turns amber and
shows the achieved rate rounded to 0.1. The warning clears above 95%.
For a full shift at maximum throughput, use [`test-project`](project-tests.md).

## Step rate: 60 to 1000 Hz, set per project

The earliest a sensor edge on step N can move an actuator is step N+1, or
16.7 ms at 60 Hz. A slower task may take longer to respond. A shorter scan
can improve timer resolution, but parts still report inputs once per step.
At 2 m/s and 60 Hz a product travels about 3.3 cm between samples.

Set the rate in the Inspector with nothing selected. A [project](projects.md)
stores `simHz` alongside the program and scan time. A standalone scene stores
it at the top level. [`toSimRate`](../src/core/types/base.ts) clamps the rate
to whole numbers from 60 (the default) to 1000 Hz.

- **The world** uses `SimWorld.hz` for physics, each behavior's `ctx.dt`,
  kinematic moves and `simTime = stepCount / hz`. A change applies on the next run.
- **The runtime's catch-up cap** allows about 50 ms of wall time, with a minimum of three steps
  (`max(3, ceil(3 * timeScale * hz / 60))`). At 240 Hz one late wakeup can already owe three steps.
- **The project test runner** reads the project's `simHz` in [`prepareScene`](../src/sim/projectRuntime.ts).
  A test stepping at another rate than Play would validate a different machine.

**60 Hz is the floor.** Longer steps delay the PLC's response and let fast cargo travel
further between contact checks. The [pallet load tests](../src/sim/palletLoad.test.ts)
exercise the [contact solver](physics-migration.md) with 1,500 kg of cases at
60, 75, 144 and 1000 Hz. At 60 Hz they also vary the starting position, test
heavier loads and check that removing the roller deck makes the pallet fall.

The [empty pallet test](../src/sim/palletStack.test.ts) starts eight level pallets 2 mm apart.
At every step it measures each outer runner corner against the deck below it or the floor.
Overlap must stay below 0.5 mm for all six footprints at 60, 120 and 240 Hz. Checking the
first impact matters because a stack can recover from a missed contact before it settles.
At 60 Hz every gap must also stay within 1.5 mm of zero from the first second through the tenth.

**1000 Hz is the ceiling.** A 1 ms step matches the shortest period in the
[editor's scan time field](../src/editor/program/stProgram.ts). Configured tasks
can use shorter intervals. The [scan limit](../src/plc/scanSettings.ts) allows
up to 64 periodic releases per task per step.

Before changing either bound, run the [physics and PLC tests](../src/sim/simRate.test.ts)
and the [demo acceptance tests](../src/editor/demo/demoAcceptance.ts) at each rate.

## Multi-user rooms

[Collaborative editing](collab.md) synchronizes the design. Each participant
runs an independent simulation with its own clock and inputs. Use
[Live share](live-share.md) to watch another participant's run.

# Runtime factory and retained presentation

The [Rust world](../engine/world/src/lib.rs) owns a supported run. The
[desktop worker](../apps/native/headless/src/worker.rs),
[linked browser worker](unified-engine.md#browser-worker-selection) and
[headless CLI](native-world.md) use the same world. Each step consumes commands, advances machines and contacts,
and exposes solved poses and sensor observations. PLC scans keep their existing
order relative to machine outputs and physics. Neither the display clock nor
the camera participates in a step. Review constructs its own samples.

React edits a project. [Rust](../engine/world/src/scene.rs) binds the authored
IDs, parameters and library definitions to a runtime plan. The editor also
prepares a retained scene. OIP Script remains
the first choice for part logic. The [script worker](../src/sim/worker.ts)
supports JavaScript callbacks and plans outside the standalone compiler.
The [session](../engine/world/src/session.rs) publishes poses to the native
motion ring on desktop or the editor frame in the browser.

## What the consumers share

| Information | Retained representation and consumers | Invalidation |
| --- | --- | --- |
| Part identity and component state | One part table. Ordered row lists select machines, rigs, moving links and beams. Large optional components are allocated only where present. | Structural contact edits rebind the lists. A passive sensor still runs. |
| Guided relationships | The loader resolves authored IDs once through a borrowed index. Belts, eyes, actuators and controls retain numeric rows. | Rebuild on a new plan. Execution follows declaration order. |
| Poses and membership | The contact solver samples products and local attachments in layout order. Cargo, sensors and fallen-load checks consume the same packed rows and change list. | A layout revision forces a full pass, even on an equal-count replacement. A consumer missing an intermediate sample also takes the full pass. |
| Sensor bounds | The query grid consumes solved product rows. Geometry and maximum candidate radius are cached by layout. Rays, pieces, soft surfaces and zones keep their own exact tests. | Changed rows update the grid. Rebuild geometry on changes of membership or shape. |
| Display bindings | The [motion publisher](../apps/native/src/world_motion.rs) exposes product poses, solved link ranges and beam results. The renderer retains mesh-local transforms, materials, draw slots and GPU allocations. | New memberships replace bindings. A speed or grip edge only cuts interpolation. |

The contact broadphase indexes collision shapes. The sensor grid indexes detectable
products. Culling uses visual mesh bounds and picking refines candidates against
render geometry. A pallet can have several product rows on one contact body,
and one product can have many draw slots. Sharing their transforms and change
information preserves these relationships. Reusing a single bounding box or
tree for all four would lose hidden collision pieces, selectable details or
sensor-specific shapes. See [motion ownership](world-motion.md) and
[scene preparation](native-loading.md).

The shared ring still publishes complete samples, so its write cost scales with
published rows. It holds 32 slots, up to 16,384 product poses, 4,096 links and
4,096 beams per slot. UI record comparison, drive tracking and structural
rebinding still walk tables. The [100,000-part measurement](factory-checkpoints.md)
exercises headless guided setup and a settled line. It does not demonstrate
interactive playback at that size.

### Editor publication cost

The publisher compares borrowed machine records with the previous editor
sample. It builds JSON only for columns that need inspection or replacement.
Drive edges accumulate between UI samples. The beam comparison uses layout
order and includes marks, even when the last mark clears. The editor still
receives ordinary patches against its last delivered snapshot.

The release probe runs 600 steps, requests an editor update every third step
and includes earlier stream handoffs. It times publication separately from
stepping, wire encoding and transport. These are medians of the p50 and p95
from three alternating pairs after warm-up. Fingerprints cover each editor
header and pose payload in order. They matched within each pair.

| Plan | Updates | p50 ms before / after | p95 ms before / after |
| --- | ---: | ---: | ---: |
| 1,000 parts and 200 moving loads | 201 | 3.401 / 0.326 | 5.193 / 2.488 |
| 1,000 parts, settled | 200 | 3.061 / 0.170 | 4.341 / 0.238 |
| Palletizer | 226 | 0.176 / 0.118 | 0.328 / 0.225 |

With an [exported plan](factory-checkpoints.md), run the probe from PowerShell.

```powershell
$env:OIP_PUBLICATION_PLAN = (Resolve-Path apps/native/target/factory-bench/production.world.json).Path
$env:OIP_BUILTIN_WORLD = (Resolve-Path apps/native/target/palletizer.world.json).Path
cargo test --manifest-path apps/native/Cargo.toml --release --locked -p oip-headless publication_cost -- --ignored --nocapture
```

## From a step to a present

1. The [writer](../apps/native/src/ring.rs) stamps each completed slot with the
   Windows performance counter, releases the slot, publishes its ID and signals
   an auto-reset event. Events can coalesce. The reader validates the generation
   under the slot lock. The solver skips a busy slot.
2. [Windows waits](../apps/native/src/wake.rs) combine commands, motion and a
   high-resolution deadline. Commands have priority. The simulation clock
   continues to issue fixed steps. The render deadline follows the current
   monitor, checked once a second while presenting, with a 60 Hz fallback.
   A motion update from the editor with an unchanged camera shares the next
   deadline with autonomous rendering. The renderer applies the edits at once
   and keeps the newest baseline for that draw. Camera changes, layout changes
   and picks still run immediately. After a camera move during Play, autonomous
   draws allow an extra quarter refresh for the next camera update. This keeps
   a late camera update from duplicating a draw made just before it.
   The surface uses mailbox presentation when available and FIFO otherwise.
   Stationary samples need no swap image when
   the camera, beams, rollers and belt textures are still.
3. [Playback](../apps/native/src/viewport/follow.rs) keeps the last editor
   baseline and two adjacent solved samples. It releases each borrowed slot
   before waiting for a swap image and checks for a newer sample after the wait.
   Position uses linear interpolation and orientation uses normalized shortest-arc
   interpolation. Link poses, lens mounts, roller angle and belt phase follow the
   visual clock. A redraw from an older editor baseline cannot reduce the
   interpolation fraction for a pair already shown. If the solver has started
   another stream, playback can reuse the last shown sample from the editor's
   stream until the editor supplies the new baseline. Hit distance, color and
   controller state stay discrete.
4. At refresh rates faster than publication, the viewport traverses one adjacent
   interval behind the solver. Near matching rates it advances the target by half
   a refresh to reduce latency. The blend clamps at the latest endpoint. A gap,
   duplicate time, reverse time, long stall or new stream breaks continuity.
   Births, removals, joins, manual moves, grip edges, edits, pauses and single
   steps cannot blend through the old state. The first update of a new stream
   goes directly to the editor even inside its normal 50 ms publication interval.
   When the camera is still and the native viewer is ready, the editor submits
   the new bindings on receipt. A busy viewer or moving camera picks them up
   on its next normal tick.
5. The renderer restores the editor baseline before sparse edits or a pick.
   Interpolated rows never go into the ring, contact engine, PLC, recorded inputs
   or checkpoints. Unmapped geometry, deformation and overlays still require
   editor submissions. Linear link interpolation approximates the path between
   solved poses. It does not solve new constraints.
6. The editor's follow camera places itself from the editor frame, which
   arrives about every 50 ms. Each draw names the followed bodies' rows and how
   many followed items the camera averages. Playback moves the editor's camera
   by the mean distance those rows travelled past the editor baseline, so a
   followed product stays still on screen between editor frames. Restoring the
   baseline returns the camera to the editor's. Screen-space overlays drawn by
   the editor keep the editor's camera until its next frame.

## Measuring presentation

The stats overlay counts WebGPU scene submissions or acknowledged native
presents per second. The editor rate counts animation callbacks, including
those that keep the previous image. The native count can advance several
times between callbacks. A retained view with no pending draw reads as idle.

Use a matched release build of the host and both workers. They share the ring
layout. From the repository root run the following commands.

```powershell
npm run native:build
node e2e/probes/native-coordination.mjs 53 10
node e2e/probes/native-coordination.mjs 53 10 --check-poses
node e2e/probes/native-coordination.mjs --production
node e2e/verify-native-editor.mjs
```

The bench-only [trace](../apps/native/src/viewport/timing.rs) records the return
of each Rust present, including autonomous frames. Acquisition, CPU encoding
and submission, and the present call are timed separately. GPU time comes from
the renderer's asynchronous samples. The [probe](../e2e/probes/native-timing.mjs)
uses consecutive present timestamps for frequency and nearest-rank percentiles.
It counts repeated IDs, forward gaps and reversals within a stream. Reusing a
source ID can produce a different interpolated image. The trace also records
the simulated time of the displayed pose after interpolation. The coordination
probe checks that this time never decreases across consecutive timed frames
during continuous Play, including at stream changes. The writer history covers
all live publications between drains, including warm-up. Both histories are
bounded at 8,192 entries. An overflow invalidates a measurement.

DXGI frame statistics can be unavailable for a composition surface. The probe
reports the observed refresh span separately when counters advance. A present
return is a submission milestone. Neither it nor a JavaScript acknowledgement
measures photons on the panel. Publication age is the time from the newest
source stamp to present return. Visual delay is the extra fraction of the
previous publication interval shown by interpolation.

### Palletizer, simulated seconds 53 through 63

Windows, Ryzen 7 PRO 8840HS, Radeon 780M, DX12, 1712 × 1006, production assets.
Each row is a separate ten-second run. System CPU load varied between runs.

| Scheduling | System CPU | Presents/s | Interval p95 / p99 ms | Acquire p95 ms | CPU / GPU mean ms | Skipped / repeated / stale | Age / visual delay mean ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Polling | 25% | 46.62 | 51.47 / 67.16 | 4.74 | 1.55 / 7.42 | 100 / 17 / 5 | 17.19 / 0 |
| Event and timer | 73% | 55.27 | 18.77 / 66.36 | 15.15 | 1.87 / 8.26 | 65 / 65 / 7 | 24.33 / 0 |
| Display pacing and interpolation | 24% | 53.01 | 33.47 / 67.19 | 13.59 | 1.28 / 7.87 | 5 / 5 / 1 | 6.76 / 2.82 |
| Immediate stream handoff | 30% | 59.83 | 17.72 / 18.94 | 14.31 | 1.41 / 7.90 | 7 / 12 / 0 | 11.40 / 2.36 |
| With stationary precheck | 17% | 60.06 | 18.25 / 19.33 | 13.40 | 1.37 / 7.89 | 0 / 4 / 0 | 14.76 / 0.02 |
| Release with retained editor records | 17% | 59.97 | 18.21 / 19.56 | 0.34 | 1.19 / 7.97 | 0 / 2 / 0 | 8.98 / 0.51 |

Observed publication periods at p95 fell from 30.69 to about 17.2 ms after
the timer change. In the paced run, 27 of 29 intervals longer than 25 ms crossed
a stream change. A drive ramp repeatedly stopped independent playback until
the next editor update. Immediate handoff removed that delay at the cost of
more UI updates on ramps. In that run DXGI returned 33 distinct observations
spanning 166 presents and 167 refreshes at 59.95 Hz. Of 600 presents, 219
interpolated. Visual delay at p95 was 7.77 ms. The stationary-precheck run
only needed two interpolated frames. Relative clock phase matters. Physical
120 and 144 Hz panels remain unmeasured. Unit tests exercise those cadences
and 60 Hz against a different solver frequency.

In the release run 447 of 601 presents were autonomous, 176 interpolated
and the p95 interpolation delay was 2.50 ms. DXGI statistics were unavailable
for this run. The short paired editor Play window and the ten-second motion
probe sample different parts of the cycle.

### Production with a controller

The [production probe](../e2e/probes/native-coordination.mjs) loaded 500 conveyor
beds, 500 eyes, 200 boxes and a 10 ms PLC program. Switching from the palletizer,
framing the line, settling assets and waiting for the host took 1,048 ms. From
2 to 12 simulated seconds, all 200 boxes travelled over four metres. Rust
executed 600 steps and 1,000 PLC scans in 10.007 wall seconds. System CPU was 20%.

The viewport presented 600 times at 59.96 Hz, including 518 autonomous frames
and 203 interpolated frames. No IDs repeated, skipped or reversed. Frame intervals
were 17.30 / 18.06 ms at p95 / p99. Mean render CPU time was 1.18 ms and 82 GPU
samples averaged 12.09 ms. Acquire and present p95 were 13.84 and 0.25 ms.
Mean publication age was 10.76 ms. Additional interpolation delay averaged
0.36 ms with a p95 of 1.23 ms. DXGI covered only 21 refreshes. This is one
live run. The [paired headless comparison](factory-checkpoints.md) isolates
simulation throughput on the same line.

The release build with retained editor records repeated the ten-second test
at 59.87 Hz. All 200 loads moved and all 1,000 PLC scans ran in Rust.
Frame intervals were 17.07 / 18.59 ms at p95 / p99, with four skipped
IDs, three repeats and no reversals. Mean CPU / sampled GPU times were
1.07 / 11.90 ms. Average publication age was 13.70 ms and mean interpolation
delay was 0.095 ms. DXGI reported 546 presents across 547 refreshes at
59.96 Hz. The scene switch took 1,077 ms.

### Editor and scene switches

The [paired editor check](../e2e/verify-native-editor.mjs) measures camera
orbits separately from Play. These figures compare one run before the scheduling
and scene preparation changes with one after immediate handoff. Concurrent
builds, cache warmth and GPU load varied. Treat the differences as observations.
The [isolated compiler and upload probes](native-loading.md) control for repeated
geometry and byte output.

| Editor metric | Before | After |
| --- | ---: | ---: |
| Native / browser startup ms | 6,676 / 5,292 | 3,039 / 4,809 |
| 400 conveyors native / browser switch ms | 895 / 1,111 | 779 / 738 |
| 1,000-part reference native / browser switch ms | 2,185 / 2,041 | 1,166 / 1,026 |
| Reference pick / next frame p95 ms, native | 0.70 / 33.62 | 1.05 / 32.53 |
| Reference private / working set MiB, native process tree | 1,153 / 995 | 1,228 / 1,060 |

| Native orbit | Presents/s before / after | Interval p95 / p99 ms after | Mean CPU / GPU ms after | Pick / next frame p95 ms after |
| --- | ---: | ---: | ---: | ---: |
| Palletizer | 60.03 / 59.96 | 17.88 / 19.28 | 1.11 / 6.54 | 0.92 / 39.57 |
| 400 conveyors | 52.37 / 29.97 | 33.95 / 34.19 | 1.02 / 23.40 | 0.82 / 19.94 |
| 1,000-part reference | 59.96 / 59.96 | 17.22 / 17.38 | 0.79 / 8.21 | 1.05 / 32.53 |

The 400-conveyor orbit regressed. Sampled GPU time rose from 18.41 to 23.40 ms,
exceeding the 16.68 ms display interval in both runs. The browser orbit also
slowed from 40.81 to 36.93 Hz. The 1,000-part reference still took about 140 ms
longer to switch natively. Its reported GPU buffers and textures were unchanged
at 13 and 74 MiB. Process memory and pick latency need further profiling.
The editor timings measure pick to next application frame, with no external
input or display latency instrument.

In a repeat with the stationary precheck, the 400-conveyor orbit measured
56.37 Hz with a 16.50 ms GPU mean and 26.11 / 31.95 ms frame intervals at
p95 / p99. The browser reached 59.94 Hz. The earlier 29.97 Hz result was
not reproducible under the lighter GPU load. The reference switch took
1,428 ms natively and 819 ms in the browser. The loading gap persists.

Both hosts matched all 90 palletizer world and PLC checkpoints over 5,400 steps.
Selection, translate, undo, palette focus, zoom, resize and replay checks passed.
The shared and inline arm images matched byte for byte. For the paired renderer
comparison, the fraction of RGB channels differing by more than 10 was zero on all
three still scenes and 0.000313 in the running capture.

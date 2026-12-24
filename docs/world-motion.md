# How the viewport draws simulation motion

Play, the desktop shell and headless tests use the same simulation clock.
Drawing a frame, picking a part and skipping a draw must all leave the next
physics step and PLC sample unchanged.

## Ownership and lifetime

| Data | Owner | Lifetime |
| --- | --- | --- |
| Rigid position, orientation, velocities, support, impulses | Rust simulation | Until the next step or edit |
| Stable cargo ID, owner and load membership | [Cargo registry](../src/sim/cargoRegistry.ts) | A product can change body on grip, release or grouping |
| Rigid body IDs, seven-float sample, changed rows, position and quaternion columns | [Rust motion](../engine/motion/src/sample.rs) | Rows are valid for one ordered layout |
| World-space parcel vertices and triangle indices | [Rust shells](../engine/contact/src/parcel/surface.rs) | One surface sample until deformation, pose or membership changes |
| Retained frame and deltas | [Frame builder](../src/sim/frameBuild.ts), [cargo wire](../src/sim/cargoWire.ts), [part wire](../src/sim/frameWire.ts) | Immutable publication. A reader can hold a frame across later steps |
| Rig hierarchy, travel limits and overrides | [Pose compiler](../src/core/rig/rigPose.ts) | A plan per rig geometry, with parameters and commands sampled at execution |
| Link positions and orientations | [Rust kinematics](../engine/motion/src/rig.rs) | The physical step retains applied poses. The scene can also resolve them for authoring and seeks |
| Mesh, local attachment, material and draw slot | [Scene table](../src/render/scene/table.ts) | Rebind after growth, compaction or replacement |
| World matrices, picking pages, mesh trees and GPU buffers | [Rust renderer](../engine/renderer/src/lib.rs) | Persistent until the owning scene or device is released |

A body handle, cargo ID and GPU row answer different questions. A grip can
replace a physical body while selection follows the same product. A product can
own several draws. A mesh batch can move in memory while a recording still
refers to an older layout. Binding offsets associate each simulation row with a
range of draw slots and the fixed local transform of each attachment. The
renderer validates these ranges before accepting pose changes.

## Motion and clocks

1. The solver samples one pose per product in stable order. A joined load
   has one physical body and a chain of product rows. Moving it marks
   every member, including members separated by unrelated products. Rust
   composes each local offset at authoring precision before rounding to
   the published floats. An external motion sample takes precedence over
   the physical proxy for that tick. A mask distinguishes translation,
   rotation and purely horizontal travel. Grid, flow and sensor queries
   use the packed sample. Split columns are populated on demand. A reader
   that skips samples includes earlier changes in the result.
2. Synchronous [motion readers](../src/sim/motionReader.ts) can borrow Wasm
   columns until the next step or allocation that grows memory. Resolve both
   pointers before creating JS views. TypeScript consumers that can allocate
   in the solver keep a reusable copy of the packed rows. After sparse
   changes only the affected rows cross that boundary. The frame builder
   copies a changed column directly from Rust. A loose parcel uses the
   same pose rows as a rigid product. Its deformation has a separate
   lifetime. [Project checks](../src/sim/projectTestRunner.ts) can sample
   the motion columns synchronously at each step.
   In Rust, `Factory::sample_frame` borrows the packed motion rows and the
   parcel surface together. `sample_frame_with` accepts commanded product
   poses in the same read. `Renderer::body_snapshot` reads the packed slice
   directly. Each reader retains a cursor with its own revision and a shared
   reference to the ordered IDs. A repeated draw visits no rows. A missed
   change requires all positions, but only a change of orientation requires
   recomputing the bases. A fork with identical IDs refreshes every pose.
   A different ID order requires a new binding, even across manual edits.
3. The worker may simulate multiple steps before publication. The main thread
   can keep earlier frames, record them, replay a seek and run at a different
   frequency. In the isolated app, each changed column gets an immutable
   shared buffer. Stable columns retain their identity. A non-isolated host
   transfers owned buffers. No lock or GPU fence blocks the worker.
4. Only adjacent, original worker frames carry an applicable part patch.
   [Factory](../src/render/scene/factory.ts) routes it to the affected machines.
   Hand poses, live edits, new streams, skipped frames and seeks use complete
   state. Belts, driven nodes and gripper cups also advance on simulation time
   between commands. Each bank of rollers tracks one angle per independent
   drive. Rust keeps the packed angles in a small integer texture indexed by
   the material. A stopped clock leaves the roller phases unchanged.
5. [Cargo](../src/render/scene/cargo.ts) retains the latest pose columns and
   [merges rows](../src/render/scene/bodyPoses.ts) until a draw. A layout
   change preserves pending edits before slots can be reused. Adjacent
   worker frames match surviving bodies by product ID even if the compact
   row number changed. Before retiring an attachment, the view resolves
   its last matrix and drops the old row reference. A queued update calls
   for a complete new binding. Otherwise, when a layout changes, the view
   touches changed instances individually up to one fifth of the bodies
   for translation or one third when a rotation also changed. Above those
   counts it stages the new columns together. An editor query
   can resolve a matrix before the renderer flushes. A complete scene packet
   includes every staged pose and cancels redundant incremental uploads.
   A centered, axis-aligned attachment binds just three scale factors.
   An offset attachment keeps its rotated local displacement in double
   precision. After the initial rotation, a translation can update every
   piece without resending the quaternion or recomputing its basis.
   Finished [stretch film](../src/render/scene/film.ts) shares the rigid
   pallet's motion. When the sleeve changes size the editor updates that
   instance separately until the size and the sheet feeding it settle.
   This avoids resending the local matrices and orientations of every
   product as the wrapper raises or lowers its carriage.
6. The [simulation](../src/sim/rigKinematics.ts) resolves local rig poses
   using the authoring rules. Repeated actuators share local solutions.
   Rig roots have independent placement. An adjacent patch carries the
   solver's applied world poses in link order. The renderer retains the
   bind offsets and expands a changed link into all its draw matrices.
   Each pose has three coordinates and a quaternion in double precision.
   Native rendering can borrow the solved slice directly. In the editor the
   scene gathers only changed attachments. A second slice carries the
   scale and suction-cup compression of affected rows. This keeps visual
   compression out of collision tests. The editor resolves a matrix on
   demand for moving labels and authoring tools. Seeks
   and authoring can rebuild poses from commands without a running solver.
7. [Rust attachments](../engine/renderer/src/body_poses.rs) consume the
   same position and rotation slices as the simulation. Centered translations
   can omit orientation. Small updates use queue writes. Large translations
   use [GPU scatter](../engine/renderer/src/scatter.wgsl) with one row ID
   and three float words. A pending appearance edit requires the full row.
   WebGL coalesces nearby rows and uses buffer writes. Both paths update CPU
   picking data before drawing.
8. A loose parcel supplies world-space shell vertices. It has no rigid draw
   attachment. The solver computes the ordered world surface on first
   use. [Photo-eyes](../engine/contact/src/sensing/shells.rs) read the
   same rounded positions as the renderer, including deformation that
   leaves the centre still. A retained publication owns one contiguous
   copy with a view per shell. The worker transfers it once. Hashing
   and replay read only the requested ranges. [Shell updates](../engine/renderer/src/picking/shells.rs)
   derive normals and bounds in Rust. Adjacent draws share writes. Queries
   refit detailed triangle clusters only when a ray reaches that mesh.
   The editor retains positions for bounds, selection and scene repacking.
   Between editor frames the desktop app moves the film by its body's
   displayed travel ([follow.rs](../apps/native/src/viewport/follow.rs)).
   Its shape changes only with an editor frame.

## Presentation

[The view loop](../src/render/wgpu/session.ts) advances input, camera
motion, authoring and simulation display even when the current image can
stay on screen. The Rust viewer compares the exact camera words and
culling mode with its last presentation. A scene upload, material change,
pose, highlight, overlay, light or resize invalidates the image.
Offscreen captures and headset frames still draw explicitly.
Pending WebGL reads poll the device on a later browser task, even if a
paused scene never submits another draw. The device stays idle between
reads.

### Conveyor motion

A frame carries the current speed and the [motion](../src/core/frame.ts)
at the start of the command. The simulation saves signed travel, total
distance and direction when the speed changes. At 60 Hz the first 180
steps in the moving-carton check cover 2.4525 m. Multiplying the final
speed of 0.85 m/s by the full three seconds would add 97.5 mm of belt
movement. A reversal between frames can change travel even when the
speed is the same in both frames. A separate record preserves that change
through worker patches, a live link and a recording.

The recording preserves the full speed value. Rounding 1/3 m/s to four
decimal places would shift the fabric by 33 mm after 1,000 seconds.
[Playback](../src/core/live/livePlayback.ts) applies each command at its
simulation time. If a recording skipped intermediate changes, it
interpolates signed travel and total distance up to the last known
command. The exact path between those samples is unknown.

Roller banks derive their angle from signed travel and simulation time
when the renderer reads them. A reversal mirrors the belt pattern, so the
[fabric shader inputs](../src/render/scene/fabric.ts) use total distance.
Both use the centre radius to convert angular velocity on curves.
The shader clock wraps every 16 seconds. The viewport calculates each
strip's UV origin at the command time or the start of that clock period,
whichever is later. This keeps rounding independent of the frames the
viewport receives. A machine with only these strips can skip CPU updates
between command changes and clock wraps. A rate outside the packed range,
an independent drive or a recording without motion data still uses frame
updates.

A 93-second headless test at both 60 and 120 Hz changed the setpoint,
reversed the belt and stopped it periodically. With gaps of up to a third
of a second, all 1,123 sampled frames had the same packed offsets as a
renderer that received every step. The live stream and 600 random seeks to recorded
frames matched too. The largest difference from integrating the speed
at every step was less than 0.25 mm on the one-metre repeat.

The material table tracks the number of strips with nonzero rates. A
change of time with any such strip requests another draw. Updating the
speed also updates the count. Growth and layout replacement rebuild
the count with the other tables.

`frames` counts view updates. `submittedFrames` counts actual canvas images.
The timestamp reader advances only for new submissions. The load meter
weights the measured GPU cost by the fraction of updates that drew.
This keeps an idle image from being charged the cost of the last render.

## Work driven by changes

- Conveyor commands and their per-slot write flags live in the physics
  heap. A scene allocates the table when the first drive registers. Rebinding
  a view after heap growth keeps the pending writes. A body coasting across
  a seam depends on both drive slots.
  A reversal, a moved stop, a grip or a live edit can end coasting.
  If the solver translated every moving body along a conveyor, its speed
  bound can serve the next step. The collision tree reserves up to eight
  steps of travel, capped at 15 cm per axis. A body that leaves this bound
  updates the tree immediately. Precise queries still use its current pose.
- The [sensor table](../src/sim/nativeSensors.ts) keeps beam origins and
  directions in the same allocation as their results. Only the beams of
  a moving machine need new origins or directions. A heap resize requires
  a fresh view. Registered beams use the solver's pose sample and grid.
  The grid consumes changed product rows in place, including joined loads
  and mixed motion. A stationary beam can keep its
  reading until the hit identity, distance, colour or marks change.
- The [flow tracker](../src/core/flow/flowFacts.ts) can advance a stationary
  queue by its next deadline. It keeps the sampling phase for support
  history, reads contacts when each stall starts and processes beam
  changes each tick. Speed changes, holds and layout edits invalidate the
  schedule. For level travel without rotation the previous height and tilt
  remain valid. Obstacle queries skip the known supporting deck and other
  tracked products before testing nearby machine geometry.
  [Project probes](../src/core/project/projectProbe.ts) use
  cargo changes to update counters while preserving swept crossings.
- [Driven links and held loads](../src/sim/drivenContacts.ts) use the
  [physics tree](../engine/contact/src/driven.rs) to detect an intrusion
  even when neither participant receives impulses. A binding identifies
  the machine, deck and link. The worker submits the moved bodies together.
  Rust filters out the driving machine and permitted deck crossings before
  querying the exact shapes. It reuses depth only for the same two shapes
  and identical relative pose bits within that query. The first observation
  of a body establishes a pose. A later move more than 5 mm into an
  obstacle can produce a flow event. Live edits replace the bindings and
  a recycled slot cannot inherit the previous body's history.

## Where sharing helps

The Rust crates share one workspace and motion representation. The browser
loads separate simulation and graphics modules on demand. Sharing a mutable
heap across independent simulation and presentation clocks would still
require ownership, versioning and retention of old samples.
A borrowed view can detach on heap growth. Frame retention is explicit and
the headless build has no renderer dependency.

The renderer indexes renderable triangles and per-instance visibility. The
physics index uses swept collision shapes, simplified guards and compound
pallet pieces. A photo-eye and the renderer can read identical deformed
vertices. Their spatial queries still have different geometry and freshness
requirements. Matching them through identities and transforms preserves
hidden colliders, selection-only volumes and live editing.

## Transform preparation

The native motion comparison measures the renderer's CPU work after the
world sample is ready. It excludes picking and GPU submission. The baseline
composes a matrix from every selected pose. The current reader uses the
revision and rotation history in the packed sample. Values are medians of
five alternating runs, each with 60 warmup steps and 320 measured steps.
The input has 10,000 bodies and one mesh per body unless indicated. Both
paths updated the same number of draw slots.

| Motion | Full composition µs | Current reader µs |
| --- | ---: | ---: |
| Translate every body | 285.6 | 52.4 |
| Translate and rotate every body | 216.9 | 205.9 |
| Translate one body in 64 | 4.7 | 1.1 |
| Same sparse motion, draw every second sample | 265.4 | 40.9 |
| Translate every body with two meshes, one offset | 491.4 | 138.2 |

A centered scale binding needs 24 bytes of local transform data per slot.
A general affine matrix needs 128 bytes. The first complete draw still
requires all orientations. These numbers describe the native consumer.
Browser timings also include creating immutable snapshots and copying
selected columns between the worker and renderer.

### Joined cargo

The comparison uses 1,536 cartons. In the joined cases, 96 loads each
carry 16 cartons. The interleaved layout alternates loads in product order.
The sparse case moves one load per tick. Each timed interval starts after
placing the bodies and includes a pose sample, sensor grid update, borrowed
motion read and retained shared frame. It excludes the physics step.
The timings are medians of seven means after 60 warmup and 350 measured
ticks, alternating the implementations within each tick.

| Layout | Separate expansion, µs | Product rows in Rust, µs |
| --- | ---: | ---: |
| Grouped | 129.6 | 103.9 |
| Interleaved | 330.1 | 164.1 |
| One moving load | 67.6 | 57.1 |
| All loose | 120.1 | 105.9 |

All product IDs, position and orientation bytes, grid query results and
retained frame checks matched. This comparison held the Wasm stack size
fixed. The new instance grew by three more 64 KiB pages during the grouped
case. This includes allocator capacity. A joined product needs seven
double-precision values for its local offset. Loose products have no
offset allocation.

### Changes in the cargo list

A paired WebGPU test timed cargo application and flushing to the renderer.
Each sixth frame removed the first carton and added one at the tail while
the line moved. The median time for those frames fell from 1.57 to 0.35 ms
for 2,500 cartons across 11 paired runs, and from 11.52 to 3.64 ms for
10,000 across seven. When one carton in 128 moved and the list changed
every frame, the corresponding figures were 0.23 to 0.18 ms and 1.94 to
1.36 ms. The comparison excludes simulation and drawing. A steady list of
2,500 moving cartons took about 0.03 ms on both paths.

### Wrapping a pallet

Growing a film sleeve changes its local transform. Rebinding all cargo
also resends the poses of more than a thousand stationary objects in the
palletizer. Updating the growing sleeve as a separate row reduced full
cargo bindings from 280 to 5 in 304 WebGPU updates and from 281 to 5
in 306 WebGL updates.

The comparison recorded cargo from 16 to 26.4 seconds of the demo at
twice normal speed. Each backend replayed its own recording with both
implementations in the same tab. The table gives medians of nine pairs
in alternating order, excluding six warmup updates per replay. Two
extra WebGL pairs exceeded 60% host CPU and were repeated.

| Backend | Apply and flush before | Separate sleeve | Bytes before | Bytes after |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 0.594 ms | 0.047 ms | 167,877 | 3,837 |
| WebGL | 0.793 ms | 0.063 ms | 167,372 | 3,806 |

These times cover cargo application and flushing per update, excluding
simulation and drawing. Bytes count the typed arrays sent to the Rust
renderer for binding and motion. The check compared every update and
replayed again flushing only every third update. The renderer state
matched at all 414 WebGPU and 416 WebGL checks. On each backend all 16
pick rays and 2,083,200 sampled pixels matched exactly.

### Articulated machines

The pose comparison uses 400 recorded steps for each scene. Each trial
resolves all links, including decorative links. Median time per step in
seven alternating runs includes the browser kernel's memory transfers.
The TypeScript resolver and the Rust kernel produced the same doubles,
including signed zero, for 9,802,800 recorded and 4,922,400 randomized
values.

| Scene | TypeScript µs | Rust Wasm µs |
| --- | ---: | ---: |
| 64 independently driven six-axis robots | 225.0 | 108.9 |
| 64 robots with vacuum grippers | 230.5 | 106.5 |
| Palletizer | 217.0 | 178.3 |

Actual Play work depends on how many links move. A machine with no
colliders, emitters or active grippers can wait until display time to
resolve poses. A physical rig sends the links it already solved. A stopped
actuator keeps its last command. As a result, multiplying those per-link
savings by every machine on a line would overstate the gain.

### Recorded machine poses

The [encoder](../src/core/live/liveFrameWire.ts) stores joint values,
mobile bases and link overrides to seven decimal places in local
recordings and exported clips. The same fields use four places for live
sharing. Rounding a joint moves every downstream link. A 0.00005 radian
error shifts a point two metres from the pivot by about 0.1 mm. That is
enough to change an edge pixel in a close view of a warning plate.

Both encoders compare finite numbers directly and keep a serialized copy
of compound values. A change to a moving axis costs about three extra
bytes at the higher precision. Unchanged joints need no delta. Both forms
use the same decoder. Seeking through an older recording preserves the
precision available in that recording.

A six-second run of the PLC-driven robot in the floor test recorded
181 pauses, the first at 1/60 second and the rest at multiples of 1/30
second. Waiting for the recording worker at each pause kept both runs on
the same schedule. The largest absolute error across 1,267 joint values
fell from 0.00004962 to 0.00000004924. Packet data grew from 15,464 to
15,894 bytes. A clip from 1.4 to 5.7 seconds grew from 10,633 to 10,869
bytes. During normal Play the recorder samples less often and can skip
intermediate frames when the encoder is busy.

### Applying machine commands

The [factory](../src/render/scene/factory.ts) tags each addressed machine
with the current delivery number. A machine receives one update even
when a frame includes commands, indicator changes and a new base pose.
The scene keeps one queue entry per moved link until the next upload.
Detaching the final mesh removes that entry. Repacking publishes the
latest transforms and clears the queue. When a worker record replaces
every value in the original key order, the [reader](../src/sim/frameWire.ts)
can retain the received record directly.

A paired Chromium comparison replayed 160 consecutive frames of each
machine workload. It alternated the current and prior command dispatch
and link queues in the same tab, with four warmup pairs and 17 measured
pairs. All commands and typed data at the graphics boundary matched,
including the order of sparse rows. The comparison ends before the GPU
upload. Both versions used the same joint limit calculation.

| Scene | Median paired change in CPU time | Faster pairs |
| --- | ---: | ---: |
| 256 synchronized stops | −12.2% | 15 of 17 |
| 64 independently driven robots | −12.5% | 15 of 17 |
| 64 robots with grippers | −5.0% | 9 of 17 |

The gripper result is inconclusive. Measured separately in Node, decoding
a complete ordered 256-part patch fell from 15.1 to 0.9 µs. Updating two
of those parts cost about 7.9 µs in both versions. Partial records need
a new snapshot so an earlier publication stays valid.

The [catalog](../src/editor/controller/catalogPlace.ts) prepares unused
models in idle slices. Play suspends this background work. Pause and Stop
resume at the next part. Hover and placement can still load a model
during a run.

### Interference checks

The stress scene adds a six-axis robot and a carton to a grid of 256
cycling stops. This exercises the contact world and its flow queries.
The packed layout deliberately overlaps equipment. A comparison ran two
worlds in one process, alternating their order each tick, with 60 warmup
ticks and three runs of 320 measured ticks per layout. Times are medians
of the three means. Each tick included the PLC, physics, flow and frame
preparation. The complete ordered overlap and flow records matched, as
did the sampled world and PLC hashes.

| Stop layout | Separate JS grid, ms/tick | Physics tree, ms/tick | p99 before / after, ms |
| --- | ---: | ---: | ---: |
| Packed, 0.55 by 1.4 m | 15.789 | 4.059 | 27.80 / 8.87 |
| Three times the spacing | 2.383 | 1.926 | 5.88 / 4.59 |
| Offset and rotated independently | 8.330 | 5.624 | 14.62 / 10.04 |

This change mainly helps machines with many moving solids. In two paired
90-second palletizer runs, average flow processing rose by about two
microseconds per tick. The results matched across all 10,800 ticks.

### Visibility of repeated equipment

The [picking index](../engine/renderer/src/picking/sections.rs) fits
a box and a cylinder around each repeated fitting. Both enclose the full
mesh. For each direction of projection, the tighter bound applies.
The [compute pass](../engine/renderer/src/indirect.wgsl) rejects an instance
when its projected extent cannot cover a raster sample. The full geometry
remains available for picking. The GPU tests compare the resulting pixels
with an uncropped draw, including rotated and subpixel geometry.

To isolate this change, two WebGPU pipelines alternated in blocks of 16
frames in the same running scene. Both used the same scene data, hardware
and roller end tests. The table gives the median of the block medians and
the number of faster paired blocks. These GPU timestamps exclude CPU
preparation and queue writes.

| Scene | Triangles before / after, millions | GPU before / after, ms | Faster pairs |
| --- | ---: | ---: | ---: |
| Production line | 14.51 / 11.78 | 17.09 / 15.26 | 29 of 29 |
| Accumulating line | 14.51 / 11.78 | 13.71 / 11.72 | 21 of 24 |
| Mixed parcel line | 7.57 / 7.18 | 27.52 / 26.89 | 11 of 16 |

A second paired comparison tightened the cylinder test using the local
box. The production and accumulating lines each went from 11.78 to 11.27
million triangles per frame. The three runs had median paired GPU time
reductions of 1.7%, 0.9% and 0.7%, with 28 of 41 blocks faster in total.
The parcel line went from 7.18 to 7.03 million triangles, with 8 of 17
blocks faster and no clear timing gain. The box fits in an existing
instance record. It requires no additional upload.

### Roller end detail on WebGPU

The web and native compute paths can share a smaller index buffer for
repeated opaque rollers with profiled ends. At scene upload, the renderer
checks the shape of the rings, the triangle order and the distance from
each inner vertex to its replacement chord. A mismatch keeps the original
mesh. For an end with a projected radius below 1.25 pixels in both axes,
the GPU can draw one chord for three short arcs. The disk, the outer
strip and the edges against both retain all their vertices. The shadow
pass, picking and close views use the full profile. A deformation
invalidates the approximation.

On the 400-conveyor scene the additional indices and visible row ranges
used 0.14 MB. Across three alternating runs of 100 frames, median GPU
time fell from 13.83 to 11.28 ms at floor level, from 17.39 to 14.97 ms
inside the hall and from 13.86 to 12.11 ms looking down. Comparing the
three stills at 1120 x 752, at most 0.011% of color channels differed by
more than five levels. This measurement isolates the end geometry.

### Repeated materials on WebGL

In the [direct renderer](../engine/renderer/src/direct.rs) a batch of at
least 1,024 triangles can use a single 16-byte material uniform. A detailed
mesh can qualify with one instance. Draws with identical material words
on the same texture page share the binding within each pass. The comparison
uses the values that reach the fragment shader.
The vertex shader still applies the belt rate, roller rotation and UV
offset of each row. This avoids carrying flat integer attributes through
rasterization on large WebGL draws. The shadow and translucent passes
keep their own shaders. A material edit rechecks each affected batch
once. Mixed batches read each row separately until the values match
again.

In Chromium on a Radeon 780M, a paired test changed one hidden copy
per large batch to select the per-instance path. Restoring its material
selected the shared path without changing the geometry, view or visible
surfaces. Each pair alternated the order, warmed each mode with two
draws and measured five draws per mode with WebGL timer queries. The
table gives medians of the block medians for a paused 848 by 646 view.
These times exclude the edit, CPU submission and display scanout.

| Scene | GPU per-instance / shared, ms | Faster pairs | Uniform bytes |
| --- | ---: | ---: | ---: |
| Production line | 99.71 / 24.16 | 8 of 8 | 192 |
| Accumulation | 96.00 / 22.81 | 8 of 8 | 192 |
| Mixed parcels | 30.84 / 15.03 | 8 of 8 | 128 |
| Dense cargo | 14.01 / 11.51 | 8 of 8 | 32 |
| Robots | 20.13 / 13.36 | 8 of 8 | 160 |
| Robots with grippers | 17.20 / 11.38 | 8 of 8 | 160 |
| Palletizer | 12.93 / 12.42 | 41 of 56 | 64 |

The palletizer result includes three extra runs after a small regression
in the first eight pairs. The overview and two zoom levels across the ten
runs differed in 31 of 65,736,960 eight-bit channels. Every difference
was one level. Restoring the material reproduced the first overview
exactly in every run. The cost of flat attributes depends on the driver.
WebGPU retains the regular material path.

## Production Play measurements

These measurements use the production editor, WebGPU, Chromium 159 and a
Radeon 780M. The table gives medians of three 5.2-second samples in
different scene orders. A fourth run reached 100% host CPU and is excluded.
The highest load in the other three was 27%. A separate four-second run
with allocation sampling measured the JS allocation rate.

The production, accumulation and idle lines use 2,000 parts and 500 boxes.
The dense scene moves 2,500 cartons on 100 belts. The parcel scene combines
eight deformable parcels with 92 rigid cases. The articulation tests run
256 blade stops or 64 independently programmed robots.

Each time is in milliseconds. **Step** includes the solver. **Prepare** is
the worker cost per publication. **Send** is the time in `postMessage`.
**Apply** includes scene changes and flushing to the renderer. **Upload**
is CPU time in queue writes, including writes during drawing. Upload time
and bytes are per view update. These intervals overlap.

| Scene | Steps/s | Step | Solver | Prepare | Send | Apply | Upload | Bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Palletizer | 239.9 | 0.494 | 0.178 | 0.120 | 0.057 | 0.521 | 0.041 | 2652 |
| Production | 60.0 | 0.781 | 0.394 | 0.125 | 0.077 | 0.482 | 0.054 | 16167 |
| Accumulation | 60.0 | 0.195 | 0.010 | 0.047 | 0.054 | 0.328 | 0.041 | 8102 |
| Idle | 60.0 | 0.245 | 0.050 | 0.058 | 0.061 | 0.023 | 0.000 | 0 |
| Dense cartons | 60.0 | 0.950 | 0.595 | 0.169 | 0.063 | 0.178 | 0.045 | 39759 |
| Blade stops | 60.0 | 0.111 | 0.024 | 0.083 | 0.096 | 0.632 | 0.019 | 12304 |
| Mixed parcels | 60.0 | 1.791 | 1.554 | 0.091 | 0.059 | 0.383 | 0.073 | 49352 |
| Robots | 60.0 | 0.483 | 0.013 | 0.084 | 0.077 | 0.491 | 0.034 | 44331 |
| With grippers | 60.0 | 0.663 | 0.013 | 0.146 | 0.080 | 0.484 | 0.047 | 42679 |

The editor updated at 60.0 to 60.1 Hz throughout. **Draws/s** counts
new images. **Interval** is the 95th percentile between view updates.
**GPU** is time per drawn frame. Memory is in MiB except the sampled
JS allocations, in KiB per update. The GPU columns give tracked buffer
and texture sizes. A retained image has no GPU timestamp.

| Scene | Draws/s | Interval ms | Main thread | GPU ms | JS heap | Buffers | Textures | JS KiB/update |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Palletizer | 60.1 | 17.06 | 11.3% | 7.11 | 43.2 | 24.9 | 76.7 | 95.1 |
| Production | 57.2 | 17.38 | 11.2% | 12.74 | 257.8 | 33.8 | 60.7 | 54.4 |
| Accumulation | 59.8 | 17.00 | 8.1% | 11.95 | 262.9 | 33.8 | 60.7 | 18.9 |
| Idle | 0.0 | 17.08 | 3.9% | - | 263.3 | 33.8 | 60.7 | 10.1 |
| Dense cartons | 59.5 | 17.22 | 9.1% | 4.63 | 52.3 | 10.1 | 60.7 | 19.5 |
| Blade stops | 44.7 | 17.44 | 10.2% | 4.43 | 37.0 | 8.3 | 55.4 | 38.2 |
| Mixed parcels | 59.5 | 16.98 | 8.5% | 11.15 | 90.3 | 15.7 | 60.7 | 49.8 |
| Robots | 60.0 | 16.94 | 9.5% | 11.33 | 41.3 | 12.4 | 59.4 | 49.8 |
| With grippers | 55.8 | 17.51 | 9.9% | 11.78 | 45.3 | 12.4 | 59.4 | 53.0 |

On the idle line the worker continued scanning and stepping while the
renderer issued no draws or queue writes. On the parcel line the solver
accounted for 87% of step time. On the production line the largest
measured cost per image was drawing the factory. The
[floor measurements](floor-reflections.md#frame-cost) separate the
cost of reflections from the rest of that draw.

## Reproducing measurements

Run `npm run bench-world` on the same machine at the same power and display
settings. Use `WORLD_CASES=pallet,production,congested,idle,dense,blades,parcels,arms,grippers`
to include the idle case, `WORLD_WEBGL=1` for WebGL, `WORLD_MS` for the
sampling interval, `FACTORY_PARTS` for the network size and `WORLD_LABEL` for
the result label. The default run serves optimised assets in an isolated dev
server. Set `WORLD_DIST=dist` after `npm run build` to measure the production
editor, or use the directory of an archived production build. The output
records the build mode and the host CPU load during each sample.
Set `OIP_MAX_HOST_CPU=60` to repeat samples above 60% load in a fresh page.
The benchmark keeps rejected samples in `.bench-sim/world-contended.jsonl`.
It stops after ten minutes of contention in one scene. Without a limit
every sample is kept in the main log.
In PowerShell set each variable with `$env:WORLD_MS='6000'`.
The [benchmark](../e2e/bench-world.mjs) writes one record per case to
`.bench-sim/world.jsonl`. Use `WORLD_ALLOCATIONS=1` separately for sampled
allocation counts or `WORLD_PROFILE=1` to collect a main-thread CPU profile.

The benchmark uses Play in Chromium at 1440 by 900, waits for assets and
a running scene, and checks simulated steps and moving cargo or joint outputs.
The palletizer starts measurement after 16 simulated seconds at 120 Hz with
acceleration requested. The other workloads run at 60 Hz. Report actual
worker throughput separately from display frequency.

- Application and flush durations include all calls per view update.
  Report `submittedHz` separately to distinguish new images from retained ones.
  Nested calls such as cargo and shell uploads are included in those times.
- The worker's preparation timer covers the world sample and pending events.
  The separate send timer measures the call to `postMessage`. Delivery
  starts just before that call. It already includes the send. The
  sample omits the final send duration because the next message reports
  it. Cargo, link, changed-row and shell bytes are typed data per message.
  They exclude layout metadata and PLC records. Shared bytes describe
  new immutable storage and need no second copy in the receiver.
- GPU bytes count observed queue writes. Upload time is CPU time inside
  these calls. GPU pass timestamps measure rendering work. Submission latency
  ends at the draw call and excludes display scanout.
- Main-thread utilization is the change in Chromium task time divided by
  elapsed time. JS heap size is a snapshot. Sampled JS allocation per frame,
  GPU resources and the worker's Wasm heap are different quantities.
- Use `npm run bench-factory` and `npm run bench-industrial` for headless
  solver costs and repeatability. The [industrial comparison](industrial-physics.md)
  describes the solver and historical references.

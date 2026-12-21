# Warehouse floor reflections

The perspective editor uses the same Rust floor on WebGPU and WebGL 2.
The building's **Floor roughness** controls the finish. Projects without a
value use 0.35. The floor also varies locally with the concrete grain and
expansion joints. The graphics preference and `?nofloorreflect` disable
both reflection passes. Single-pass quality, orthographic plans, stereo
eyes and offscreen previews draw the ordinary slab.

## Where the reflected light comes from

The main depth image only describes the first surface on each camera
ray. A gap between rollers exposes a distant wall. Treating that depth
jump as a ray hit draws a long false intersection below the conveyor.
Thickness checks and smaller steps cannot recover the hidden underside
or a light behind the camera.

The [floor shader](../engine/renderer/src/floor.wgsl) uses two sources
that are independent of the main depth image.

* **Enclosure.** The [capture](../engine/renderer/src/floor/probe.wgsl)
  projects each static wall mesh into its own elevation and the roof into
  plan view. All five projections share one 832 by 768 color target and
  depth pass. Each wall has 96 rows. The roof has 384. The boundaries
  stay aligned through all six mip levels. The filter accounts for the
  texels per metre on each elevation so that extending the far wall
  preserves nearby posts, braces and openings. Rays from the slab intersect the
  warehouse box in its local frame. The shader blends adjacent surfaces
  near corners. Wall alpha records openings. Roof alpha records light
  strips, sampled on a separate plane at the fixture height measured
  from the emitting triangles. This keeps fixtures in place below a high
  roof even when the lamps themselves are offscreen. The plan retains
  up to six by four of the warehouse's ten-metre roof bays. It keeps
  the two perimeter rows and repeats interior bays in larger halls.
  This bounds the cache size without blurring lights across several bays.
* **Equipment.** The renderer mirrors the actual rows across the slab.
  Hardware clipping at the floor and a separate depth test retain the
  nearest visible surface. This view includes cartons, conveyor motion,
  interior columns and moving dock hardware. It omits the static shell,
  slab, query volumes, translucent layers and editor overlays. An
  exterior object contributes through an opening only. The reflected
  pass shares vertices, textures, transforms, material shading and the
  simulation clock with the direct view. WebGPU tests both views against
  the local bounds from the picking mesh. These fit in the existing 32
  bytes per draw. The direct view checks whether small objects can cover
  a pixel sample. The filtered reflection uses a coarser size threshold
  and skips objects beyond the 18 m fade. Testing the two views separately
  keeps offscreen reflections visible. WebGL retains the full live ranges
  for reflections. Very large repeated batches use [simpler indices](../engine/renderer/src/floor/reduced.rs)
  for narrow fittings, retaining the cylindrical shaft on detailed rollers.
  These indices have no effect on picking or the direct view. A change
  to vertex positions restores the complete indices for that draw.
  Even vertices that started at the same point can move apart.

Equipment is drawn at 40% of the viewport dimensions, rounded up to
multiples of 16, with four samples per pixel. Coverage and linear color
are filtered together. A dim reflected machine still blocks the lights
behind it. The upper fifth of the alpha range also identifies nearby
contacts, where the filter should keep a sharper outline. A minimum
filter width limits shimmer through narrow gaps even on polished concrete.
Roughness, angle and reflection distance govern blur and weight. A
dielectric Fresnel term starts at 0.04 with a limited grazing response for
concrete. Exposure and the AgX transform apply once after composition.

## Lifetime

[Warehouse](../src/render/scene/warehouse.ts) classifies parts of the
building as it places them. A camera cutaway hides a wall in the main
view while retaining its reflection. Hiding the wall in the document
removes both. [Rust](../engine/renderer/src/floor.rs) captures static
geometry when the slab comes into view, including after a change to
the structure, its materials or a referenced texture. The cache stores
lighting before the brightness multiplier, so a brightness edit needs
no structural redraw. The equipment image is reusable while its view,
surfaces, lighting and poses stay unchanged. A roughness edit only
changes the final sampling. A hidden or out-of-view slab needs neither
pass. No simulation step depends on either image.

A single texel supplies the bindings until a floor enters the view.
The first visible slab allocates the enclosure. A building without any
equipment needs no machinery image. Images persist across frames and
small resizes within the same 16-texel interval. The enclosure capture
uses an additional 20.45 MB of temporary color and depth attachments.

| Canvas | Enclosure | Equipment | Total resident |
| --- | ---: | ---: | ---: |
| 1120 x 752 | 3.41 MB | 5.08 MB | 8.49 MB |
| 1920 x 1080 | 3.41 MB | 12.38 MB | 15.79 MB |
| 3840 x 2160 | 3.41 MB | 49.54 MB | 52.95 MB |

These are texture allocation sizes in decimal MB before driver overhead.
They include depth, multisample storage and filtered levels.

## Verification

Build with `npm run build` and run from the repository root.

```sh
node e2e/verify-floor-reflections.mjs
node e2e/verify-floor-reflections.mjs --webgl
node e2e/verify-depth-precision.mjs
node e2e/verify-depth-precision.mjs --webgl
node e2e/verify-depth-precision.mjs --single-sample
node e2e/verify-depth-precision.mjs --single-sample --webgl
node e2e/verify-depth-precision.mjs --swiftshader
node e2e/verify-depth-precision.mjs --motion
node e2e/verify-depth-precision.mjs --motion --webgl
node e2e/probes/floor-performance.mjs --static
node e2e/probes/floor-performance.mjs --static --webgl
node e2e/probes/floor-report.mjs
```

The floor scripts write to `e2e/shots/floor` and the depth check writes to
`e2e/shots/depth`. Set `OIP_VIEW_SHOTS` to override the directory for either.
For matched comparisons, set `OIP_REFERENCE_DIST` to a built Three.js
checkout and `OIP_BEFORE_DIST` to the preceding Rust build. These optional
directories are served separately. `OIP_AFTER_DIST` pins the new build
when comparing archived snapshots. The report links to the original
PNGs, camera poses, pan measurements and timing samples. Use the camera
selector above a comparison to inspect each pan and the return to the
starting pose. When both backends are present, the report compares
their reflection contributions by subtracting the unreflected image
from each view. The roughness control is specific to the new build.

The visual check loads real warehouse models, waits for assets, and
compares image regions against identical scenes with reflections
disabled. Measurements include the contrast of known features, a
colored target leaving the screen, actual PLC-driven motion, and
subpixel pans. A fixed eye allows the test to map each pixel to the
same ray after rotation and measure the remaining error in 8-bit
channel levels. The test limits both the mean and the worst individual
rotation. The cameras include views 14 and 37 cm above a polished
slab under 400 roller conveyors. The frame counters also verify cache reuse.

The depth check uses the demo's racked loads, aisle lettering, AGV
stripes, robot warning plates, elbow cap and the underside of a roller
conveyor near a sensor. It changes the orbit distance along the same
sightline at each of three camera angles. The image regions must contain the
expected markings and retain them when the near plane moves. A separate
orthographic check slides the eye and target together along the viewing
axis. It changes depth while preserving scale. Both checks verify the
active projection. At eight seconds of Play the AGV has turned, so the
check follows the stripes and both visible warning plates to their new
locations. A separate scene checks the shoulder, upper arm and elbow
after a PLC command turns the robot through 110 degrees. Use the same
assets for the optional before image.

Open `index.html` in the depth check's `WebGPU`, `WebGL` or `SwiftShader`
directory to compare each crop and open the original frames. A single
build shows normal and close focus together. With `OIP_BEFORE_DIST`
the report compares the two builds and offers both focus distances in
the camera menu. Expand the full-frame count for results by view.
Links below the AGV, arm and pallet images open the corresponding
orthographic frames before and after the camera shift.
The check counts each pixel once if any of its color channels changes by
more than five levels. Each perspective view must stay below 0.05%.
The check also rejects groups of 16 or more changed pixels touching along
an edge or corner. A flickering seam under a sensor can span 45 pixels
and still pass the full-frame limit.
Only selected regions are compared in orthographic views because moving
the near plane can cut through foreground parts.
Use `--single-sample` to check the single-pass path without multisample
antialiasing. The output directory has a `-1x` suffix. The largest
connected change in the 20 production views on either backend was two
pixels at one sample and one pixel at four samples.
The optional `--motion` run pauses Play every 100 ms during the supply
truck and robot turns. Each exposure pair uses a fixed camera and a
single simulation state. The test checks the actual vehicle yaw and
joint angle and requires at least five distinct headings for each
machine. The camera menus in the `-motion` report give the simulation
time and heading for each pair.

The test compares the AGV at eight seconds with the same frame after
seeking back from 8.5 seconds. Both frames must show the side stripes,
front warning plate and label above the vents. The check rejects a change
of more than five levels in any color channel in those regions. It also
checks the robot's shoulder, upper arm and elbow after a turn and compares
the joint values to the [recorded poses](world-motion.md#recorded-machine-poses).

The default run checks a 50 by 36 pixel area of exposed belt beside
the cartons. The fabric must move between 2.9 and 3 seconds. At 3 seconds
the same patch must match after an extra frame during acceleration and
after seeking back from 3.5 seconds in the recording. These checks use a
five-level tolerance per channel. The report links all four frames and
lists the changes across the entire image in `belt.json`. The [drive history](world-motion.md#conveyor-motion)
accounts for changes between the frames delivered to the renderer.

The optional SwiftShader run checks WebGL on a software
driver with different clip coordinate precision. It verifies the actual
driver name. Use hardware for timing.

The [warning plates](../scripts/lib/equipmentDetail.mjs) have 0.6 mm
between printed layers. The native `thin_decals_stay_in_front_of_distant_panels`
test draws that gap at 48 m with the near plane at 1 mm and 10 cm.
It also puts the decal behind the panel to verify occlusion. It runs
with one and four samples per pixel.

The [camera](../src/render/scene/projection.ts) constructs the reversed
depth row before converting the view matrix to 32-bit floats. With a
1 mm near plane, rounding first can move the far plane by hundreds of
metres. The browser test takes a narrow view of the robot from 1,995 m
and 2,005 m at four angles. It checks the silhouette against a transparent
background on both sides of the 2 km limit.

Two surfaces sharing a plane need a geometry fix. On conveyors the
guard and its sensor insert end on top of the flange. Without a frame
the belt's sheet and insert both extend 5 mm below the deck. The spur's
wall still overlaps the bed for collision and merging with a neighbouring
wall. Only its visible sheet ends at the deck. In a separate production
comparison with reversed depth on both sides, the fraction of color
channels that changed by more than five levels under the sensor dropped
from 1.49% to 0.01% on each backend. Only one edge pixel exceeded the
threshold in one of the three views.

The performance probe alternates build order across three runs of 120
frames by default. `OIP_PASSES` and `OIP_FRAMES` set these counts.
`OIP_CASES` accepts a comma-separated list of camera names. Use
`OIP_VIEWPORT` to change the browser window from `1712x1006`. The probe
records the actual canvas dimensions, CPU time, GPU timestamps, frame
cadence, main-thread task time and memory. WebGL uses a separate timer-query sample when
the extension is available. A disjoint timer or a single draw longer
than the entire query interval invalidates the batch. The probe saves
the failed attempt in `invalid-timers.json` and repeats the case.
A skipped presentation is distinct from
an actively rendered frame. CPU and GPU work can overlap.
On a shared machine, set `OIP_MAX_HOST_CPU` to a percentage before the run.
If host CPU use during either sample exceeds this limit the probe keeps
the attempt in `contended.json`, waits for the load to fall, then repeats
the case. The default accepts all samples.

Use `OIP_CASES=belt,production` to compare Play on the conveyor and robot
with the 500-carton line. Each uses a 60 Hz simulation. The probe counts
display intervals with fresh simulation time and checks for an image
submission in each of them. The 95th and 99th percentile pose gaps include
refreshes that repeat a pose, even when the browser holds a steady frame rate.

### Play at 60 Hz

The [simulation clock](sim-clock.md) schedules the next wake from the
remaining fraction of a step. For a control, the same production worker
called its pump every 8 ms. Four passes in varying order ran on WebGPU
at 1,120 by 752. The probe repeated 21 of 37 samples above 35% host CPU.
Counts cover all four accepted runs. The gap is the median of their
99th percentiles.

| Scene | Timer | Repeated poses / refreshes | Gap | New poses/s |
| --- | --- | ---: | ---: | ---: |
| Robot and belt | 8 ms | 40 / 1,920 | 34.51 ms | 56.9 |
| Robot and belt | Adaptive | 11 / 1,920 | 18.55 ms | 58.0 |
| 2,000 parts and 500 cartons | 8 ms | 184 / 4,800 | 36.04 ms | 54.6 |
| 2,000 parts and 500 cartons | Adaptive | 11 / 4,800 | 17.63 ms | 58.9 |

Both timers kept the line at real time and the cartons at 0.60 m/s.
Every interval with a new pose included a draw. The median upload per
refresh on the line rose from 8.76 to 9.18 kB as more poses were drawn.
Display cadence and host load varied between runs. These measurements
describe how often the image advances. They do not measure input latency.

## Image stability

The matched comparison uses the Three.js viewport at `ef32eec1`, the
Rust screen-space pass and the Rust floor described here. Each uses the
same 60 model and texture files. The current Rust module runs
in a build of the editor with the reference assets. Separate production
checks use the current editor and its asset set.

The table gives mean pan RMS in 8-bit channel levels at 1120 by 752
pixels, at the default finish. Each result measures the same region in
four rotated views. The first three columns use WebGPU. The last one
checks the same Rust shader on WebGL 2.

| Floor region | Three.js | Rust screen space | Rust mirror | Rust mirror on WebGL |
| --- | ---: | ---: | ---: | ---: |
| Scissor conveyor | 1.01 | 4.23 | 0.70 | 0.71 |
| Grazing view | 0.95 | 1.25 | 0.57 | 0.59 |
| Wheels | 0.78 | 2.82 | 0.44 | 0.46 |
| Roller underside | 1.03 | 2.24 | 0.63 | 0.65 |
| Safety fence | 1.66 | 1.48 | 0.84 | 0.87 |
| 400 conveyors | 1.12 | 2.61 | 0.69 | 0.71 |
| Under rollers, eye at 14 cm | 4.27 | 1.73 | 0.65 | 0.67 |

Across all 16 pan sequences on each backend, including polished concrete,
returning to the original camera gave zero mean difference in each region.
The highest RMS for a single pan with the Rust mirror was 1.11 on WebGPU
and 1.13 on WebGL. The two backends agreed within five levels on more than
99.5% of the affected channels in each of 22 views.
A missing reflection also gives a low motion error. The checks for
individual wall features, lights, silhouettes and moving products guard
against that case. The reference WebGL floor only captures lamp light.

The dotted line in the reflected side rail on polished concrete comes from
the protruding axle ends. At an eye height of 14 cm, rays reflected through
the lower right of the image reached 40 axle centers. Hiding only the axle ends
changed the reflection by over five levels within two pixels of 38
of those locations on both backends. Showing the axles again reproduced
both images exactly.

## Decals and wrapped loads

To measure depth errors, the demo comparison changes only the Rust
renderer, its generated bindings and the depth row of the camera matrix.
Both versions use the same 62 model and texture files. Each percentage
is the largest fraction of measured color channels in a crop that changed
by more than five levels between two focus distances.
The comparison keeps the eye and viewing direction fixed. It excludes the
genuine changes in coverage when the camera rotates.

| Detail | WebGPU before | WebGPU reversed depth | WebGL before | WebGL reversed depth |
| --- | ---: | ---: | ---: | ---: |
| AGV stripes | 8.02% | 0% | 8.02% | 0% |
| AGV plates after turning | 4.25% | 0% | 4.25% | 0% |
| Robot shoulder, upper arm and elbow | 12.55% | 0% | 11.49% | 0% |
| Robot after a 110 degree turn | 22.47% | 0% | 19.35% | 0% |
| Aisle lettering | 70.59% | 0% | 67.40% | 0% |
| Wrapped pallets | 28.58% | 0% | 27.61% | 0% |

Counting each pixel once, the stripes on the AGV had 802 changes out of
10,001 pixels on both backends. The turned elbow had 211 changes out of
899 on WebGPU and 182 on WebGL. The worst wrapped-pallet view had 3,183
out of 10,235 on WebGPU and 3,089 on WebGL. Each count fell to zero.

During the pans, bilinear reprojection leaves some error along the
moving silhouette. On WebGPU the worst close-focus pan RMS fell from
25.6 to 9.4 for the AGV stripes, 24.6 to 9.2 for the shoulder and 16.9
to 5.8 for the wrapped loads. The corresponding WebGL results were
26.2 to 11.1, 27.0 to 10.8 and 18.3 to 6.0. The updated renderer gave
the same results at normal focus, to one decimal place.

Across the 42 perspective views in the motion run, the number of full-frame
pixels that changed by more than five levels in any channel fell from
500,672 to 159 on WebGPU and from 488,629 to 151 on WebGL. The largest
remaining change in a single view affected 22 of 842,240 pixels. The
largest connected patch fell from 5,323 pixels on WebGPU and 4,483 on
WebGL to one on each.

The 22 additional views cover the AGV turn from 7.0 through 7.9 seconds
and the robot swivel from 1.8 through 2.9 seconds. Both builds reported
the same heading at every comparison. Refocusing in those views changed
217,127 pixels in total on WebGPU and 211,592 on WebGL with standard
depth. Reversed depth reduced the counts to 85 and 75 respectively.

The replay check also compares Play with a seek to the same time.
In a recording with four decimal places for machine poses, the AGV's front
plate had 16 changed pixels, the stripes had five and the vent label had
three. After a robot turn the elbow had four. At seven decimal places
each count fell to zero on both backends. The same five-level threshold
applies. Cargo retains its separate position and rotation quantization, so
the rest of the image can still differ.

## Equipment visibility

To isolate the effect of local boxes in the reflected view, a WebGPU
measurement alternated sphere and box tests in four-frame blocks during
a pan. The outer frames used spheres and the middle two used boxes. Both read the
same 32-byte draw records. GPU timestamps covered the start of reflection
culling through the end of the main factory draw. The table shows the
median saving per frame within those blocks on a Radeon 780M.

| View | 1120 by 752 | 1920 by 1080 |
| --- | ---: | ---: |
| Scissor conveyor | 0.05 ms | 0.04 ms |
| 400 conveyors from floor level | 0.35 ms | 0.36 ms |
| 400 conveyors from above | 0.26 ms | 0.54 ms |
| 400 conveyors from overhead | 0.40 ms | 0.42 ms |

The comparison used 113 to 118 complete blocks per view at the smaller
size and 89 to 92 at the larger size. With reflections disabled, all 65
control images were identical. With reflections enabled, no color channel
changed by more than five levels across 145 images.

A separate test kept the reflected view fixed and switched the direct
view between spheres and the same local boxes. It included the projected
pixel sample test. Two 216-frame pans provided 100 to 104 complete blocks
per view and size. Host CPU use stayed below 35% in the retained samples.
The table gives the median saving per frame within those blocks.

| Direct view | 1120 by 752 | 1920 by 1080 |
| --- | ---: | ---: |
| Scissor conveyor | 0.055 ms | 0.067 ms |
| 400 conveyors from floor level | 0.073 ms | 0.113 ms |
| 400 conveyors from above | 0.115 ms | 0.095 ms |
| 400 conveyors from overhead | 0.041 ms | 0.022 ms |
| Under rollers at 14 cm | 0.147 ms | 0.068 ms |
| Polished floor under rollers at 37 cm | 0.117 ms | 0.092 ms |

In the three close views, boxes were faster in 70% to 87% of the blocks.
The wider views varied more. At 1920 by 1080 those views favoured boxes
in only 51% to 54% of the blocks, too close to call a consistent gain.

### Highlights on narrow rollers

At a distance a triangle on a roller can cover a sample without covering
the pixel centre. Extrapolating its normal to the centre can turn a row
of highlights into a dark band. The [factory shader](../engine/renderer/src/factory.wgsl)
and [WebGL instance shader](../engine/renderer/src/direct.wgsl) use centroid
interpolation for normals. With multisampling the lighting then uses a
point in the covered part of the pixel.

When adjacent rollers project onto the same pixel, highlights can still
form moving bands. On a driven bank the vertex shader identifies the
long tube by its outward radial normals. This also works on plain rollers
without tinted bearings. The shader estimates the visible arc in the
axle's local frame, assuming a pitch of about 3.5 radii. As the projected
spacing falls from about two pixels to less than one, the shading normal
approaches the centre of that arc. An added roughness term accounts for
the wider range of normals visible at steeper angles. The effect fades
out for end-on, steep and nearby views. Geometry, depth and moving texture
coordinates stay unchanged. The unused light map coordinates carry the
filter weight.

The [floor check](../e2e/verify-floor-reflections.mjs) measures broad bands
on the distant rollers and detail in the foreground at three camera angles.
It also reprojects five patches of roller tops across both subpixel tilts
to check that the highlights stay in place. The comparison report shows
both tilts and the largest change in any patch for each renderer. Select
`rollerBank` in `OIP_CASES` to time the same sightline.

The largest RMS change across the five distant patches fell from 10.84 to
2.36 colour levels on WebGPU and from 10.74 to 2.31 on WebGL.
The camera tilted by 0.58 and 1.10
milliradians over 400 conveyors. At the starting angle all 31,335 pixels
in the two WebGPU foreground patches kept their original RGB values. Against a
3,360 by 2,256 rendering reduced to 1,120 by 752, the RMS error in five
patches at the back fell from 7.46 to 4.01 greyscale levels.

The following comparison uses the same 60 reference assets across
renderers, including plain rollers without tinted bearings. The two Rust
builds use the same scene compiler. The distant column is the worst of
the five patches across both tilts. The near column tracks resolved
highlights on one foreground bed. Both measure RMS change in eight-bit
colour levels at 1,120 by 752 pixels.

| Renderer | Distant, WebGPU | Near, WebGPU | Distant, WebGL | Near, WebGL |
| --- | ---: | ---: | ---: | ---: |
| Three.js | 5.76 | 10.51 | 5.64 | 10.30 |
| Rust with centroid normals | 9.68 | 7.74 | 9.69 | 7.67 |
| Rust with the arc filter | 2.04 | 7.74 | 1.99 | 7.67 |

### Centroid interpolation

For a separate WebGPU comparison the reference image used a 3,360 by
2,256 canvas reduced to 1,120 by 752. Across four patches of distant
rollers the RMS error fell from 17.20 to 6.21 greyscale levels (64%).
At middle distance it fell from 15.91 to 7.12. On the nearer bank
it rose from 6.05 to 7.90. In the foreground it changed from
5.04 to 4.95. All four measurements come from the same view.

### Stationary shadows on WebGPU and native

The [shadow pass](../engine/renderer/src/shadows.rs) can keep depth for
large batches of repeated equipment while cases move. Both the direct
view and the mirror sample the same completed shadow map.

At table creation the renderer looks for a draw with at least 1,024
rows and four million triangles in active shadow casters. Hidden
reserves do not count. If a draw qualifies, batches of that size go
into a separate bundle. The first shadow update renders both bundles
into the ordinary map. If the equipment is still in place at the next
update, the renderer draws it once into a second depth texture. It
copies that depth into the ordinary map and draws the other casters
over it. Further cargo movement needs only the copy and the smaller draw.

The cache follows changes to the light projection, mesh vertices, pose
and visibility. The row lookup comes from the picking index. Replacing
or growing the table discards the extra texture. A camera move alone
needs no shadow update. The second texture takes 4 MiB at 1,024 pixels
or 16 MiB at 2,048. Larger maps and WebGL use the ordinary shadow pass.

The [floor test](../e2e/verify-floor-reflections.mjs) moves a conveyor
into view and undoes the edit. In each state it compares the editor image
with a full shadow redraw, a new stationary capture and a subsequent copy.
A fourth draw leaves the shadow map untouched to check for flicker from
overlapping surfaces. The test checks the actual passes and copies and
requires every RGB value to match in all four images.

To measure a moving line, set `OIP_CASES=production` when running
`node e2e/probes/floor-performance.mjs`. The probe loads the
[headless benchmark line](../scripts/bench-factory/line.mjs) inside a
100 by 70 m hall. It checks all 500 cartons are present and the first
travels at about 0.6 m per simulated second. On WebGPU it also checks
that every shadow update reuses stationary depth after warmup.
The `shadows`, `fixed` and `copies` counts in `performance.json` cover
the same frames as the timing and upload measurements. `motionUpdates`
counts display intervals in which the editor received a new simulation
time. `missedMotion` counts how many of those intervals had no draw.
Several worker frames can arrive in one interval. The test observes only
the latest one. Run `node e2e/probes/floor-report.mjs` in the same
environment to see these counts, even without a screenshot run.

The measurements below use Play on a Radeon 780M with Chromium 159,
a 1,120 by 752 canvas and a 2,048-pixel shadow map. The light covers the
entire line. In each pair the same editor ran 1.82 seconds per mode
with moving cartons. The order alternated. Samples above 45% host CPU
were repeated. The table gives the medians of the accepted samples.

| Installed parts | Pairs | GPU ms per drawn frame, full / cached | New images per second | View CPU ms per update | Simulation steps per second |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 2,000 | 8 | 16.87 / 13.90 | 53.96 / 56.01 | 0.95 / 0.78 | 59.82 / 60.00 |
| 500 | 6 | 12.00 / 11.67 | 57.50 / 56.14 | 0.57 / 0.55 | 59.96 / 59.85 |

The 2,000-part line has 1,000 conveyors, 1,000 sensors and 500 moving
cartons. GPU time fell in all eight pairs. The median 95th percentile
frame interval fell from 20.13 to 17.53 ms. The smaller line includes
eight deformable parcels among 100 products. Forcing reuse on its 2.85
million roller triangles improved frame delivery in only two of six
pairs, so that line keeps the single depth map.

Two further comparisons ran separate builds in the same browser on the
2,000-part line with the same camera, light and assets. The first changed
only the WebGPU renderer to isolate the shadow cache. Each pair ran Play
for 2.24 seconds per build. The second includes changes to roller shading
and simulation. It used 135 display intervals per build and a third run
with reflections disabled. Both comparisons alternated build order and
used the same host CPU limit and median calculation.

| Comparison | Pairs with lower GPU time | GPU ms per drawn frame, before / after | New images per second | View CPU ms per update | Simulation steps per second |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stationary shadows in separate builds | 6 of 6 | 17.16 / 13.73 | 53.24 / 59.93 | 1.07 / 0.81 | 60.04 / 59.97 |
| Integrated production builds | 4 of 4 | 15.81 / 13.71 | 56.88 / 54.71 | 1.06 / 0.72 | 59.90 / 59.95 |

The updated build reused stationary depth on all 499 shadow updates.
Enabling reflections cost a median of 1.08 ms per frame across the four
paired differences. Lower GPU time did not consistently increase the
number of new images. A display interval can still pass without a new
worker frame. The editor keeps the previous image when the camera,
equipment and overlays stay unchanged.

### WebGL instance ranges

The [WebGL draw list](../engine/renderer/src/direct.rs) binds contiguous
rows from the original instance buffers. The main camera and the shadow
map each keep a list of ranges. Each list can skip whole pages of 32
instances using the [world bounds](../engine/renderer/src/picking.rs)
that picking already maintains. A page that crosses a side plane also
gets individual checks at each end. The tests include a margin for
rounding at the edge of the viewport.

Splitting a range adds a draw. The test applies to opaque equipment
batches with at least 1,024 slots and 262,144 triangles at capacity.
A gap that would save at most 32,768 triangles or about 1/128 of the
active range stays in the draw. Moving or deforming a batch invalidates
its projection. A change to the camera leaves the light's ranges intact.
If only the main ranges change, the renderer records a new camera bundle
using the existing bindings. No instance data moves.

The table counts submitted triangles at 1,120 by 752 pixels. The
2,000-part line has 1,000 conveyors, 1,000 sensors and 500 moving cartons.
It fits in a 100 by 70 m hall. The 500-part parcel line has eight
deformable parcels and 92 rigid cases in a 60 by 40 m hall. The last two
rows use the 2,000-part stress test in the default building, where part
of the line extends beyond the light.

| Scene | Pass | All live rows | Clipped |
| --- | --- | ---: | ---: |
| 400 conveyors at floor level | Main | 17,016,901 | 11,710,453 |
| 400 conveyors in plan | Main | 15,857,291 | 9,730,807 |
| Under rollers at 14 cm | Main | 17,016,901 | 5,546,485 |
| Full line along the aisle | Main | 28,190,857 | 7,240,445 |
| Full line at 22 cm | Main | 28,190,857 | 5,899,425 |
| Full line with standard light | Shadow | 12,740,900 | 12,740,900 |
| Full line with 16 m light radius | Shadow | 12,740,900 | 3,927,960 |
| Parcel line along the aisle | Main | 7,262,131 | 2,644,459 |
| Stress test from outside | Main | 27,376,303 | 27,376,303 |
| Stress test from outside | Shadow | 12,740,900 | 3,945,876 |

The WebGL floor check compares all RGB channels against a draw of all
live rows. It also moves a conveyor from behind the eye, checks the first
image before forcing a redraw, then undoes the edit. A separate check
compared the two lines at 1.5 and 2 seconds, changed the light position
and radius, then restored the initial projection. The 18 pairs inside
the halls and 12 in the default building matched exactly. Repeating the
latter with the original conveyor assets gave 12 more exact matches.

The light covers the entire line in the 100 by 70 m hall. In the stress
test, clipping the shadow pass increased the draw count from 13 to 33.
The reflected view of the 2,000-part line drew 4,607,424 triangles in
25 calls in both layouts. These are submission counts. Frame times
also depend on draw overhead, shading and the proportion of pixels
covered by equipment.

Six alternating Play comparisons used a 1,440 by 900 browser window
and the default stress-test layout. The two 1.38-second samples in each
pair ran in the same tab. The first carton advanced at least 8 mm per
simulation step on average. Samples above 45% host CPU were repeated.
Clipping improved frame delivery in five of six pairs. The median rose
from 21.65 to 24.51 new images per second. The simulation maintained
59.9 steps per second in both cases. Median CPU time in the view was
1.65 ms per update with full ranges and 1.68 ms with clipping. The
frame rate difference includes the effect of the smaller light volume
in this layout.

## Frame cost

The matched comparison uses Chromium 159 on a Radeon 780M. At 1120 by
752 canvas pixels, each entry is the median of three 120-frame runs.
To reproduce the 400-conveyor views on polished concrete, append
`polishedLow` and `polishedMid` to the default list in `OIP_CASES`.
The comparison used `--static` and `OIP_MAX_HOST_CPU=35`.
Both Rust builds drew full WebGL instance ranges. This separates
the reflection work from the camera and light tests above.

The probe alternated build order and repeated 107 WebGPU and 72 WebGL
samples above 35% host CPU. It also repeated 8 WebGL samples with invalid
timers. The four rendering columns measure GPU milliseconds per drawn
frame. **Off** disables both reflection passes in the same Rust build.
**Mirror CPU** measures milliseconds in the view per update. Updates
include retained frames. The WebGL timer query runs separately from
the cadence measurement.

| View | Three.js | Rust screen space | Rust mirror | Off | Mirror CPU | Updates/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| WebGPU Scissor conveyor | 5.20 | 3.83 | 3.39 | 2.58 | 0.69 | 59.94 |
| WebGPU Grazing angle | 5.43 | 4.02 | 3.46 | 2.61 | 0.73 | 59.94 |
| WebGPU Roller conveyor | 5.03 | 4.15 | 3.83 | 2.91 | 0.64 | 59.93 |
| WebGPU Safety fence | 5.20 | 3.64 | 2.92 | 2.23 | 0.68 | 59.95 |
| WebGPU Wall and braces | 4.30 | 2.95 | 2.33 | 1.77 | 0.65 | 59.95 |
| WebGPU Ceiling fixtures | 5.28 | 2.71 | 1.50 | 1.10 | 0.63 | 59.94 |
| WebGPU 250 m hall | 9.38 | 2.79 | 1.52 | 1.11 | 0.62 | 59.94 |
| WebGPU Running belt, cartons and robot | 5.37 | 3.61 | 3.22 | 2.48 | 0.52 | 59.96 |
| WebGPU 400 conveyors at floor level | 12.71 | 11.39 | 12.72 | 11.96 | 0.61 | 59.95 |
| WebGPU 400 conveyors from above | 14.26 | 16.04 | 14.31 | 12.60 | 0.74 | 59.93 |
| WebGPU 400 conveyors in plan | 12.72 | 12.29 | 12.33 | 11.58 | 0.44 | 59.95 |
| WebGPU Polished floor under rollers at 14 cm | 10.79 | 11.01 | 10.02 | 9.46 | 0.48 | 59.94 |
| WebGPU Polished floor under rollers at 37 cm | 10.58 | 10.34 | 9.77 | 8.91 | 0.49 | 59.96 |
| WebGL Scissor conveyor | 3.43 | 6.79 | 4.72 | 4.14 | 2.04 | 59.89 |
| WebGL Grazing angle | 3.33 | 6.78 | 4.67 | 4.20 | 1.85 | 59.90 |
| WebGL Roller conveyor | 3.29 | 7.01 | 4.87 | 4.34 | 1.65 | 59.92 |
| WebGL Safety fence | 2.97 | 6.29 | 4.48 | 3.78 | 1.55 | 59.93 |
| WebGL Wall and braces | 3.20 | 5.83 | 3.81 | 3.33 | 1.47 | 59.91 |
| WebGL Ceiling fixtures | 2.76 | 5.51 | 3.25 | 3.06 | 1.46 | 59.92 |
| WebGL 250 m hall | 8.26 | 11.01 | 11.66 | 11.12 | 1.14 | 59.94 |
| WebGL Running belt, cartons and robot | 4.60 | 5.71 | 4.58 | 4.14 | 1.68 | 59.97 |
| WebGL 400 conveyors at floor level | 11.88 | 19.16 | 16.94 | 14.05 | 2.01 | 59.41 |
| WebGL 400 conveyors from above | 13.15 | 21.82 | 18.10 | 16.85 | 2.04 | 55.23 |
| WebGL 400 conveyors in plan | 11.64 | 14.78 | 15.38 | 13.37 | 2.10 | 59.87 |
| WebGL Polished floor under rollers at 14 cm | 10.99 | 17.69 | 13.58 | 13.02 | 2.16 | 59.92 |
| WebGL Polished floor under rollers at 37 cm | 10.79 | 17.82 | 13.48 | 12.00 | 2.06 | 59.89 |

On WebGPU the mirror had a lower median GPU time than the screen-space
build in 11 of the 13 moving views. The WebGL result was 11 of 13.
In the scissor view, total browser main-thread time per update was
1.49 ms with reflections and 1.24 ms without on WebGPU. The values were
2.84 ms and 2.38 ms on WebGL. On both APIs the editor retained its image
for all 720 stationary updates. WebGPU recorded no further warehouse
captures on any camera path.

The WebGPU scissor scene used 9.57 MB of buffers and 69.00 MB of textures,
including the floor. The screen-space build used 12.72 and 69.47 MB.
Three.js used 24.99 and 361.36 MB. These are tracked allocations with
the same assets. The builds also differ in batching and material storage.

### Scaling to 1920 by 1080

With `OIP_VIEWPORT=2512x1334` the drawing surface was 1920 by 1080.
The following values are the mean of two 90-frame runs in opposite order
with the same camera poses. The probe repeated 44 WebGL samples over the
host CPU limit and 3 with invalid timers. All 32 WebGPU samples met
the limit on the first attempt.

| View | Three.js | Rust screen space | Rust mirror | Off | Mirror CPU | Updates/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| WebGPU Scissor conveyor | 7.80 | 7.29 | 6.09 | 5.05 | 0.58 | 59.96 |
| WebGPU Running belt, cartons and robot | 7.77 | 7.12 | 5.59 | 4.69 | 0.49 | 59.96 |
| WebGPU 400 conveyors at floor level | 15.97 | 17.14 | 15.74 | 12.74 | 0.88 | 58.63 |
| WebGPU 400 conveyors from above | 20.14 | 22.76 | 21.24 | 18.73 | 0.81 | 45.96 |
| WebGL Scissor conveyor | 6.20 | 8.73 | 7.12 | 6.60 | 1.78 | 59.90 |
| WebGL Running belt, cartons and robot | 6.01 | 8.70 | 7.60 | 6.17 | 1.63 | 59.95 |
| WebGL 400 conveyors at floor level | 13.05 | 20.14 | 20.84 | 18.74 | 2.20 | 46.34 |
| WebGL 400 conveyors from above | 17.03 | 22.03 | 22.73 | 21.40 | 2.20 | 45.13 |

At this resolution the mirror reduced WebGPU time in all four views.
On WebGL the two equipment views were faster. Both views of the 400
conveyors took 0.70 ms longer. The Three.js WebGL reference only shows
lamp light on the floor.

### Variability on large lines

In a second comparison at 1120 by 752, six alternating runs of 72 frames
on WebGPU gave median GPU times of 14.08 ms for screen space and
13.03 ms for the mirror at floor level. The mirror was faster in five
of the six pairs. In plan view the medians were 11.61 and 11.93 ms,
with three wins each. The ordering in a single run is sensitive to
other work on this machine.

Four further 120-frame runs at 1920 by 1080 on WebGL put the mirror
behind screen space in all four plan views. The medians were 19.73 ms
and 16.89 ms respectively. The difference at floor level was 0.63 ms.
These full-range comparisons motivate checking large batches separately.

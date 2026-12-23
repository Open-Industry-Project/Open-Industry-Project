# Procedural geometry for custom parts

For parametric boxes, cylinders, frames and visual surfaces, use an OIP Script
[`geometry` block](part-authoring-guide.md#parametric-rig-links). The Rust compiler produces
ordinary rig links with size, transform and array bindings. The [shelf rack](../examples/oip-script/shelf-rack)
uses the same shelf count and spacing for the model and the collision bodies. The
[blade stop](../examples/oip-script/blade-stop) moves a script-defined frame with a manifest joint.
The compiler builds links when the part loads or the script changes. Simulation steps
move the links without rerunning the geometry block.

The [profile rail](../examples/oip-script/profile-rail) combines channel extrusions,
straight and curved sweeps, and indexed triangle meshes. Its visual surfaces use
the shared geometry builder. Add separate solid boxes and cylinders where cargo
must collide. The [accumulation conveyor](../examples/oip-script/accumulation-conveyor)
marks its moving deck with `conveys`.

Use an OIP Script `draw` block for placement-dependent meshes and instance
transforms. The [roller conveyor](../examples/oip-script/roller-conveyor) uses
its grid and seam flags to place rollers and drive bands. The Rust
[mesh builder](../engine/drawing/src/builder.rs) evaluates a whole placement
in one call. Parameter edits reuse the compiled drawing. The [belt transfer](../examples/oip-script/belt-transfer)
sweeps each rail along a rounded path, lofts the covers and extrudes one slotted
plate for four placements.

JavaScript parts can compose shapes with `geometry(g, p, ctx)`. The SDK calls
the same Rust primitives for boxes and lathes. Rust also builds bevelled boxes,
cylinders, sweeps, lofts and extrusions, transforms vertices and merges meshes.
`g.surface()` buffers commands until `build()` so individual vertices stay
local to the callback. Rust generates [fillets, arcs and swept paths](../engine/drawing/src/path.rs)
and [subtracts closed solids](../engine/drawing/src/csg.rs) for `g.subtract`.
When a mesh needs normals, Rust weights each adjacent face by its area.
The [scene compiler](../src/render/scene/templates.ts) combines the script's output with the manifest
to supply the [Rust viewport](renderer-parity.md) in every host.
See [Code or model?](#code-or-model-when-a-part-uses-geometry-and-when-a-glb) for when to use a GLB.

## Geometry and behavior in JavaScript

Keep geometry and controls in separate callbacks. Both use the same declared
parameters. For instance, a conveyor's width determines both its visible deck
and the surface that carries cargo.

- `geometry(g, params, ctx)` returns a mesh description. Its
  [placement context](sdk-geometry-flexibility.md) can contain the roller grid
  and flags for each end of the bed. Keep the result deterministic even when
  that context is empty.
- `step(ctx)` or `react(ctx)` sends commands to the simulation. Its
  [behavior context](custom-part-capability-surface.md) provides tag reads,
  sensing and motion controls.

## The authoring ladder

Choose the simplest representation that describes the part.

| Form | When to use it |
|---|---|
| Parameters | Resize an existing shape or change a count in the Inspector. |
| OIP Script `geometry` | Generate parametric links and repeated solids such as rack shelves. |
| Manifest links | Edit individual links and joints in the Part Editor or in the [manifest](../packages/part-sdk/manifest.d.ts). Use a box with `conveys: true` for a powered deck. |
| OIP Script `draw` | Build procedural meshes, such as a belt around end drums, or repeat a mesh across a resolved roller grid. |
| JavaScript `geometry()` | Use the builder operations in the [JavaScript SDK](../packages/part-sdk/index.d.ts) for custom drawing callbacks. |

A rig can combine links and procedural meshes. Set a `MeshPart`'s `link` to the
rig link it should follow. Untagged meshes follow the root. For example, the
[Fence](../examples/parts/fence) and [Safety Gate](../examples/parts/safety-gate)
use a hidden collision box and draw the wire grid separately. The gate's grid
moves with the hinged link.

## Code or model? (when a part uses `geometry()`, and when a GLB)

Use [the authoring guide](part-authoring-guide.md#code-or-a-model-decide-first)
to choose between a procedural shape and a model, and for how a part made of model pieces
resizes. The six-axis robot, gantry and AGV all use models from `public/models/`.

Both GLB primitives and procedural meshes can share [instance batches](webgpu-instancing.md)
across copies, including moving links. A different mesh, render pass or texture page can add a draw.
[The draw budget](../e2e/verify-draw-budget.mjs) checks identical and differently sized parts separately.
For load time, [measure a production build](e2e-and-budgets.md). Generating a mesh costs CPU time,
while loading a model requires a transfer and decoding.

## The core rule: emit a *description*, never host objects

The [JavaScript geometry builder](../packages/part-sdk/index.d.ts) produces
`MeshDescription` objects. A callback returns one description or an array of
`MeshPart` objects.

- Start with `box`, `bevelBox` or `cylinder` for basic solids.
- Use `sweep`, `loft`, `lathe` or `extrude` for profiles. Build paths with
  `sweptPath`, `fillet` and `arc`.
- Use `merge` and `transform` to assemble meshes. For a bore, slot or pocket,
  use `subtract(solid, ...cutters)`. Each input must be a closed solid with
  outward-facing triangles. Boolean cuts cost more than the other operations.
- For custom topology, `surface()` accepts `vertex`, `triangle` and `quad` calls.

### Why part code never touches the renderer

The [part sandbox](part-sandbox.md) gives a script a builder, resolved parameters and a placement
context. It has no access to the DOM, asset loaders or GPU. The [core evaluator](../src/core/geometry/geometryEval.ts)
can therefore run the same deterministic geometry function for the editor and headless tools.
The host can limit vertex and instance counts, cache results and rebuild a shape when a
[resize handle](part-gizmos.md) changes its parameter.

The physical shape comes from the rig or the drawn part's collision declarations.
Physics and placement share [collision shapes](../src/core/geometry/collisionShapes.ts).
Decorative detail can change without changing the surfaces that support cargo.

## Mesh descriptions and instance data

A `MeshDescription` contains flat arrays of `positions` in part-local metres, triangle
`indices` with counterclockwise front faces and per-vertex `uvs`. For a multi-material
part, each `MeshPart` supplies a `desc` and can name a host `finish`, a package
`material` or a rig `link`. Use `instances` to place repeated copies of one template.
The [mesh compiler](../src/render/scene/mesh.ts) derives normals, computes bounds and
packs the vertex data. The [scene table](../src/render/scene/table.ts) assigns a slot
to each instance. Rust owns the GPU buffers.

- **Animated surfaces.** A `MeshPart` declares `scroll` (a scrolling surface, such as belt fabric), `spin` (a
  turning roller) or `squash` (a submesh that compresses while its lamp is lit), and the host animates it.
- **Guard merges.** A rig link declares `sideGuard: 'left' | 'right'` (package format 4), and `rigGuardSide` in
  [guardOpenings.ts](../src/core/guards/guardOpenings.ts) reads it for any part, so a custom part's guards join the host
  guard-merge system.

## The description is the canonical definition

Keep a built-in's shape in its rig and its `draw` block. Each host reads that same
definition. For example, the belt conveyor's geometry depends on its parameters and
placement context. A layout edit can rebuild it. During Play, [belt travel](world-motion.md#conveyor-motion)
updates the surface using simulation time without drawing the part again
on every tick.

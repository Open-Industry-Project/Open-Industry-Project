# Part gizmos and resize handles

Declare a `handle` on a parameter to make it editable in the viewport.
The host draws the handle, detects a drag, clamps the new value to the
parameter's range and commits the edit to undo history. Built-in and custom
parts use the same declarations.

For example, the [Box](../examples/parts/box/behavior.oips) declares its
width along the local Z axis.

```text
param width: number = 0.4 {
  min: 0.1, step: 0.05, label: "Width (m)", handle: { kind: "face", axis: "z" }
};
```

The TypeScript view projects handles, tests pointer hits and sends the
[overlay triangles](../src/render/scene/ink.ts) to the [Rust renderer](../engine/renderer/src/tools.rs).
The editor applies the drag using geometry rules in `src/core/`. The same parameter
drives the handles, Inspector, snapping and saved project in every host.

## The handle kinds (a closed set)

The engine ships a fixed set of handle **kinds**. The author picks one and binds it to a param. Each kind
is a `{ render, drag→value }` pair the engine implements. Adding a kind is an engine change, made only when a
real part needs it, the same rule that governs param types and `ctx` commands.

| kind | binds to | renders | drag yields | used by |
|---|---|---|---|---|
| `face` | a `number` | ± dot on the named face | scalar along that axis (opposite face fixed) | the box X/Z/Y resize dots |
| `arc` | a `number` (the sweep, degrees) + sibling `innerRadiusParam` / `widthParam` | an angle dot on the arc end + a width dot on the outer rim | sweep degrees / width | the curved-conveyor arc handles ([curved-conveyor](../examples/parts/curved-conveyor/behavior.oips)); the dots need only a conveying part, and the manifest's `conveyor: { bed: 'arc' }` makes the part a curved conveyor |
| `path` | `numberList` of `[length, tilt]` | tail dot + one node per row | per-segment length (tail shifts to hold the head) | the belt's tail + segment-end dots |
| `flexPath` | `numberList` of `[x, z]` control points + a length param | an infeed dot (the origin) + one dot per point on the deck plane | a point: that point and the bed length the new path implies (infeed holds). The infeed: the part's position and heading, every point re-expressed so the path holds in the world. A shape past the length range or hinge limit stops at the limit (core `flexPull`) | the flex conveyor, pulled into shape by its points |
| `rigSize` | a `number` + a rig `link` and its local `axis` (`'x'` / `'z'`) | a dot on the link's axis at `value/2`, following the posed link; an `'x'` and a `'z'` handle on one link also draw the outline between them | twice the pointer's distance along that axis | the six-axis robot's EOAT tool size; rig parts only |
| `sweep` | a `numberList` of `[extent, radius, rise, bank]` rows + a sibling `widthParam` | per row an extent dot on the centreline at its end and a rise dot standing outside the deck there, plus one width dot on the outer edge halfway along | the row's extent in its own declared unit (degrees of turn on a curved row, metres on a straight one), the row's rise, or the deck width | the swept bed, a deck that turns and climbs ([part-authoring-guide](part-authoring-guide.md#a-deck-that-turns-and-climbs-the-sweep-bed)); with the manifest's `conveyor: { bed: 'sweep' }` it makes the part a swept conveyor and shapes its deck and collision facets, and without the bed it draws no dots |

**A handle need not bind every number it shapes.** The `sweep` handle's radius column stays an Inspector field,
as the `arc` handle's `innerRadius` does: dragging a radius swings everything downstream of the row about a centre
the pointer is not standing on. A row's extent and rise, and the deck width, are what a pointer can follow.
Every kind is in this table: `partGizmos.test.ts` fails if one is missing.

**The belt's gizmo is a `path` handle**, not a special case. Its tail and segment dots come from
declaring `handle: { kind: 'path', … }` on the `segments` numberList, and `face` on `width`. The
manifest's `conveyor: { bed: 'path' }` is what makes the part a belt conveyor (core `isBeltLike`), and the tail
and segment dots need it too. The layout and pick code composes several handles on one part. Any custom part that
carries a `[length, tilt]` table and declares the `path` bed gets the same handles with no extra code.

A handle may also carry **snap facts**: static geometry the snap engine needs that the handle's param
already anchors.

- The `arc` handle's `endGap` names the tangent lead-in and lead-out its snap ends extend past the arc.
  `endGapParam` (`{ param, scale?, add? }`) makes it track a param instead. The curved belt's is
  `{ param: 'height', scale: 0.5 }`, its end-drum radius. That is the same reach a straight belt of that Frame
  height puts its ends at.
- The `face` handle (on a conveying part's length param) takes `angleFrontParam`/`angleBackParam`, naming the
  sibling params that splay each end face. Declaring either, together with the manifest's
  `conveyor: { bed: 'spur' }`, marks the part a **spur conveyor** (centre-origin parallelogram bed). Validation
  requires the two to match ([partValidate.ts](../src/core/parts/partValidate.ts)), and the spur bed in
  [conveyorBeds.ts](../src/core/conveyor/conveyorBeds.ts) reads both. The host then derives the angled snap ends, the
  splay-covering footprint and collision hull, the opening a merge cuts in the host's guard, and the rail and guard
  snap extents it folds into a declared `guardExtents` param. It also derives `sideGap`, the clearance kept off
  the host's bed edge at a side merge (default 2×flange; neither shipped spur overrides it). See the spur examples
  ([spur-conveyor](../examples/parts/spur-conveyor/behavior.oips),
  [spur-roller-conveyor](../examples/parts/spur-roller-conveyor/behavior.oips)).

The `face` handle also carries a **bay snap**. `bayParam` names a sibling `number` param holding a bay pitch,
and the drag then locks that face's extent to whole multiples of it (at least one bay). This is the storage rack's
per-cell resize: the rack grows a bay at a time along its width, while its depth (the frame) resizes freely.
`bayGateParam` names a boolean param that must be true for the snap to apply (omitted = always on). The extent stays
clamped to the param's min/max. See [rack](../examples/parts/rack/behavior.oips) (`bayParam: 'poleInterval'`, gated
by `enableAutoPoles`). A face param whose name isn't the built-in `length`/`width` (the rack's `depth`) still
resizes correctly, because the host writes the handle's declared param, not a fixed key.

**The vertical face (`axis: 'y'`).** Declaring one gives a base-origin part a top/bottom resize dot. The +Y
dot drags the top with the base fixed. The −Y dot drags the bottom and drops the origin by the height
change. The dot sits on the footprint's top (`partFootprint().y1`), and the drag writes the handle's declared
param. Both must agree with the param, or the dot is drawn in the wrong place. So the footprint reflows its
height from that param, the same way the X/Z axes reflow length/width (the baked `bounds.top` is only the
authoring default). See [shape](../examples/parts/shape/behavior.oips), whose whole size is three face handles.

## Where it lives in the stack

The package stores `handle` in the parameter's [`ParamSpec`](../src/core/parts/partApi.ts).
For a catalog part, edit `behavior.oips` and run `npm run build-parts`. The
following functions read the resulting declarations.

- **`effectiveResize(part)`** derives `{ x, y, z }` from a part's declared `face` handles, and a `path` handle also sets `x` (the static
  building keeps its `PART_DEFS[type].resize` flag). The resize-handle visibility check in
  [controller/gizmo.ts](../src/editor/controller/gizmo.ts) (`pushResizeHandles`) uses it.
- [resize.ts](../src/render/scene/resize.ts) lays out the declared resize handles, including the belt dots for a
  `path` handle. [robot.ts](../src/render/scene/robot.ts) places `rigSize` handles on the posed link.
- `resizePart(part, axis, sign, newExtent)` in [partGeometry.ts](../src/core/parts/partGeometry.ts) applies a
  face-handle drag. It writes the param `resizeParamKey` finds from the part's declared `face` handles, not a
  fixed `axis → 'length' | 'width'` map. The caller clamps the extent to the param's min/max (`partNumberRange`)
  first. `resizePart` applies the bay snap itself. It has no column handling: `path` rows go through the belt
  functions below.

Choose **Select** to see the face handles without the move or rotate gizmo.
A drag changes the part's size parameters. This keeps the geometry, snap
positions and colliders in agreement even on parts whose origin is at one end.

A face-handle drag goes through `resizePart`, which holds the opposite face fixed. For a vertical face it reads
the origin's place in the height off the footprint before and after, so base-origin parts (fence, shape) and
centre-origin cargo (the box) both resize correctly. The other handle kinds have their own paths in
[controller/drag.ts](../src/editor/controller/drag.ts): an `arc` drag writes the sweep or width param with the
position held, the belt dots use core `resizeBeltTail` / `resizeBeltSegmentLength`, a `sweep` dot uses core
`resizeSweepRow`, and a `rigSize` dot writes its param in `moveRigGizmo`. A new size handle is a declared handle
kind whose drag lives in drag.ts and streams transient scenes that commit as one undo step. Its geometry rule
goes in a core resolver (reuse `resizePart` for a face), and a value it writes from a drag is clamped to the
param's range with `partNumberRange`.

## Non-goals

- **An imperative gizmo API** (author-drawn meshes, custom hit-test and drag math, screen-space UI). That would
  make the SDK a general UI toolkit, which this project does not build. When something can't be expressed with
  the existing kinds, add a kind to the engine. Don't give the part a canvas.
- **Gizmos that read sim or tag state.** A handle binds to a *param*, the same side-effect-free contract as
  `geometry(g)`. Coupling between facets goes through shared params, never a back-channel.
- **A second source of truth.** The param is authoritative. The handle never stores geometry of its own.
- **Touch parity.** Coarse-pointer devices already skip the face-cube handles (`IS_COARSE_POINTER` in
  [controller/gizmo.ts](../src/editor/controller/gizmo.ts)). Declared handles inherit that and don't fix it.

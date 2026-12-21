# Roller conveyor incline and rotation

Select a straight roller conveyor and enter **Incline** in the Inspector.
A positive angle raises the discharge end. The whole bed tilts as one piece.
For a flat section followed by a slope, snap two conveyors end to end.
Spur and curved roller conveyors stay level. To check the angle in the viewport,
hold Shift while using the [ruler](../src/render/wgpu/annotations.ts).

## Bed geometry

The [roller rig](../examples/parts/roller-conveyor/rig.json) sets
`inclineParam` to `tiltDeg` and `maxInclineDeg` to 30.
[`rigInclineRad`](../src/core/conveyor/conveyorBeds.ts) clamps the value
to ±30° and converts it to radians. A missing value gives a flat bed.
The placement retains its position and yaw. The rig handles the slope,
so the snap tools can still use a horizontal frame.

The pivot is the centre of the conveying surface. For bed length `L` and
angle `θ`, the head lies at local `x = (L/2) cos θ`, `y = (L/2) sin θ`.
The tail has the opposite offsets. For example, a 3 m bed centred at 2 m
and inclined by 20° has a head height of 2.513 m and a tail height of
1.487 m.

[The rig pose solver](../src/core/rig/rigPose.ts) applies the angle
about local +Z to each root link except the legs. Child links inherit
the rotation. Rendering and collision use the same poses.

- [Machine instances](../src/render/scene/machine.ts) draw the deck and
  guards. [Supports](../src/render/scene/hardware.ts) stay vertical.
  At distance `x` along the bed from its centre, the foot moves to
  `x cos θ` and leg height changes by `x sin θ` on a level floor.
- [Rig collision bodies](../src/sim/rigBuild.ts) follow the link orientations.
  [`attachRigConveyors`](../src/sim/rigConveyors.ts) builds a fixed roller deck
  as an oriented box. Its surface velocity follows the slope along
  `(cos θ, sin θ)` in the local XY plane.
- [`partFootprint`](../src/core/parts/partGeometry.ts) uses the horizontal
  half-length `(L/2) cos θ` to avoid reporting overlap with a correctly
  seated neighbour. Its vertical bounds expand by `(L/2) |sin θ|` above
  and below the centre for selection and camera framing.

## Placement and resizing

[The drop raycast](../src/core/geometry/collisionShapes.ts) tests a slab
with the original bed length rotated about its centre. Using the top of the
selection bounds would place cargo at head height even over the tail.
[Collision proxy tests](../src/render/viewport/collisionProxyMesh.test.ts) cover the slope.

Resizing along the bed shifts its origin vertically by half the change in
length times `sin θ`, with the sign determined by the end being dragged.
The opposite end stays fixed. During preview, `resizePart` adds the vertical
shift to the `rest: 'surfaceBelow'` value so the feet stay planted.
[At the end of every drag that changes a part](../src/editor/controller/pointer.ts),
`reRestSurfaceParams` checks the surface under it. See the
[geometry tests](../src/core/parts/partGizmos.test.ts).

## Snapping and transfers

- `conveyorLocalEnds` reports the projected length and elevation of both ends.
  The snap sets the moving part's height to the target end height minus its
  own end offset. [Incline tests](../src/core/inclineSnap.test.ts) cover
  connections in both directions.
- [Side merges](../src/core/snap/snapConveyor.ts) require a level receiving
  bed so the full opening has one height. An inclined conveyor can still
  discharge onto the side of a level bed.
- [Guard-mounted sensors and diverters](../src/core/snap/snapRails.ts) follow
  the guard at height `x tan θ` above the centre for horizontal offset `x`.
  [Guard junctions](../src/core/guards/guardJunctionIncline.test.ts) convert
  horizontal distances back to lengths along the slope. Track devices such
  as blade stops and chain transfers require a level bed.
- The [roller grid](../src/core/conveyor/rollerGrid.ts) shares pitch only
  across collinear beds with the same slope. At a change of grade, each
  bed keeps its own edge inset.

[The transfer test](../src/sim/inclineJunctionRide.test.ts) runs a
0.3 × 0.4 × 0.3 m carton at 1 m/s over a flat infeed, a 3 m incline and
a flat discharge. At 5°, 15° and 20° it checks eight starting positions,
a rise from impact at the foot below 2 mm, lateral drift below 10 mm
and a discharge speed above 0.95 m/s. At 30° the carton slips back.
The editable angle range does not guarantee transfer for a given load.

## Rotation tool

When the selection includes a conveyor, the [controller](../src/editor/controller/gizmo.ts)
sets `rotateYawOnly`. The [transform tool](../src/render/scene/transform.ts)
shows only the Y ring. [Keyboard constraints](../src/editor/controller/drag.ts)
also respect this restriction.

For a single part, `partGizmoCenter` transforms the footprint's local `cx` and
`cz` offsets to world coordinates. The gizmo and rotation pivot use the same
point. A straight roller rotates about its own origin. A belt's stored origin
is at the tail, so the tail moves around the footprint centre during rotation.
Translation moves the origin directly.

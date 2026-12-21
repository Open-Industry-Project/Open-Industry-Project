# Render flags and placement context

A part can use its resolved placement to draw a mesh that meets a neighbour.
The host supplies grid data through [`GeometryContext`](../src/core/parts/partApi.ts).
OIP Script exposes that data to a [`draw` block](part-authoring-guide.md#procedural-meshes).
A JavaScript part receives it as the third argument to `geometry(g, params, ctx)`.

The [straight roller conveyor](../examples/parts/roller-conveyor/behavior.oips) draws its own instanced banks
with `spin`. Its rig supplies `worldPhase`, `inclineParam` and the `leg` trestle. The curved and spur
conveyors use [shared roller templates](../engine/drawing/src/belt/rollers.rs) through named drawings.

## Why the roller bed stays on the rig tier

The straight bed uses a rig link to distribute rollers on a
[shared pitch grid](seam-resolvers.md#the-roller-grid). Two adjacent beds can have
identical parameters but different offsets from the grid. Their world positions
determine where the rollers go. The rig also supplies `inclineParam` for tilting
the model and collision surfaces together, and `leg` for the trestles.

## Render-only mesh properties on `MeshPart`

Use `castShadow: false` for details that should cast no shadow. Use
`doubleSided: true` for surfaces visible from either side. The
[scene compiler](../src/render/scene/finishes.ts) combines these properties
with the finish and opacity to set the render flags for each surface. The
roller conveyor uses both properties on the strip between beds.

## `GeometryContext`: the placement seam `geometry()` needs

The example has a 75 mm roller pitch and 24 mm roller radius. On a straight run
the gap between adjacent rollers is `75 − 2 × 24 = 27 mm`. With skewed rollers,
a cross member closes the end of the bed. Depending on the grid offset, the
gap between the cross member and the next roller can reach `75 − 24 = 51 mm`.
A fixed strip could overlap a roller near the joint.

The drawing uses the next grid position and the presence of a neighbour to
size a strip for that joint. JavaScript receives these values in this form.

```ts
export interface GeometryContext {
  deltas?: ReadonlyArray<readonly [number, number, number]> // the world-phase grid, part-local
  pitch?: number                                            // its spacing
  butt?: { head: boolean; tail: boolean }                   // does this end abut a collinear neighbour?
}
```

For two collinear beds on the same grid, the next roller centre past the head
is `deltas[last][0] + pitch`. At the tail it is `deltas[0][0] − pitch`. A skewed
bed extends the strip toward the next roller face by at most one radius and
only where the corresponding `butt` flag is set. In OIP Script the tests are
`buttHead()` and `buttTail()`. Leave the ends clear when placement data is
unavailable, for example during a headless part check.

[Render templates](../src/render/scene/templates.ts) derive the flags from
the resolved grid and include them in the drawing cache key. Adding a neighbour
can require a new strip even if all the roller positions stay the same.

[The unit test](../src/render/parts/rollerConveyorRigParity.test.ts) checks
both ends and the free-standing case.

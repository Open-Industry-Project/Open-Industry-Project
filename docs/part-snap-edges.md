# Tiling rectangular parts edge to edge

Floor markings and platforms use `snap.tile`. During a drag the moving part
slides along the target edge and rotates in 90° increments relative to the
target. A floor marking also accepts `cornerFlush` positions so a long
marking can align with a corner of a shorter one.

## The declaration

Declare a group, the two parameters that size the rectangle and, optionally,
`cornerFlush`. The loader maps the legacy script field `edges` to `tile`.

The [floor marking](../examples/parts/floor-marking/rig.json) uses the length and
width from [its script](../examples/parts/floor-marking/behavior.oips).

```json
{
  "snap": {
    "tile": {
      "group": "floorMarking",
      "lengthParam": "length",
      "widthParam": "width",
      "cornerFlush": true
    }
  }
}
```

- **`group`** must match on both parts. The catalog uses `'floorMarking'` for
  floor markings and `'platformDeck'` for platforms. Custom parts can declare
  their own group strings.
- **`lengthParam` / `widthParam`**: the rectangle half-extents are `length/2` (local X) and `width/2` (local Z),
  read from the **instance** params (not baked bounds), so a resized marking matches. This matches how
  [surfaces](part-snap-surfaces.md) name their extent params.
- **`cornerFlush`**: opt into the shared-corner candidates (floor markings). Omit for a plain centre-slide
  edge (the platform-deck behaviour).

The part never sees its neighbour. The host reads both rectangles and resolves the pose, the same contract as
`SnapMount` / `SnapSurface` / `rest`: the part declares data, and the host resolves. Decks sit coplanar:
`y := target y`.

## How a match happens

A `tile` declaration compiles to a `rect` plug ([part-snap-connectors.md](part-snap-connectors.md)); the mates
table (`solvePlug` in [snapFeatures.ts](../src/core/snap/snapFeatures.ts)) solves it against the target's own
`tile` through `snapTile`, whose candidate loop (`flushOnEdges`) it shares with ambient `flush`:

1. Both parts must declare `tile` in the same `group`, else `null`.
2. Read half-extents from each part's named length/width params.
3. For every (target edge × moving edge) pair, pick the 90-degree-step yaw whose moving-outward is most
   anti-parallel to the target-outward; clamp the moving-edge centre onto the target edge (slide); if
   `cornerFlush`, also try the two shared-corner spots.
4. The lowest cost (`move + SNAP_ROTATION_COST_WEIGHT·Δrot`) is chosen, gated by the visible threshold and height
   tolerance.

**Broadphase sizing.** `snapTile` reads its rectangle from params, and the pre-filter (`xzDistToTargetBox`)
uses the part's footprint, which reflows from the instance's `face`-handle params (`reflowFaceDims` in
[partGeometry.ts](../src/core/parts/partGeometry.ts), via `effectiveResize`), so a resized tile passes the pre-filter at
its real size.

## Proof

[snapFeatures.test.ts](../src/core/snap/snapFeatures.test.ts) drives SDK markings (synthetic packages,
`customMarkingPkg`) and asserts pinned poses + junctions (to 9 decimals) across three scenarios
(edge slide, corner-flush overhang and 90-degree-step orientation), plus a group-isolation case (a `'deck'`-group
part is inert to a `'floorMarking'` mover).

## Platform decks

The [platform manifest](../examples/parts/platform/rig.json) omits `cornerFlush`.
Decks must be within the height tolerance. The snap brings their tops to the
same elevation. [The catalog test](../src/editor/parts/bundledPackageData.test.ts)
checks that two platforms can still tile.

A [barrier](part-snap-edge-mount.md) or [staircase](part-snap-stairs.md)
attaches to an edge using `snap.edgeMount`.

## Non-goals

- **Height / stacking** beyond coplanar decks (a mezzanine stepping up). The snap has no Y rule for it.
- **Tail-origin rectangles.** The snap assumes centre-origin (like the shipped marking), so an off-centre
  footprint does not seat correctly.

# Railing openings and deck cuts

A staircase can open a platform railing, cut a stairwell and adjust its
height to meet the deck. A diverter can open a conveyor guard. Each part
declares the effects of its connection so custom parts such as ramps and
chutes can use the same operations.

[Guard and cut tests](../src/editor/guardHoles.test.ts) and [structure cut tests](../src/core/structureCuts.test.ts)
check the openings, cuts and resulting collision geometry. [Snap tests](../src/core/snap/snapFeatures.test.ts)
check the placement.

## The model

- **Edges come from what the host already is.** A `deck` surface (`snap.surfaces`) has four edges, `posX`, `negX`,
  `posZ`, `negZ`. The surface needs a `heightParam` for the host's cuts (`opens`, `notch`, `lift`) to resolve, and
  for a guest that climbs from the floor. Without one a guest still seats, but nothing is cut. A conveyor bed has two
  guard edges, derived from its geometry.
- **A guest meets an edge through a connector it already declares.**
  - `snap.edgeMount` meets a deck edge. Facing `'along'` (the default) it lies on the rim, coplanar: a barrier, a gate.
    Facing `'into'` its `at` point (moved by `atParams`) sits on the edge and its `alongParam` width runs along it: a
    flight, a ramp, a ladder. With `fromFloor: { param }` it stands on the host's floor, and the host fits that param so
    the contact reaches the deck. The param must drive an axis-1 `atParams` entry. Its scale is the rise per unit, and
    the fit rounds to whole units.
  - `snap.mounts[i]` onto `conveyorGuard` meets a guard edge.
  - A conveyor's own ends meet guard edges implicitly (conveyor geometry, not vocabulary).
- **The guest declares the effects:**
  - `opens` (edgeMount or mount): cut the host's edge where the guest meets it, as wide as the guest.
  - `notch` (edgeMount `'into'`): where the guest's footprint (origin to `at`, `alongParam` wide) crosses the deck
    plane, cut the host's `notchable` box link (`RigLink.notchable` in [partPackage.ts](../src/core/parts/partPackage.ts),
    the cut in [structureCuts.ts](../src/core/structureCuts.ts)). A stairwell.
  - `lift` (edgeMount `'into'`): raise the whole guest so `at` sits flush on the deck top, absorbing the residual of a
    whole-unit `fromFloor` fit.
- **Links react by declaration:**
  - host link `onEdge: 'posX'`: this link runs on that edge, and an `opens` guest cuts it (boxes split into the kept
    spans, array posts in the gap drop out, framing posts appear at the gap edges).
  - guest link `anchor: 'floor'`: when `lift` raises the part, this link stretches back down to the floor.
  - guest link `dropWhenMounted: true`: while the mount holds (a `lift` guest meeting a deck edge), this link is left
    out, mesh and collider: the deck takes its place. The stairs' own top landing, which the deck replaces.

The shipped stairs declare `edgeMount` facing `'into'` with `fromFloor` on `numSteps` and all three effects
(`opens`, `notch`, `lift`). The full declaration is in [part-snap-stairs.md](part-snap-stairs.md#the-two-halves).

A gate in a platform railing is `edgeMount: { accepts: 'deck', alongParam: 'width', reach: 1, opens: true }`. A ramp is
the stairs' declaration with a length param in place of the step count, with one caveat. `fromFloor` fits its param in
whole units: rounded, at least 1, and clamped to the param's declared range. The rise it fits to is the deck height,
and at least `STAIRS_MIN_RISE` ([snapEdges.ts](../src/core/snap/snapEdges.ts) `snapEdgeMountInto`). So a ramp gets a
continuous fit only by making its unit small (a fine `scale` on the axis-1 `atParams` entry), and `lift` absorbs the
residual.

## Where it lives

| Piece | File |
|---|---|
| Connector fields (`SnapEdgeMount`, `SnapParamOffset`, `SnapMount.opens`) | [partApi.ts](../src/core/parts/partApi.ts) |
| Rig fields (`onEdge`, `anchor` and `dropWhenMounted`) | [Types](../src/core/parts/partPackage.ts), [rig validation](../src/core/parts/partValidateRig.ts) and [snap validation](../src/core/parts/partValidate.ts) |
| the contact point, shared by the seat and the cut so they cannot disagree | [snapConnectors.ts](../src/core/snap/snapConnectors.ts) `edgeMountContact` |
| the seat (`'along'`: `snapEdgeMount`; `'into'`: `snapEdgeMountInto`) | [snapEdges.ts](../src/core/snap/snapEdges.ts) |
| which guests meet which edges, and the gaps, notches and lifts | [structureConnections.ts](../src/core/structureConnections.ts) |
| the cut rig render and sim both build from (`onEdge`, `anchor`, `dropWhenMounted`) | [structureCuts.ts](../src/core/structureCuts.ts) |
| a mount that opens a guard | [partGeometry.ts](../src/core/parts/partGeometry.ts) `isGuardPusher` / `guardPusherContacts` |

## Compatibility

The validator reports the replacements for the retired fields `railing`,
`stairFoot`, `snap.stairMount` and `role`. The oldest supported stored
package format is 4.

## Conveyor guard sides

A conveyor's guard link declares its side, `sideGuard: 'left' | 'right'` (or `sideRail` for a
below-deck rail) on `RigLink` in [partPackage.ts](../src/core/parts/partPackage.ts). `rigGuardSide` in
[guardOpenings.ts](../src/core/guards/guardOpenings.ts) reads it. Nothing is inferred from an offset.

## Limits

- **`chain` and `tile`** (barrier chaining, floor-marking tiling) do not cut the host.
- **One rectangular deck per host.**

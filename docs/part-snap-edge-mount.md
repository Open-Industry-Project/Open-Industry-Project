# Mounting a part along a deck edge

Use `snap.edgeMount` with the default `'along'` facing for a part that lies
along a deck edge, such as a barrier or gate. Use [`'into'`](part-snap-stairs.md)
for a part that climbs from the floor. A mount can also
[open a gap in a railing](part-snap-cuts.md).

## The two halves

- The platform declares a rectangular [`SnapSurface`](part-snap-surfaces.md)
  with four available edges.

  ```js
  snap: { surfaces: [{ kind: 'deck', lengthParam: 'length', widthParam: 'width' }] }
  ```
  This reuses `surfaces`, the surfaces other parts mount onto. The `kind` string tells the consumer how to read
  it. A device's `mounts.accepts: 'conveyorGuard'` reads a surface as a *rail pair*, and an
  `edgeMount.accepts: 'deck'` reads one as a *rectangle*. The kinds differ, so neither reads the other's surface.

- **Mover** declares where it seats:
  ```js
  snap: { edgeMount: { accepts: 'deck', alongParam: 'length', reach: 3, outwardOffset: 0.05 } }
  ```
  - **`accepts`**: the deck-surface kind it seeks.
  - **`alongParam`**: the param whose extent runs along the edge. The seat slides along and clamps within the
    edge by `alongParam/2`. A mover wider than the edge has no valid slide range, so it centres on the edge
    and overhangs evenly rather than pinning its centre on the far corner.
  - **`reach`**: engage distance (a guard rail's loose ~3 m, a fence's tight ~1 m).
  - **`outwardOffset`**: push the origin out from the edge (a guard rail's half-post standoff). A fence omits it
    and seats flush.

A barrier can declare both [`chain`](part-snap-chain.md) and `edgeMount`.
It can join another barrier or sit on a deck rim. If more than one option
matches, the [ranking rule](part-snap-connectors.md#one-ranking-rule) decides.

The catalog platform already includes railings that follow deck dimensions
and openings. Use a separate `'along'` mount for a custom part, taking care
to avoid overlapping the platform's own railings. The catalog stairs use
the `'into'` facing.

## How a match happens

`snapEdgeMount` (in [snapEdges.ts](../src/core/snap/snapEdges.ts)):

1. Read the target's `surfaces` entry whose `kind === accepts` → the deck rectangle (its length/width params).
2. Height gate `|Δy| ≤ tolerance`, decks coplanar.
3. `nearestRectEdge` on the deck; `clampAlongEdge` by the mover's `alongParam/2` (slide, bounded by the edge).
4. Pose at the contact, `+X` along the edge / `+Z` outward, pushed out by `outwardOffset`.
5. Gated by `reach`. Junction stays on the edge contact (not the offset origin).

## Proof

[snapFeatures.test.ts](../src/core/snap/snapFeatures.test.ts) (`customEdgeMountPkg`, `customDeckHostPkg`) drives
synthetic custom barriers onto a synthetic custom deck host and asserts pinned poses: a guard-rail-style mount
nudged out the half-post, a fence-style mount seated flush and sliding along the edge, a mover wider than the
edge centred on it, and an edge-mount inert against a host advertising no matching deck kind.

## Non-goals

- **Multiple decks / non-rectangular decks.** The snap reads one rectangular deck from length/width params.
- **Self-describing surfaces.** `surfaces` kinds (`'conveyorGuard'`, `'deck'`) share one namespace across
  consumers, and the consuming matcher determines geometry. A surface does not describe its own shape.

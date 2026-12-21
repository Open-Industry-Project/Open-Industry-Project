# Snapping stairs to a platform

A staircase uses an [`edgeMount`](part-snap-edge-mount.md) facing `'into'`
the deck. The snap aligns the top landing with a deck edge and adjusts the
step count to span the distance from the floor. See [deck cuts](part-snap-cuts.md)
for the resulting railing opening and notch.

## The two halves

- The platform advertises a `SnapSurface` of kind `'deck'` in its manifest.
  `heightParam` names the deck's elevation above the floor.

  ```js
  snap: { surfaces: [{ kind: 'deck', lengthParam: 'length', widthParam: 'width', heightParam: 'height' }] }
  ```
  `heightParam` is optional on a surface. A conveyor's `'conveyorGuard'` has no meaningful elevation and omits
  it. An `'along'` edge-mount ignores it (it sits coplanar), so one deck surface serves both facings.

- The [stairs manifest](../examples/parts/stairs/rig.json) declares the contact
  point and references parameters from [`behavior.oips`](../examples/parts/stairs/behavior.oips).

  ```js
  snap: {
    edgeMount: {
      accepts: 'deck', alongParam: 'width', reach: 3, facing: 'into',
      at: [0, 0, 0],                                     // the top of the flight (the deck is its landing)
      atParams: [{ axis: 0, param: 'numSteps', scale: 0.28 }, { axis: 1, param: 'numSteps', scale: 0.178 }],
      fromFloor: { param: 'numSteps' },                  // fit the step count to the deck height
      opens: true, notch: true, lift: true,
    },
  }
  ```
  - **`accepts`**: the deck-surface kind it seeks (`'deck'`).
  - **`alongParam`**: the flight width. Half of it clamps the slide along the edge, so the flight can't overhang
    the deck corner. A flight wider than the edge has no valid slide range, so it centres on the edge and
    overhangs evenly rather than seating flush to one corner.
  - **`at` + `atParams`**: the contact point, in the part's frame: the flight's top, `numSteps · 0.28` along X
    (tread) and `numSteps · 0.178` up Y (rise).
  - **`fromFloor`**: the param the host **fits** so the contact reaches the deck: `numSteps` becomes
    `round(targetRise / rise)` (step 3 below). Applied with the pose as one undo entry (like the blade stop's
    width fit).
  - **`reach`**: engage distance (~3 m).
  - **`opens` / `notch` / `lift`**: what meeting the edge does to the platform and the flight (below).

A package declaring the format 2 `snap.stairMount` fails validation by name
([partValidate.ts](../src/core/parts/partValidate.ts)).

## How a match happens

`snapEdgeMountInto` (in [snapEdges.ts](../src/core/snap/snapEdges.ts)) works in the SDK stair's
**foot-origin, +X-up-slope** frame:

1. Read the target's `surfaces` entry whose `kind === accepts` and carries a `heightParam` → deck length/width
   and its elevation. No such surface → no snap.
2. `deckTop = target.y`, and `dHeight` is the deck's `heightParam` value. `floorY = deckTop − dHeight`.
   `targetRise = max(STAIRS_MIN_RISE, dHeight)`.
3. `steps = round(targetRise / rise)`, clamped to the mover's own `numSteps` range; `run = steps·tread`.
4. `nearestRectEdge` on the deck; `clampAlongEdge` by `width/2` (slide, bounded by the edge).
5. Pose so the flight's **top** (the contact `at`: `run` along X) is at the contact and its **foot** sits
   `run` outward from the edge. Local `+X` points into the deck (`−outward`), width runs along the edge, and
   origin Y = `floorY` (foot on the floor). The whole flight sits outside the deck, butting the edge, and the
   deck is its landing (below).
6. Gated by `reach` (horizontal) and a height-scaled tolerance `max(SNAP_HEIGHT_TOLERANCE, targetRise·0.5 +
   SNAP_STAIRS_HEIGHT_PADDING)`. Junction sits on the deck edge at the deck top.

## Top landing + deck connection

A freestanding flight has a 0.76 m landing on two bearers, a cross tie and two legs with base plates.
The landing and its supports carry `dropWhenMounted`. When the top tread seats against a platform,
the deck replaces the whole landing. The flight keeps its own head posts, so its handrails have a
return even when the platform railing is off. Hiding the stair rails leaves the stringers and supports in place.

Both parts use the same rail sections, heights and paint defaults. Change them in the
[platform](../examples/parts/platform/) and the [stairs](../examples/parts/stairs/) together. `color` paints the frame and `railColor`
paints the guard rails, toe boards and stair nosings.

When the flight's top snaps against a deck, the geometry-derived **structure connection**
([structureConnections.ts](../src/core/structureConnections.ts) → [structureCuts.ts](../src/core/structureCuts.ts))
applies the declared effects:

- **Whole-flight lift** (`lift`). `applyStairLift` shifts the entire flight by the difference between the
  deck height and the top tread, plus 1 mm to avoid coplanar faces. The sloping and horizontal rails meet
  at the same heights above their walking surfaces (1.07 m and 0.54 m). The newels and stringer foot plates
  use `anchor: 'floor'` to absorb the difference at the first step. The bolted shoes stay at the part
  origin. A filler plate closes the gap under the first riser when the flight rises.
- **Landing dropped**. `applyStairLift` leaves out the landing plate, support frame, flat rails, far posts,
  kick plates and landing guard walls, even at zero lift.
- **Railing opening and gap framing** (`opens`). `applyPlatformCut` splits the rails, toe board and hidden
  wall at the flight edges. The post and shoe arrays share the same distribution and edge marker, so
  each gap post sits in a socket on the beam flange. The stair's slightly wider head post fits over the
  platform post. The sloping rails end inside it. Each stringer has a level top cut and a plumb end
  over the platform's edge beam (the `stringerHead` boxes).
- **Deck notch** (`notch`): a rectangular hole where the stair's footprint (foot → flight top) overlaps the deck
  interior. The edge-flush snap leaves the flight entirely outside, so there is no hole. The notch cuts one
  when a stair is placed over the deck, so its stairwell isn't buried under solid deck.

### Known limits

- **Fixed rise per step.** The SDK flight's rise is a rig constant (0.178), so only the integer step *count* is
  tuned. The whole-flight lift absorbs the residual of up to **half a step** at the foot, as a slightly taller or
  shorter first riser bridged by the `anchor: 'floor'` extensions. The per-step rise is not re-derived.
- **Rectangular deck hole.** The rig deck is a box link, so the interior-overlap carve is an axis-aligned
  rectangle (the stair footprint's AABB). A convex hull would be exact, but the rectangle is enough for the box
  deck. The common edge-flush snap needs no hole at all.
- **Top endpoint only.** Only the flight *top* opens a railing. A stair whose *foot* meets a lower deck (a run
  between two platforms) doesn't open that lower railing.

## Proof

[snapFeatures.test.ts](../src/core/snap/snapFeatures.test.ts) drops an SDK stair near a deck host advertising a
height and asserts: the top seats on the nearest edge with the foot `run` outward and on the deck's floor,
`+X` pointing into the deck, `numSteps` fitted to the deck, the slide clamps by half the width, a
shorter deck yields fewer steps, and the snap is inert against a deck advertising no height / a drop out of
reach. The cuts are covered by [structureCuts.test.ts](../src/core/structureCuts.test.ts) and
[accessStructure.test.ts](../src/render/scene/accessStructure.test.ts), which checks the rendered parts as
the stairs attach, the platform railing switches off and the stairs move away.

## Non-goals

- **Exact-flush top** would need a run/rise-parametric flight. The SDK stair is fixed-slope by construction,
  so the lift absorbs the residual instead.
- **Bottom-endpoint connection and convex-hull deck holes** are not supported (see Known limits).
- **Multiple decks / non-rectangular decks.** The snap reads one rectangular deck from length/width params.
- **Barriers seated on a platform edge.** The platform's own railing does that job. See
  [part-snap-edge-mount.md](part-snap-edge-mount.md).

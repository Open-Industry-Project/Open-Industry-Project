# Joining barriers end to end

Use `snap.chain` for guard rails, fences and gates. A straight join aligns
the two parts end to end. At a right angle, the moving part hides its end
post and the target keeps or restores its own. The editor applies both
parameter changes in one undo step (`paramOverrides` and `targetParamOverrides`).

## The declaration

The [guard rail manifest](../examples/parts/guardRail/rig.json) declares the connector.
Its [OIP Script](../examples/parts/guardRail/behavior.oips) defines the length and
two boolean post settings referenced here.

```json
{
  "snap": {
    "chain": {
      "group": "guardRail",
      "lengthParam": "length",
      "reach": 3,
      "omitStartParam": "omitPostStart",
      "omitEndParam": "omitPostEnd"
    }
  }
}
```

- **`group`**: the barrier family. Guard rails declare one group, a **fence and a safety gate share another**
  (they chain together), and the two never mix. A new group is a new string, with no engine change.
- **`lengthParam`**: the linear extent, read from the **instance** param so a resized barrier matches, consistent
  with [edges](part-snap-edges.md) / [surfaces](part-snap-surfaces.md).
- **`reach`** sets the maximum snap distance in metres.
- **`omitStartParam` / `omitEndParam`**: the boolean params for the two end posts. Omit both for a linear part
  with no shared-post concept (then the snap sets no overrides).

## How a match happens

The [snap solver](../src/core/snap/snapFeatures.ts) applies these rules.

1. Require the same `group` and a height difference within tolerance.
2. If the absolute dot product of the forward directions is at least 0.5,
   extend the run at the nearer target end. `nearerYaw` picks the closer
   orientation. Both post settings on the moving part reset to `false`.
3. Otherwise form a right angle at the nearest pair of ends. Hide the mover's
   mating post (`omitEnd` at +X, `omitStart` at −X) and show the target's post.
4. Reject moves beyond the moving part's `reach`.

## Who declares it

| Part | `group` | `reach` (m) |
|---|---|---:|
| `oip.fence` | `barrierFence` | 1 |
| `oip.safety-gate` | `barrierFence` | 1 |
| `oip.guard-rail` | `guardRail` | 3 |

All three name `length`, `omitPostStart` and `omitPostEnd`. The snap assumes
the origin is at the centre, with ends at `±length/2`.
[Mounting on a deck](part-snap-edge-mount.md) uses a separate declaration.

## Proof

[Solver tests](../src/core/snap/snapFeatures.test.ts) check position,
orientation and post settings for straight runs and both corner orientations.
They also cover reach and incompatible groups. [Catalog tests](../src/editor/parts/bundledPackageData.test.ts)
join a gate to a fence using the actual catalog definitions.

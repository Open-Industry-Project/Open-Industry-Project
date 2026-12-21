# Mounting surfaces

A host declares a surface in `snap.surfaces`. A device declares its contact
point and the surface it accepts in `snap.mounts`. For example, a stand or
machine frame can accept a conveyor sensor by offering the same rail geometry.

## Declaring a rail pair

This manifest fragment uses two parameters to size the rails in the host's
local frame.

```json
{
  "snap": {
    "surfaces": [
      { "kind": "conveyorGuard", "lengthParam": "length", "widthParam": "width" }
    ]
  }
}
```

Declare `length` and `width` as number parameters in the behavior file.
The host projects the mounting point onto the surface and computes the device pose.

## How a match happens

`SnapMount.accepts` is a **live dispatch key**. When a device is dragged near a target,
`railSocketsOf(target, accepts)` in [snapRails.ts](../src/core/snap/snapRails.ts) lists every rail socket of
that kind the target offers, and the mount is solved against each. The best-ranked one is taken, by the rule of
[part-snap-connectors.md](part-snap-connectors.md):

1. If `accepts === 'conveyorGuard'`, a conveyor with a `path` (belt-like) bed or a rectangle bed (`straight`
   or `spur`, read by `rectangleBedOf`) advertises it automatically. An `arc`, `sweep` or `turntable` bed has
   no implicit guard rails. The rails are inferred from the bed by `straightGuardHost`, at **that bed's own
   origin convention** (`isTailOriginConveyor`, the same predicate the side-merge segments use). A belt-like
   bed is tail-origin (bed `x 0..length`). Its mounting rail runs to the ends of its frame (`partFootprint`),
   which reach past the bed by the end drums, so a device can stand at the discharge end where the belt hands
   over. A straight or spur bed, such as the SDK roller bed, is centre-origin, and its rail runs
   `x −length/2..+length/2`. Assuming the tail form here would shift the mountable band half a bed forward on
   a centre-origin host. The rear half of a roller bed would then refuse a device, and a bed's length of empty
   air past its discharge end would accept one.
2. Each of the target's `snap.surfaces` whose `kind === accepts` is a rail pair. Its `lengthParam`/`widthParam`
   give the rail extent (centre-origin `x −L/2..+L/2`, matching a custom part's centred footprint). Every
   matching surface counts, alongside a conveyor's implicit guards.
3. No match → no socket → **no snap**, even over a conveyor. A device seeking an unknown kind snaps to nothing,
   and a conveyor takes only a device whose `accepts` names a kind it offers.

The point-to-segment mount math (nearer-rail pick, contact projection, outward normal, facing gate,
`fitRangeParam` auto-fit) is shared verbatim between the conveyor and the declared-surface paths. The host
descriptor is a rail X-range `[x0, x1]` at `z = ±width/2` either way.

## Surface names and geometry

`SnapSurface.kind` is a string matched against the moving part's `accepts`.
Use these names to work with the catalog.

| Name | Used by | Geometry |
|---|---|---|
| `conveyorGuard` | `mounts` for sensors and diverters | Two side rails at `z = ±width/2`. A declared surface is flat and centred along local X. |
| `deck` | `edgeMount` for [platform edges](part-snap-edge-mount.md) and [stairs](part-snap-stairs.md) | A centred rectangle with four edges. Add `heightParam` for floor fitting or [deck cuts](part-snap-cuts.md). |

A custom host and mover can use a matching name for an existing geometry.
A new geometry needs a corresponding solver in the [snap engine](part-snap-connectors.md#adding-to-the-model).
A `face` mount uses the footprint directly.

## Where it lives in the stack

- **`SnapSurface`** + `SnapSpec.surfaces` on the SDK ([partApi.ts](../src/core/parts/partApi.ts)); declared in the
  part's manifest (`rig.json`'s `snap`) like `mounts`/`track`, and lifted into the public
  `@oip/part-sdk` `index.d.ts` by `npm run build-part-sdk`.
- **Validation** in [partValidate.ts](../src/core/parts/partValidate.ts) (`validateSnap`), mirroring the `mounts`
  checks: `kind`/`lengthParam`/`widthParam` must be non-empty strings.
- **Dispatch** in [snapFeatures.ts](../src/core/snap/snapFeatures.ts) (`solvePlug`) and [snapRails.ts](../src/core/snap/snapRails.ts): `railSocketsOf(target, accepts)` resolves
  the rail sockets (`railPair`, for a conveyor's guards or a surface), and
  `seatOnRail` seats the mount on the one an approach picks.
- **Proof** in [snapFeatures.test.ts](../src/core/snap/snapFeatures.test.ts): an unmodified SDK sensor mounts on a
  non-conveyor rail purely via `accepts` matching, and an unknown `accepts` snaps to nothing.

## Non-goals

- **Inclined / non-flat declared surfaces** (`beltPath`): a declared surface's rails are flat, at the part's
  origin height, and the declaration has no height sampler for a ramped mount surface. A conveyor's own guard
  rails are not limited this way. They follow a belt's tilted segments and an inclined straight's tilt, so a
  device seats at the rail's height where it lands.
- **Explicit-segment surfaces**: surfaces reuse the conveyor's parallel-rail-pair model. Arbitrary mountable
  geometry needs an explicit segment list or a different kind. (The top-face case is the `deck` kind.)
- **Roller grids.** Use `track` to align with roller stations and the gaps between them.
  The [grid](seam-resolvers.md#the-roller-grid) depends on neighbouring conveyors.
- **Drag direction.** Drag the device toward the host to initiate the snap.
- **Naming.** `sideRail` is a [rig link field](../src/core/parts/partPackage.ts)
  for a rail below the deck. `conveyorGuard` is the surface name for mounting a device.

# JavaScript part callbacks

A legacy JavaScript part runs `step(ctx)` each simulation step or `react(ctx)` when its
inputs change or it requests another call. The host exposes a part's inputs and
accepts commands through `PartContext`. This JavaScript callback surface is frozen at
Part SDK level 63 (`src/core/parts/partSdk.ts`): existing JavaScript parts still run,
and no new JavaScript APIs will be added. Write new parts in
[OIP Script](part-authoring-guide.md#oip-script) and see the
[migration guide](javascript-migration.md).

## Why the surface is curated

- **Reproducibility.** Use `ctx.simTime` and `ctx.dt` for simulation time. Each
  `ctx.rng()` call advances a deterministic sequence seeded from the resolved
  parameters. The [source scan](../src/core/determinism.ts) and
  [runtime shims](../src/core/parts/partScript.ts) restrict access to the
  system clock and unseeded randomness.
- **Isolation.** A shared project includes the author's code. Callbacks receive
  copies of inputs and access to specific operations. When adding an operation,
  check the [sandbox boundary](part-sandbox.md#what-part-code-is-handed-and-what-comes-back).
  Keep scene, physics and renderer objects out of the interface.

See [SDK compatibility](../packages/part-sdk/README.md#stability) before upgrading.
Stored manifest migrations leave the JavaScript source unchanged.

## The surface

The author-facing [SDK](../packages/part-sdk/index.d.ts) derives `PartContext` from
[partApi.ts](../src/core/parts/partApi.ts). The table summarizes common inputs.

| Input | What the callback can observe |
|---|---|
| Placement | `params`, `position`, `forward` and `heading()` |
| Signals | `readTag`, `readNumber`, `readText`, `rising`, `falling` and `tagDriven` |
| Operator | `used()` reports a Use action |
| Sensors | `sense` reports a beam hit, distance, colour and any marks. `zone` counts cargo, `zoneAge` sums its age and `marked` counts matching marks. |
| Load cell | `weight` reads the supported load in kg. `contact` detects loose cargo touching any face. |
| Motion | `measured.joints`, `measured.grips` and servo feedback report applied state |
| Stock | `magazine` reports stock and dispensing state for a magazine link |
| Interlock | `conveyorRunning` reads the running state of a referenced conveyor |

### Sensing must be discrete

A device exposes measurements through its declared links. For example, a
photoeye can write a tag when a case enters its beam. A PLC can estimate travel
from that edge and the conveyor encoder. The estimate depends on the case
moving with the belt. Slip or a blocked case can introduce an error.

Do not expose a general list of nearby cargo, object positions or velocities to
callbacks. If the control program needs a new measurement, define what a specific
sensor can observe. For example, a [camera link](live-link.md#cameras) supplies
images to an external vision program. That program can return results through
a PLC input. The part callback has no access to the images.

### Commands

The host collects commands during the callback and applies them in a fixed
phase order. [embeddedBehavior.ts](../src/sim/embeddedBehavior.ts) validates
returned values before passing them to the simulation.

- **Conveyors** use `setSurfaceVelocity`, `setArcSurfaceVelocity`,
  `setSurfaceSpeed` or `setDeckDrive`. `countTravel` requests encoder updates
  even on steps when a reactive part sleeps.
- **Devices** use `setJoint`, `setGrip`, `setEmissive`, `setSubPose`, servo commands
  or `drive` for a vehicle.
- **Signals and readouts** use `writeTag`, `writeNumber`, `writeText`, `report`
  and `display`.
- **Cargo** operations include `spawn`, `despawn`, `dispense`, `mark`, `markHit`,
  `dress`, `join` and `become`. A callback can spawn at most eight bodies per
  step (`MAX_SPAWNS_PER_TICK`).
- **Scheduling** uses `again()` for another call on the next step or
  `wakeAt(seconds)` for a deadline on the part's `clock()`.

Use tags to exchange signals between parts. Direct calls into another part
would make results depend on execution order. Keep [procedural geometry](procedural-geometry.md)
in its own callback so the host can rebuild it independently of the simulation.

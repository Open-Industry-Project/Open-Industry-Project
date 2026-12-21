# Scene-change consumers

During a drag, an Inspector scrub or a collaborator's edit, the controller can send
a new scene to the view about 60 times a second. Each viewer update should touch
only the data it depends on. Resizing a robot tool, for example, should leave the
cargo frame and sensor readings unchanged.

## The model

[Factory.sync](../src/render/scene/factory.ts) builds a [SceneDelta](../src/core/scene/sceneDelta.ts)
with the previous and next versions of each part added, removed or updated.
A part can also change because a neighbour moved or a parent became hidden.
Moving a parent updates the world coordinates of all its descendants. Loading
a scene, changing the package registry or refreshing a package requests a full
update because existing part references can now resolve to different geometry.

[Scene consumers](../src/render/viewport/viewSceneConsumers.ts) run in registration
order after the view has updated its entries.

- `reads` checks both versions of each changed part. Checking the previous version
  catches removals and changes that make a part stop matching.
- `apply(delta)` runs when a matching part changes or the delta requests a full update.
- `reads: 'self'` runs on every sync. Reserve it for a consumer that can compare its
  own cached inputs efficiently and whose dependencies cannot be expressed by a
  part predicate. Explain the dependency at registration.
- `audit()` compares the retained output with a fresh calculation at idle.
  `view.auditMergeCoherence()` calls these checks through `Factory.audit()`.

| Consumer | Dependencies | Audit |
|---|---|---|
| `idleCargoFrame` | `memoizeAuthoredCargoFrame` tracks cargo, unit loads, parent edges and the registry. It uses `'self'` because even a group without cargo geometry can hide a load or change its membership. | Compare the retained frame with `buildAuthoredCargoFrame`. |
| `sensorBeams` | `drawsSensorBeam` identifies parts with beams. A changed cargo frame can also invalidate readings. | Compare each reading with a fresh probe in `beams.audit`. |

## Adding a consumer

Register the reaction in [Factory](../src/render/scene/factory.ts). Write the idle
audit first so it catches stale output when `reads` misses an indirect dependency.
For a pure calculation over parts, call a `memoizeByParticipants` or
`memoizeLocalized` function from the consumer. See [seam resolvers](seam-resolvers.md).

[SceneTable](../src/render/scene/table.ts) sends updates for affected rows.
Structural changes can shift numeric rows, so keep the instance and resolve its
row when submitting. The table audit checks batch ranges, occupancy and the active
triangle count.

## Checking interactive edits

[The interaction budget](../e2e/verify-interaction-budget.mjs) streams six edits
through `store.setTransient`, one step per frame. It tests the original scene,
twice the equipment and twice the equipment with twice the cargo. Each stream
must avoid storage writes and pass the scene and sensor audits.

| Edit | Expected sensor work |
|---|---|
| Robot tool size or conveyor speed | No sensor probes |
| Box position | Probe affected sensors without a full pass |
| Sensor position | Probe only the moved sensor, at most once per step |
| Conveyor position or rack length | Match the readings from fresh probes |

The gate checks median time per step, normalized by cargo row count for box
moves. Some work still scales with scene size, including the part reference
checks, `resolveScene` classification and structure connections, and the
controller's idle pose loop. Profile these on a production build with
`node e2e/probes/stream-edit-profile.mjs`.

## Procedural geometry inputs

[GeometryInputs](../src/core/geometry/geometryInputs.ts) records the parameter
names a drawn part or procedural rig reads while emitting meshes and setting up
materials. A wiring change skips that work when the drawing never reads the tag.
A drawing that labels a signal with its name still updates. Each emission replaces
the read set, so conditional branches follow the current parameters. Listing keys
makes the entire parameter object a dependency. The rig's source and seam context
also invalidate the result. Animation still receives the latest parameter values
on a cache hit.

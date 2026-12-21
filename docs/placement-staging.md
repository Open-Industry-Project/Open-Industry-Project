# Placement preview

The editor inserts a draft part into a transient scene while you drag it from
the Catalog. That lets the preview use the same roller grids, guard openings,
rail lengths and platform cuts as a reposition drag. The original scene remains
the basis for undo, saving and the running simulation.

## The model

[placement.ts](../src/editor/controller/placement.ts) tracks one placement session.

1. **Begin.** `beginPlacingSession` reserves the final ID with `nextId` and
   records the base scene. The editor excludes that ID from snapping and surface
   queries so the preview cannot snap to itself.
2. **Preview.** `previewPlacing` computes a draft and calls `setTransient`
   with the base scene plus the draft. If the pointer leaves the viewport or
   loses its support surface, the editor restores the base scene. During an
   asynchronous surface read, it keeps the latest pointer position and discards
   results from sessions that have ended.
3. **Drop.** `placePart` clears the staging ID, adds the part to the base scene,
   applies any `targetParamOverrides` and attachment, and includes the part's
   package on first placement. After a snap it recalculates how far the legs
   reach to the surface below. It commits with `{ before: base }` so that Undo
   removes the part and restores any affected neighbour.
4. **Cancel or switch part.** `endPlacingSession` clears the session before
   reverting its transient scene. This order matters because `setTransient`
   calls the store change handler synchronously.

If Undo, a peer edit or a package reload changes the scene during placement,
[the controller](../src/editor/controller.ts) starts a fresh session with a new
base scene and ID. Continuous click placement also reserves a new ID after each
drop. Buildings and annotations end placement after one drop.

### Why the shared id matters

The preview and the committed part use the same ID so the view can update the
existing scene entry on drop. The [scene queries](../src/render/scene/queries.ts)
skip the staged ID during picking and support tests. A staged conveyor shows its
[flow arrow](../src/render/scene/arrows.ts) even when other arrows are hidden.

### The sim never sees the preview

While the transient scene is current, the controller sends `session.base` to a
running simulation. It compares that reference with `prevSimScene` to avoid
sending the same scene on every pointer move.

Dropping cargo during a run marks it as run-owned before commit. Stop removes
it. Equipment and structure placed during a run remain document edits.
See [document and run state](document-and-run.md).

[Placement tests](../src/editor/controller/placement.test.ts) cover asynchronous
surface reads.

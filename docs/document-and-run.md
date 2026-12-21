# What counts as a document edit

> Related: [scene-composition.md](./scene-composition.md) (the document model),
> [collab.md](./collab.md) ("shared design, personal run"), [project-tests.md](./project-tests.md).

## The rule

**Only authoring writes the document. Operating a device, or the run itself, never does.**

The document contains the saved scene, settings and program. Edits can create an undo step, trigger
autosave or folder sync, appear in a shared project's edit feed or turn the demo into a personal copy.
Using a gate, moving live cargo and stopping a simulation must leave the saved design unchanged.

## The edit gate

`documentOf(scene)` in [storeDocument.ts](../src/editor/store/storeDocument.ts) returns the saved
design by excluding two kinds of run state.

- **Run state** is tracked by `RunOwnership` in the store.
  - **Parts the run owns**: the ids in `LiveCargoHost.runScopedIds()` and their subtrees. A box someone clicks,
    band-selects or picks up mid-run is promoted to a part so the editor can address it. Cargo dropped or
    copied onto a running line is created as one. Stop deletes all of it.
  - **A placed box's pose.** Physics owns where a box is while the sim runs ([core/frame.ts](../src/core/frame.ts)
    `CargoPose`), so moving, rotating or freezing a box you placed is operating. The store snapshots every
    placed box's *designed* pose at Play (`designedPoses`). The document keeps those, and Stop puts each box
    back there. A box's settings (size, colour, mass) and whether it exists stay authoring. The one pose change
    that is authoring is a **carry**: when an edit moves a box's ancestor (a pallet-load group), the box's
    designed pose follows the ancestor's rigid motion (`carryCargoPose`), so Stop puts it back on the moved
    group. Without designed poses, a drag on a running box would commit "wherever the belt had carried it, plus
    the nudge" as the box's designed start.
- **`commit()` asks `documentChanged(before, after)`** ([store.ts](../src/editor/store/store.ts), through the store's
  `RunOwnership`, which holds the run's cargo seam and designed poses; the rule itself is in
  [storeDocument.ts](../src/editor/store/storeDocument.ts)) and treats only a document change as an edit.
  Anything else (a run-owned box moved, deleted or copied; a re-commit of the same scene) is shown and
  stops there. Parts are immutable, so the comparison is by reference and never serializes. While a Catalog
  part-definition edit session (`packageEdit`) is open, `documentChanged` answers false: the document is parked
  in the session, and nothing done there changes it.
- **The undo history holds documents**, never run-owned parts. When an entry is applied mid-run (undo or
  redo), `adoptDocument` ([storeDocument.ts](../src/editor/store/storeDocument.ts), through `RunOwnership.adopt`)
  puts the run's parts back, so an undo can't delete a box from under its body, and an undo after Stop can't
  resurrect one. It keeps each placed box at its live pose, so an undo can't teleport it, and takes the box's
  designed pose from the entry, so undoing a carry takes the designed pose back with it.
- **`setAuthored`** (the Stop cleanup) saves only if the document changed. Dropping the run's boxes never
  changes it, so Stop writes nothing.
- **Anything that creates run-owned parts must mark them run-owned before the commit that adds them.** The gate
  reads ownership to decide, so a dropped box marked afterwards would be saved.

The gate can't see intent. A gesture that writes a real param *is* a document change, and no mechanism can
tell it from authoring. The rules below cover that half.

## Operating a device and editing its starting state

A device declares a setting such as a gate's `open` or a blade stop's `active` through `useParam`.
Edit this setting in the Inspector to change the starting state. Press C in the editor or E while
walking to operate the device.

| When | What Use does | Kept until |
|---|---|---|
| Running | `ctx.used()` to the behavior | Stop |
| Stopped (C in the editor, or E walking) | `ctx.used()` to a **live session** of the behavior (`IdleUseSession`, `controller.useSessions`): the device moves and stays the way a press leaves it | Reset, Play, an edit to that part, or the device coming back to its design |

When stopped, both keys operate the same session. A gate can stay open after a press and a timed
device can complete its stroke. The Inspector shows **Operated by Use** (`state.usedIds`) and offers
**Reset** to return to the design.

`useParam` parts must `ctx.report` the param with the state they are actually in. The package build refuses
one that doesn't, the same contract `setpointFor` makes. The Inspector's live readout uses it.

**Session state never enters `scene.parts`.** Walk-mode dock doors are the model: `state.walkDoors` in the
store, overlaid on the view-only scene in `editTargetViewScene`, dropped when walk mode ends. (Dock doors stay
walk-only: a leaf belongs to the building and has no Inspector field to show a held state against.)

## Shared projects

Each participant in a [shared project](./collab.md) can run a local simulation. The bridge
(`authoredCargoView`) excludes cargo absent from the shared document and preserves the designed
pose of placed cargo. Dragging a running box leaves peers' boxes in place. Editing the box's
settings or moving its parent group updates the shared document.

## Saving a project and replaying a run

A new run starts from the design with fresh part state and PLC memory. A project save excludes live
cargo and current poses. [Recordings and branches](project-tests.md) let you inspect a run or continue
from a verified step in a separate simulation. **Resume from here** takes the running simulation
itself back to the step. It changes the run and never the document: cargo that belongs to the run
is put back as it was, and scene or program edits made after the step stay in the project.

Run-owned cargo shares `scene.parts` with the design so the Inspector, selection tools and gizmo can
address it by part id. Consumers that need only the design should use the document view.

## Gates

- [verify-run-cargo-not-edits.mjs](../e2e/verify-run-cargo-not-edits.mjs) (curated): promote + Stop, move and
  delete a run box, undo/redo after Stop, a placed box moved mid-run and put back at Stop, a pallet-load group
  carrying its box, on the demo; control: a conveyor moved mid-run does fork.
- [verify-walk-session.mjs](../e2e/verify-walk-session.mjs) (curated): walking and the editor's C never fork;
  control: an Inspector edit does.
- Unit: the "edit gate" and "placed boxes mid-run" blocks in `store.test.ts`; `authoredCargoView` in
  `collab.test.ts`; `IdleUseSession` in `idlePose.test.ts`; the `useParam` report rule in `validatePart.test.ts`.

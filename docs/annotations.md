# Scene annotations

Use a note to label a machine or show a live PLC value where it matters.

## Add a note

- Right-click equipment in the viewport or the Scene tree and choose **Add Note**. Type the caption in
  the Inspector. The note appears above the equipment and moves with it. Keep the pointer still while
  right-clicking in the viewport. Moving more than 4 pixels starts a camera drag.
- To place a note anywhere, clear the selection and run **Add Note** from the command palette. With one
  machine selected, the same command attaches the note to it.
- Right-click a variable in Structured Text, a ladder operand or a Watch row and choose **Pin to Scene**.
  Click in the viewport to place the readout. The variable name supplies the caption. Edit the text, icon,
  unit or decimal places in the Inspector. A Watch row with several members lets you pin an individual member.

When placing a note, click equipment to attach it or the floor to leave it at a fixed point. **Esc** cancels
the preview. Each placement makes one undo step. Creating a note turns **View → Show Annotations** on.

## Scene representation

A note is a scene node (`type: 'annotation'`) with no geometry. Like a group, it stays out of the Parts catalog
and uses the scene tree, selection, transform gizmo, undo, save/load, collaboration and eye/lock toggles.

## Display and anchoring

[Annotation chips](../src/editor/annotationChips.ts) use `view.worldToScreen` to project a world
position onto the screen. They face the camera and keep a fixed pixel size. Off-screen notes are
hidden. Visible notes start fading at 22 m and disappear at 45 m. Notes at the same point stack upward,
oldest lowest, so several notes on one machine stay readable. While a part is being placed, clicks pass
through the notes to the scene.

Attach a note to the equipment it describes so it stays with the machine when you rearrange the
layout. The note uses the same `parent` relationship as other parts. A translation moves the whole
`subtreeIds(selection)`. Use a fixed point for a location that has meaning even if the machinery moves.

Use **View > Show Annotations** to hide the overlay during a presentation. Automated screenshots
taken with `cleanShot()` already omit the overlay.

## Placement

**The overlay reads the scene from the store.** Placement and dragging use [transient scenes](placement-staging.md).
The frame loop reads the live scene so the preview follows the pointer without re-rendering the panels.

`restUnderCursor` places a zero-footprint part such as a note at `defaultY` (1.2 m) above the
surface under the cursor. That can be the floor or, for example, a conveyor belt.

## Implementation notes

- Wait for `whenCoverHidden()` before drawing the overlay. The notes sit in a different stacking
  context from the loading cover and can otherwise appear over it before the camera settles.
- Clicking a chip selects the note. The viewport controller excludes `.note-chip` in `onPointerDown`
  so that it does not capture the pointer before the click reaches the chip.
- The Inspector uses `PartDef.glyph` because the note has no geometry for a thumbnail.

## Live PLC readout

Bind a note to a **PLC tag** and its text becomes a label with the running program's value beside it:
`Infeed  42.0 /min`. Values come from `controller.plcGlobalTags`. The overlay uses Watch's name resolution
for alternate spellings, instance variables and individual bits. The pin is saved with the project and
remains in the scene if you remove the variable from your personal Watch list.

A note with no tag shows only the caption. A bound note shows `--` for an unavailable or non-finite
value. If you see `--`, check that the simulation is running, a program is attached and the name
matches a declared variable. A measured zero displays as zero. Boolean values display as `ON` or
`OFF` without a unit.

Notes read tags. To show a despawner's count, rate or cycle time, bind the note to its
`countTag`, `rateTag` or `cycleTag`. Each sink has its own measurements, so you can distinguish
production from rejected items.

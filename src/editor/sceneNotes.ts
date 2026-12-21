import { bodyAabb } from '../core/cargoAssembly'
import { quatFromYXZ } from '../core/math'
import { partFootprint } from '../core/parts/partGeometry'
import { qApply } from '../core/rig/rigPose'
import { createPart, nextId } from '../core/scene/scene'
import { PART_DEFS, type SdkPart } from '../core/types'
import type { EditorState, EditorStore } from './store/store'

/** Notes belong to the project scene. A part editor isolates its own subtree. */
export function canPlaceNote(state: EditorState): boolean {
  return state.mode === 'idle' && !state.readOnly && !state.presenting && !state.presentLocked && !state.focusedPartId && !state.packageEdit
}

export function focusNoteText(store: EditorStore, id: string): void {
  store.requestParamFocus(id, 'text')
  store.revealPanel('inspector')
}

/** Put the note above the equipment's centre, including a conveyor whose origin is at its tail. */
export function addNoteToPart(store: EditorStore, part: SdkPart, label: string): void {
  const { scene } = store.getState()
  const fp = partFootprint(part)
  const q = quatFromYXZ(part.rotationX ?? 0, part.rotationY, part.rotationZ ?? 0)
  const centre = qApply(q, [fp.cx ?? 0, (fp.y0 + fp.y1) / 2, fp.cz ?? 0])
  const bounds = bodyAabb(centre, q, [fp.hx, (fp.y1 - fp.y0) / 2, fp.hz])
  const note = createPart('annotation', nextId(scene, 'annotation'), [
    part.position[0] + centre[0],
    part.position[1] + bounds.max[1] + PART_DEFS.annotation.defaultY,
    part.position[2] + centre[2],
  ])
  note.parent = part.id
  store.setShowNotes(true)
  store.commit(label, { ...scene, parts: [...scene.parts, note] })
  focusNoteText(store, note.id)
}

/** Start a single placement from Add Note or from a PLC variable's Pin to Scene action. */
export function startNotePlacement(store: EditorStore, tag?: string): void {
  if (!canPlaceNote(store.getState())) return
  store.setShowNotes(true)
  store.startPlacing('annotation', null, tag)
}

// Starting a comment and opening one: the part of the comments the shortcut, the menus and the commands need before
// anything of theirs is on screen. What is drawn is CommentLayer.tsx (pins and the add box) and CommentsPanel.tsx (the
// dock), both fetched when needed.

import { bodyAabb } from '../../core/cargoAssembly'
import { isCargoPart } from '../../core/frame'
import { defineMessages, t } from '../../core/i18n'
import { quatFromYXZ } from '../../core/math'
import { partDisplayNames } from '../../core/parts/partDisplayName'
import { partFootprint } from '../../core/parts/partGeometry'
import { targetOnPart } from '../../core/project/commentEdits'
import type { CommentTarget, CommentView } from '../../core/project/projectComment'
import { qApply } from '../../core/rig/rigPose'
import type { PartInstance } from '../../core/types'
import type { IRenderView } from '../../render/api'
import type { EditorState, EditorStore } from '../store/store'
import { mayComment } from '../store/storeComments'

type Point = [number, number, number]

const M = defineMessages('commentSession', {
  nothingAhead: 'Nothing to comment on there. Point the crosshair at a part or the floor.',
})

/** The scene is on screen and its comments can be drawn over it. The Part Editor shows a part alone, not the line. */
export function commentsVisible(s: EditorState): boolean {
  return !s.presenting && !s.presentLocked && !s.packageEdit
}

export function canComment(s: EditorState): boolean {
  return mayComment(s) && commentsVisible(s)
}

/** Wait for the click that says where the next comment goes (K, Add Comment). A second press stops waiting. */
export function startCommentPlacement(store: EditorStore): void {
  const s = store.getState()
  if (!canComment(s) || s.mode === 'pilot') return // the walking person has a crosshair: draftAtCrosshair
  if (s.commentUi.placing) {
    store.setCommentUi({ placing: false })
    return
  }
  if (s.mode === 'placing') store.cancelPlacing()
  store.setShowComments(true)
  store.setCommentUi({ placing: true, draft: null })
}

function nameOf(parts: readonly PartInstance[], part: PartInstance): string {
  return part.name?.trim() || partDisplayNames(parts as PartInstance[]).get(part.id) || part.id
}

/** The camera as it is, as a comment keeps it. */
export function currentView(view: IRenderView): CommentView {
  const p = view.lookPose()
  return { position: [p.px, p.py, p.pz], target: [p.tx, p.ty, p.tz], projection: view.projectionMode() }
}

function startDraft(store: EditorStore, view: IRenderView, target: CommentTarget): void {
  store.setShowComments(true)
  // only a person's own comment keeps where they stand, not one an agent writes
  const person = view.pilotStanding()
  store.setCommentUi({ placing: false, draft: { target, view: { ...currentView(view), ...(person ? { person } : {}) } } })
}

/** The document's part under a hit, or undefined for one a comment cannot follow: the building, and cargo a run moves. */
function followable(store: EditorStore, id: string | undefined): PartInstance | undefined {
  const part = id === undefined ? undefined : store.documentScene().parts.find((p) => p.id === id)
  return part && part.type !== 'building' && !(store.getState().running && isCargoPart(part)) ? part : undefined
}

/** Start a comment at a point of the screen: on the part there, else on the floor. False when there is neither. */
export function draftAtScreen(store: EditorStore, view: IRenderView, x: number, y: number): boolean {
  const eye = view.cameraPose()
  const far = (p: Point): number => Math.hypot(p[0] - eye.px, p[1] - eye.py, p[2] - eye.pz)
  const surface = view.surfaceAt(x, y)
  const box = store.getState().running ? view.pickBox(x, y) : null
  if (box && (!surface || far(box.position) < far(surface.point))) {
    startDraft(store, view, { kind: 'point', at: [...box.position] })
    return true
  }
  const at = surface?.point ?? view.measurePoint(x, y)
  if (!at) return false
  const part = followable(store, surface?.partId)
  startDraft(store, view, part ? targetOnPart(part, nameOf(store.documentScene().parts, part), at) : { kind: 'point', at })
  return true
}

/** Start a comment on what the walking person's crosshair is on, at any distance: a part, a wall or the floor. */
export function draftAtCrosshair(store: EditorStore, view: IRenderView): void {
  if (!canComment(store.getState())) return
  const seen = view.pilotSurface()
  if (!seen) {
    store.flashViewportHint(t(M.nothingAhead))
    return
  }
  const part = followable(store, seen.partId)
  startDraft(store, view, part ? targetOnPart(part, nameOf(store.documentScene().parts, part), seen.point) : { kind: 'point', at: seen.point })
}

/** The top of a part's middle, for a comment made without a click on it. */
export function partTop(part: PartInstance): Point {
  if (part.type !== 'part') return [...part.position]
  const fp = partFootprint(part)
  const q = quatFromYXZ(part.rotationX ?? 0, part.rotationY, part.rotationZ ?? 0)
  const centre = qApply(q, [fp.cx ?? 0, (fp.y0 + fp.y1) / 2, fp.cz ?? 0])
  const top = bodyAabb(centre, q, [fp.hx, (fp.y1 - fp.y0) / 2, fp.hz]).max[1]
  return [part.position[0] + centre[0], part.position[1] + top, part.position[2] + centre[2]]
}

/** The target of a comment on the part `id` as a whole, or null when the document has no such part. */
export function wholePartTarget(store: EditorStore, id: string): CommentTarget | null {
  const parts = store.documentScene().parts
  const part = parts.find((p) => p.id === id)
  return part ? targetOnPart(part, nameOf(parts, part), partTop(part)) : null
}

/** Start a comment on a part named by a menu. */
export function draftOnPart(store: EditorStore, view: IRenderView, id: string): void {
  const target = canComment(store.getState()) ? wholePartTarget(store, id) : null
  if (target) startDraft(store, view, target)
}

/** Show a comment's thread in the dock. */
export function openThread(store: EditorStore, id: string): void {
  store.setCommentUi({ open: id })
  store.revealPanel('comments')
}

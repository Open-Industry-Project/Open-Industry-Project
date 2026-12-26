// Which comment pins to draw and where, without a camera or a DOM. A pin keeps its size and does not fade with
// distance, so a reviewer can zoom out and still see what is open.

import { effectivelyHiddenSet } from '../../core/scene/hierarchy'
import { targetPoint } from '../../core/project/commentEdits'
import type { ProjectComment } from '../../core/project/projectComment'
import type { PartInstance } from '../../core/types'
import type { CommentStatusFilter } from '../store/storeComments'

/** Shift (px) between pins that mark the same point: a pin's width and a gap (styles/comments.css). */
export const PIN_STEP = 26

export interface CommentPin {
  comment: ProjectComment
  at: readonly [number, number, number]
  /** how many pins to its left mark the same point */
  beside: number
}

export const shownByStatus = (c: ProjectComment, status: CommentStatusFilter): boolean => status === 'all' || (status === 'resolved') === (c.resolved !== undefined)

/** The pins of the comments the list shows, plus the open thread's. A comment whose part is gone or hidden has none. */
export function commentPins(comments: readonly ProjectComment[], parts: readonly PartInstance[], status: CommentStatusFilter, open: string | null): CommentPin[] {
  const shown = comments.filter((c) => c.id === open || shownByStatus(c, status))
  if (shown.length === 0) return []
  const wanted = new Set(shown.flatMap((c) => (c.target.kind === 'part' ? [c.target.part] : [])))
  const byId = new Map<string, PartInstance>()
  if (wanted.size > 0) for (const p of parts) if (wanted.has(p.id)) byId.set(p.id, p)
  const hidden = wanted.size > 0 ? effectivelyHiddenSet(parts) : null
  const taken = new Map<string, number>()
  const pins: CommentPin[] = []
  for (const comment of shown) {
    const part = comment.target.kind === 'part' ? byId.get(comment.target.part) : undefined
    if (part && hidden?.has(part.id)) continue
    const at = targetPoint(comment.target, part)
    if (!at) continue
    const spot = at.map((n) => Math.round(n * 1000)).join()
    const beside = taken.get(spot) ?? 0
    taken.set(spot, beside + 1)
    pins.push({ comment, at, beside })
  }
  return pins
}

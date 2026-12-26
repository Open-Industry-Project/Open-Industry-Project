// The edits of a project's comments, and where a comment's pin stands. Each edit takes the list and answers the next
// one, or the same list when there is nothing to change. Pure, so the solo project and a room share them.

import { quatFromYXZ } from '../math'
import { qApply, qConjugate } from '../rig/rigPose'
import type { PartInstance } from '../types'
import {
  isVisitor,
  MAX_COMMENT_REPLIES,
  MAX_COMMENT_TEXT,
  MAX_COMMENTS,
  type CommentAuthor,
  type CommentReply,
  type CommentTarget,
  type CommentType,
  type CommentView,
  type ProjectComment,
} from './projectComment'

type Comments = readonly ProjectComment[]
type Point = [number, number, number]
type Placed = Pick<PartInstance, 'id' | 'position' | 'rotationX' | 'rotationY' | 'rotationZ'>

const turnOf = (part: Placed): [number, number, number, number] => quatFromYXZ(part.rotationX ?? 0, part.rotationY, part.rotationZ ?? 0)

/** A target on `part` at the world point `at`, which then moves with the part. */
export function targetOnPart(part: Placed, name: string, at: Point): CommentTarget {
  const p = part.position
  return { kind: 'part', part: part.id, name: name.slice(0, 200) || part.id, offset: qApply(qConjugate(turnOf(part)), [at[0] - p[0], at[1] - p[1], at[2] - p[2]]) }
}

/** Where a target is in the world. `part` is the part it names; null when that part is gone. */
export function targetPoint(target: CommentTarget, part: Placed | undefined): Point | null {
  if (target.kind === 'point') return target.at
  if (!part) return null
  const o = qApply(turnOf(part), target.offset)
  return [part.position[0] + o[0], part.position[1] + o[1], part.position[2] + o[2]]
}

/** What a person's text is kept as: trimmed and within the limit. '' is not a comment. */
export const commentText = (text: string): string => text.trim().slice(0, MAX_COMMENT_TEXT).trimEnd()

/** The number the next comment takes: one past the highest in use. */
export const nextCommentNumber = (list: Comments): number => list.reduce((n, c) => Math.max(n, c.number), 0) + 1

export interface NewComment {
  id: string
  type: CommentType
  text: string
  author: CommentAuthor
  created: string
  target: CommentTarget
  view: CommentView
  key?: string
}

export function addComment(list: Comments, c: NewComment): Comments {
  const text = commentText(c.text)
  if (text === '' || list.length >= MAX_COMMENTS) return list
  return [...list, { ...c, text, number: nextCommentNumber(list), replies: [] }]
}

function edit(list: Comments, id: string, change: (c: ProjectComment) => ProjectComment): Comments {
  const at = list.findIndex((c) => c.id === id)
  if (at < 0) return list
  const next = change(list[at]!)
  return next === list[at] ? list : list.map((c, i) => (i === at ? next : c))
}

export function addReply(list: Comments, id: string, reply: CommentReply): Comments {
  const text = commentText(reply.text)
  return edit(list, id, (c) => (text === '' || c.replies.length >= MAX_COMMENT_REPLIES ? c : { ...c, replies: [...c.replies, { ...reply, text }] }))
}

/** Change the wording of a comment, or of its reply `replyId`, and optionally the comment's type. */
export function editComment(list: Comments, id: string, change: { text?: string; type?: CommentType; replyId?: string }, at: string): Comments {
  const text = change.text === undefined ? undefined : commentText(change.text)
  if (text === '') return list
  return edit(list, id, (c) => {
    if (change.replyId !== undefined) {
      const reply = c.replies.find((r) => r.id === change.replyId)
      if (!reply || text === undefined || reply.text === text) return c
      return { ...c, replies: c.replies.map((r) => (r === reply ? { ...r, text, edited: at } : r)) }
    }
    const next = { ...c, text: text ?? c.text, type: change.type ?? c.type }
    return next.text === c.text && next.type === c.type ? c : { ...next, edited: at }
  })
}

export function resolveComment(list: Comments, id: string, by: CommentAuthor, at: string): Comments {
  return edit(list, id, (c) => (c.resolved ? c : { ...c, resolved: { by, at } }))
}

export function reopenComment(list: Comments, id: string): Comments {
  return edit(list, id, (c) => {
    if (!c.resolved) return c
    const { resolved: _settled, ...open } = c
    return open
  })
}

export function deleteComment(list: Comments, id: string): Comments {
  return list.some((c) => c.id === id) ? list.filter((c) => c.id !== id) : list
}

export function deleteReply(list: Comments, id: string, replyId: string): Comments {
  return edit(list, id, (c) => (c.replies.some((r) => r.id === replyId) ? { ...c, replies: c.replies.filter((r) => r.id !== replyId) } : c))
}

/** An agent's comment nobody has answered: what Delete Agent Comments takes. */
export const isUnansweredAgentComment = (c: ProjectComment): boolean => c.author.kind === 'agent' && !c.replies.some((r) => r.author.kind === 'person')

export function deleteAgentComments(list: Comments): Comments {
  return list.some(isUnansweredAgentComment) ? list.filter((c) => !isUnansweredAgentComment(c)) : list
}

/** A comment from a view-only link that only visitors have replied to: what Delete Visitor Comments takes. */
export const isUnansweredVisitorComment = (c: ProjectComment): boolean => isVisitor(c.author) && c.replies.every((r) => isVisitor(r.author))

export function deleteVisitorComments(list: Comments): Comments {
  return list.some(isUnansweredVisitorComment) ? list.filter((c) => !isUnansweredVisitorComment(c)) : list
}

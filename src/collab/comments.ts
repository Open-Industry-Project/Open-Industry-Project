// A room's comments: a top-level map keyed by comment id, each a map of its fields with its replies in a map of their
// own, so two people answering one comment at once both keep their reply. Written in an origin of their own and outside
// the undo manager's scope, so undo never takes a remark away.

import * as Y from 'yjs'
import { validateComment, validateComments, type CommentReply, type ProjectComment } from '../core/project/projectComment'

type Comments = readonly ProjectComment[]

export const COMMENTS_KEY = 'comments'
export const COMMENT_ORIGIN = Symbol('oip-collab-comments')

export const commentsMap = (ydoc: Y.Doc): Y.Map<Y.Map<unknown>> => ydoc.getMap(COMMENTS_KEY)

const REPLIES = 'replies'
const FIELDS = ['number', 'type', 'text', 'author', 'created', 'edited', 'target', 'view', 'resolved', 'key'] as const

const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b)

function rawComment(id: string, entry: unknown): unknown {
  if (!(entry instanceof Y.Map)) return null
  const raw: Record<string, unknown> = { ...(entry.toJSON() as Record<string, unknown>), id }
  const replies = entry.get(REPLIES)
  const list = replies instanceof Y.Map ? [...replies.entries()].map(([replyId, r]) => (typeof r === 'object' && r !== null ? { ...(r as CommentReply), id: replyId } : r)) : []
  // the map has no order of its own: oldest first, and by id when two were written in the same instant
  raw.replies = (list as CommentReply[]).sort((a, b) => (`${a?.created} ${a?.id}` < `${b?.created} ${b?.id}` ? -1 : 1))
  return raw
}

/**
 * The room's comments, oldest number first. A comment this build cannot read is left out and named in `unread`; it is
 * never written back or removed. Two comments that took one number while apart are told apart the same way by everyone
 * (validateComments).
 */
export function readComments(ydoc: Y.Doc): { comments: Comments; unread: string[] } {
  const good: ProjectComment[] = []
  const unread: string[] = []
  for (const [id, entry] of commentsMap(ydoc).entries()) {
    const v = validateComment(rawComment(id, entry), id)
    if (v.ok) good.push(v.comment)
    else unread.push(id)
  }
  const all = validateComments(good)
  if (!all.ok) return { comments: [], unread: [...unread, ...good.map((c) => c.id)] }
  return { comments: all.comments.sort((a, b) => a.number - b.number), unread }
}

/** Write what changed between two lists: only the fields and replies that differ, so a peer's other change stands. */
export function writeComments(ydoc: Y.Doc, before: Comments, after: Comments): void {
  const was = new Map(before.map((c) => [c.id, c]))
  const map = commentsMap(ydoc)
  ydoc.transact(() => {
    for (const c of after) {
      const old = was.get(c.id)
      was.delete(c.id)
      let entry = map.get(c.id)
      if (!entry) {
        if (old) continue // a peer deleted it meanwhile
        entry = new Y.Map()
        map.set(c.id, entry)
        entry.set(REPLIES, new Y.Map())
      }
      for (const key of FIELDS) {
        // a number that was settled on reading is kept as shown, so a later delete cannot move it back
        const held = key === 'number' ? entry.get(key) : old?.[key]
        if (same(c[key], held)) continue
        if (c[key] === undefined) entry.delete(key)
        else entry.set(key, c[key])
      }
      if (old?.replies === c.replies) continue
      const replies = entry.get(REPLIES)
      if (!(replies instanceof Y.Map)) continue
      const gone = new Map((old?.replies ?? []).map((r) => [r.id, r]))
      for (const r of c.replies) {
        if (!same(gone.get(r.id), r)) replies.set(r.id, r)
        gone.delete(r.id)
      }
      for (const id of gone.keys()) replies.delete(id)
    }
    for (const id of was.keys()) map.delete(id)
  }, COMMENT_ORIGIN)
}

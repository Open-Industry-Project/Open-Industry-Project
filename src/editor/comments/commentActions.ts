// What the comment box, the dock and the agent tools do to the project's comments: one store change each.

import * as edits from '../../core/project/commentEdits'
import type { CommentAuthor, CommentTarget, CommentType, CommentView, ProjectComment } from '../../core/project/projectComment'
import { getDisplayName, getLocalActorName } from '../../collab/session'
import type { EditorController } from '../controller'
import type { EditorStore } from '../store/store'
import type { VisitorRefusal, VisitorRequest } from '../../collab/visitorComments'

const AUTHOR_KEY = 'oip-web/comment-author'
let sessionId: string | null = null

/** This browser's random id: how it tells its own comments. There are no accounts, so it proves nothing. */
export function authorId(): string {
  try {
    const kept = localStorage.getItem(AUTHOR_KEY)
    if (kept) return kept
    const id = `a-${crypto.randomUUID()}`
    localStorage.setItem(AUTHOR_KEY, id)
    return id
  } catch {
    return (sessionId ??= `a-${crypto.randomUUID()}`)
  }
}

/** The person here, as a comment names them: their display name, else the room's name for them. */
export function localPerson(store: EditorStore): CommentAuthor {
  return { kind: 'person', name: getDisplayName() || (store.getState().collab ? getLocalActorName() : 'Reviewer'), id: authorId() }
}

/** The agent connected to this editor. */
export function localAgent(): CommentAuthor {
  const person = getDisplayName()
  return { kind: 'agent', name: person ? `Agent (${person})` : 'Agent', id: authorId() }
}

const VISITOR_KEY = 'oip-web/comment-visitor'
let visitorId: string | null = null

/** the id the collab server writes for this browser on a view link: a hash, so it cannot be made up here */
function visitorSelf(): string | null {
  try {
    return localStorage.getItem(VISITOR_KEY) ?? visitorId
  } catch {
    return visitorId
  }
}

function noteVisitorSelf(id: string): void {
  visitorId = id
  try {
    localStorage.setItem(VISITOR_KEY, id)
  } catch {
    /* no storage: known until the tab closes */
  }
}

export const isMine = (author: CommentAuthor): boolean => author.kind === 'person' && (author.id === authorId() || author.id === visitorSelf())

/** why a comment or a reply was not kept */
export type CommentRefusal = VisitorRefusal | 'notKept'

async function askServer(store: EditorStore, requestId: string, request: VisitorRequest): Promise<CommentRefusal | null> {
  const answer = await store.askAsVisitor(requestId, request)
  if (!answer.ok) return answer.reason
  noteVisitorSelf(answer.author)
  return null
}

const now = (): string => new Date().toISOString()
export const newId = (prefix: string): string => `${prefix}-${crypto.randomUUID()}`

/**
 * Keep a new comment. Null once it is kept, else why not. `requestId` is a UUID: a try again with the one of a try that
 * got no answer keeps one comment, not two.
 */
export async function addComment(store: EditorStore, c: { type: CommentType; text: string; target: CommentTarget; view: CommentView }, requestId: string): Promise<CommentRefusal | null> {
  const author = localPerson(store)
  if (store.getState().readOnly) return askServer(store, requestId, { op: 'add', browser: author.id, name: author.name, ...c, text: c.text.trim() })
  return store.changeComments((list) => edits.addComment(list, { ...c, id: `c-${requestId}`, author, created: now() })) ? null : 'notKept'
}

export async function reply(store: EditorStore, id: string, text: string, requestId: string): Promise<CommentRefusal | null> {
  const author = localPerson(store)
  if (store.getState().readOnly) return askServer(store, requestId, { op: 'reply', browser: author.id, name: author.name, comment: id, text: text.trim() })
  return store.changeComments((list) => edits.addReply(list, id, { id: `r-${requestId}`, text, author, created: now() })) ? null : 'notKept'
}

export function editText(store: EditorStore, id: string, change: { text?: string; type?: CommentType; replyId?: string }): boolean {
  return store.changeComments((list) => edits.editComment(list, id, change, now()))
}

export function setResolved(store: EditorStore, id: string, resolved: boolean): boolean {
  return store.changeComments((list) => (resolved ? edits.resolveComment(list, id, localPerson(store), now()) : edits.reopenComment(list, id)))
}

export const removeComment = (store: EditorStore, id: string): boolean => store.changeComments((list) => edits.deleteComment(list, id))
export const removeReply = (store: EditorStore, id: string, replyId: string): boolean => store.changeComments((list) => edits.deleteReply(list, id, replyId))
export const removeVisitorComments = (store: EditorStore): boolean => store.changeComments(edits.deleteVisitorComments)
export const removeAgentComments = (store: EditorStore): boolean => store.changeComments(edits.deleteAgentComments)

/** Fly to the view a comment was written from. Not while walking the scene, which owns the camera. */
export function goToView(store: EditorStore, controller: EditorController | null, comment: ProjectComment): void {
  const view = controller?.view
  if (!view || store.getState().mode === 'pilot') return
  controller.stopFollowing()
  const { position: p, target: t, projection } = comment.view
  view.setProjection(projection)
  view.setCameraPose({ px: p[0], py: p[1], pz: p[2], tx: t[0], ty: t[1], tz: t[2] })
}

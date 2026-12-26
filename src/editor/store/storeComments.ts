// The project's comments as the store holds them (core/project/projectComment.ts). They are the project's and never the
// scene's: no undo step, no change to a run. EditorStore owns one CommentArea, publishes the list as `state.comments`,
// and keeps the rest of what is on screen (the open thread, the comment being written) as session state.

import type { VisitorLine } from '../../collab/visitorComments'
import type { CommentTarget, CommentView, ProjectComment } from '../../core/project/projectComment'

export type CommentList = readonly ProjectComment[]
export const NO_COMMENTS: CommentList = []

/** A comment being written: where it goes and the camera it was started from. */
export interface CommentDraft {
  target: CommentTarget
  view: CommentView
}

export type CommentStatusFilter = 'open' | 'resolved' | 'all'

/** What the comments show on screen. Never saved. */
export interface CommentUi {
  /** the open thread, by comment id */
  open: string | null
  /** waiting for the click that says where the next comment goes */
  placing: boolean
  draft: CommentDraft | null
  /** which comments the list and the pins show */
  status: CommentStatusFilter
}

export const COMMENT_UI: CommentUi = { open: null, placing: false, draft: null, status: 'open' }

/** Writes one change of the list to a room (collab/bridge.ts). */
export type CommentSink = (before: CommentList, after: CommentList) => void

/** Whether this tab may add comments and reply: an editor, or a view link whose room lets visitors. */
export const mayComment = (s: { readOnly: boolean; visitor: boolean; visitorComments: boolean | null }): boolean => !s.readOnly || (s.visitor && s.visitorComments === true)

export class CommentArea {
  /** on a view link: how to ask the room's server to write for this visitor */
  visitor: VisitorLine | null = null
  /** set while in a room this client may write to */
  sink: CommentSink | null = null
  /** ids the room holds that this build cannot read, so the owner's saved copies of them are kept */
  unread: readonly string[] = []
}

// The app's half of comments from view-only links (server/visitorComments.mjs, docs/comments.md). A view link cannot
// write to the room, so it asks the server to add a comment or a reply, and hears whether it did. The comment itself
// arrives like anyone's, through the room's document.

import type { CommentTarget, CommentType, CommentView } from '../core/project/projectComment'

export type VisitorRequest =
  | { op: 'add'; browser: string; name: string; type: CommentType; text: string; target: CommentTarget; view: CommentView }
  | { op: 'reply'; browser: string; name: string; comment: string; text: string }

/** why the server wrote nothing; `offline` is no answer at all */
export type VisitorRefusal = 'off' | 'busy' | 'full' | 'gone' | 'offline'
export type VisitorAnswer = { ok: true; author: string } | { ok: false; reason: VisitorRefusal }

const REASONS: readonly string[] = ['off', 'busy', 'full', 'gone']
const ANSWER_MS = 10000

/** Whether view links may comment, when that is what the message says; null for any other message. */
export function visitorCommentsState(payload: string): boolean | null {
  return payload === 'room1|comments|1' ? true : payload === 'room1|comments|0' ? false : null
}

/** Ask the room's server to write for this visitor. Asking again with the same `id` never writes twice. */
export class VisitorLine {
  private readonly waiting = new Map<string, (a: VisitorAnswer) => void>()

  constructor(private readonly send: (payload: string) => void) {}

  ask(id: string, request: VisitorRequest): Promise<VisitorAnswer> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle({ ok: false, reason: 'offline' }), ANSWER_MS)
      const settle = (a: VisitorAnswer): void => {
        clearTimeout(timer)
        this.waiting.delete(id)
        resolve(a)
      }
      this.waiting.set(id, settle)
      this.send(`comment1|${id}|${JSON.stringify(request)}`)
    })
  }

  accept(payload: string): void {
    const [kind, id, said, rest] = payload.split('|')
    if (kind !== 'comment1' || id === undefined) return
    const settle = this.waiting.get(id)
    if (said === 'ok') settle?.({ ok: true, author: rest ?? '' })
    else if (said === 'no') settle?.({ ok: false, reason: REASONS.includes(rest ?? '') ? (rest as VisitorRefusal) : 'off' })
  }

  /** the connection ended: whatever was asked has no answer coming */
  drop(): void {
    for (const settle of [...this.waiting.values()]) settle({ ok: false, reason: 'offline' })
  }
}

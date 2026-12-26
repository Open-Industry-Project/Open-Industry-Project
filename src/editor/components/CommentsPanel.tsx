import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { COMMENT_TYPES, isVisitor, MAX_COMMENT_REPLIES, MAX_COMMENT_TEXT, type CommentAuthor, type CommentType, type ProjectComment } from '../../core/project/projectComment'
import { isUnansweredAgentComment, isUnansweredVisitorComment } from '../../core/project/commentEdits'
import { defineMessages, t } from '../../core/i18n'
import * as actions from '../comments/commentActions'
import { shownByStatus } from '../comments/commentPins'
import { canComment, startCommentPlacement } from '../comments/commentSession'
import { ageText, REFUSAL_TEXT, TYPE_LABEL } from '../comments/commentText'
import type { EditorController } from '../controller'
import type { EditorState, EditorStore } from '../store/store'
import { mayComment, type CommentStatusFilter } from '../store/storeComments'

const M = defineMessages('commentsPanel', {
  add: 'Add comment',
  status: 'Show',
  open: 'Open',
  resolved: 'Resolved',
  all: 'All',
  type: 'Type',
  anyType: 'Any type',
  author: 'Author',
  anyone: 'Anyone',
  people: 'People',
  agents: 'Agents',
  agent: 'Agent',
  visitors: 'Visitors',
  visitor: 'Visitor',
  visitorTitle: 'Written through a view-only link',
  deleteVisitors: 'Delete visitor comments',
  deleteVisitorsConfirm: {
    one: 'Delete {count} comment a visitor made? This cannot be undone. Comments someone else replied to stay.',
    other: 'Delete {count} comments visitors made? This cannot be undone. Comments someone else replied to stay.',
  },
  deleteAgent: 'Delete agent comments',
  deleteAgentConfirm: {
    one: 'Delete {count} comment an agent made? This cannot be undone. Comments a person replied to stay.',
    other: 'Delete {count} comments agents made? This cannot be undone. Comments a person replied to stay.',
  },
  none: 'No comments yet. Add one to point at something that needs a change or a decision.',
  noneViewOnly: 'No comments yet.',
  noMatch: 'No comments match.',
  you: 'You',
  replies: { one: '{count} reply', other: '{count} replies' },
  partGone: 'Part deleted: {name}',
  onFloor: 'A spot in the scene',
  back: 'Back to the list',
  previous: 'Previous comment',
  next: 'Next comment',
  resolve: 'Resolve',
  reopen: 'Reopen',
  goToView: 'Go to view',
  edit: 'Edit',
  delete: 'Delete',
  deleteConfirm: 'Delete comment {number} and its replies? This cannot be undone.',
  deleteReplyConfirm: 'Delete this reply? This cannot be undone.',
  edited: 'edited',
  resolvedBy: 'Resolved by {name}, {age}',
  reply: 'Reply',
  replyHint: 'Write a reply',
  save: 'Save',
  cancel: 'Cancel',
})

interface PanelProps {
  store: EditorStore
  state: EditorState
  controller: EditorController | null
}

type AuthorFilter = 'person' | 'visitor' | 'agent'
const authorGroup = (a: CommentAuthor): AuthorFilter => (a.kind === 'agent' ? 'agent' : isVisitor(a) ? 'visitor' : 'person')
const authorName = (a: CommentAuthor): string => (actions.isMine(a) ? t(M.you) : a.name)

/** Where a comment is, in words: its part's name now, or what it was called when the part is gone. */
function placeText(c: ProjectComment, state: EditorState): string {
  if (c.target.kind === 'point') return t(M.onFloor)
  const { part: id, name } = c.target
  const part = state.scene.parts.find((p) => p.id === id)
  return part ? part.name?.trim() || name : t(M.partGone, { name })
}

/** The Comments dock: the list, or the open thread. Pins are CommentLayer.tsx. */
export function CommentsPanel({ store, state, controller }: PanelProps) {
  const [type, setType] = useState<CommentType | ''>('')
  const [author, setAuthor] = useState<AuthorFilter | ''>('')
  const scroll = useRef<HTMLDivElement>(null)
  const scrolledTo = useRef(0)
  const { status, open } = state.commentUi
  const matching = state.comments.filter((c) => shownByStatus(c, status) && (type === '' || c.type === type) && (author === '' || authorGroup(c.author) === author))
  const thread = state.comments.find((c) => c.id === open)
  const inThread = thread !== undefined
  useLayoutEffect(() => {
    if (!inThread && scroll.current) scroll.current.scrollTop = scrolledTo.current
  }, [inThread])

  const show = (c: ProjectComment): void => {
    store.setCommentUi({ open: c.id })
    actions.goToView(store, controller, c)
  }

  if (thread) {
    const after = matching.find((c) => c.number > thread.number)
    const before = matching.filter((c) => c.number < thread.number).at(-1)
    return (
      <div className="comments-panel" data-testid="comments-panel">
        <div className="comment-bar">
          <button type="button" data-testid="comments-back" onClick={() => store.setCommentUi({ open: null })}>{t(M.back)}</button>
          <span className="comment-gap" />
          <button type="button" title={t(M.previous)} aria-label={t(M.previous)} data-testid="comment-previous" disabled={!before} onClick={() => before && show(before)}>‹</button>
          <button type="button" title={t(M.next)} aria-label={t(M.next)} data-testid="comment-next" disabled={!after} onClick={() => after && show(after)}>›</button>
        </div>
        <Thread key={thread.id} store={store} state={state} controller={controller} comment={thread} />
      </div>
    )
  }

  const fromAgents = state.comments.filter(isUnansweredAgentComment).length
  const fromVisitors = state.comments.filter(isUnansweredVisitorComment).length
  const selected = new Set(state.selectedIds)
  return (
    <div className="comments-panel" data-testid="comments-panel">
      <div className="comment-bar">
        {mayComment(state) && (
          <button type="button" data-testid="comments-add" disabled={!canComment(state)} aria-pressed={state.commentUi.placing} onClick={() => startCommentPlacement(store)}>{t(M.add)}</button>
        )}
        <select value={status} aria-label={t(M.status)} data-testid="comments-status" onChange={(e) => store.setCommentUi({ status: e.target.value as CommentStatusFilter })}>
          <option value="open">{t(M.open)}</option>
          <option value="resolved">{t(M.resolved)}</option>
          <option value="all">{t(M.all)}</option>
        </select>
        <select value={type} aria-label={t(M.type)} onChange={(e) => setType(e.target.value as CommentType | '')}>
          <option value="">{t(M.anyType)}</option>
          {COMMENT_TYPES.map((k) => <option key={k} value={k}>{t(TYPE_LABEL[k])}</option>)}
        </select>
        <select value={author} aria-label={t(M.author)} onChange={(e) => setAuthor(e.target.value as AuthorFilter | '')}>
          <option value="">{t(M.anyone)}</option>
          <option value="person">{t(M.people)}</option>
          {state.comments.some((c) => isVisitor(c.author)) && <option value="visitor">{t(M.visitors)}</option>}
          <option value="agent">{t(M.agents)}</option>
        </select>
        {fromAgents > 0 && !state.readOnly && (
          <button type="button" data-testid="comments-delete-agent" onClick={() => {
            if (window.confirm(t(M.deleteAgentConfirm, { count: fromAgents }))) actions.removeAgentComments(store)
          }}>{t(M.deleteAgent)}</button>
        )}
        {fromVisitors > 0 && !state.readOnly && (
          <button type="button" data-testid="comments-delete-visitors" onClick={() => {
            if (window.confirm(t(M.deleteVisitorsConfirm, { count: fromVisitors }))) actions.removeVisitorComments(store)
          }}>{t(M.deleteVisitors)}</button>
        )}
      </div>
      <div className="comment-scroll" ref={scroll} onScroll={(e) => { scrolledTo.current = e.currentTarget.scrollTop }}>
        {matching.length === 0 && (
          <div className="comment-empty">{t(state.comments.length > 0 ? M.noMatch : !mayComment(state) ? M.noneViewOnly : M.none)}</div>
        )}
        {matching.map((c) => (
          <button
            type="button"
            key={c.id}
            data-testid="comment-row"
            className={`comment-row${c.resolved ? ' resolved' : ''}${c.target.kind === 'part' && selected.has(c.target.part) ? ' on-selection' : ''}`}
            onClick={() => show(c)}
          >
            <span className={`comment-number comment-${c.type}`} title={t(TYPE_LABEL[c.type])}>{c.number}</span>
            <span className="comment-first">{c.text.split('\n')[0]}</span>
            <span className="comment-meta">
              {[authorName(c.author), ageText(c.created), placeText(c, state), ...(c.replies.length > 0 ? [t(M.replies, { count: c.replies.length })] : [])].join(' · ')}
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

function Thread({ store, state, controller, comment: c }: PanelProps & { comment: ProjectComment }) {
  const [text, setText] = useState('')
  const canWrite = !state.readOnly
  // names this reply until its text changes, so sending it again after no answer keeps one
  const requestId = useRef(crypto.randomUUID())
  const [sending, setSending] = useState(false)
  const [refused, setRefused] = useState<actions.CommentRefusal | null>(null)
  const end = useRef<HTMLDivElement>(null)
  const count = useRef(c.replies.length)
  useEffect(() => {
    if (c.replies.length > count.current) end.current?.scrollIntoView({ block: 'nearest' })
    count.current = c.replies.length
  }, [c.replies.length])
  const send = async (): Promise<void> => {
    if (text.trim() === '' || sending) return
    setSending(true)
    const why = await actions.reply(store, c.id, text, requestId.current)
    setSending(false)
    setRefused(why)
    if (why !== null) return
    setText('')
    requestId.current = crypto.randomUUID()
  }
  return (
    <>
      <div className="comment-scroll">
        <div className="comment-entry">
          <div className="comment-by">
            <span className={`comment-number comment-${c.type}`}>{c.number}</span>
            <span>{t(TYPE_LABEL[c.type])}</span>
            <span>{placeText(c, state)}</span>
          </div>
          <Entry store={store} comment={c} canWrite={canWrite} />
          <div className="comment-actions">
            {canWrite && (
              <button type="button" className={c.resolved ? '' : 'comment-primary'} data-testid="comment-resolve" onClick={() => actions.setResolved(store, c.id, !c.resolved)}>
                {t(c.resolved ? M.reopen : M.resolve)}
              </button>
            )}
            <button type="button" data-testid="comment-view" onClick={() => actions.goToView(store, controller, c)}>{t(M.goToView)}</button>
            {canWrite && (
              <button type="button" data-testid="comment-delete" onClick={() => {
                if (window.confirm(t(M.deleteConfirm, { number: c.number })) && actions.removeComment(store, c.id)) store.setCommentUi({ open: null })
              }}>{t(M.delete)}</button>
            )}
          </div>
          {c.resolved && <div className="comment-by">{t(M.resolvedBy, { name: authorName(c.resolved.by), age: ageText(c.resolved.at) })}</div>}
        </div>
        {c.replies.map((r) => (
          <div className="comment-entry" key={r.id} data-testid="comment-reply">
            <Entry store={store} comment={c} replyId={r.id} canWrite={canWrite} />
          </div>
        ))}
        <div ref={end} />
      </div>
      {mayComment(state) && c.replies.length < MAX_COMMENT_REPLIES && (
        <div className="comment-reply-box">
          <textarea
            data-testid="comment-reply-text"
            value={text}
            maxLength={MAX_COMMENT_TEXT}
            rows={2}
            readOnly={sending}
            placeholder={t(M.replyHint)}
            aria-label={t(M.replyHint)}
            onChange={(e) => {
              setText(e.target.value)
              requestId.current = crypto.randomUUID()
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
              e.preventDefault()
              void send()
            }}
          />
          {refused && <div className="comment-refused" role="alert">{t(REFUSAL_TEXT[refused])}</div>}
          <div className="comment-actions">
            <span className="comment-gap" />
            <button type="button" className="comment-primary" data-testid="comment-send" disabled={text.trim() === '' || sending} onClick={() => void send()}>{t(M.reply)}</button>
          </div>
        </div>
      )}
    </>
  )
}

/** One person's words: the comment's own, or a reply's. Their author's browser can change them. */
function Entry({ store, comment, replyId, canWrite }: { store: EditorStore; comment: ProjectComment; replyId?: string; canWrite: boolean }) {
  const said = replyId === undefined ? comment : comment.replies.find((r) => r.id === replyId)
  const [draft, setDraft] = useState<{ text: string; type: CommentType } | null>(null)
  if (!said) return null
  const save = (): void => {
    if (!draft || draft.text.trim() === '') return
    actions.editText(store, comment.id, replyId === undefined ? draft : { text: draft.text, replyId })
    setDraft(null)
  }
  const mine = canWrite && actions.isMine(said.author)
  return (
    <>
      <div className="comment-by">
        <b>{authorName(said.author)}</b>
        {said.author.kind === 'agent' && <span className="comment-badge">{t(M.agent)}</span>}
        {isVisitor(said.author) && <span className="comment-badge" title={t(M.visitorTitle)}>{t(M.visitor)}</span>}
        <span title={new Date(said.created).toLocaleString()}>{ageText(said.created)}</span>
        {said.edited && <span title={new Date(said.edited).toLocaleString()}>{t(M.edited)}</span>}
        {mine && !draft && <button type="button" className="comment-link" onClick={() => setDraft({ text: said.text, type: comment.type })}>{t(M.edit)}</button>}
        {canWrite && replyId !== undefined && !draft && (
          <button type="button" className="comment-link" onClick={() => {
            if (window.confirm(t(M.deleteReplyConfirm))) actions.removeReply(store, comment.id, replyId)
          }}>{t(M.delete)}</button>
        )}
      </div>
      {draft ? (
        <>
          <textarea value={draft.text} maxLength={MAX_COMMENT_TEXT} rows={3} aria-label={t(M.edit)} autoFocus onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
          <div className="comment-actions">
            {replyId === undefined && (
              <select value={draft.type} aria-label={t(M.type)} onChange={(e) => setDraft({ ...draft, type: e.target.value as CommentType })}>
                {COMMENT_TYPES.map((k) => <option key={k} value={k}>{t(TYPE_LABEL[k])}</option>)}
              </select>
            )}
            <span className="comment-gap" />
            <button type="button" onClick={() => setDraft(null)}>{t(M.cancel)}</button>
            <button type="button" className="comment-primary" disabled={draft.text.trim() === ''} onClick={save}>{t(M.save)}</button>
          </div>
        </>
      ) : (
        <p className="comment-body">{said.text}</p>
      )}
    </>
  )
}

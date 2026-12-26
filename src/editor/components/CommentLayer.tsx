import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { targetPoint } from '../../core/project/commentEdits'
import { COMMENT_TYPES, MAX_COMMENT_TEXT, type CommentType } from '../../core/project/projectComment'
import { defineMessages, t } from '../../core/i18n'
import type { IRenderView } from '../../render/api'
import { addComment, type CommentRefusal } from '../comments/commentActions'
import { commentPins, PIN_STEP, type CommentPin } from '../comments/commentPins'
import { draftAtScreen, openThread } from '../comments/commentSession'
import { REFUSAL_TEXT, TYPE_LABEL } from '../comments/commentText'
import type { EditorState, EditorStore } from '../store/store'
import type { CommentDraft } from '../store/storeComments'

const M = defineMessages('commentLayer', {
  placeHint: 'Click what the comment is about. Esc cancels.',
  missed: 'Nothing to comment on there. Click a part or the floor.',
  pin: '{type} {number}, {author}: {text}',
  title: 'New comment',
  placeholder: 'What should change, and why?',
  type: 'Type',
  save: 'Comment',
  cancel: 'Cancel',
  discard: 'Discard this comment?',
})

const BOX_W = 260
const BOX_H = 150
/** a pin this close (px) to the walking person's crosshair shows what it says, since they have no pointer to hover with */
const READ_WITHIN = 30

interface ShownPin extends CommentPin {
  x: number
  y: number
}

/**
 * The comments' pins over the viewport, and the box a new comment is written in. The pins are DOM, like the notes' chips
 * (AnnotationOverlay.tsx), and read the scene from the store each frame, so they follow a part during a drag.
 */
export function CommentLayer({ store, state, view }: { store: EditorStore; state: EditorState; view: IRenderView }) {
  const layer = useRef<HTMLDivElement>(null)
  const { placing, draft, open } = state.commentUi
  const [pins, setPins] = useState<readonly ShownPin[]>([])
  const [box, setBox] = useState<{ x: number; y: number } | null>(null)
  const walking = state.mode === 'pilot'
  const [readId, setReadId] = useState<string | null>(null)

  // the open comment's writer, where they stood. Someone walking has their own figure for scale.
  const person = walking ? undefined : state.comments.find((c) => c.id === open)?.view.person
  useEffect(() => {
    if (!person) return
    view.setStandIn(person)
    return () => view.setStandIn(null)
  }, [view, person])

  useEffect(() => {
    let raf = 0
    let lastKey = ''
    let boxKey = ''
    let seen: Pick<EditorState, 'comments' | 'commentUi' | 'showComments'> & { parts: unknown } | null = null
    let placed: CommentPin[] = []
    let shown: ShownPin[] = []
    const loop = (): void => {
      raf = requestAnimationFrame(loop)
      const s = store.getState()
      const parts = s.scene.parts
      if (!seen || seen.parts !== parts || seen.comments !== s.comments || seen.commentUi !== s.commentUi || seen.showComments !== s.showComments) {
        seen = { parts, comments: s.comments, commentUi: s.commentUi, showComments: s.showComments }
        placed = s.showComments ? commentPins(s.comments, parts, s.commentUi.status, s.commentUi.open) : []
      }
      const rect = layer.current?.getBoundingClientRect()
      if (!rect) return
      const next: ShownPin[] = []
      let key = ''
      for (const pin of placed) {
        const p = view.worldToScreen(pin.at[0], pin.at[1], pin.at[2])
        if (!p.visible) continue
        const x = Math.round(p.x - rect.left + pin.beside * PIN_STEP)
        const y = Math.round(p.y - rect.top)
        next.push({ ...pin, x, y })
        key += `${pin.comment.id}:${x},${y}|`
      }
      let reading: string | null = null
      if (s.mode === 'pilot' && !s.commentUi.draft) {
        let near = READ_WITHIN
        for (const pin of next) {
          const off = Math.hypot(pin.x - rect.width / 2, pin.y - rect.height / 2)
          if (off < near) {
            near = off
            reading = pin.comment.id
          }
        }
      }
      setReadId(reading)
      const d = s.commentUi.draft
      if (d) {
        const at = targetPoint(d.target, d.target.kind === 'part' ? parts.find((p) => p.id === (d.target as { part: string }).part) : undefined)
        const p = at && view.worldToScreen(at[0], at[1], at[2])
        // the box stays inside the viewport however the camera moves while it is open
        const x = Math.round(Math.max(8, Math.min(rect.width - BOX_W - 8, (p?.visible ? p.x - rect.left : rect.width / 2) + 14)))
        const y = Math.round(Math.max(8, Math.min(rect.height - BOX_H - 8, (p?.visible ? p.y - rect.top : rect.height / 2) + 14)))
        if (boxKey !== `${x},${y}`) {
          boxKey = `${x},${y}`
          setBox({ x, y })
        }
      }
      if (key === lastKey && next.every((n, i) => n.comment === shown[i]?.comment)) return
      lastKey = key
      shown = next
      setPins(next)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [store, view])

  // scrolling over a pin, or while placing, zooms the scene as it does anywhere else in it
  useEffect(() => {
    const el = layer.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (!(e.target instanceof Element && e.target.closest('.comment-box'))) view.zoomWheel(e)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [view])

  // a middle or right press moves the camera, which listens on the canvas
  const passCamera = (e: React.PointerEvent): void => {
    e.stopPropagation()
    if (e.button === 0) return
    e.preventDefault()
    view.pointerDownThrough(e.nativeEvent)
  }

  const busy = placing || walking || state.mode === 'placing'
  const read = walking ? pins.find((p) => p.comment.id === readId) : undefined
  return (
    <div className={`comment-layer${busy ? ' busy' : ''}${walking && draft ? ' over-walk' : ''}`} ref={layer}>
      {placing && (
        <>
          <div
            className="comment-hit comment-catch"
            data-testid="comment-catch"
            onPointerDown={passCamera}
            onClick={(e) => {
              if (!draftAtScreen(store, view, e.clientX, e.clientY)) store.flashViewportHint(t(M.missed))
            }}
          />
          <div className="viewport-hint" role="status">{t(M.placeHint)}</div>
        </>
      )}
      {pins.map(({ comment: c, x, y }) => (
        <button
          type="button"
          key={c.id}
          className={`comment-hit comment-pin comment-${c.type}${c.resolved ? ' resolved' : ''}${c.id === open ? ' open' : ''}`}
          style={{ left: x, top: y }}
          data-comment={c.number}
          title={t(M.pin, { type: t(TYPE_LABEL[c.type]), number: c.number, author: c.author.name, text: c.text.split('\n')[0]! })}
          onPointerDown={passCamera}
          onClick={() => openThread(store, c.id)}
        >
          {c.number}
        </button>
      ))}
      {read && (
        <div className="comment-read" data-testid="comment-read" style={{ left: read.x, top: read.y }}>
          <b>{read.comment.author.name}</b>
          <span>{read.comment.text}</span>
        </div>
      )}
      {draft && box && <CommentBox key={JSON.stringify(draft)} store={store} draft={draft} x={box.x} y={box.y} />}
    </div>
  )
}

function CommentBox({ store, draft, x, y }: { store: EditorStore; draft: CommentDraft; x: number; y: number }) {
  const [text, setText] = useState('')
  const [type, setType] = useState<CommentType>('issue')
  const field = useRef<HTMLTextAreaElement>(null)
  // names this comment until its text or type changes, so sending it again after no answer keeps one
  const requestId = useRef(crypto.randomUUID())
  const [sending, setSending] = useState(false)
  const [refused, setRefused] = useState<CommentRefusal | null>(null)
  useLayoutEffect(() => field.current?.focus({ preventScroll: true }), [])
  const close = (): void => store.setCommentUi({ draft: null })
  const cancel = (): void => {
    if (text.trim() === '' || window.confirm(t(M.discard))) close()
  }
  const save = async (): Promise<void> => {
    if (text.trim() === '' || sending) return
    setSending(true)
    const why = await addComment(store, { type, text, ...draft }, requestId.current)
    setSending(false)
    setRefused(why)
    if (why === null && store.getState().commentUi.draft === draft) close()
  }
  return (
    <div
      className="comment-hit comment-box"
      role="dialog"
      aria-label={t(M.title)}
      style={{ left: x, top: y, width: BOX_W }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // a key that confirms an input method's word is not Enter
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') cancel()
        else if (e.key === 'Enter' && !e.shiftKey && e.target === field.current) {
          e.preventDefault()
          void save()
        } else return
        e.stopPropagation()
      }}
    >
      <textarea
        ref={field}
        data-testid="comment-text"
        value={text}
        maxLength={MAX_COMMENT_TEXT}
        rows={3}
        readOnly={sending}
        placeholder={t(M.placeholder)}
        aria-label={t(M.title)}
        onChange={(e) => {
          setText(e.target.value)
          requestId.current = crypto.randomUUID()
        }}
      />
      {refused && <div className="comment-refused" role="alert">{t(REFUSAL_TEXT[refused])}</div>}
      <div className="comment-actions">
        <select value={type} aria-label={t(M.type)} data-testid="comment-type" disabled={sending} onChange={(e) => {
          setType(e.target.value as CommentType)
          requestId.current = crypto.randomUUID()
        }}>
          {COMMENT_TYPES.map((k) => <option key={k} value={k}>{t(TYPE_LABEL[k])}</option>)}
        </select>
        <span className="comment-gap" />
        <button type="button" onClick={cancel}>{t(M.cancel)}</button>
        <button type="button" className="comment-primary" data-testid="comment-save" disabled={text.trim() === '' || sending} onClick={() => void save()}>{t(M.save)}</button>
      </div>
    </div>
  )
}

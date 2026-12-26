// A project's review comments (docs/comments-design.md): what a reviewer said about a part or a spot in the scene, the
// replies, and whether it is settled. They belong to the project and never to the scene, so they cannot change a run,
// an undo step or a scene export.
//
// In a folder (and so in a zipped .oip) each comment is a file:
//
//   comments/<id>.comment.json
//   project.json    "comments": ["comments/<id>.comment.json"]
//
// In memory and in a document that is one JSON text, a comment carries its `id`.
//
// This module is the shape and its validation.

export const COMMENT_TYPES = ['issue', 'suggestion', 'question'] as const
export type CommentType = (typeof COMMENT_TYPES)[number]

/** Who wrote something. There are no accounts, so this is what the writer's browser said, not proof. */
export interface CommentAuthor {
  kind: 'person' | 'agent'
  name: string
  /** a random id the writer's browser keeps, so it can tell its own comments */
  id: string
}

/** What a comment points at. A part that has since been deleted is not an error: the comment outlives it. */
export type CommentTarget =
  /** `offset` is in the part's own frame, so the point follows the part. `name` is what the part was called. */
  | { kind: 'part'; part: string; name: string; offset: [number, number, number] }
  /** a fixed point, in world metres */
  | { kind: 'point'; at: [number, number, number] }

/** The camera the comment was written from, in world metres. */
export interface CommentView {
  position: [number, number, number]
  target: [number, number, number]
  projection: 'perspective' | 'orthographic'
  /** where the writer stood, feet and heading (radians), when they wrote it walking in third person */
  person?: { position: [number, number, number]; yaw: number }
}

export interface CommentReply {
  id: string
  text: string
  author: CommentAuthor
  /** ISO 8601, UTC */
  created: string
  edited?: string
}

export interface ProjectComment {
  /** names its file */
  id: string
  /** what people and agents call it, unique in the project */
  number: number
  type: CommentType
  text: string
  author: CommentAuthor
  /** ISO 8601, UTC */
  created: string
  edited?: string
  target: CommentTarget
  view: CommentView
  replies: CommentReply[]
  /** present once settled */
  resolved?: { by: CommentAuthor; at: string }
  /** set by an agent, so a repeated audit finds the comment it already made */
  key?: string
}

/** An author id the collab server gave someone on a view-only link (server/visitorComments.mjs VISITOR_ID). */
export const isVisitor = (author: CommentAuthor): boolean => author.id.startsWith('v-')

export const COMMENTS_DIR = 'comments'
const COMMENT_FILE = /^comments\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,79})\.comment\.json$/
const COMMENT_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/

export const MAX_COMMENTS = 500
export const MAX_COMMENT_REPLIES = 200
export const MAX_COMMENT_TEXT = 2000
const MAX_NAME = 200

/** The folder path of a comment's file. */
export const commentFilePath = (id: string): string => `${COMMENTS_DIR}/${id}.comment.json`

/** The id a comment file's path gives it, or null when the path is not one (`comments/<id>.comment.json`). */
export function commentIdOfPath(path: string): string | null {
  return COMMENT_FILE.exec(path.replace(/\\/g, '/').replace(/^\.\//, ''))?.[1] ?? null
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isName = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= MAX_NAME
const isTime = (v: unknown): v is string => typeof v === 'string' && UTC_TIME.test(v) && Number.isFinite(Date.parse(v))
const isPoint = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))

/** A field this build does not know is an error: read past, it would be gone from the file after the next save. */
function onlyKeys(raw: Record<string, unknown>, keys: readonly string[], at: string, errors: string[]): void {
  for (const key of Object.keys(raw)) if (!keys.includes(key)) errors.push(`${at}.${key} is not a field this version knows`)
}

function checkText(raw: unknown, at: string, errors: string[]): void {
  if (typeof raw !== 'string' || raw.trim() === '') errors.push(`${at} must be some text`)
  else if (raw.length > MAX_COMMENT_TEXT) errors.push(`${at} is longer than ${MAX_COMMENT_TEXT} characters`)
}

function checkTime(raw: unknown, at: string, errors: string[]): void {
  if (!isTime(raw)) errors.push(`${at} must be a UTC time such as 2026-01-31T09:30:00Z`)
}

function checkAuthor(raw: unknown, at: string, errors: string[]): void {
  if (!isRecord(raw)) {
    errors.push(`${at} must be { kind, name, id }`)
    return
  }
  onlyKeys(raw, ['kind', 'name', 'id'], at, errors)
  if (raw.kind !== 'person' && raw.kind !== 'agent') errors.push(`${at}.kind must be person or agent`)
  if (!isName(raw.name)) errors.push(`${at}.name must be a name of up to ${MAX_NAME} characters`)
  if (!isName(raw.id)) errors.push(`${at}.id must be an id of up to ${MAX_NAME} characters`)
}

function checkPoint(raw: unknown, at: string, errors: string[]): void {
  if (!isPoint(raw)) errors.push(`${at} must be three numbers [x, y, z]`)
}

function checkTarget(raw: unknown, at: string, errors: string[]): void {
  if (isRecord(raw) && raw.kind === 'part') {
    onlyKeys(raw, ['kind', 'part', 'name', 'offset'], at, errors)
    if (!isName(raw.part)) errors.push(`${at}.part must be a part id`)
    if (!isName(raw.name)) errors.push(`${at}.name must be the part's name`)
    checkPoint(raw.offset, `${at}.offset`, errors)
  } else if (isRecord(raw) && raw.kind === 'point') {
    onlyKeys(raw, ['kind', 'at'], at, errors)
    checkPoint(raw.at, `${at}.at`, errors)
  } else errors.push(`${at} must be { kind: "part", part, name, offset } or { kind: "point", at }`)
}

function checkView(raw: unknown, at: string, errors: string[]): void {
  if (!isRecord(raw)) {
    errors.push(`${at} must be { position, target, projection }`)
    return
  }
  onlyKeys(raw, ['position', 'target', 'projection', 'person'], at, errors)
  checkPoint(raw.position, `${at}.position`, errors)
  checkPoint(raw.target, `${at}.target`, errors)
  if (raw.projection !== 'perspective' && raw.projection !== 'orthographic') errors.push(`${at}.projection must be perspective or orthographic`)
  if (raw.person === undefined) return
  if (!isRecord(raw.person)) {
    errors.push(`${at}.person must be { position, yaw }`)
    return
  }
  onlyKeys(raw.person, ['position', 'yaw'], `${at}.person`, errors)
  checkPoint(raw.person.position, `${at}.person.position`, errors)
  if (typeof raw.person.yaw !== 'number' || !Number.isFinite(raw.person.yaw)) errors.push(`${at}.person.yaw must be a number`)
}

function checkReply(raw: unknown, at: string, errors: string[]): void {
  if (!isRecord(raw)) {
    errors.push(`${at} must be an object`)
    return
  }
  onlyKeys(raw, ['id', 'text', 'author', 'created', 'edited'], at, errors)
  if (!isName(raw.id)) errors.push(`${at}.id must be an id of up to ${MAX_NAME} characters`)
  checkText(raw.text, `${at}.text`, errors)
  checkAuthor(raw.author, `${at}.author`, errors)
  checkTime(raw.created, `${at}.created`, errors)
  if (raw.edited !== undefined) checkTime(raw.edited, `${at}.edited`, errors)
}

/** One untrusted comment. `at` locates it in the messages. A file with no `replies` has none. */
export function validateComment(raw: unknown, at: string): { ok: true; comment: ProjectComment } | { ok: false; errors: string[] } {
  if (!isRecord(raw)) return { ok: false, errors: [`${at} must be an object`] }
  const errors: string[] = []
  onlyKeys(raw, ['id', 'number', 'type', 'text', 'author', 'created', 'edited', 'target', 'view', 'replies', 'resolved', 'key'], at, errors)
  if (typeof raw.id !== 'string' || !COMMENT_ID.test(raw.id)) errors.push(`${at}.id must be letters, digits, "_", "." or "-", up to 80, since it names the file`)
  if (!Number.isSafeInteger(raw.number) || (raw.number as number) < 1) errors.push(`${at}.number must be a whole number from 1`)
  if (!(COMMENT_TYPES as readonly unknown[]).includes(raw.type)) errors.push(`${at}.type must be one of ${COMMENT_TYPES.join(', ')}`)
  checkText(raw.text, `${at}.text`, errors)
  checkAuthor(raw.author, `${at}.author`, errors)
  checkTime(raw.created, `${at}.created`, errors)
  if (raw.edited !== undefined) checkTime(raw.edited, `${at}.edited`, errors)
  checkTarget(raw.target, `${at}.target`, errors)
  checkView(raw.view, `${at}.view`, errors)
  if (raw.replies !== undefined && !Array.isArray(raw.replies)) errors.push(`${at}.replies must be an array`)
  const replies = Array.isArray(raw.replies) ? (raw.replies as unknown[]) : []
  if (replies.length > MAX_COMMENT_REPLIES) errors.push(`${at}.replies holds more than ${MAX_COMMENT_REPLIES}`)
  const seen = new Set<unknown>()
  replies.forEach((reply, i) => {
    checkReply(reply, `${at}.replies[${i}]`, errors)
    const id = isRecord(reply) ? reply.id : undefined
    if (id !== undefined && seen.has(id)) errors.push(`${at}.replies[${i}].id "${String(id)}" is a duplicate`)
    seen.add(id)
  })
  if (raw.resolved !== undefined) {
    if (!isRecord(raw.resolved)) errors.push(`${at}.resolved must be { by, at }`)
    else {
      onlyKeys(raw.resolved, ['by', 'at'], `${at}.resolved`, errors)
      checkAuthor(raw.resolved.by, `${at}.resolved.by`, errors)
      checkTime(raw.resolved.at, `${at}.resolved.at`, errors)
    }
  }
  if (raw.key !== undefined && !isName(raw.key)) errors.push(`${at}.key must be text of up to ${MAX_NAME} characters`)
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, comment: { ...(raw as unknown as ProjectComment), replies: replies as CommentReply[] } }
}

/**
 * Two people who each took the next number while apart (two git branches, or offline) leave it used twice. The lower
 * id keeps it and the others take the next free ones, so every reader settles on the same numbers.
 */
function renumbered(comments: readonly ProjectComment[], repairs: string[]): ProjectComment[] {
  const holder = new Map<number, string>()
  for (const c of comments) {
    const held = holder.get(c.number)
    if (held === undefined || c.id < held) holder.set(c.number, c.id)
  }
  if (holder.size === comments.length) return [...comments]
  let last = 0
  for (const n of holder.keys()) last = Math.max(last, n)
  const moved = new Map<string, number>()
  const clashing = comments.filter((c) => holder.get(c.number) !== c.id).sort((a, b) => (a.id < b.id ? -1 : 1))
  for (const c of clashing) {
    moved.set(c.id, ++last)
    repairs.push(`comment "${c.id}" is now number ${last}: number ${c.number} was used twice`)
  }
  return comments.map((c) => (moved.has(c.id) ? { ...c, number: moved.get(c.id)! } : c))
}

/** A project's untrusted `comments`: every one checked, with ids and numbers that are unique. */
export function validateComments(raw: unknown): { ok: true; comments: ProjectComment[]; repairs: string[] } | { ok: false; errors: string[] } {
  if (raw === undefined) return { ok: true, comments: [], repairs: [] }
  if (!Array.isArray(raw)) return { ok: false, errors: ['comments must be an array'] }
  const errors: string[] = []
  if (raw.length > MAX_COMMENTS) errors.push(`comments holds more than ${MAX_COMMENTS}`)
  const comments: ProjectComment[] = []
  const seen = new Set<string>()
  raw.forEach((item: unknown, i) => {
    const v = validateComment(item, `comments[${i}]`)
    if (!v.ok) {
      errors.push(...v.errors)
      return
    }
    // some file systems do not tell two names apart by case
    const key = v.comment.id.toLowerCase()
    if (seen.has(key)) errors.push(`comments[${i}].id "${v.comment.id}" is a duplicate`)
    seen.add(key)
    comments.push(v.comment)
  })
  if (errors.length > 0) return { ok: false, errors }
  const repairs: string[] = []
  return { ok: true, comments: renumbered(comments, repairs), repairs }
}

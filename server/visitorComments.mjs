// Comments from view-only links (docs/comments.md "View-only links"). A view-only connection may write nothing to a
// room's document, so it asks: `comment1|<request id>|<JSON>`. The server checks the request and writes the comment
// itself, which leaves the layout and the program out of a visitor's reach whatever its client sends.
//
// A visitor may add a comment and reply. It cannot edit, delete or resolve. The room's owner turns this on
// (roomOwners.mjs `comments`), and it is off until then.
//
// The request id is a UUID and names what is written, so a request sent again after a lost answer writes nothing new.
// Answers: `comment1|<request id>|ok|<author id>` or `comment1|<request id>|no|<reason>`.
//
// The limits on text and counts repeat src/core/project/projectComment.ts, because this folder is deployed on its own.
// visitorComments.test.mjs holds what is written here to that file's validation.

import { createHash } from 'node:crypto'

export const COMMENT_PREFIX = 'comment1|'
/** a request's largest size on the wire: the longest text in 3-byte characters, and its place and view */
export const MAX_REQUEST_BYTES = 12 * 1024
export const MAX_TEXT = 2000
export const MAX_NAME = 60
/** a room holds 500 comments and a comment 200 replies: visitors stop short, so editors always have room */
export const MAX_ROOM_COMMENTS = 500
export const MAX_VISITOR_COMMENTS = 300
export const MAX_REPLIES = 200
export const MAX_VISITOR_REPLIES = 150
/** a view link's comments carry an author id with this prefix, which the app shows as "Visitor" */
export const VISITOR_ID = 'v-'

const TYPES = ['issue', 'suggestion', 'question']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const COMMENT_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/
const BROWSER_ID_RE = /^[A-Za-z0-9-]{16,80}$/
const MAX_METRES = 1e6

/** a request the app never sends: the caller ends the connection */
export class BadRequest extends Error {}

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

function onlyKeys(raw, keys, at) {
  if (!isRecord(raw)) throw new BadRequest(`${at} must be an object`)
  for (const k of Object.keys(raw)) if (!keys.includes(k)) throw new BadRequest(`${at} has an unknown field`)
}

// control characters, and the marks that reverse how the text around them reads
// eslint-disable-next-line no-control-regex
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

function cleanText(raw) {
  if (typeof raw !== 'string') throw new BadRequest('text must be a string')
  const text = raw.toWellFormed().replace(/\r\n?/g, '\n').replace(UNSEEN, '').trim()
  if (text === '' || text.length > MAX_TEXT) throw new BadRequest('text is empty or too long')
  return text
}

function cleanName(raw) {
  if (typeof raw !== 'string' || raw.length > 400) throw new BadRequest('name must be a short string')
  const name = raw.toWellFormed().replace(UNSEEN, '').replace(/\s+/g, ' ').trim()
  return name.slice(0, MAX_NAME).toWellFormed().trim() || 'Visitor'
}

function point(raw, at) {
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every((n) => typeof n === 'number' && Math.abs(n) <= MAX_METRES)) throw new BadRequest(`${at} must be three numbers`)
  return [raw[0], raw[1], raw[2]]
}

function label(raw, at) {
  if (typeof raw !== 'string' || raw === '' || raw.length > 200) throw new BadRequest(`${at} must be up to 200 characters`)
  return raw.toWellFormed()
}

function target(raw) {
  if (isRecord(raw) && raw.kind === 'part') {
    onlyKeys(raw, ['kind', 'part', 'name', 'offset'], 'target')
    return { kind: 'part', part: label(raw.part, 'target.part'), name: label(raw.name, 'target.name').replace(UNSEEN, '') || 'part', offset: point(raw.offset, 'target.offset') }
  }
  onlyKeys(raw, ['kind', 'at'], 'target')
  if (raw.kind !== 'point') throw new BadRequest('target.kind must be part or point')
  return { kind: 'point', at: point(raw.at, 'target.at') }
}

function view(raw) {
  onlyKeys(raw, ['position', 'target', 'projection', 'person'], 'view')
  if (raw.projection !== 'perspective' && raw.projection !== 'orthographic') throw new BadRequest('view.projection must be perspective or orthographic')
  return {
    position: point(raw.position, 'view.position'), target: point(raw.target, 'view.target'), projection: raw.projection,
    ...(raw.person === undefined ? {} : { person: person(raw.person) }),
  }
}

function person(raw) {
  onlyKeys(raw, ['position', 'yaw'], 'view.person')
  if (typeof raw.yaw !== 'number' || !Number.isFinite(raw.yaw)) throw new BadRequest('view.person.yaw must be a number')
  return { position: point(raw.position, 'view.person.position'), yaw: raw.yaw }
}

/**
 * The author id written for a visitor's browser. It is a hash, because everyone in the room can read a comment's author
 * id: one that could be sent back as is would let a visitor's comment pass for someone else's.
 */
const visitorId = (browser) => VISITOR_ID + createHash('sha256').update(`visitor|${browser}`, 'utf8').digest('hex').slice(0, 32)

/** Parse a request into only what may be written. Throws BadRequest. */
export function parseCommentRequest(payload) {
  const cut = payload.indexOf('|', COMMENT_PREFIX.length)
  const id = cut < 0 ? '' : payload.slice(COMMENT_PREFIX.length, cut)
  if (!payload.startsWith(COMMENT_PREFIX) || !UUID_RE.test(id)) throw new BadRequest('not a comment request')
  let raw
  try {
    raw = JSON.parse(payload.slice(cut + 1))
  } catch {
    throw new BadRequest('not JSON')
  }
  if (!isRecord(raw)) throw new BadRequest('not an object')
  if (typeof raw.browser !== 'string' || !BROWSER_ID_RE.test(raw.browser)) throw new BadRequest('browser must be an id')
  const author = { kind: 'person', name: cleanName(raw.name), id: visitorId(raw.browser) }
  if (raw.op === 'reply') {
    onlyKeys(raw, ['op', 'browser', 'name', 'comment', 'text'], 'reply')
    if (typeof raw.comment !== 'string' || !COMMENT_ID_RE.test(raw.comment)) throw new BadRequest('comment must be an id')
    return { op: 'reply', id, author, comment: raw.comment, text: cleanText(raw.text) }
  }
  if (raw.op !== 'add') throw new BadRequest('op must be add or reply')
  onlyKeys(raw, ['op', 'browser', 'name', 'type', 'text', 'target', 'view'], 'add')
  if (!TYPES.includes(raw.type)) throw new BadRequest('type is not one')
  return { op: 'add', id, author, type: raw.type, text: cleanText(raw.text), target: target(raw.target), view: view(raw.view) }
}

const fromVisitor = (author) => isRecord(author) && typeof author.id === 'string' && author.id.startsWith(VISITOR_ID)

/**
 * Write a parsed request into the room's comments (src/collab/comments.ts holds their shape). `newMap` makes a Y.Map of
 * the document's own Yjs. Returns the reason it was not written, or null.
 */
export function writeVisitorComment(document, request, { newMap, now, origin }) {
  const comments = document.getMap('comments')
  const created = new Date(now).toISOString()
  if (request.op === 'reply') {
    const entry = comments.get(request.comment)
    const replies = entry?.get?.('replies')
    if (typeof replies?.set !== 'function') return 'gone'
    const id = `r-${request.id}`
    if (replies.has(id)) return null
    let visitors = 0
    for (const r of replies.values()) if (fromVisitor(r?.author)) visitors++
    if (replies.size >= MAX_REPLIES || visitors >= MAX_VISITOR_REPLIES) return 'full'
    document.transact(() => replies.set(id, { id, text: request.text, author: request.author, created }), origin)
    return null
  }
  const id = `c-${request.id}`
  if (comments.has(id)) return null
  let last = 0
  let visitors = 0
  for (const c of comments.values()) {
    const number = c?.get?.('number')
    if (Number.isSafeInteger(number)) last = Math.max(last, number)
    if (fromVisitor(c?.get?.('author'))) visitors++
  }
  if (comments.size >= MAX_ROOM_COMMENTS || visitors >= MAX_VISITOR_COMMENTS || last >= Number.MAX_SAFE_INTEGER) return 'full'
  document.transact(() => {
    const entry = newMap()
    comments.set(id, entry)
    entry.set('replies', newMap())
    const { type, text, author, target, view } = request
    for (const [k, v] of Object.entries({ number: last + 1, type, text, author, created, target, view })) entry.set(k, v)
  }, origin)
  return null
}

/** How many requests each address and each room has made lately. A refused or malformed one counts too. */
export class CommentRate {
  constructor({ perIpMinute = 10, perIpHour = 60, perRoomHour = 200 } = {}) {
    this.limits = { perIpMinute, perIpHour, perRoomHour }
    this.times = new Map() // key -> times within the last hour, oldest first
    this.swept = 0
  }

  recent(key, now) {
    const kept = (this.times.get(key) ?? []).filter((t) => now - t < 3600_000)
    if (kept.length > 0) this.times.set(key, kept)
    else this.times.delete(key)
    return kept
  }

  /** count one request; false when it is over a limit. A request over the limit is not counted, so waiting helps. */
  allow(ip, room, now) {
    if (now - this.swept > 600_000) {
      this.swept = now
      for (const key of [...this.times.keys()]) this.recent(key, now)
    }
    const byIp = this.recent(`ip ${ip}`, now)
    const byRoom = this.recent(`room ${room}`, now)
    const { perIpMinute, perIpHour, perRoomHour } = this.limits
    if (byIp.length >= perIpHour || byRoom.length >= perRoomHour || byIp.filter((t) => now - t < 60_000).length >= perIpMinute) return false
    this.times.set(`ip ${ip}`, [...byIp, now])
    this.times.set(`room ${room}`, [...byRoom, now])
    return true
  }
}

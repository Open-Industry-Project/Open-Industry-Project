import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { validateComment, validateComments, MAX_COMMENTS, MAX_COMMENT_REPLIES, MAX_COMMENT_TEXT } from '../src/core/project/projectComment.ts'
import {
  BadRequest,
  COMMENT_PREFIX,
  CommentRate,
  MAX_REPLIES,
  MAX_REQUEST_BYTES,
  MAX_ROOM_COMMENTS,
  MAX_TEXT,
  MAX_VISITOR_COMMENTS,
  MAX_VISITOR_REPLIES,
  parseCommentRequest,
  writeVisitorComment,
} from './visitorComments.mjs'

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const BROWSER = 'a-11111111-2222-3333-4444-555555555555'
const add = (more = {}) => ({
  op: 'add',
  browser: BROWSER,
  name: 'Vic',
  type: 'issue',
  text: 'too close',
  target: { kind: 'part', part: 'belt_1', name: 'Belt 1', offset: [0, 1, 0] },
  view: { position: [4, 3, 4], target: [0, 0, 0], projection: 'perspective' },
  ...more,
})
const reply = (more = {}) => ({ op: 'reply', browser: BROWSER, name: 'Vic', comment: 'c-1', text: 'agreed', ...more })
const send = (body, id = uuid(1)) => parseCommentRequest(`${COMMENT_PREFIX}${id}|${typeof body === 'string' ? body : JSON.stringify(body)}`)
const write = (doc, request) => writeVisitorComment(doc, request, { newMap: () => new Y.Map(), now: Date.UTC(2026, 0, 31), origin: 'visitor' })

/** the room's comments as the app reads them (src/collab/comments.ts) */
const read = (doc) => [...doc.getMap('comments').entries()].map(([id, c]) => ({ ...c.toJSON(), id, replies: [...c.get('replies').values()] }))

/** an editor's comment */
function seed(doc, id, more = {}) {
  const c = new Y.Map()
  doc.getMap('comments').set(id, c)
  const { text, type, target, view } = add()
  for (const [k, v] of Object.entries({ number: 1, type, text, target, view, author: { kind: 'person', name: 'Rae', id: 'a-rae' }, created: '2026-01-01T00:00:00Z', ...more })) c.set(k, v)
  c.set('replies', new Y.Map())
  return c
}

test('what a visitor adds is a comment the app accepts, and only the comments change', () => {
  const doc = new Y.Doc()
  doc.getMap('parts').set('belt_1', 'as it was')
  seed(doc, 'c-1', { number: 7 })
  assert.equal(write(doc, send(add())), null)
  assert.equal(write(doc, send(add({ target: { kind: 'point', at: [1, 0, 2] }, view: { ...add().view, person: { position: [3, 0, 3], yaw: 0.8 } } }), uuid(2))), null)
  assert.equal(write(doc, send(reply(), uuid(3))), null)
  const checked = validateComments(read(doc))
  assert.deepEqual(checked.errors, undefined)
  const byNumber = checked.comments.toSorted((a, b) => a.number - b.number)
  assert.deepEqual(byNumber.map((c) => c.number), [7, 8, 9])
  assert.equal(byNumber[0].replies[0].text, 'agreed')
  assert.deepEqual(byNumber[2].view.person, { position: [3, 0, 3], yaw: 0.8 })
  assert.equal(byNumber[1].author.kind, 'person')
  assert.equal(byNumber[1].created, '2026-01-31T00:00:00.000Z', "the server's clock, not the sender's")
  assert.equal(doc.getMap('parts').get('belt_1'), 'as it was')
  assert.deepEqual([...doc.share.keys()].sort(), ['comments', 'parts'])
})

test('the limits match the ones the app checks', () => {
  assert.equal(MAX_TEXT, MAX_COMMENT_TEXT)
  assert.equal(MAX_ROOM_COMMENTS, MAX_COMMENTS)
  assert.equal(MAX_REPLIES, MAX_COMMENT_REPLIES)
  // the longest comment in a script of 3-byte characters fits in a message
  const wide = '\u6f22'
  const longest = add({ text: wide.repeat(MAX_TEXT), name: wide.repeat(60), target: { kind: 'part', part: 'p'.repeat(200), name: wide.repeat(200), offset: [0.123456789, 1.123456789, 2.123456789] } })
  assert.ok(Buffer.byteLength(JSON.stringify(longest)) + 200 < MAX_REQUEST_BYTES)
  assert.equal(send(longest).text.length, MAX_TEXT)
})

test('a request the app never sends is refused', () => {
  const bad = [
    'not json',
    'null',
    '[]',
    '"text"',
    add({ op: 'delete' }),
    add({ op: 'resolve' }),
    add({ resolved: { by: { kind: 'person', name: 'x', id: 'x' }, at: '2026-01-01T00:00:00Z' } }),
    add({ author: { kind: 'agent', name: 'Agent', id: 'x' } }),
    add({ number: 1 }),
    add({ created: '2020-01-01T00:00:00Z' }),
    add({ key: 'audit' }),
    add({ id: 'c-1' }),
    '{"op":"add","__proto__":{"browser":"a-11111111-2222"},"constructor":1}',
    add({ browser: undefined }),
    add({ browser: 'v-<script>' }),
    add({ browser: 'x'.repeat(500) }),
    add({ name: 5 }),
    add({ name: 'x'.repeat(401) }),
    add({ type: 'praise' }),
    add({ type: ['issue'] }),
    add({ text: '' }),
    add({ text: ' \n\t ' }),
    add({ text: '\u202e\u0000' }),
    add({ text: 'x'.repeat(MAX_TEXT + 1) }),
    add({ text: { length: 3 } }),
    add({ target: null }),
    add({ target: { kind: 'point', at: [0, 0] } }),
    add({ target: { kind: 'point', at: [0, 0, '0'] } }),
    add({ target: { kind: 'point', at: [0, 0, 1e300] } }),
    add({ target: { kind: 'point', at: [0, 0, null] } }),
    add({ target: { kind: 'point', at: [0, 0, 0], extra: 'x'.repeat(5000) } }),
    add({ target: { kind: 'part', part: '', name: 'x', offset: [0, 0, 0] } }),
    add({ target: { kind: 'part', part: 'x'.repeat(201), name: 'x', offset: [0, 0, 0] } }),
    add({ view: { position: [0, 0, 0], target: [0, 0, 0], projection: 'fisheye' } }),
    add({ view: { position: [0, 0, 0], target: [0, 0, 0] } }),
    add({ view: { position: [0, 0, 0], target: [0, 0, 0], projection: 'perspective', person: { position: [0, 0], yaw: 0 } } }),
    add({ view: { position: [0, 0, 0], target: [0, 0, 0], projection: 'perspective', person: { position: [0, 0, 0], yaw: '0' } } }),
    reply({ comment: '../../x' }),
    reply({ comment: 5 }),
    reply({ replyId: 'r-1' }),
    reply({ text: 'x'.repeat(MAX_TEXT + 1) }),
  ]
  for (const body of bad) assert.throws(() => send(body), BadRequest, JSON.stringify(body)?.slice(0, 80))
  const whole = JSON.stringify(add())
  for (const payload of ['comment1|', 'comment1||{}', `comment1|c-1|${whole}`, `comment1|${uuid(1)}`, `comment2|${uuid(1)}|${whole}`]) {
    assert.throws(() => parseCommentRequest(payload), BadRequest, payload.slice(0, 60))
  }
  // a number JSON reads as Infinity
  assert.throws(() => send(whole.replace('[0,1,0]', '[0,1e999,0]')), BadRequest)
})

test('odd text is stored in a form the app and a file can hold', () => {
  const doc = new Y.Doc()
  const r = send(add({ text: ' a\r\nb\u0000\u202ec \ud800', name: ' V\u202eic\n\u0007 ', target: { kind: 'part', part: 'p', name: '\u202e', offset: [0, 0, 0] } }))
  assert.equal(r.text, 'a\nbc \ufffd')
  assert.equal(r.author.name, 'Vic')
  assert.equal(send(add({ name: '\u202e' })).author.name, 'Visitor')
  assert.ok(send(add({ name: '\u{1f600}'.repeat(100) })).author.name.isWellFormed())
  assert.equal(write(doc, r), null)
  assert.equal(validateComment(read(doc)[0], 'c').ok, true)
})

test('an author id cannot be borrowed from a comment everyone can read', () => {
  const first = send(add()).author.id
  assert.match(first, /^v-[0-9a-f]{32}$/)
  assert.equal(send(add(), uuid(2)).author.id, first, 'one browser keeps one id')
  assert.notEqual(send(add({ browser: first })).author.id, first)
  assert.match(send(add({ browser: 'a-11111111-rae-the-editor' })).author.id, /^v-/)
})

test('a request sent again writes nothing new, and cannot change what is there', () => {
  const doc = new Y.Doc()
  write(doc, send(add()))
  assert.equal(write(doc, send(add({ text: 'changed' }))), null)
  assert.deepEqual(read(doc).map((c) => c.text), ['too close'])
  const id = `c-${uuid(1)}`
  write(doc, send(reply({ comment: id }), uuid(5)))
  assert.equal(write(doc, send(reply({ comment: id, text: 'changed' }), uuid(5))), null)
  assert.deepEqual(read(doc)[0].replies.map((r) => r.text), ['agreed'])
})

test('visitors stop short of the limits, so an editor can still comment and answer', () => {
  const doc = new Y.Doc()
  for (let i = 0; i < MAX_VISITOR_COMMENTS; i++) assert.equal(write(doc, send(add(), uuid(i))), null)
  assert.equal(write(doc, send(add(), uuid(9999))), 'full')
  assert.ok(MAX_VISITOR_COMMENTS < MAX_ROOM_COMMENTS && MAX_VISITOR_REPLIES < MAX_REPLIES)
  const comment = `c-${uuid(0)}`
  for (let i = 0; i < MAX_VISITOR_REPLIES; i++) assert.equal(write(doc, send(reply({ comment }), uuid(i))), null)
  assert.equal(write(doc, send(reply({ comment }), uuid(9999))), 'full')
  // a room an editor filled
  const full = new Y.Doc()
  for (let i = 0; i < MAX_ROOM_COMMENTS; i++) seed(full, `c-${i}`)
  assert.equal(write(full, send(add())), 'full')
})

test('a reply to a comment that is gone, or that is not one, is refused', () => {
  const doc = new Y.Doc()
  assert.equal(write(doc, send(reply({ comment: 'constructor' }))), 'gone')
  doc.getMap('comments').set('c-1', 'not a map')
  assert.equal(write(doc, send(reply())), 'gone')
  assert.equal(write(doc, send(add())), null, 'and an unreadable entry does not stop a new comment')
})

test('requests are limited per address and per room, and waiting helps', () => {
  const rate = new CommentRate({ perIpMinute: 2, perIpHour: 3, perRoomHour: 4 })
  const s = 1000
  assert.deepEqual([0, 1, 2].map((i) => rate.allow('a', 'r', i * s)), [true, true, false])
  assert.equal(rate.allow('a', 'other', 3 * s), false, "another room does not lift an address's limit")
  assert.equal(rate.allow('a', 'r', 70 * s), true)
  assert.equal(rate.allow('a', 'r', 200 * s), false, 'the hour')
  assert.equal(rate.allow('b', 'r', 200 * s), true)
  assert.equal(rate.allow('c', 'r', 201 * s), false, "the room's hour")
  assert.equal(rate.allow('c', 'r', 3700 * s), true)
  // addresses that stopped are forgotten
  for (let i = 0; i < 100; i++) rate.allow(`ip${i}`, `room${i}`, 3700 * s)
  rate.allow('z', 'z', 9000 * s)
  assert.equal(rate.times.size, 2)
})

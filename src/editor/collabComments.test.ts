import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { addComment, addReply, deleteComment, resolveComment } from '../core/project/commentEdits'
import type { ProjectComment } from '../core/project/projectComment'
import { createPart } from '../core/scene/scene'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { EditorStore } from './store/store'
import { CollabBridge } from '../collab/bridge'
import { commentsMap } from '../collab/comments'
import { seedIfEmpty } from '../collab/provider'
import { docToScene } from '../collab/schema'

const at = '2026-01-31T09:30:00Z'
const who = (name: string) => ({ kind: 'person' as const, name, id: `a-${name}` })
const add = (id: string, text = id) => (list: readonly ProjectComment[]) =>
  addComment(list, { id, type: 'issue', text, author: who('Rae'), created: at, target: { kind: 'point', at: [0, 0, 0] }, view: { position: [1, 1, 1], target: [0, 0, 0], projection: 'perspective' } })
const reply = (to: string, id: string) => (list: readonly ProjectComment[]) => addReply(list, to, { id, text: id, author: who(id), created: at })

const scene = (): SceneJSON => ({ version: SCENE_VERSION, parts: [createPart('group', 'g_1', [0, 0, 0])] })

function join(doc: Y.Doc, readOnly = false): { store: EditorStore; bridge: CollabBridge } {
  const store = new EditorStore()
  store.setCollabMode(true)
  if (readOnly) store.setReadOnly(true)
  store.applyRemote(docToScene(doc))
  return { store, bridge: new CollabBridge(store, doc, undefined, readOnly) }
}
/** two people in one room, whose changes cross only when `sync` runs */
function pair() {
  const a = new Y.Doc()
  const b = new Y.Doc()
  const sync = (): void => {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)))
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)))
  }
  seedIfEmpty(a, scene())
  sync()
  return { a: join(a), b: join(b), docA: a, docB: b, sync }
}
const texts = (s: EditorStore): string[] => s.getState().comments.map((c) => c.text)

describe('comments in a room', () => {
  it('reach the other person, and both replies written at once are kept', () => {
    const { a, b, sync } = pair()
    a.store.changeComments(add('c1', 'too close'))
    sync()
    expect(texts(b.store)).toEqual(['too close'])
    a.store.changeComments(reply('c1', 'ra'))
    b.store.changeComments(reply('c1', 'rb'))
    b.store.changeComments((l) => resolveComment(l, 'c1', who('Bo'), at))
    sync()
    for (const s of [a.store, b.store]) {
      const [c] = s.getState().comments
      expect(c!.replies.map((r) => r.text)).toEqual(['ra', 'rb'])
      expect(c!.resolved?.by.name).toBe('Bo')
    }
    // and in what the owner's browser saves
    expect(a.store.snapshotProject().comments?.[0]?.replies).toHaveLength(2)
  })

  it('gives two comments that took one number different numbers, the same for both people, and keeps them', () => {
    const { a, b, sync } = pair()
    a.store.changeComments(add('c-a'))
    b.store.changeComments(add('c-b'))
    sync()
    const numbers = (s: EditorStore) => Object.fromEntries(s.getState().comments.map((c) => [c.id, c.number]))
    expect(numbers(a.store)).toEqual({ 'c-a': 1, 'c-b': 2 })
    expect(numbers(b.store)).toEqual({ 'c-a': 1, 'c-b': 2 })
    a.store.changeComments((l) => deleteComment(l, 'c-a'))
    sync()
    expect(numbers(b.store)).toEqual({ 'c-b': 2 })
  })

  it('are not taken away by undo', () => {
    const { a } = pair()
    a.store.commit('Move', { ...a.store.getState().scene, parts: a.store.getState().scene.parts.map((p) => ({ ...p, position: [3, 0, 0] })) as SceneJSON['parts'] })
    a.store.changeComments(add('c1'))
    a.store.undo()
    expect(a.store.getState().scene.parts[0]!.position[0]).toBe(0)
    expect(texts(a.store)).toEqual(['c1'])
  })

  it('are shown to a view-only link, which cannot write them', () => {
    const { a, docA } = pair()
    a.store.changeComments(add('c1'))
    const viewer = join(docA, true)
    expect(texts(viewer.store)).toEqual(['c1'])
    expect(viewer.store.changeComments(add('c2'))).toBe(false)
    expect(commentsMap(docA).size).toBe(1)
  })

  it('start with the project when it is shared', () => {
    const doc = new Y.Doc()
    seedIfEmpty(doc, scene(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, add('c1')([]))
    expect(texts(join(doc).store)).toEqual(['c1'])
  })

  it('leave out one this build cannot read, name it, and do not touch it', () => {
    const { a, docA } = pair()
    a.store.changeComments(add('c1'))
    const strange = new Y.Map<unknown>()
    commentsMap(docA).set('newer', strange)
    strange.set('text', 'from a newer build')
    expect(texts(a.store)).toEqual(['c1'])
    expect(a.store.unreadRoomComments()).toEqual(['newer'])
    a.store.changeComments(add('c2'))
    expect(commentsMap(docA).has('newer')).toBe(true)
  })
})

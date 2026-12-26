import { beforeEach, describe, expect, it } from 'vitest'
import { resolveComment } from '../../core/project/commentEdits'
import { emptyScene } from '../../core/scene/scene'
import { createPart } from '../../core/scene/scene'
import { reply } from '../comments/commentActions'
import { EditorStore } from '../store/store'
import type { AgentController } from './toolKit'
import { callAgentTool } from './tools'

const controller = { view: { lookPose: () => ({ px: 5, py: 5, pz: 5, tx: 0, ty: 0, tz: 0 }), projectionMode: () => 'perspective' } } as unknown as AgentController
let store: EditorStore
const write = (...operations: unknown[]) => callAgentTool({ store, controller }, 'write_comments', { operations })
const read = async (args: Record<string, unknown> = {}) => {
  const r = await callAgentTool({ store, controller }, 'get_comments', args)
  if (!r.ok) throw new Error(r.error)
  return r.value as { comments: { number: number; text: string; status: string; replies: unknown[] }[] }
}
const settle = (): void => {
  store.changeComments((l) => resolveComment(l, l[0]!.id, { kind: 'person', name: 'Rae', id: 'p' }, '2026-01-31T09:30:00Z'))
}

beforeEach(() => {
  store = new EditorStore()
  store.loadScene({ ...emptyScene(), parts: [createPart('group', 'g_1', [2, 0, 0])] })
})

describe('write_comments', () => {
  it('adds on a part and at a spot, with no undo step', async () => {
    const steps = store.getEditHistory().events.length
    const r = await write({ op: 'add', text: 'I assumed 600 mm here', type: 'question', part: 'g_1' }, { op: 'add', text: 'gap', position: [1, 0, 1] })
    expect(r).toMatchObject({ ok: true, value: { results: [{ number: 1 }, { number: 2 }], open: 2 } })
    expect((await read({ part: 'g_1' })).comments).toMatchObject([{ number: 1, position: [2, 0, 0], author: 'Agent (agent)' }])
    expect(store.getEditHistory().events.length).toBe(steps)
  })

  it('writes nothing when one operation is wrong', async () => {
    const r = await write({ op: 'add', text: 'ok', part: 'g_1' }, { op: 'add', text: 'no', part: 'gone' })
    expect(r.ok).toBe(false)
    expect(store.getState().comments).toHaveLength(0)
  })

  it('cannot resolve a comment by any operation', async () => {
    await write({ op: 'add', text: 'a', part: 'g_1' })
    for (const op of [{ op: 'resolve', number: 1 }, { op: 'edit', number: 1, text: 'a', resolved: true }]) expect((await write(op)).ok).toBe(false)
    expect((await read()).comments[0]!.status).toBe('open')
  })

  it('updates an open finding by its key, and does not raise a resolved one again', async () => {
    const find = (text: string) => write({ op: 'add', key: 'gap:g_1', text, part: 'g_1' })
    await find('gap 40 mm')
    await find('gap 25 mm')
    expect((await read()).comments).toMatchObject([{ number: 1, text: 'gap 25 mm' }])
    settle()
    expect(await find('gap 25 mm')).toMatchObject({ ok: true, value: { open: 0, results: [{ number: 1, skipped: expect.any(String) }] } })
    expect(store.getState().comments).toHaveLength(1)
  })

  it('changes and withdraws only its own, and never one a person answered', async () => {
    await write({ op: 'add', text: 'mine', part: 'g_1' })
    store.changeComments((l) => [...l, { ...l[0]!, id: 'theirs', number: 2, author: { kind: 'person', name: 'Rae', id: l[0]!.author.id } }])
    expect((await write({ op: 'edit', number: 2, text: 'x' })).ok).toBe(false)
    expect((await write({ op: 'withdraw', number: 2 })).ok).toBe(false)
    expect(await reply(store, store.getState().comments[0]!.id, 'why?', crypto.randomUUID())).toBe(null)
    expect((await write({ op: 'withdraw', number: 1 })).ok).toBe(false)
    expect((await write({ op: 'reply', number: 2, text: 'moved it 300 mm' })).ok).toBe(true)
    expect((await read({ number: 2 })).comments[0]!.replies).toHaveLength(1)
  })

  it('is refused in a view-only editor', async () => {
    store.setReadOnly(true)
    expect((await write({ op: 'add', text: 'a', part: 'g_1' })).ok).toBe(false)
  })
})

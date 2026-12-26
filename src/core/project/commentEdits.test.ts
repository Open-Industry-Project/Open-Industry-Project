import { describe, expect, it } from 'vitest'
import { addComment, addReply, deleteAgentComments, editComment, reopenComment, resolveComment, targetOnPart, targetPoint, type NewComment } from './commentEdits'
import { MAX_COMMENTS, validateComments, type ProjectComment } from './projectComment'

const at = '2026-01-31T09:30:00Z'
const person = { kind: 'person' as const, name: 'Rae', id: 'a-1' }
const agent = { kind: 'agent' as const, name: 'Agent', id: 'a-1' }
const draft = (id: string, extra: Partial<NewComment> = {}): NewComment => ({
  id, type: 'issue', text: id, author: person, created: at,
  target: { kind: 'point', at: [0, 0, 0] },
  view: { position: [1, 1, 1], target: [0, 0, 0], projection: 'perspective' },
  ...extra,
})
const make = (...drafts: NewComment[]): readonly ProjectComment[] => drafts.reduce<readonly ProjectComment[]>(addComment, [])

describe('a comment on a part', () => {
  it('stays on the same spot of the part when the part moves and turns', () => {
    // a point 2 m along the part's own X, on a part turned a quarter turn: +X of the part is -Z of the world
    const part = { id: 'belt', position: [10, 1, 5] as [number, number, number], rotationY: Math.PI / 2 }
    const target = targetOnPart(part, 'Infeed', [10, 1.5, 3])
    if (target.kind !== 'part') throw new Error('expected a part target')
    expect(target.offset.map((n) => Math.round(n * 1e6) / 1e6 + 0)).toEqual([2, 0.5, 0])
    const moved = targetPoint(target, { ...part, position: [0, 0, 0], rotationY: 0 })!
    expect(moved[0]).toBeCloseTo(2, 6)
    expect(moved[1]).toBeCloseTo(0.5, 6)
    expect(moved[2]).toBeCloseTo(0, 6)
  })

  it('has no spot once the part is gone', () => {
    expect(targetPoint({ kind: 'part', part: 'x', name: 'x', offset: [0, 0, 0] }, undefined)).toBeNull()
  })
})

describe('comment edits', () => {
  it('numbers from the highest in use, so a deleted number in the middle is not taken again', () => {
    const list = make(draft('a'), draft('b'), draft('c')).filter((c) => c.id !== 'b')
    expect(addComment(list, draft('d')).map((c) => c.number)).toEqual([1, 3, 4])
  })

  it('keeps only what the file format accepts', () => {
    let list = make(draft('a', { text: `  ${'x'.repeat(3000)}  ` }))
    list = addReply(list, 'a', { id: 'r', text: ' ok ', author: agent, created: at })
    list = resolveComment(list, 'a', person, at)
    expect(validateComments(JSON.parse(JSON.stringify(list))).ok).toBe(true)
    expect(list[0]!.replies[0]!.text).toBe('ok')
    expect(reopenComment(list, 'a')[0]).not.toHaveProperty('resolved')
  })

  it('answers the same list when nothing changes', () => {
    const list = make(draft('a'))
    expect(addComment(list, draft('b', { text: '   ' }))).toBe(list)
    expect(editComment(list, 'a', { text: 'a' }, at)).toBe(list)
    expect(reopenComment(list, 'a')).toBe(list)
    const full = Array.from({ length: MAX_COMMENTS }, (_, i) => ({ ...list[0]!, id: `c${i}`, number: i + 1 }))
    expect(addComment(full, draft('z'))).toBe(full)
  })

  it('deletes agent comments but keeps those a person answered', () => {
    let list = make(draft('mine'), draft('quiet', { author: agent }), draft('answered', { author: agent }))
    list = addReply(list, 'answered', { id: 'r', text: 'why?', author: person, created: at })
    expect(deleteAgentComments(list).map((c) => c.id)).toEqual(['mine', 'answered'])
  })
})

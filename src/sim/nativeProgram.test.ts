import { describe, expect, it } from 'vitest'
import { NativeProgram } from './nativeProgram'
import { checkCopyDecks, nativeWorldDrives } from './nativeWorldDrives'
import type { BehaviorRecord } from './worldTypes'

describe('NativeProgram', () => {
  it('routes edits natively and hands reconstructed source back on unsupported replies', async () => {
    const opened: (boolean | 'close')[] = []
    const sent: Uint8Array[] = []
    const posted: unknown[] = []
    const program = new NativeProgram({
      open: async world => { opened.push(world) },
      close: async () => { opened.push('close') },
      send: async body => { sent.push(body) },
      post: msg => { posted.push(msg) },
    })
    await program.command({ id: 1, kind: 'check', source: 'VAR x : DINT; END_VAR\nx := 1;', controller: null, scanMs: 10 })
    expect(opened).toEqual([true])
    expect(JSON.parse(new TextDecoder().decode(sent[0]))).toMatchObject({ id: 1, kind: 'check' })
    await program.receive(new TextEncoder().encode(JSON.stringify({ id: 1, kind: 'check', answer: { source: [], controller: [] } })))
    expect(posted).toEqual([{ id: 1, kind: 'check', answer: { source: [], controller: [] } }])

    // Incremental edit tracked locally; if Rust returns unsupported, NativeProgram closes the pipe
    // and passes the reconstructed full source so the caller can switch to program.worker.ts.
    await program.command({ id: 2, kind: 'facts', base: 1, edit: { from: 27, to: 28, insert: '42' }, controller: null, scanMs: 10 })
    await program.receive(new TextEncoder().encode(JSON.stringify({ id: 2, kind: 'unsupported' })))
    expect(opened).toEqual([true, 'close'])
    expect(posted[1]).toEqual({
      id: 2, kind: 'unsupported', source: 'VAR x : DINT; END_VAR\nx := 42;',
    })
  })
})

describe('nativeWorldDrives', () => {
  it('keeps independent copies on the rig without applying the main conveyor drive', () => {
    const entry = { kind: 'linear' as const, vx: 0, vy: 0, vz: 0 }
    const part = {
      partId: 'carrier',
      copyDecks: [{ link: 'platform', entries: [entry], bodies: [{ id: 7 }], was: [false] }],
    } as BehaviorRecord
    const facets = { slotsFor: () => [4] }
    const mounted = new Map([[7, 4]])
    checkCopyDecks(part, facets, mounted)
    expect(nativeWorldDrives(part, [])).toBeUndefined()
    expect(() => checkCopyDecks(part, facets, new Map([[7, 5]]))).toThrow('carrier binding')
    part.copySpeeds = { platform: [1] }
    expect(() => checkCopyDecks(part, facets, mounted)).toThrow('script host')
  })
})

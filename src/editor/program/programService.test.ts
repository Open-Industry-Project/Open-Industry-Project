// The one program worker's queue (programService.ts), driven with a stand-in worker,
// plus incremental compiler sessions (programSession.ts).
import { describe, expect, it } from 'vitest'
import { installCompiler } from '../../plc/rustCompiler'
import { wasmCompiler } from '../../plc/rustCompilerWasm'
import { sourceEdit } from '../../plc/sourceEdit'
import { ProgramService, type ProgramWorker } from './programService'
import { createProgramSession } from './programSession'
import type { ProgramMessage, ProgramReply, ProgramRequest } from './programWorkerAsk'

class FakeWorker implements ProgramWorker {
  onmessage: ((e: MessageEvent<ProgramReply>) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  got: ProgramMessage[] = []
  stopped = false
  postMessage(message: ProgramMessage): void {
    this.got.push(message)
  }
  terminate(): void {
    this.stopped = true
  }
  /** answer the question it was sent last */
  answer(answer: unknown, kind?: string): void {
    const last = this.got[this.got.length - 1]!
    this.onmessage!({ data: { id: last.id, kind: kind ?? last.kind, answer } } as MessageEvent<ProgramReply>)
  }
}

function setup(): { service: ProgramService; workers: FakeWorker[] } {
  const workers: FakeWorker[] = []
  const service = new ProgramService(() => {
    const w = new FakeWorker()
    workers.push(w)
    return w
  })
  return { service, workers }
}

const ask = <K extends ProgramRequest['kind']>(kind: K, source: string, more: object = {}): Extract<ProgramRequest, { kind: K }> =>
  ({ kind, source, controller: null, scanMs: 10, ...more }) as unknown as Extract<ProgramRequest, { kind: K }>
const NONE = { source: [], controller: ['stale'] }
const check = (service: ProgramService, source: string): Promise<unknown> => service.request(ask('check', source), () => ({ source: [], controller: ['page'] }), NONE)
const surface = (service: ProgramService, source: string): Promise<unknown> => service.request(ask('surface', source), () => null, null)
const facts = (service: ProgramService, source: string, more: object = {}): Promise<unknown> => service.request(ask('facts', source, more), () => 'page' as never, 'stale' as never)

describe('the program service', () => {
  it('checks a proposed edit alongside the open program without cancelling either', async () => {
    const { service, workers } = setup()
    const open = facts(service, 'Line')
    const draft = service.request<'facts'>(ask('facts', 'Station'), () => 'page' as never, 'stale' as never, true)
    const w = workers[0]!
    w.answer('line')
    expect(await open).toBe('line')
    expect(w.got.at(-1)?.source).toBe('Station')
    const refresh = facts(service, 'Line2')
    w.answer('machine')
    expect(await draft).toBe('machine')
    w.answer('refresh')
    expect(await refresh).toBe('refresh')
    expect(workers).toHaveLength(1)
  })

  it('asks one worker everything, one question at a time, and sends a text once', async () => {
    const { service, workers } = setup()
    const a = surface(service, 'A')
    const b = check(service, 'A')
    expect(workers).toHaveLength(1)
    const w = workers[0]!
    expect(w.got).toHaveLength(1) // the second waits for the first
    expect(w.got[0]).toMatchObject({ kind: 'surface', source: 'A' })
    w.answer({ inputs: [] })
    expect(await a).toEqual({ inputs: [] })
    expect(w.got).toHaveLength(2)
    expect(w.got[1]!.kind).toBe('check')
    expect('source' in w.got[1]!).toBe(false) // the worker holds the text
    w.answer({ source: [], controller: [] })
    expect(await b).toEqual({ source: [], controller: [] })
    expect(workers).toHaveLength(1)
  })

  it('answers the lint before the other two', async () => {
    const { service, workers } = setup()
    void surface(service, 'A') // running
    const f = facts(service, 'A')
    const c = check(service, 'A')
    const w = workers[0]!
    w.answer(null)
    expect(w.got[1]!.kind).toBe('check')
    w.answer({ source: [], controller: [] })
    await c
    expect(w.got[2]!.kind).toBe('facts')
    w.answer('facts')
    expect(await f).toBe('facts')
  })

  it('keeps the compiler warm when running work is replaced and sends the other lane first', async () => {
    const { service, workers } = setup()
    const old = facts(service, 'A')
    const waiting = check(service, 'A')
    const now = facts(service, 'B')
    expect(await old).toBe('stale')
    expect(workers).toHaveLength(1)
    const w = workers[0]!
    expect(w.stopped).toBe(false)
    expect(w.got).toHaveLength(1)
    w.answer('obsolete')
    expect(w.got[1]).toMatchObject({ kind: 'check', base: w.got[0]!.id })
    w.answer({ source: [], controller: [] })
    expect(await waiting).toEqual({ source: [], controller: [] })
    expect(w.got[2]).toMatchObject({ kind: 'facts', source: 'B' })
    w.answer('for B')
    expect(await now).toBe('for B')
  })

  it('coalesces pending edits against the last completed revision, including a dropped reply', async () => {
    const { service, workers } = setup()
    const before = check(service, 'abc123def')
    const obsolete = check(service, 'abx12ydef')
    const latest = check(service, 'abc1XY3def')
    expect(await before).toBe(NONE)
    expect(await obsolete).toBe(NONE)
    const w = workers[0]!
    expect(w.got).toHaveLength(1)
    w.answer('first')
    expect(w.got[1]).toMatchObject({ id: 2, base: 1, edit: { from: 4, to: 5, insert: 'XY' } })
    expect('source' in w.got[1]!).toBe(false)
    w.answer('latest')
    expect(await latest).toBe('latest')
    expect(workers).toHaveLength(1)
  })

  it('retries a lost base once as a snapshot and ignores replies from the previous attempt', async () => {
    const { service, workers } = setup()
    void check(service, 'abc')
    const w = workers[0]!
    w.answer('first')
    const amended = check(service, 'axc')
    w.answer(undefined, 'resync')
    expect(w.got[2]).toMatchObject({ id: 3, source: 'axc' })
    w.onmessage!({ data: { id: 2, kind: 'failed' } } as MessageEvent<ProgramReply>)
    w.answer('latest')
    expect(await amended).toBe('latest')
    const next = check(service, 'ayc')
    w.answer(undefined, 'resync')
    w.answer(undefined, 'resync')
    expect(await next).toEqual({ source: [], controller: ['page'] })
    expect(w.got).toHaveLength(5)
    expect(workers).toHaveLength(1)
  })

  it('does not resend an obsolete edit after a lost base', async () => {
    const { service, workers } = setup()
    void check(service, 'abc')
    const w = workers[0]!
    w.answer('first')
    const old = check(service, 'ab')
    const latest = check(service, 'a')
    w.answer(undefined, 'resync')
    expect(await old).toBe(NONE)
    expect(w.got[2]).toMatchObject({ id: 3, source: 'a' })
    w.answer('latest')
    expect(await latest).toBe('latest')
  })

  it('leaves a question alone when another kind asks about another text', async () => {
    // the lint asks about the text a moment after the Problems panel does: neither cancels the other
    const { service, workers } = setup()
    const panel = facts(service, 'B')
    const lint = check(service, 'A')
    const w = workers[0]!
    w.answer('for B')
    expect(await panel).toBe('for B')
    expect(w.got[1]).toMatchObject({ kind: 'check', source: 'A' }) // the text is sent again when it differs
    w.answer({ source: [], controller: [] })
    expect(await lint).toEqual({ source: [], controller: [] })
    expect(workers).toHaveLength(1)
  })

  it('keeps the worker for a newer question about the same text, and uses only the newer answer', async () => {
    const { service, workers } = setup()
    const first = facts(service, 'A', { tags: { '': ['X'] } })
    const second = facts(service, 'A', { tags: { '': ['Y'] } })
    expect(await first).toBe('stale')
    const w = workers[0]!
    expect(w.stopped).toBe(false)
    w.answer('for X') // the running one finishes: its work is kept in the worker
    expect(w.got).toHaveLength(2)
    w.answer('for Y')
    expect(await second).toBe('for Y')
    expect(workers).toHaveLength(1)
  })

  it('answers on the page what the worker says it could not', async () => {
    const { service, workers } = setup()
    const c = check(service, 'A')
    workers[0]!.answer(undefined, 'failed')
    expect(await c).toEqual({ source: [], controller: ['page'] })
  })

  it('answers every waiting question on the page when the worker fails, and starts another for the next', async () => {
    const { service, workers } = setup()
    const c = check(service, 'A')
    const f = facts(service, 'A')
    workers[0]!.onerror!(new Error('gone'))
    expect(await c).toEqual({ source: [], controller: ['page'] })
    expect(await f).toBe('page')
    const next = check(service, 'A')
    expect(workers).toHaveLength(2)
    expect(workers[1]!.got[0]).toMatchObject({ source: 'A' })
    workers[0]!.onerror!(new Error('late'))
    expect(workers[1]!.stopped).toBe(false)
    workers[1]!.answer('second')
    expect(await next).toBe('second')
  })

  it('recovers when posting to the transport throws synchronously', async () => {
    const service = new ProgramService(() => {
      const worker = new FakeWorker()
      worker.postMessage = () => { throw new Error('transport unavailable') }
      return worker
    })
    expect(await check(service, 'A')).toEqual({ source: [], controller: ['page'] })
  })

  it('answers on the page where there is no worker to start', async () => {
    const service = new ProgramService(null)
    expect(await check(service, 'A')).toEqual({ source: [], controller: ['page'] })
  })
})

describe('program session', () => {
  const request = { kind: 'check', controller: null, scanMs: 10 } as const
  const source = 'VAR x : INT; END_VAR\n(* 😀 *) x := x + 1;'

  it('checks successive edits and reused text in one real compiler session', () => {
    const restore = installCompiler(wasmCompiler())
    try {
      const run = createProgramSession()
      expect(run({ ...request, id: 1, source })).toMatchObject({ kind: 'check', answer: { source: [] } })
      const invalid = source.replace('x +', 'missing +')
      const reply = run({ ...request, id: 2, base: 1, edit: sourceEdit(source, invalid) })
      expect(reply).toMatchObject({ kind: 'check', answer: { source: [{ pos: { offset: invalid.indexOf('missing') } }] } })
      expect(reply.elapsedMs).toBeGreaterThanOrEqual(0)
      expect(run({ ...request, id: 3, base: 2 })).toMatchObject({ kind: 'check', answer: { source: [{ pos: { line: 2 } }] } })
      const result = run({ ...request, id: 4, base: 3, kind: 'surface', edit: sourceEdit(invalid, source) })
      expect(result).toMatchObject({ kind: 'surface', answer: expect.any(Object) })
      const organizer = { ...request, kind: 'organizer', defaultName: 'PLC' } as const
      expect(run({ ...organizer, id: 5, base: 4 })).toMatchObject({
        kind: 'organizer', answer: { bodyRuns: true, table: { ownConfiguration: false, problems: [], shown: { tasks: [{ intervalMs: 10 }] } } },
      })
      const next = 'PROGRAM Line VAR x : INT; END_VAR x := 4; END_PROGRAM'
      expect(run({ ...organizer, id: 6, base: 5, edit: sourceEdit(source, next) })).toMatchObject({
        kind: 'organizer', answer: { bodyRuns: false, table: { problems: [], shown: { programs: [{ type: 'Line' }] } } },
      })
    } finally {
      restore()
    }
  })

  it('rejects unknown bases, stale snapshots and invalid ranges without advancing the session', () => {
    const run = createProgramSession()
    expect(run({ ...request, id: 1, base: 0 }).kind).toBe('resync')
    expect(run({ ...request, id: 2, source }).kind).toBe('check')
    expect(run({ ...request, id: 1, source: 'bad' }).kind).toBe('resync')
    expect(run({ ...request, id: 3, base: 1 }).kind).toBe('resync')
    for (const [from, to] of [[-1, 2], [1.5, 2], [2, 1], [1, source.length + 1]] as const) {
      expect(run({ ...request, id: 4, base: 2, edit: { from, to, insert: 'bad' } }).kind).toBe('resync')
    }
    expect(run({ ...request, id: 5, base: 2 })).toMatchObject({ kind: 'check', answer: { source: [] } })
    const other = createProgramSession()
    expect(other({ ...request, id: 6, base: 5 }).kind).toBe('resync')
    expect(other({ ...request, id: 7, source }).kind).toBe('check')
  })
})

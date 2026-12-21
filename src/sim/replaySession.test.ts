import { afterEach, expect, it, vi } from 'vitest'
import { ReplaySession, type ReplayRequest } from './replaySession'

class WorkerStub {
  static instance: WorkerStub
  messages: ReplayRequest[] = []
  terminated = false
  onmessage?: (event: { data: unknown }) => void
  constructor() { WorkerStub.instance = this }
  postMessage({ port, ...request }: ReplayRequest & { port?: MessagePort }) {
    port?.close()
    this.messages.push(request)
  }
  terminate() { this.terminated = true }
}

function setup() {
  vi.stubGlobal('Worker', WorkerStub)
  const sim = { runEpoch: 1, sendRun: vi.fn((port: MessagePort) => port.close()) }
  const session = new ReplaySession(sim)
  return { sim, session }
}

afterEach(() => vi.unstubAllGlobals())

it('opens the WebAssembly world before passing a browser recording to review', async () => {
  vi.stubGlobal('location', { search: '?world=wasm' })
  const { sim, session } = setup()
  const sample = session.seek(1)
  const worker = WorkerStub.instance
  expect(worker.messages).toEqual([{ type: 'connectWeb' }, { seek: { time: 1, variables: [] } }])
  expect(sim.sendRun).toHaveBeenCalledTimes(1)
  worker.onmessage!({ data: { value: { hz: 60 } } })
  await expect(sample).resolves.toEqual({ hz: 60 })
  session.dispose()
})

it('sends the log once, skips intermediate seeks and keeps the branch in the same worker', async () => {
  const { sim, session } = setup()
  const first = session.seek(1)
  const worker = WorkerStub.instance
  const middle = session.seek(2)
  const last = session.seek(3, ['Count'])
  expect(worker.messages).toHaveLength(1)
  worker.onmessage!({ data: { value: { hz: 10 } } })
  expect(worker.messages[1]).toEqual({ seek: { time: 3, variables: ['Count'] } })
  worker.onmessage!({ data: { value: { hz: 60 } } })
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  await expect(middle).rejects.toMatchObject({ name: 'AbortError' })
  await expect(last).resolves.toEqual({ hz: 60 })
  const start = session.branch({ start: 180, variables: ['Count'] })
  expect(worker.messages[2]).toEqual({ branch: { start: 180, variables: ['Count'] } })
  worker.onmessage!({ data: { value: { step: 180 } } })
  await expect(start).resolves.toEqual({ step: 180 })
  expect(sim.sendRun).toHaveBeenCalledTimes(1)
  session.dispose()
  expect(worker.terminated).toBe(true)
})

it('refuses a late result if the recording was reset', async () => {
  const { sim, session } = setup()
  const pending = session.seek(1)
  sim.runEpoch++
  WorkerStub.instance.onmessage!({ data: { value: { hz: 60 } } })
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(WorkerStub.instance.terminated).toBe(true)
})

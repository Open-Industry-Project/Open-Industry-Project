import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { blankScene } from '../core/scene/scene'
import type { MainToWorker, WorkerToMain } from './protocol'

const frames: number[] = []
const requests = new Map<number, (time: number) => void>()
let id = 0
let fault: string | undefined
let ack: () => void
const port = {
  name: 'oip-noplcthread',
  onmessage: undefined as ((event: { data: MainToWorker }) => void) | undefined,
  postMessage(msg: WorkerToMain) {
    if (msg.type === 'frame') frames.push(msg.simTime)
    if (msg.type === 'error') fault = msg.message
    if (msg.type === 'runLog') ack()
  },
}
const send = (data: MainToWorker) => port.onmessage!({ data })
// Read back through the same command queue after a timer or a refresh.
async function drain() {
  await new Promise<void>(resolve => {
    ack = resolve
    send({ type: 'readRun', seq: 1 })
  })
  if (fault) throw Error(fault)
}
function refresh(time: number) {
  expect(requests.size).toBe(1)
  const callback = requests.get(id)!
  requests.delete(id)
  callback(time)
}

beforeEach(async () => {
  frames.length = 0
  fault = undefined
  vi.stubGlobal('self', port)
  vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void) => {
    requests.set(++id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => requests.delete(handle))
  await import('./worker')
}, 30000)

afterEach(async () => {
  try {
    send({ type: 'stop' })
    await drain()
    expect(requests.size).toBe(0)
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each(['absent', 'throwing', 'first', 'second'])('keeps stepping with the %s display callback unavailable', async state => {
  if (state === 'absent') vi.stubGlobal('requestAnimationFrame', undefined)
  if (state === 'throwing') vi.stubGlobal('requestAnimationFrame', () => { throw Error('NotSupportedError') })
  send({ type: 'start', scene: blankScene(), hz: 60 })
  await drain()
  if (state === 'second') refresh(performance.now())
  await vi.waitUntil(() => frames.length >= 3, { timeout: 10000, interval: 10 })
  expect(frames.at(-1)).toBeGreaterThan(frames[0]!)
  expect(requests.size).toBe(state === 'absent' || state === 'throwing' ? 0 : 1)
}, 15000)

it('can wake before a coarse timer and still advances when refreshes stop', async () => {
  let now = 0
  let timer = 0
  const alarms = new Map<number, { at: number, run(): void }>()
  vi.stubGlobal('performance', { now: () => now })
  vi.stubGlobal('setTimeout', (run: () => void, ms: number) => {
    alarms.set(++timer, { at: now + ms, run })
    return timer
  })
  vi.stubGlobal('clearTimeout', (handle: number) => alarms.delete(handle))
  async function fire(late: number) {
    expect(alarms.size).toBe(1)
    const alarm = alarms.get(timer)!
    alarms.delete(timer)
    now = alarm.at + late
    alarm.run()
    await drain()
  }
  send({ type: 'start', scene: blankScene(), hz: 60 })
  await drain()
  now = 17
  refresh(now)
  await fire(11)
  for (let n = 2; n <= 5; n++) {
    now = n * 1000 / 60 + .4
    refresh(now)
    await drain()
    expect(frames).toHaveLength(n)
    expect(alarms.size).toBe(1)
    expect(alarms.get(timer)!.at - now).toBeCloseTo(21)
  }
  await fire(0)
  await fire(0)
  expect(frames.map(t => Math.round(t * 60))).toEqual([1, 2, 3, 4, 5, 6, 7])
  send({ type: 'stop' })
  await drain()
  expect(alarms.size).toBe(0)
})

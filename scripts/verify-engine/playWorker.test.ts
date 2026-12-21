import { expect, it, vi } from 'vitest'
import { BUILDING_SECTION_SIZE, BUILDING_WALL_THICKNESS, toSimRate } from '../../src/core/types'
import { defaultBuilding } from '../../src/core/scene/scene'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData'
import { physicsHints } from '../../src/sim/physicsSignature'
import { replayRecording } from '../../src/sim/replayRecording'
import type { MainToWorker, WorkerToMain } from '../../src/sim/protocol'
import type { ContactModule } from '../../src/sim/world'
import { loadProject } from '../bench-sim/loadProject'

it('defers the Play worker contact module and orders queued inputs and Stop around its first contact step', async () => {
  const catalog = bundledPackagesFromData()
  const project = await loadProject('examples/projects/jam-detect', catalog)
  const scene = { ...project.scene, packages: project.packages }
  const hz = toSimRate(project.simHz)
  // Reversing the belt returns cargo to the building wall at x = 0.
  const hall = defaultBuilding('hall')
  hall.position[0] = (hall.params.lengthSections * BUILDING_SECTION_SIZE - BUILDING_WALL_THICKNESS) / 2
  scene.parts.push(hall)
  Object.assign(scene.parts.find(p => p.id === 'belt')!.params, { speedTag: 'Demand', accelTime: 0, decelTime: 0 })
  const wasm = await vi.importActual<typeof import('../../src/sim/contactModule')>('../../src/sim/contactModule')
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  let requests = 0
  let module: ContactModule | undefined
  vi.doMock('../../src/sim/contactModule', () => ({ default: async () => {
    requests++
    await delayed
    return module = await wasm.default() as unknown as ContactModule
  } }))
  const replies: WorkerToMain[] = []
  const port = {
    name: 'oip-noplcthread',
    onmessage: undefined as ((event: { data: MainToWorker }) => void) | undefined,
    postMessage(msg: WorkerToMain, transfer: Transferable[]) { replies.push(structuredClone(msg, { transfer })) },
  }
  const send = (data: MainToWorker) => port.onmessage!({ data })
  const wait = (ready: () => boolean) => vi.waitUntil(() => {
    const fault = replies.find(reply => reply.type === 'error')
    if (fault) throw Error(fault.message)
    return ready()
  }, { timeout: 15000, interval: 10 })
  vi.stubGlobal('self', port)
  try {
    await import('../../src/sim/worker')
    const warm: MainToWorker = { type: 'warmup', signatures: physicsHints(scene) }
    send(warm)
    send(warm)
    send({ type: 'start', scene, hz, recordInputs: true, deferStepping: true })
    send({ type: 'setDrivenTags', tags: ['Demand'] })
    send({ type: 'setTags', tags: { Demand: 1 } })
    send({ type: 'setPaused', paused: true })
    send({ type: 'beginStepping' })
    send({ type: 'step', steps: hz - 1, seq: 1 })
    await wait(() => replies.some(r => r.type === 'stepped' && r.seq === 1))
    expect(requests).toBe(0)
    const frames = () => replies.filter(r => r.type === 'frame')
    expect(frames().at(-1)!.stepStats.rustSteps).toBe(hz - 1)
    send({ type: 'setTags', tags: { Demand: -1 } })
    send({ type: 'step', steps: hz * 4, seq: 2 })
    await wait(() => requests > 0)
    const before = frames().length
    send({ type: 'warmup' })
    send({ type: 'setTags', tags: { Demand: 0 } })
    send({ type: 'stop' })
    send({ type: 'readRun', seq: 3 })
    release()
    await wait(() => replies.some(r => r.type === 'runLog' && r.seq === 3))
    expect(requests).toBe(1)
    expect(frames().length).toBe(before)
    const log = replies.find(r => r.type === 'runLog')!.log!
    expect(log.end).toBeGreaterThan(hz)
    expect(log.end).toBeLessThan(5 * hz - 1)
    expect(log.checks.map(c => c.step)).toEqual(Array.from({ length: Math.floor(log.end / hz) }, (_, i) => (i + 1) * hz))
    expect(log.inputs.at(-1)).toEqual({ step: log.end, input: { type: 'setTags', tags: { Demand: 0 } } })
    expect(await replayRecording(log, async () => module!)).toMatchObject({ verified: true })
  } finally {
    release()
    if (port.onmessage) send({ type: 'stop' })
    vi.doUnmock('../../src/sim/contactModule')
    vi.unstubAllGlobals()
  }
}, 30000)
